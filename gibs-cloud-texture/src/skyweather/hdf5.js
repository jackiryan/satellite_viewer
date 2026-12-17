/* A small read-only HDF5 reader that works over byte ranges (rangeFile.js), for NetCDF-4 files
 * such as the GOES-R ABI Level 2 products. It reads only the metadata it needs and only the
 * compressed chunks that overlap a requested region, so a few hundred kilobytes of a 40 MB file
 * are enough for the area around one observer.
 *
 * What it handles is what netCDF-4 (HDF5 1.8 to 1.14, "libver earliest" or later) writes:
 *   - superblock versions 2 and 3
 *   - object headers versions 1 and 2, with continuation blocks
 *   - groups with compact links or dense links (fractal heap + version 2 B-tree, depth <= 1)
 *   - attributes, compact or dense, of fixed-point, floating-point and fixed-length string types
 *   - contiguous, compact and chunked datasets; chunked ones indexed by a version 1 B-tree
 *     (layout message version 3), with the shuffle and deflate filters
 * Anything else (superblock 0/1 symbol-table groups, layout version 4 chunk indexes, other
 * filters, huge heap objects) throws an Hdf5Error naming what it met, rather than misreading.
 *
 * Format reference: HDF5 File Format Specification Version 3.0.
 */

export class Hdf5Error extends Error {}

const SIGNATURE = [0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a];
const UNDEFINED = -1;

const MSG = {
    DATASPACE: 0x01, LINK_INFO: 0x02, DATATYPE: 0x03, LAYOUT: 0x08, FILTERS: 0x0b,
    ATTRIBUTE: 0x0c, CONTINUATION: 0x10, SYMBOL_TABLE: 0x11, LINK: 0x06, ATTRIBUTE_INFO: 0x15
};
const FILTER_DEFLATE = 1;
const FILTER_SHUFFLE = 2;

/* ------------------------------------------------------------------------- byte cursor */

class Cursor {
    constructor(bytes, pos = 0, sizes = { O: 8, L: 8 }) {
        this.b = bytes;
        this.pos = pos;
        this.O = sizes.O;
        this.L = sizes.L;
    }
    u8() { return this.b[this.pos++]; }
    u16() { const v = this.b[this.pos] | (this.b[this.pos + 1] << 8); this.pos += 2; return v; }
    u32() { const v = uint(this.b, this.pos, 4); this.pos += 4; return v; }
    uN(n) { const v = uint(this.b, this.pos, n); this.pos += n; return v; }
    address() {
        const all = this.b.subarray(this.pos, this.pos + this.O).every((x) => x === 0xff);
        const v = this.uN(this.O);
        return all ? UNDEFINED : v;
    }
    length() { return this.uN(this.L); }
    skip(n) { this.pos += n; return this; }
    bytes(n) { const v = this.b.subarray(this.pos, this.pos + n); this.pos += n; return v; }
    signature(expected) {
        const s = String.fromCharCode(...this.bytes(4));
        if (s !== expected) throw new Hdf5Error(`expected ${expected} signature, found ${JSON.stringify(s)}`);
    }
}

// Little-endian unsigned integer of n bytes (n <= 8; exact below 2^53)
function uint(b, pos, n) {
    let v = 0;
    for (let i = n - 1; i >= 0; i--) v = v * 256 + b[pos + i];
    return v;
}

function cString(bytes) {
    const end = bytes.indexOf(0);
    return new TextDecoder().decode(end < 0 ? bytes : bytes.subarray(0, end));
}

const pad8 = (n) => Math.ceil(n / 8) * 8;

// Bytes needed to encode values up to n (H5VM_limit_enc_size)
const limitEncSize = (n) => Math.floor(Math.floor(Math.log2(n)) / 8) + 1;

/* --------------------------------------------------------------------------- the file */

/**
 * Open an HDF5 file from a RangeFile. Returns an Hdf5File whose root group can be walked with
 * get('path/to/dataset').
 */
