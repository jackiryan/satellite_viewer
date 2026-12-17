/* Byte-range access to a remote file (an S3 object), with a block cache for small metadata reads
 * and exact ranges for bulk data, and counters for what was fetched.
 *
 * Small reads (HDF5 headers, B-tree nodes, GRIB index entries) are rounded out to BLOCK_SIZE
 * blocks and cached, so neighbouring structures cost one request. Bulk reads (compressed chunks,
 * GRIB messages) go through readRanges(), which merges ranges that are close together into one
 * request and fetches the rest in parallel.
 */
import { RETRYABLE, sleep } from '../gibs.js';

export const BLOCK_SIZE = 64 * 1024;
// Ranges closer than this are fetched as one request: a gap this size costs less to download
// than a second round trip to S3 (~20 to 80 ms).
const MERGE_GAP = 64 * 1024;

export class FetchStats {
    constructor() {
        this.requests = 0;
        this.bytes = 0;
        this.retries = 0;
        this.retried = [];          // "status url bytes" for each retry, so a report shows them
        this.byHost = {};
    }

    add(url, bytes) {
        this.requests++;
        this.bytes += bytes;
        const host = new URL(url).host;
        const entry = (this.byHost[host] ??= { requests: 0, bytes: 0 });
        entry.requests++;
        entry.bytes += bytes;
    }
}

export class RangeFileError extends Error {}

const RETRY_DELAYS = [250, 1000, 3000];     // ms before each retry
// A request that goes this long without receiving anything is given up and retried: on
// Cloudflare, one stalled S3 read held a whole build for 38 s before failing with a 520
const STALL_TIMEOUT_MS = 10_000;

// Workers allow 6 connections open at once per request; later fetch() calls wait inside fetch
// for one to close. Requests made with the same fetchFn (one build) take turns here instead, so
// a request's stall timer only starts once it is really sent.
const MAX_CONNECTIONS = 6;
const slotsByFetch = new WeakMap();

class Slots {
    constructor(count) {
        this.free = count;
        this.waiting = [];
    }

    async acquire() {
        if (this.free > 0) this.free--;
        else await new Promise((resolve) => this.waiting.push(resolve));
    }

    release() {
        const next = this.waiting.shift();
        if (next) next();
        else this.free++;
    }
}

function slotsFor(fetchFn) {
    let slots = slotsByFetch.get(fetchFn);
    if (!slots) slotsByFetch.set(fetchFn, (slots = new Slots(MAX_CONNECTIONS)));
    return slots;
}

/** True when a 206 response stops at the end of the object (a range past the end is cut short). */
function reachesEnd(response, end) {
    const m = /\/(\d+)$/.exec(response.headers.get('Content-Range') ?? '');
    return m !== null && Number(m[1]) === end;
}

/** The whole body, calling onProgress() for each chunk that arrives. */
async function readBody(response, onProgress) {
    if (!response.body) return new Uint8Array(0);
    const reader = response.body.getReader();
    const parts = [];
    let length = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        length += value.length;
        onProgress();
    }
    if (parts.length === 1) return parts[0];
    const out = new Uint8Array(length);
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
}

/**
 * fetch() wrapper that counts bytes and requests, and throws on HTTP errors. Network errors,
 * retryable statuses, stalls and short bodies are tried again, up to RETRY_DELAYS.length times.
 * `range` is [start, end), or [start, null] for everything from start to the end of the object.
 */
export async function fetchBytes(fetchFn, url, stats, range, { delays = RETRY_DELAYS, stallMs = STALL_TIMEOUT_MS } = {}) {
    const end = range?.[1] ?? null;
    const span = range && `${range[0]}-${end === null ? '' : end - 1}`;
    const headers = range ? { Range: `bytes=${span}` } : {};
    const where = `${url}${range ? ` (bytes ${span})` : ''}`;
    const slots = slotsFor(fetchFn);
    for (let attempt = 0; ; attempt++) {
        let failure;
        await slots.acquire();
        const controller = new AbortController();
        let timer;
        const arm = () => {
            clearTimeout(timer);
            timer = setTimeout(() => controller.abort(new Error(`nothing received for ${stallMs / 1000} s`)), stallMs);
        };
        try {
            arm();
            const response = await fetchFn(url, { headers, signal: controller.signal });
            if (response.ok) {
                const bytes = await readBody(response, arm);
                if (range && response.status === 200) {
                    // The server ignored Range and sent the whole object: cut out what was asked for
                    stats?.add(url, bytes.length);
                    return bytes.subarray(range[0], end ?? bytes.length);
                }
                if (!range || bytes.length === end - range[0] || reachesEnd(response, range[0] + bytes.length)) {
                    stats?.add(url, bytes.length);
                    return bytes;
                }
                failure = `short body (${bytes.length} bytes)`;
            } else {
                response.body?.cancel().catch(() => {});
                if (!RETRYABLE.has(response.status)) throw new RangeFileError(`${response.status} from ${where}`);
                failure = String(response.status);
            }
        } catch (error) {
            if (error instanceof RangeFileError) throw error;
            failure = error.message;
        } finally {
            clearTimeout(timer);
            slots.release();
        }
        if (attempt >= delays.length) {
            throw new RangeFileError(`${failure} from ${where}, after ${attempt + 1} tries`);
        }
        if (stats) {
            stats.retries++;
            if (stats.retried.length < 20) stats.retried.push(`${failure} ${where}`);
        }
        await sleep(delays[attempt]);
    }
}

