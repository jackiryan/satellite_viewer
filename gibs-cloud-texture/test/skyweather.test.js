import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import worker from '../src/index.js';
import { RangeFile, FetchStats } from '../src/skyweather/rangeFile.js';
import { openHdf5 } from '../src/skyweather/hdf5.js';
import { decodeGrib2 } from '../src/skyweather/grib2.js';
import { chooseSatellite, scanStart, toScanAngles } from '../src/skyweather/goes.js';
import { parseIdx, pressureHeight } from '../src/skyweather/gfs.js';
import { observerWindow, packFrame } from '../src/skyweather/builder.js';

// Fixtures come from test/fixtures/make_skyweather_fixtures.py (h5py and ecCodes)
const fixture = (name) => readFile(new URL(`./fixtures/${name}`, import.meta.url)).then((b) => new Uint8Array(b));

// A fetch that serves byte ranges of `bytes`, like S3
function rangeServer(bytes) {
    const ranges = [];
    const fetchFn = async (url, { headers = {} } = {}) => {
        const m = /bytes=(\d+)-(\d+)/.exec(headers.Range ?? '');
        if (!m) return new Response(bytes, { status: 200 });
        const start = Number(m[1]);
        const end = Math.min(Number(m[2]) + 1, bytes.length);
        ranges.push([start, end]);
        return new Response(bytes.slice(start, end), { status: 206 });
    };
    return { fetchFn, ranges };
}

test('reads an HDF5 dataset region from chunks, with dense links and attributes', async () => {
    const bytes = await fixture('skyweather.h5');
    const { fetchFn } = rangeServer(bytes);
    const file = new RangeFile('https://s3.test/f.nc', { fetchFn, size: bytes.length, stats: new FetchStats() });
    const h5 = await openHdf5(file);

    const root = await h5.get('/');
    const rootAttrs = await root.attrs();
    assert.equal(rootAttrs.title, 'sky weather test fixture');
    assert.equal(rootAttrs.attr_9, 63);                       // 11 attributes: stored densely

    const ht = await h5.get('HT');
    assert.deepEqual(ht.shape, [50, 70]);
    assert.deepEqual(await ht.attrs(), { scale_factor: 0.5, add_offset: -10, _FillValue: 65535 });
    const region = await ht.readRegion([10, 40], [20, 65]);
    assert.equal(region.length, 30 * 45);
    for (const [r, c] of [[10, 20], [25, 47], [39, 64]]) {
        assert.equal(region[(r - 10) * 45 + (c - 20)], c * 100 + r);
    }
    assert.equal(ht.lastChunkCount, 12);                      // rows 0-47, columns 16-79 of 16 x 16 chunks

    const extra = await h5.get('extra_9');                    // 14 links in the root group: dense
    assert.deepEqual(Array.from(await extra.readAll()), [9, 9, 9, 9]);
    const proj = await h5.get('goes_imager_projection');
    assert.equal((await proj.attrs()).longitude_of_projection_origin, -75);
    await assert.rejects(h5.get('nope'), /no "nope"/);
});

test('decodes GFS-style GRIB2 (complex packing with spatial differencing), cropped, with a bitmap', async () => {
    const bytes = await fixture('skyweather.grib2');
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    const first = Number(view.getBigUint64(8));
    const messages = [bytes.subarray(0, first), bytes.subarray(first)];
    const expected = (j, i) => ((j * 12 + i) % 101) + 0.5;

    const whole = decodeGrib2(messages[0]);
    assert.equal(whole.template, 3);
    assert.deepEqual([whole.grid.ni, whole.grid.nj], [12, 9]);
    assert.deepEqual([whole.category, whole.parameter], [6, 1]);
    for (let j = 0; j < 9; j++) for (let i = 0; i < 12; i++) {
        assert.ok(Math.abs(whole.values[j * 12 + i] - expected(j, i)) < 0.06, `${j},${i}`);
    }

    const crop = () => ({ row0: 2, row1: 5, col0: 3, col1: 7 });
    const holes = decodeGrib2(messages[1], { crop });
    assert.equal(holes.values.length, 4 * 5);
    for (let j = 2; j <= 5; j++) for (let i = 3; i <= 7; i++) {
        const v = holes.values[(j - 2) * 5 + (i - 3)];
        if ((j + i) % 5 === 0) assert.ok(Number.isNaN(v), `${j},${i} should be missing`);
        else assert.ok(Math.abs(v - expected(j, i)) < 0.06, `${j},${i}: ${v}`);
    }
});