export async function openHdf5(file) {
    const head = await file.read(0, 48);
    for (let i = 0; i < 8; i++) {
        if (head[i] !== SIGNATURE[i]) throw new Hdf5Error('not an HDF5 file (no signature at offset 0)');
    }
    const version = head[8];
    if (version !== 2 && version !== 3) {
        throw new Hdf5Error(`HDF5 superblock version ${version} is not supported (only 2 and 3)`);
    }
    const O = head[9];
    const L = head[10];
    const c = new Cursor(head, 12, { O, L });
    const base = c.address();
    c.address();                // superblock extension
    c.address();                // end of file
    const root = c.address();
    return new Hdf5File(file, { O, L, base }, root);
}

class Hdf5File {
    constructor(file, sizes, rootAddress) {
        this.file = file;
        this.sizes = sizes;
        this.rootAddress = rootAddress;
        this.headers = new Map();      // object header address -> Promise<messages>
    }

    async read(address, length) {
        return this.file.read(this.sizes.base + address, length);
    }

    cursor(bytes, pos = 0) {
        return new Cursor(bytes, pos, this.sizes);
    }

    /** Object at a path from the root group: a Group or a Dataset. */
    async get(path) {
        let node = new Group(this, this.rootAddress, '/');
        for (const part of path.split('/').filter(Boolean)) {
            if (!(node instanceof Group)) throw new Hdf5Error(`${node.name} is not a group`);
            const links = await node.links();
            if (!links.has(part)) throw new Hdf5Error(`no "${part}" in ${node.name}`);
            node = await this.objectAt(links.get(part), part);
        }
        return node;
    }

    async objectAt(address, name) {
        const messages = await this.messages(address);
        const isDataset = messages.some((m) => m.type === MSG.LAYOUT);
        return isDataset ? new Dataset(this, address, name, messages) : new Group(this, address, name, messages);
    }

    /** Messages of the object header at `address`, following continuation blocks. */
    messages(address) {
        if (!this.headers.has(address)) this.headers.set(address, this.parseHeader(address));
        return this.headers.get(address);
    }

    async parseHeader(address) {
        const first = await this.read(address, 16);
        const messages = [];
        const pending = [];
        if (String.fromCharCode(...first.subarray(0, 4)) === 'OHDR') {
            const flags = first[5];
            let prefix = 6 + (flags & 0x20 ? 16 : 0) + (flags & 0x10 ? 4 : 0);
            const sizeBytes = 1 << (flags & 3);
            const prefixBytes = await this.read(address, prefix + sizeBytes);
            const chunkSize = uint(prefixBytes, prefix, sizeBytes);
            prefix += sizeBytes;
            const chunk = await this.read(address + prefix, chunkSize);
            this.parseMessagesV2(chunk, 0, chunkSize, flags, messages, pending);
            while (pending.length) {
                const [at, length] = pending.shift();
                const block = await this.read(at, length);
                const c = this.cursor(block);
                c.signature('OCHK');
                this.parseMessagesV2(block, 4, length - 4, flags, messages, pending);
            }
        } else if (first[0] === 1) {
            const headerSize = uint(first, 8, 4);
            const chunk = await this.read(address + 16, headerSize);
            this.parseMessagesV1(chunk, 0, headerSize, messages, pending);
            while (pending.length) {
                const [at, length] = pending.shift();
                this.parseMessagesV1(await this.read(at, length), 0, length, messages, pending);
            }
        } else {
            throw new Hdf5Error(`unknown object header at ${address}`);
        }
        return messages;
    }

    parseMessagesV2(bytes, start, end, flags, messages, pending) {
        const c = this.cursor(bytes, start);
        const headerSize = 4 + (flags & 0x04 ? 2 : 0);
        // The chunk ends with a 4-byte checksum, which `end` already excludes for chunk 0 only
        // through the gap rule: stop when what is left can't hold a message header.
        while (c.pos + headerSize <= end) {
            const type = c.u8();
            const size = c.u16();
            const mflags = c.u8();
            if (flags & 0x04) c.u16();
            if (c.pos + size > end) break;
            const data = c.bytes(size);
            this.addMessage(type, mflags, data, messages, pending);
        }
    }

    parseMessagesV1(bytes, start, end, messages, pending) {
        const c = this.cursor(bytes, start);
        while (c.pos + 8 <= end) {
            const type = c.u16();
            const size = c.u16();
            const mflags = c.u8();
            c.skip(3);
            const data = c.bytes(size);
            this.addMessage(type, mflags, data, messages, pending);
        }
    }

