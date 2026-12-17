/* A small GRIB2 decoder for one message at a time, enough for NOAA GFS 0.25° files:
 *   grid template 3.0 (regular latitude/longitude)
 *   data representation templates 5.0 (simple packing), 5.2 (complex packing) and 5.3 (complex
 *   packing with spatial differencing, what GFS uses for most fields)
 *   bitmaps (section 6, indicator 0)
 * JPEG 2000 (5.40), PNG (5.41) and other templates throw a Grib2Error naming the template.
 *
 * Reference: WMO Manual on Codes, FM 92 GRIB edition 2, and the NCEP GRIB2 tables.
 */

export class Grib2Error extends Error {}

const u16 = (b, p) => (b[p] << 8) | b[p + 1];
const u32 = (b, p) => ((b[p] << 24) >>> 0) + (b[p + 1] << 16) + (b[p + 2] << 8) + b[p + 3];
// Sign-and-magnitude integers, as GRIB2 writes signed values
const s16 = (b, p) => (b[p] & 0x80 ? -1 : 1) * (((b[p] & 0x7f) << 8) | b[p + 1]);
const s32 = (b, p) => (b[p] & 0x80 ? -1 : 1) * (((b[p] & 0x7f) * 2 ** 24) + (b[p + 1] << 16) + (b[p + 2] << 8) + b[p + 3]);
function sN(b, p, n) {
    let v = b[p] & 0x7f;
    for (let i = 1; i < n; i++) v = v * 256 + b[p + i];
    return b[p] & 0x80 ? -v : v;
}
function f32(b, p) {
    return new DataView(b.buffer, b.byteOffset + p, 4).getFloat32(0, false);
}

/** MSB-first bit reader. */
class Bits {
    constructor(bytes, byteOffset = 0) {
        this.b = bytes;
        this.pos = byteOffset * 8;
    }
    read(n) {
        if (n === 0) return 0;
        const pos = this.pos;
        const b = this.b;
        this.pos = pos + n;
        if (n <= 25) {
            // Fast path: the n bits lie within the 4 bytes starting at pos's byte
            const at = pos >> 3;
            const word = ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
            return (word << (pos & 7) >>> 0) >>> (32 - n);
        }
        let v = 0;
        let p = pos;
        let left = n;
        while (left > 0) {
            const used = p & 7;
            const take = Math.min(8 - used, left);
            v = v * (1 << take) + ((b[p >> 3] >> (8 - used - take)) & ((1 << take) - 1));
            left -= take;
            p += take;
        }
        return v;
    }
    align() {
        this.pos = Math.ceil(this.pos / 8) * 8;
    }
}

/**
 * Decode one GRIB2 message. Returns { values: Float32Array (NaN where missing), grid, discipline,
 * category, parameter, template } with values in the grid's scan order (rows of ni points).
 *
 * `crop(grid)`, if given, returns { row0, row1, col0, col1 } (inclusive; columns may run past
 * either edge and wrap around, for global grids), and only those points are returned, row by
 * row. The full field is never stored as floats then, which keeps a 0.25° field's cost in
 * memory to the integer scratch buffer. Pass `scratch` (from grib2Scratch()) to reuse one buffer
 * across the messages of a step.
 */