test('GOES geometry: straight below the satellite, past the limb, and the nearer satellite', () => {
    const below = toScanAngles(0, -75, 0, -75);
    assert.ok(Math.abs(below.x) < 1e-12 && Math.abs(below.y) < 1e-12 && below.zenith < 1e-6);
    assert.equal(toScanAngles(0, 105, 0, -75).visible, false);
    const north = toScanAngles(40, -75, 0, -75);
    assert.ok(north.y > 0 && north.zenith > 40 && north.zenith < 50);
    assert.match(chooseSatellite(41.88, -87.63).name, /GOES-19/);
    assert.match(chooseSatellite(47.61, -122.33).name, /GOES-18/);
    assert.equal(chooseSatellite(51.5, 0), null);             // London: neither sees it well
    assert.equal(new Date(scanStart('ABI-L2-ACHAF/2026/351/18/OR_ABI-L2-ACHAF-M6_G18_s20263511820223_e20263511829531_c1.nc')).toISOString(),
        '2026-12-17T18:20:22.300Z');
});

test('GFS index lines become byte ranges, and pressure becomes height', () => {
    const entries = parseIdx('1:0:d=2026121712:PRMSL:mean sea level:7 hour fcst:\n2:1000:d=2026121712:TCDC:100 mb:7 hour fcst:\n3:2500:d=2026121712:LCDC:low cloud layer:7 hour fcst:\n');
    assert.deepEqual(entries.map((e) => [e.offset, e.end]), [[0, 1000], [1000, 2500], [2500, null]]);
    assert.equal(entries[1].variable, 'TCDC');
    assert.equal(entries[1].level, '100 mb');
    assert.ok(Math.abs(pressureHeight(101325)) < 1);
    assert.ok(Math.abs(pressureHeight(50000) - 5574) < 30);
});

test('packs a frame: JSON header, fine RGBA, coarse float layers', () => {
    const window = observerWindow(47.61, -122.33, 100, 0.04);
    const fine = { rows: 2, cols: 3, rgba: new Uint8Array(24).fill(7) };
    const coarse = { rows: 1, cols: 2, layers: { low: new Float32Array([0.25, 1]) } };
    const packed = packFrame({ report: { observer: { lat: 47.61 }, window }, fine, coarse });
    const view = new DataView(packed.buffer, packed.byteOffset);
    const headerLength = view.getUint32(0, true);
    const header = JSON.parse(new TextDecoder().decode(packed.subarray(4, 4 + headerLength)).trim());
    assert.equal(header.fine.cols, 3);
    assert.ok(packed.length >= 4 + headerLength + 24 + 8);
});

test('the sky weather test route is off unless switched on, and checks its parameters', async () => {
    const call = async (path, env) => worker.fetch(new Request(`https://clouds.test${path}`), env, { waitUntil() {} });
    assert.equal((await call('/sky-weather-test?lat=10&lon=10', {})).status, 404);
    for (const query of ['lat=95&lon=0', 'lon=0', 'lat=10&lon=x', 'lat=10&lon=10&time=2999-01-01T00:00Z']) {
        assert.equal((await call(`/sky-weather-test?${query}`, { SKY_WEATHER_TEST: '1' })).status, 400, query);
    }
});