    addMessage(type, mflags, data, messages, pending) {
        if (type === MSG.CONTINUATION) {
            const c = this.cursor(data);
            pending.push([c.address(), c.length()]);
            return;
        }
        if (mflags & 0x02 && (type === MSG.DATATYPE || type === MSG.FILTERS || type === MSG.DATASPACE)) {
            throw new Hdf5Error(`shared message (type ${type}) is not supported`);
        }
        messages.push({ type, flags: mflags, data });
    }
}

/* ------------------------------------------------------------------- groups and links */

class HdfObject {
    constructor(h5, address, name, messages) {
        this.h5 = h5;
        this.address = address;
        this.name = name;
        this._messages = messages;
        this._attrs = null;
    }

    async messages() {
        this._messages ??= await this.h5.messages(this.address);
        return this._messages;
    }

    /** All attributes, as a plain object of name -> number, array or string. */
    async attrs() {
        if (this._attrs) return this._attrs;
        const out = {};
        for (const m of await this.messages()) {
            if (m.type === MSG.ATTRIBUTE) {
                const a = parseAttribute(this.h5, m.data);
                if (a) out[a.name] = a.value;
            } else if (m.type === MSG.ATTRIBUTE_INFO) {
                const c = this.h5.cursor(m.data);
                c.u8();
                const flags = c.u8();
                if (flags & 1) c.u16();
                const heapAddress = c.address();
                const nameIndex = c.address();
                if (heapAddress === UNDEFINED) continue;
                const heap = await FractalHeap.open(this.h5, heapAddress);
                const records = await readBtree2(this.h5, nameIndex);
                const objects = await Promise.all(records.map((r) => heap.object(r.subarray(0, 8))));
                for (const bytes of objects) {
                    const a = parseAttribute(this.h5, bytes);
                    if (a) out[a.name] = a.value;
                }
            }
        }
        this._attrs = out;
        return out;
    }
}

class Group extends HdfObject {
    /** Map of link name -> object header address (hard links only). */
    async links() {
        if (this._links) return this._links;
        const links = new Map();
        for (const m of await this.messages()) {
            if (m.type === MSG.LINK) {
                const link = parseLink(this.h5, m.data);
                if (link.address !== undefined) links.set(link.name, link.address);
            } else if (m.type === MSG.LINK_INFO) {
                const c = this.h5.cursor(m.data);
                c.u8();
                const flags = c.u8();
                if (flags & 1) c.skip(8);
                const heapAddress = c.address();
                const nameIndex = c.address();
                if (heapAddress === UNDEFINED) continue;
                const heap = await FractalHeap.open(this.h5, heapAddress);
                const records = await readBtree2(this.h5, nameIndex);
                const objects = await Promise.all(records.map((r) => heap.object(r.subarray(4))));
                for (const bytes of objects) {
                    const link = parseLink(this.h5, bytes);
                    if (link.address !== undefined) links.set(link.name, link.address);
                }
            } else if (m.type === MSG.SYMBOL_TABLE) {
                throw new Hdf5Error('old-style (symbol table) groups are not supported');
            }
        }
        this._links = links;
        return links;
    }
}

function parseLink(h5, data) {
    const c = h5.cursor(data);
    const version = c.u8();
    if (version !== 1) throw new Hdf5Error(`link message version ${version}`);
    const flags = c.u8();
    const linkType = flags & 0x08 ? c.u8() : 0;
    if (flags & 0x04) c.skip(8);
    if (flags & 0x10) c.u8();
    const nameLength = c.uN(1 << (flags & 3));
    const name = new TextDecoder().decode(c.bytes(nameLength));
    if (linkType === 0) return { name, address: c.address() };
    return { name };
}

/* -------------------------------------------------------------- datatypes and spaces */