export function decodeGrib2(bytes, { crop, scratch = grib2Scratch() } = {}) {
    if (String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== 'GRIB') throw new Grib2Error('no GRIB header');
    if (bytes[7] !== 2) throw new Grib2Error(`GRIB edition ${bytes[7]}`);
    const discipline = bytes[6];
    let p = 16;
    const out = { discipline };
    let bitmap = null;
    let rep = null;
    while (p < bytes.length - 4) {
        if (bytes[p] === 0x37 && bytes[p + 1] === 0x37 && bytes[p + 2] === 0x37 && bytes[p + 3] === 0x37) break;
        const length = u32(bytes, p);
        const number = bytes[p + 4];
        const s = bytes.subarray(p, p + length);
        if (number === 3) out.grid = parseGrid(s);
        else if (number === 4) {
            out.category = s[9];
            out.parameter = s[10];
        } else if (number === 5) rep = parseRepresentation(s);
        else if (number === 6) {
            const indicator = s[5];
            if (indicator === 0) bitmap = s.subarray(6);
            else if (indicator !== 255) throw new Grib2Error(`bitmap indicator ${indicator} is not supported`);
        } else if (number === 7) {
            out.window = crop ? crop(out.grid) : { row0: 0, row1: out.grid.nj - 1, col0: 0, col1: out.grid.ni - 1 };
            out.values = unpack(s.subarray(5), rep, bitmap, out.grid, out.window, scratch);
        }
        p += length;
    }
    if (!out.values) throw new Grib2Error('message has no data section');
    out.template = rep.template;
    return out;
}

function parseGrid(s) {
    const template = u16(s, 12);
    if (template !== 0) throw new Grib2Error(`grid template 3.${template} is not supported (only 3.0)`);
    const ni = u32(s, 30);
    const nj = u32(s, 34);
    // Basic angle and subdivisions (octets 39-46) are 0 and missing for GFS: units of 1e-6 degree
    const unit = 1e-6;
    return {
        ni, nj, points: ni * nj,
        lat1: s32(s, 46) * unit, lon1: s32(s, 50) * unit,
        lat2: s32(s, 55) * unit, lon2: s32(s, 59) * unit,
        di: u32(s, 63) * unit, dj: u32(s, 67) * unit,
        scanMode: s[71]
    };
}

function parseRepresentation(s) {
    const template = u16(s, 9);
    if (template !== 0 && template !== 2 && template !== 3) {
        throw new Grib2Error(`data representation template 5.${template} is not supported (only 5.0, 5.2, 5.3)`);
    }
    const rep = {
        template,
        count: u32(s, 5),
        reference: f32(s, 11),
        binaryScale: s16(s, 15),
        decimalScale: s16(s, 17),
        bits: s[19]
    };
    if (template >= 2) {
        Object.assign(rep, {
            missingMode: s[22],
            groups: u32(s, 31),
            widthReference: s[35],
            widthBits: s[36],
            lengthReference: u32(s, 37),
            lengthIncrement: s[41],
            lastLength: u32(s, 42),
            lengthBits: s[46]
        });
    }
    if (template === 3) {
        rep.order = s[47];
        rep.extraOctets = s[48];
    }
    return rep;
}

/**
 * Integer scratch space for decodeGrib2, grown to the largest message decoded with it. Decodes
 * are synchronous, so the messages of one step can share it; it is freed along with the step.
 */
export function grib2Scratch() {
    return { ints: new Float64Array(0), missing: new Uint8Array(0) };
}

function scratchInts(scratch, n) {
    if (scratch.ints.length < n) scratch.ints = new Float64Array(n);
    return scratch.ints;
}

function unpack(data, rep, bitmap, grid, win, scratch) {
    const ints = rep.template === 0 ? unpackSimple(data, rep, scratch) : unpackComplex(data, rep, scratch);
    const scale = 2 ** rep.binaryScale;
    const decimal = 10 ** -rep.decimalScale;
    const { ni } = grid;
    const width = win.col1 - win.col0 + 1;
    const out = new Float32Array((win.row1 - win.row0 + 1) * width);
    const value = (k) => (Number.isNaN(ints[k]) ? NaN : (rep.reference + ints[k] * scale) * decimal);
    const wrap = (c) => ((c % ni) + ni) % ni;
    if (!bitmap) {
        for (let r = win.row0; r <= win.row1; r++) {
            const o = (r - win.row0) * width;
            for (let c = win.col0; c <= win.col1; c++) out[o + c - win.col0] = value(r * ni + wrap(c));
        }
        return out;
    }
    // With a bitmap, data holds only the points whose bit is set: count bits up to each row
    let k = 0;
    const rowValues = new Float32Array(ni);
    for (let r = 0; r <= win.row1; r++) {
        const keep = r >= win.row0;
        for (let c = 0; c < ni; c++) {
            const i = r * ni + c;
            const present = (bitmap[i >> 3] >> (7 - (i & 7))) & 1;
            if (keep) rowValues[c] = present ? value(k) : NaN;
            k += present;
        }
        if (keep) {
            const o = (r - win.row0) * width;
            for (let c = win.col0; c <= win.col1; c++) out[o + c - win.col0] = rowValues[wrap(c)];
        }
    }
    return out;
}