export class RangeFile {
    constructor(url, { fetchFn = fetch, stats = new FetchStats(), size = Infinity } = {}) {
        this.url = url;
        this.fetchFn = fetchFn;
        this.stats = stats;
        this.size = size;
        this.blocks = new Map();       // block index -> Promise<Uint8Array>
    }

    /** Load blocks first..last (inclusive) that aren't cached yet, as one request per run. */
    loadBlocks(first, last) {
        let runStart = null;
        const runs = [];
        for (let b = first; b <= last + 1; b++) {
            const missing = b <= last && !this.blocks.has(b);
            if (missing && runStart === null) runStart = b;
            if (!missing && runStart !== null) {
                runs.push([runStart, b - 1]);
                runStart = null;
            }
        }
        for (const [a, z] of runs) {
            const start = a * BLOCK_SIZE;
            const end = Math.min((z + 1) * BLOCK_SIZE, this.size);
            const whole = fetchBytes(this.fetchFn, this.url, this.stats, [start, end]);
            const pending = [];
            for (let b = a; b <= z; b++) {
                const offset = (b - a) * BLOCK_SIZE;
                const block = whole.then((bytes) => bytes.subarray(offset, offset + BLOCK_SIZE));
                block.catch(() => {});     // handled when awaited; read() may stop at an earlier block
                this.blocks.set(b, block);
                pending.push([b, block]);
            }
            // A failed run is dropped from the cache, so a later read fetches it again
            whole.catch(() => {
                for (const [b, block] of pending) if (this.blocks.get(b) === block) this.blocks.delete(b);
            });
        }
    }

    /** Read `length` bytes at `offset` through the block cache. */
    async read(offset, length) {
        if (length === 0) return new Uint8Array(0);
        const first = Math.floor(offset / BLOCK_SIZE);
        const last = Math.floor((offset + length - 1) / BLOCK_SIZE);
        this.loadBlocks(first, last);
        if (first === last) {
            const block = await this.blocks.get(first);
            const at = offset - first * BLOCK_SIZE;
            if (at + length > block.length) throw new RangeFileError(`read past the end of ${this.url}`);
            return block.subarray(at, at + length);
        }
        const out = new Uint8Array(length);
        let written = 0;
        for (let b = first; b <= last; b++) {
            const block = await this.blocks.get(b);
            const from = b === first ? offset - first * BLOCK_SIZE : 0;
            const to = Math.min(block.length, offset + length - b * BLOCK_SIZE);
            if (to <= from) throw new RangeFileError(`read past the end of ${this.url}`);
            out.set(block.subarray(from, to), written);
            written += to - from;
        }
        return out;
    }

    /**
     * Read several [offset, length] ranges, bypassing the block cache. Ranges less than MERGE_GAP
     * apart are fetched together; the requests run in parallel. Returns the bytes in input order.
     */
    async readRanges(ranges) {
        const order = ranges.map((r, i) => i).sort((a, b) => ranges[a][0] - ranges[b][0]);
        const groups = [];
        for (const i of order) {
            const [offset, length] = ranges[i];
            const group = groups[groups.length - 1];
            if (group && offset - group.end <= MERGE_GAP) {
                group.end = Math.max(group.end, offset + length);
                group.members.push(i);
            } else {
                groups.push({ start: offset, end: offset + length, members: [i] });
            }
        }
        const out = new Array(ranges.length);
        await Promise.all(groups.map(async (group) => {
            const bytes = await fetchBytes(this.fetchFn, this.url, this.stats, [group.start, group.end]);
            for (const i of group.members) {
                const [offset, length] = ranges[i];
                out[i] = bytes.subarray(offset - group.start, offset - group.start + length);
            }
        }));
        return out;
    }
}