function parseDatatype(c) {
    const b0 = c.u8();
    const cls = b0 & 0x0f;
    const bits0 = c.u8();
    c.skip(2);
    const size = c.u32();
    const type = { cls, size, bigEndian: false, signed: false };
    if (cls === 0) {                                 // fixed point
        type.bigEndian = (bits0 & 1) === 1;
        type.signed = (bits0 & 0x08) !== 0;
        c.skip(4);
    } else if (cls === 1) {                          // floating point
        type.bigEndian = (bits0 & 1) === 1;
        c.skip(12);
    } else if (cls === 3) {                          // fixed-length string
    } else if (cls === 9) {                          // variable length: values are skipped
    }
    return type;
}

function parseDataspace(c) {
    const version = c.u8();
    const rank = c.u8();
    const flags = c.u8();
    if (version === 1) c.skip(5);
    else if (version === 2) c.u8();
    else throw new Hdf5Error(`dataspace version ${version}`);
    const dims = [];
    for (let i = 0; i < rank; i++) dims.push(c.length());
    if (flags & 1) for (let i = 0; i < rank; i++) c.length();
    return dims;
}

/** Decode `count` values of a numeric type from little- or big-endian bytes into a typed array. */
export function decodeValues(bytes, type, count) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const le = !type.bigEndian;
    let out;
    if (type.cls === 1) {
        out = type.size === 4 ? new Float32Array(count) : new Float64Array(count);
        for (let i = 0; i < count; i++) {
            out[i] = type.size === 4 ? view.getFloat32(i * 4, le) : view.getFloat64(i * 8, le);
        }
        return out;
    }
    if (type.cls !== 0) throw new Hdf5Error(`datatype class ${type.cls} is not numeric`);
    const s = type.signed;
    switch (type.size) {
        case 1:
            return s ? new Int8Array(bytes.slice(0, count).buffer) : bytes.slice(0, count);
        case 2:
            out = s ? new Int16Array(count) : new Uint16Array(count);
            for (let i = 0; i < count; i++) out[i] = s ? view.getInt16(i * 2, le) : view.getUint16(i * 2, le);
            return out;
        case 4:
            out = s ? new Int32Array(count) : new Uint32Array(count);
            for (let i = 0; i < count; i++) out[i] = s ? view.getInt32(i * 4, le) : view.getUint32(i * 4, le);
            return out;
        case 8:
            out = new Float64Array(count);
            for (let i = 0; i < count; i++) out[i] = Number(s ? view.getBigInt64(i * 8, le) : view.getBigUint64(i * 8, le));
            return out;
        default:
            throw new Hdf5Error(`integer size ${type.size}`);
    }
}

function parseAttribute(h5, data) {
    const c = h5.cursor(data);
    const version = c.u8();
    c.u8();
    const nameSize = c.u16();
    const typeSize = c.u16();
    const spaceSize = c.u16();
    if (version === 3) c.u8();
    const padded = version === 1 ? pad8 : (n) => n;
    const name = cString(c.bytes(padded(nameSize)));
    const typeStart = c.pos;
    const type = parseDatatype(c);
    c.pos = typeStart + padded(typeSize);
    const spaceStart = c.pos;
    const dims = parseDataspace(c);
    c.pos = spaceStart + padded(spaceSize);
    const count = dims.reduce((a, b) => a * b, 1);
    if (type.cls === 3) return { name, value: cString(c.bytes(type.size * count)) };
    if (type.cls !== 0 && type.cls !== 1) return null;
    const values = decodeValues(c.bytes(type.size * count), type, count);
    return { name, value: dims.length === 0 || count === 1 ? values[0] : Array.from(values) };
}

/* ----------------------------------------------------------------------- fractal heap */