test('range fetches retry dropped connections and 52x errors, and give up on 404', async () => {
    const { fetchBytes, FetchStats: Stats } = await import('../src/skyweather/rangeFile.js');
    const body = new Uint8Array(100).map((_, i) => i);
    const replies = [() => { throw new TypeError('Network connection lost.'); },
        () => new Response('', { status: 520 }),
        () => new Response(body.slice(10, 15), { status: 206 }),          // short body
        () => new Response(body.slice(10, 20), { status: 206 })];
    let calls = 0;
    const stats = new Stats();
    const bytes = await fetchBytes(async () => replies[calls++](), 'https://s3.test/f', stats, [10, 20], { delays: [0, 0, 0] });
    assert.deepEqual(Array.from(bytes), [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
    assert.equal(calls, 4);
    assert.equal(stats.retries, 3);
    assert.equal(stats.requests, 1);

    let tries = 0;
    await assert.rejects(fetchBytes(async () => { tries++; return new Response('', { status: 404 }); }, 'https://s3.test/f', null, [0, 5], { delays: [0] }), /404/);
    assert.equal(tries, 1);
    await assert.rejects(fetchBytes(async () => new Response('', { status: 503 }), 'https://s3.test/f', null, [0, 5], { delays: [0, 0] }), /503 .* after 3 tries/);
    // The last range of a file can stop short at its end
    const tail = await fetchBytes(async () => new Response(body.slice(95), { status: 206, headers: { 'Content-Range': 'bytes 95-99/100' } }), 'https://s3.test/f', null, [95, 110], { delays: [] });
    assert.equal(tail.length, 5);
});

test('range fetches can run to the end of the file, and a stalled request is retried', async () => {
    const { fetchBytes } = await import('../src/skyweather/rangeFile.js');
    const body = new Uint8Array(100).map((_, i) => i);
    const headersSeen = [];
    const tail = await fetchBytes(async (url, { headers }) => {
        headersSeen.push(headers.Range);
        return new Response(body.slice(90), { status: 206, headers: { 'Content-Range': 'bytes 90-99/100' } });
    }, 'https://s3.test/f', null, [90, null], { delays: [] });
    assert.deepEqual(headersSeen, ['bytes=90-']);
    assert.equal(tail.length, 10);
    // A server that ignores Range sends everything: the tail is cut out of it
    const whole = await fetchBytes(async () => new Response(body), 'https://s3.test/f', null, [90, null], { delays: [] });
    assert.deepEqual(Array.from(whole), Array.from(body.slice(90)));

    let calls = 0;
    const stalls = (url, { signal }) => (calls++ === 0
        ? new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
        : Promise.resolve(new Response(body.slice(0, 5), { status: 206 })));
    const bytes = await fetchBytes(stalls, 'https://s3.test/f', null, [0, 5], { delays: [0], stallMs: 20 });
    assert.equal(bytes.length, 5);
    assert.equal(calls, 2);
});

test('range fetches with one fetchFn keep at most 6 connections open', async () => {
    const { fetchBytes } = await import('../src/skyweather/rangeFile.js');
    let open = 0;
    let most = 0;
    const fetchFn = async () => {
        most = Math.max(most, ++open);
        await new Promise((resolve) => setTimeout(resolve, 5));
        open--;
        return new Response(new Uint8Array(4), { status: 206 });
    };
    await Promise.all(Array.from({ length: 20 }, () => fetchBytes(fetchFn, 'https://s3.test/f', null, [0, 4], { delays: [] })));
    assert.equal(most, 6);
});

test('a failed block read is not cached, and is fetched again on the next read', async () => {
    const bytes = new Uint8Array(3 * 65536).map((_, i) => i & 0xff);
    const { fetchFn } = rangeServer(bytes);
    let fail = true;
    const flaky = async (url, init) => (fail ? new Response('', { status: 404 }) : fetchFn(url, init));
    const file = new RangeFile('https://s3.test/f', { fetchFn: flaky, size: bytes.length });
    await assert.rejects(file.read(1000, 2 * 65536), /404/);
    fail = false;
    const again = await file.read(1000, 2 * 65536);
    assert.equal(again[0], 1000 & 0xff);
    assert.equal(file.stats.requests, 1);
});
