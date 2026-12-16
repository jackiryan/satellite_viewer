// Tests for the images the texture worker tries itself on (src/textureTestImage.js)
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { testImage, TEST_IMAGE_WIDTH, TEST_IMAGE_HEIGHT } from '../src/textureTestImage.js';

// The two images: [channels of the texture, samples per pixel in the PNG, the PNG's color type]
const KINDS = [[4, 3, 2], [1, 1, 0]];

// The chunks of a PNG file, as { type, data }, having checked each one's CRC
function readChunks(png) {
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    const chunks = [];
    for (let offset = 8; offset < png.length;) {
        const length = view.getUint32(offset);
        const type = String.fromCharCode(...png.subarray(offset + 4, offset + 8));
        const data = png.subarray(offset + 8, offset + 8 + length);
        assert.equal(view.getUint32(offset + 8 + length), zlib.crc32(png.subarray(offset + 4, offset + 8 + length)),
            `the CRC of ${type}`);
        chunks.push({ type, data });
        offset += 12 + length;
    }
    return chunks;
}

for (const [channels, samples, colorType] of KINDS) {
    const name = channels === 1 ? 'greyscale' : 'color';

    test(`the ${name} test image is a PNG file a decoder accepts`, () => {
        const { png, width, height } = testImage(channels);
        const chunks = readChunks(png);
        assert.deepEqual(chunks.map((chunk) => chunk.type), ['IHDR', 'IDAT', 'IEND']);
        const header = chunks[0].data;
        const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
        assert.deepEqual([view.getUint32(0), view.getUint32(4)], [width, height]);
        // 8 bits per sample, and nothing else
        assert.deepEqual([...header.subarray(8)], [8, colorType, 0, 0, 0]);
        // (inflateSync checks the zlib stream's own checksum)
        assert.equal(zlib.inflateSync(chunks[1].data).length, height * (1 + width * samples));
    });

    test(`the ${name} test image's pixels are the file's, with the bottom row first`, () => {
        const { png, width, height, pixels } = testImage(channels);
        assert.deepEqual([width, height], [TEST_IMAGE_WIDTH, TEST_IMAGE_HEIGHT]);
        assert.equal(pixels.length, width * height * channels);
        const scanlines = zlib.inflateSync(readChunks(png)[1].data);
        for (let y = 0; y < height; y++) {
            const line = y * (1 + width * samples);
            assert.equal(scanlines[line], 0, 'no row is filtered');
            for (let x = 0; x < width; x++) {
                const p = ((height - 1 - y) * width + x) * channels;
                const inFile = [...scanlines.subarray(line + 1 + x * samples, line + 1 + (x + 1) * samples)];
                assert.deepEqual([...pixels.subarray(p, p + channels)], channels === 4 ? [...inFile, 255] : inFile,
                    `the pixel at ${x}, ${y}`);
            }
        }
    });

    test(`no row of the ${name} test image is the same as the one it would change places with upside down`, () => {
        const { width, height, pixels } = testImage(channels);
        const row = (y) => pixels.subarray(y * width * channels, (y + 1) * width * channels).join();
        for (let y = 0; y < height / 2; y++) {
            assert.notEqual(row(y), row(height - 1 - y));
        }
    });

    test(`every channel of the ${name} test image takes every value`, () => {
        const { pixels } = testImage(channels);
        for (let channel = 0; channel < samples; channel++) {
            const seen = new Set();
            for (let p = channel; p < pixels.length; p += channels) {
                seen.add(pixels[p]);
            }
            assert.equal(seen.size, 256);
        }
    });
}