class FractalHeap {
    static async open(h5, address) {
        const { O, L } = h5.sizes;
        const size = 4 + 1 + 2 + 2 + 1 + 4 + L + O + L + O + 8 * L + 2 + L + L + 2 + 2 + O + 2 + 64;
        const bytes = await h5.read(address, size);
        const c = h5.cursor(bytes);
        c.signature('FRHP');
        c.u8();
        const heap = new FractalHeap();
        heap.h5 = h5;
        heap.idLength = c.u16();
        const filterLength = c.u16();
        if (filterLength) throw new Hdf5Error('filtered fractal heaps are not supported');
        heap.flags = c.u8();
        heap.maxManagedSize = c.u32();
        c.length(); c.address(); c.length(); c.address();
        c.skip(8 * L);
        heap.width = c.u16();
        heap.startBlockSize = c.length();
        heap.maxDirectSize = c.length();
        heap.maxHeapBits = c.u16();
        c.u16();                                     // starting rows of the root indirect block
        heap.root = c.address();
        heap.rootRows = c.u16();
        heap.offsetBytes = Math.floor((heap.maxHeapBits + 7) / 8);
        heap.lengthBytes = Math.min(Math.floor((Math.log2(heap.maxDirectSize) + 7) / 8),
            limitEncSize(heap.maxManagedSize));
        heap.maxDirectRows = Math.log2(heap.maxDirectSize) - Math.log2(heap.startBlockSize) + 2;
        heap.indirect = null;
        return heap;
    }

    blockSize(row) {
        return this.startBlockSize * 2 ** Math.max(0, row - 1);
    }

    /** Bytes of the object with this heap ID. */
    async object(id) {
        const kind = (id[0] >> 4) & 3;
        if (kind === 2) return id.subarray(1, 1 + (id[0] & 0x0f) + 1);          // tiny
        if (kind !== 0) throw new Hdf5Error('huge fractal heap objects are not supported');
        const offset = uint(id, 1, this.offsetBytes);
        const length = uint(id, 1 + this.offsetBytes, this.lengthBytes);
        if (this.rootRows === 0) return this.h5.read(this.root + offset, length);
        // Root indirect block: find the row and column of the direct block holding `offset`
        let start = 0;
        for (let row = 0; row < this.rootRows; row++) {
            const size = this.blockSize(row);
            if (offset < start + this.width * size) {
                if (row >= this.maxDirectRows) throw new Hdf5Error('nested fractal heap indirect blocks are not supported');
                const column = Math.floor((offset - start) / size);
                const entries = await this.rootEntries();
                const block = entries[row * this.width + column];
                return this.h5.read(block + (offset - start - column * size), length);
            }
            start += this.width * size;
        }
        throw new Hdf5Error(`heap offset ${offset} is outside the heap`);
    }

    rootEntries() {
        this.indirect ??= (async () => {
            const { O } = this.h5.sizes;
            const count = Math.min(this.rootRows, this.maxDirectRows) * this.width;
            const bytes = await this.h5.read(this.root, 5 + O + this.offsetBytes + count * O);
            const c = this.h5.cursor(bytes);
            c.signature('FHIB');
            c.u8();
            c.address();
            c.skip(this.offsetBytes);
            return Array.from({ length: count }, () => c.address());
        })();
        return this.indirect;
    }
}

/* ------------------------------------------------------------------ version 2 B-trees */

/** All records of a version 2 B-tree (depth 0 or 1), as raw record bytes. */
async function readBtree2(h5, address) {
    const { O, L } = h5.sizes;
    const head = await h5.read(address, 4 + 1 + 1 + 4 + 2 + 2 + 1 + 1 + O + 2 + L + 4);
    const c = h5.cursor(head);
    c.signature('BTHD');
    c.u8();
    c.u8();
    const nodeSize = c.u32();
    const recordSize = c.u16();
    const depth = c.u16();
    c.skip(2);
    const root = c.address();
    const rootCount = c.u16();
    if (root === UNDEFINED || rootCount === 0) return [];
    if (depth > 1) throw new Hdf5Error(`version 2 B-tree of depth ${depth} is not supported`);
    if (depth === 0) return leafRecords(h5, root, rootCount, recordSize);
    const maxLeafRecords = Math.floor((nodeSize - 10) / recordSize);
    const countBytes = limitEncSize(maxLeafRecords);
    const node = await h5.read(root, 6 + rootCount * recordSize + (rootCount + 1) * (O + countBytes));
    const n = h5.cursor(node);
    n.signature('BTIN');
    n.skip(2);
    const records = [];
    for (let i = 0; i < rootCount; i++) records.push(n.bytes(recordSize));
    const children = [];
    for (let i = 0; i <= rootCount; i++) children.push([n.address(), n.uN(countBytes)]);
    const leaves = await Promise.all(children.map(([at, count]) => leafRecords(h5, at, count, recordSize)));
    return records.concat(...leaves);
}