function unpackSimple(data, rep, scratch) {
    const ints = scratchInts(scratch, rep.count);
    ints.fill(0, 0, rep.count);
    if (rep.bits === 0) return ints;
    const bits = new Bits(data);
    for (let i = 0; i < rep.count; i++) ints[i] = bits.read(rep.bits);
    return ints;
}

function unpackComplex(data, rep, scratch) {
    const n = rep.count;
    let offset = 0;
    let first = 0;
    let second = 0;
    let minimum = 0;
    if (rep.template === 3) {
        const k = rep.extraOctets;
        first = sN(data, 0, k);
        if (rep.order === 2) second = sN(data, k, k);
        minimum = sN(data, k * rep.order, k);
        offset = k * (rep.order + 1);
    }
    const g = rep.groups;
    const bits = new Bits(data, offset);
    const refs = new Float64Array(g);
    for (let i = 0; i < g; i++) refs[i] = bits.read(rep.bits);
    bits.align();
    const widths = new Uint8Array(g);
    for (let i = 0; i < g; i++) widths[i] = rep.widthReference + bits.read(rep.widthBits);
    bits.align();
    const lengths = new Uint32Array(g);
    for (let i = 0; i < g; i++) lengths[i] = rep.lengthReference + bits.read(rep.lengthBits) * rep.lengthIncrement;
    if (g) lengths[g - 1] = rep.lastLength;
    bits.align();

    const ints = scratchInts(scratch, n);
    if (rep.missingMode && scratch.missing.length < n) scratch.missing = new Uint8Array(n);
    const missing = scratch.missing;
    if (rep.missingMode) missing.fill(0, 0, n);
    let k = 0;
    const allOnes = 2 ** rep.bits - 1;
    for (let i = 0; i < g; i++) {
        const w = widths[i];
        const len = lengths[i];
        const ref = refs[i];
        if (w === 0) {
            // A constant group is missing when its reference is all ones (primary missing value),
            // or all ones minus 1 (secondary) with missing value management 2
            const isMissing = rep.missingMode && (ref === allOnes || (rep.missingMode === 2 && ref === allOnes - 1));
            for (let j = 0; j < len; j++, k++) {
                ints[k] = ref;
                if (isMissing) missing[k] = 1;
            }
        } else {
            const top = 2 ** w - 1;
            for (let j = 0; j < len; j++, k++) {
                const v = bits.read(w);
                if (rep.missingMode && (v === top || (rep.missingMode === 2 && v === top - 1))) {
                    missing[k] = 1;
                } else {
                    ints[k] = ref + v;
                }
            }
        }
    }
    if (k !== n) throw new Grib2Error(`complex packing: groups hold ${k} values, expected ${n}`);

    if (rep.template === 3) {
        // Undo spatial differencing over the non-missing values, in order
        let prev1 = 0;
        let prev2 = 0;
        let seen = 0;
        for (let i = 0; i < n; i++) {
            if (rep.missingMode && missing[i]) continue;
            let v;
            if (seen === 0) v = first;
            else if (seen === 1 && rep.order === 2) v = second;
            else if (rep.order === 1) v = ints[i] + minimum + prev1;
            else v = ints[i] + minimum + 2 * prev1 - prev2;
            ints[i] = v;
            prev2 = prev1;
            prev1 = v;
            seen++;
        }
    }
    if (rep.missingMode) {
        for (let i = 0; i < n; i++) if (missing[i]) ints[i] = NaN;
    }
    return ints;
}
