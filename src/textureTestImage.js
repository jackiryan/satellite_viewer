/* textureTestImage.js - small images whose every pixel is known, for the texture worker to try
 * itself on before it is trusted with the globe's textures (selfTest() in textureWorker.js).
 * One goes the way a texture does (decoded from an image file, read back out of a canvas), and
 * what comes out is compared with what went in.
 *
 * There is one for each kind of texture: a color image (RGB) and a greyscale one, which is what
 * the single-channel textures are. Browsers treat the two differently: Safari gives the pixels
 * of a color image as they are and shifts a quarter of a greyscale image's by one.
 *
 * Every row and every column is different, so an image that comes out the wrong way up shows,
 * and each channel holds every value from 0 to 255, so one whose colors were converted on the
 * way does too. All of its pixels are compared, so it catches a browser that changes a few of
 * them at random in what it lets a page read from a canvas (as some do, against
 * fingerprinting).
 */

export const TEST_IMAGE_WIDTH = 256;
export const TEST_IMAGE_HEIGHT = 256;

// PNG color types
const GREYSCALE = 0;
const RGB = 2;

// The test image for textures of 4 channels (color) or 1 (greyscale): a PNG file (a Uint8Array),
// and its pixels as the worker sends a texture's, the bottom row first: RGBA, or the one channel
export function testImage(channels) {
    const width = TEST_IMAGE_WIDTH;
    const height = TEST_IMAGE_HEIGHT;
    const samples = channels === 1 ? 1 : 3;
    // The PNG's rows, top row first: a filter byte (0: none), then the row's samples
    const scanlines = new Uint8Array(height * (1 + width * samples));
    const pixels = new Uint8Array(width * height * channels);
    for (let y = 0, s = 0; y < height; y++) {
        s++;
        for (let x = 0, p = (height - 1 - y) * width * channels; x < width; x++, p += channels, s += samples) {
            scanlines[s] = pixels[p] = (x + 3 * y) & 255;
            if (channels === 4) {
                scanlines[s + 1] = pixels[p + 1] = (x ^ (7 * y)) & 255;
                scanlines[s + 2] = pixels[p + 2] = (x * y + y) & 255;
                pixels[p + 3] = 255;
            }
        }
    }
    return { width, height, png: encodePng(width, height, channels === 1 ? GREYSCALE : RGB, scanlines), pixels };
}

// A PNG file of scanlines of 8-bit samples, not compressed
function encodePng(width, height, colorType, scanlines) {
    const header = new Uint8Array(13);
    const view = new DataView(header.buffer);
    view.setUint32(0, width);
    view.setUint32(4, height);
    // 8 bits per sample; the rest (compression, filter, interlace) are 0
    header[8] = 8;
    header[9] = colorType;
    return concatenate([
        Uint8Array.of(0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A),
        chunk('IHDR', header),
        chunk('IDAT', zlibStored(scanlines)),
        chunk('IEND', new Uint8Array(0))
    ]);
}

function concatenate(parts) {
    const all = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
    let offset = 0;
    for (const part of parts) {
        all.set(part, offset);
        offset += part.length;
    }
    return all;
}

// A PNG chunk: the length of its data, its type, the data, and the CRC of the type and data
function chunk(type, data) {
    const bytes = new Uint8Array(12 + data.length);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) {
        bytes[4 + i] = type.charCodeAt(i);
    }
    bytes.set(data, 8);
    view.setUint32(8 + data.length, crc32(bytes.subarray(4, 8 + data.length)));
    return bytes;
}

// The data as a zlib stream of stored (uncompressed) blocks, which hold up to 65535 bytes each
function zlibStored(data) {
    const BLOCK = 65535;
    const parts = [Uint8Array.of(0x78, 0x01)];
    for (let start = 0; start < data.length; start += BLOCK) {
        const block = data.subarray(start, start + BLOCK);
        const last = start + BLOCK >= data.length;
        // whether it is the last block, then its length and the length's complement, low byte first
        parts.push(Uint8Array.of(last ? 1 : 0, block.length & 255, block.length >> 8,
            ~block.length & 255, (~block.length >> 8) & 255), block);
    }
    const checksum = new Uint8Array(4);
    new DataView(checksum.buffer).setUint32(0, adler32(data));
    parts.push(checksum);
    return concatenate(parts);
}

function crc32(bytes) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
        crc ^= bytes[i];
        for (let bit = 0; bit < 8; bit++) {
            crc = (crc >>> 1) ^ (crc & 1 ? 0xEDB88320 : 0);
        }
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
}

function adler32(bytes) {
    let a = 1;
    let b = 0;
    for (let i = 0; i < bytes.length; i++) {
        a = (a + bytes[i]) % 65521;
        b = (b + a) % 65521;
    }
    return ((b << 16) | a) >>> 0;
}