async function leafRecords(h5, address, count, recordSize) {
    const bytes = await h5.read(address, 6 + count * recordSize);
    const c = h5.cursor(bytes);
    c.signature('BTLF');
    c.skip(2);
    return Array.from({ length: count }, () => c.bytes(recordSize));
}

/* --------------------------------------------------------------------------- datasets */

class Dataset extends HdfObject {
    constructor(h5, address, name, messages) {
        super(h5, address, name, messages);
        for (const m of messages) {
            const c = h5.cursor(m.data);
            if (m.type === MSG.DATASPACE) this.shape = parseDataspace(c);
            else if (m.type === MSG.DATATYPE) this.type = parseDatatype(c);
            else if (m.type === MSG.FILTERS) this.filters = parseFilters(c);
            else if (m.type === MSG.LAYOUT) this.layout = parseLayout(c);
        }
        this.filters ??= [];
    }

    get chunks() {
        return this.layout.kind === 'chunked' ? this.layout.chunk : null;
    }

    /**
     * Read the 2D region rows [r0, r1) x columns [c0, c1) as a typed array of the dataset's type,
     * row-major. Only the chunks overlapping the region are fetched. `fill` is used where no chunk
     * was ever written.
     */
    async readRegion([r0, r1], [c0, c1], fill = 0) {
        if (this.shape.length !== 2) throw new Hdf5Error(`${this.name} is not 2D`);
        const rows = r1 - r0;
        const cols = c1 - c0;
        const out = decodeValues(new Uint8Array(rows * cols * this.type.size), this.type, rows * cols);
        out.fill(fill);
        if (this.layout.kind !== 'chunked') {
            const all = await this.readAll();
            for (let r = 0; r < rows; r++) {
                out.set(all.subarray((r0 + r) * this.shape[1] + c0, (r0 + r) * this.shape[1] + c1), r * cols);
            }
            return out;
        }
        const [ch, cw] = this.layout.chunk;
        const wanted = await this.chunkEntries([r0, r1], [c0, c1]);
        const raw = await this.h5.file.readRanges(wanted.map((e) => [this.h5.sizes.base + e.address, e.size]));
        const expected = ch * cw * this.type.size;
        const decoded = await Promise.all(raw.map((bytes, i) => this.unfilter(bytes, wanted[i].filterMask, expected)));
        this.lastChunkCount = wanted.length;
        this.lastCompressedBytes = raw.reduce((a, b) => a + b.length, 0);
        for (let i = 0; i < wanted.length; i++) {
            const [cr, cc] = wanted[i].offsets;
            const values = decodeValues(decoded[i], this.type, ch * cw);
            const rStart = Math.max(r0, cr);
            const rEnd = Math.min(r1, cr + ch, this.shape[0]);
            const cStart = Math.max(c0, cc);
            const cEnd = Math.min(c1, cc + cw, this.shape[1]);
            for (let r = rStart; r < rEnd; r++) {
                const src = (r - cr) * cw + (cStart - cc);
                out.set(values.subarray(src, src + cEnd - cStart), (r - r0) * cols + (cStart - c0));
            }
        }
        return out;
    }

    async readAll() {
        const count = this.shape.reduce((a, b) => a * b, 1);
        if (this.layout.kind === 'compact') return decodeValues(this.layout.data, this.type, count);
        if (this.layout.kind === 'contiguous') {
            if (this.layout.address === UNDEFINED) return decodeValues(new Uint8Array(count * this.type.size), this.type, count);
            const bytes = await this.h5.read(this.layout.address, count * this.type.size);
            return decodeValues(bytes, this.type, count);
        }
        if (this.shape.length === 2) return this.readRegion([0, this.shape[0]], [0, this.shape[1]]);
        throw new Hdf5Error(`reading all of a ${this.shape.length}D chunked dataset is not supported`);
    }

    /** Leaf entries of the chunk B-tree whose chunks overlap the region. */
    async chunkEntries([r0, r1], [c0, c1]) {
        const rank = this.shape.length;
        const [ch, cw] = this.layout.chunk;
        const keySize = 8 + 8 * (rank + 1);
        const { O } = this.h5.sizes;
        const overlaps = (row, col) => row < r1 && row + ch > r0 && col < c1 && col + cw > c0;
        const found = [];
        const visit = async (address) => {
            const head = await this.h5.read(address, 8 + 2 * O);
            const c = this.h5.cursor(head);
            c.signature('TREE');
            const nodeType = c.u8();
            if (nodeType !== 1) throw new Hdf5Error(`chunk B-tree node of type ${nodeType}`);
            const level = c.u8();
            const entries = c.u16();
            const body = await this.h5.read(address + 8 + 2 * O, entries * (keySize + O) + keySize);
            const b = this.h5.cursor(body);
            const keys = [];
            const children = [];
            for (let i = 0; i <= entries; i++) {
                const size = b.u32();
                const filterMask = b.u32();
                const offsets = [];
                for (let d = 0; d <= rank; d++) offsets.push(b.uN(8));
                keys.push({ size, filterMask, offsets });
                if (i < entries) children.push(b.address());
            }
            const next = [];
            for (let i = 0; i < entries; i++) {
                if (level === 0) {
                    const [row, col] = keys[i].offsets;
                    if (overlaps(row, col)) {
                        found.push({ ...keys[i], address: children[i] });
                    }
                } else {
                    // Child i holds chunks from key i up to (not including) key i+1, in row-major
                    // order, so its rows run from key i's row to key i+1's row
                    const lowRow = keys[i].offsets[0];
                    const highRow = keys[i + 1].offsets[0];
                    if (lowRow < r1 && highRow + ch > r0) next.push(children[i]);
                }
            }
            await Promise.all(next.map(visit));
        };
        await visit(this.layout.address);
        return found;
    }

    async unfilter(bytes, mask, expected) {
        let data = bytes;
        for (let i = this.filters.length - 1; i >= 0; i--) {
            if (mask & (1 << i)) continue;
            const id = this.filters[i];
            if (id === FILTER_DEFLATE) data = await inflate(data);
            else if (id === FILTER_SHUFFLE) data = unshuffle(data, this.type.size);
            else throw new Hdf5Error(`HDF5 filter ${id} is not supported`);
        }
        if (data.length < expected) throw new Hdf5Error(`chunk decoded to ${data.length} bytes, expected ${expected}`);
        return data;
    }
}

function parseLayout(c) {
    const version = c.u8();
    if (version !== 3) {
        throw new Hdf5Error(`data layout message version ${version} is not supported (only 3)`);
    }
    const cls = c.u8();
    if (cls === 0) {
        const size = c.u16();
        return { kind: 'compact', data: c.bytes(size) };
    }
    if (cls === 1) return { kind: 'contiguous', address: c.address(), size: c.length() };
    if (cls === 2) {
        const dimensionality = c.u8();
        const address = c.address();
        const dims = [];
        for (let i = 0; i < dimensionality; i++) dims.push(c.u32());
        return { kind: 'chunked', address, chunk: dims.slice(0, -1) };
    }
    throw new Hdf5Error(`layout class ${cls}`);
}

function parseFilters(c) {
    const version = c.u8();
    const count = c.u8();
    if (version === 1) c.skip(6);
    const ids = [];
    for (let i = 0; i < count; i++) {
        const id = c.u16();
        const nameLength = version === 1 || id >= 256 ? c.u16() : 0;
        c.u16();                                                 // flags
        const values = c.u16();
        c.skip(version === 1 ? pad8(nameLength) : nameLength);
        c.skip(values * 4);
        if (version === 1 && values % 2) c.skip(4);
        ids.push(id);
    }
    return ids;
}

/* ------------------------------------------------------------------------- filters */

async function inflate(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

export function unshuffle(bytes, size) {
    if (size === 1) return bytes;
    const count = Math.floor(bytes.length / size);
    const out = new Uint8Array(bytes.length);
    for (let b = 0; b < size; b++) {
        const src = b * count;
        for (let i = 0; i < count; i++) out[i * size + b] = bytes[src + i];
    }
    out.set(bytes.subarray(count * size), count * size);
    return out;
}
