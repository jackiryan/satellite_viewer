import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import {
    TILE_SIZE, MAX_TILE_LATITUDE, tileUrl, tileX, tileY, tileYFromSine, tileGroundSize,
    terrariumHeight, terrariumHeights, decodePng, decodeTerrainTile, SEA_LEVEL
} from '../src/terrainTile.js';

/* A PNG to decode: rows is one array of bytes per row, filters the filter type of each row
 * (default 0). The filters are applied here the way an encoder would. */
function makePng({ width, height, colorType = 2, bitDepth = 8, interlace = 0, rows, filters = [] }) {
    const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
    const stride = rows[0].length;
    const raw = Buffer.alloc(height * (stride + 1));
    for (let y = 0; y < height; y++) {
        const filter = filters[y] ?? 0;
        raw[y * (stride + 1)] = filter;
        for (let i = 0; i < stride; i++) {
            const a = i >= channels ? rows[y][i - channels] : 0;
            const b = y > 0 ? rows[y - 1][i] : 0;
            const c = y > 0 && i >= channels ? rows[y - 1][i - channels] : 0;
            let predicted = 0;
            if (filter === 1) predicted = a;
            if (filter === 2) predicted = b;
            if (filter === 3) predicted = (a + b) >> 1;
            if (filter === 4) {
                const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
                predicted = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
            }
            raw[y * (stride + 1) + 1 + i] = (rows[y][i] - predicted) & 0xff;
        }
    }
    const chunk = (type, data) => {
        const out = Buffer.alloc(12 + data.length);
        out.writeUInt32BE(data.length, 0);
        out.write(type, 4, 'latin1');
        data.copy(out, 8);
        // the checksum isn't checked by the decoder; zlib's own guards the picture
        return out;
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = bitDepth;
    header[9] = colorType;
    header[12] = interlace;
    const data = deflateSync(raw);
    return new Uint8Array(Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk('IHDR', header),
        // split in two, as large pictures are
        chunk('IDAT', data.subarray(0, data.length >> 1)),
        chunk('IDAT', data.subarray(data.length >> 1)),
        chunk('IEND', Buffer.alloc(0))
    ]));
}

// The Terrarium color of a height (m)
function terrariumColor(height) {
    const value = height + 32768;
    return [Math.floor(value / 256), Math.floor(value) % 256, Math.floor((value - Math.floor(value)) * 256)];
}

test('tiles are addressed as on every web map', () => {
    // zoom 0 is one tile: the middle of the map is the middle of the tile
    assert.equal(tileX(0, 0), 0.5);
    assert.equal(tileY(0, 0), 0.5);
    // the map's top and bottom edges are Web Mercator's limits of latitude
    assert.ok(Math.abs(tileY(MAX_TILE_LATITUDE, 3)) < 1e-9);
    assert.ok(Math.abs(tileY(-MAX_TILE_LATITUDE, 3) - 8) < 1e-9);
    // JPL (34.2013 N, 118.1714 W) is in tile 10/175/408
    assert.equal(Math.floor(tileX(-118.1714, 10)), 175);
    assert.equal(Math.floor(tileY(34.2013, 10)), 408);
    // Chamonix (45.92 N, 6.87 E) is in tile 12/2126/1458
    assert.equal(Math.floor(tileX(6.87, 12)), 2126);
    assert.equal(Math.floor(tileY(45.92, 12)), 1458);
    assert.ok(Math.abs(tileYFromSine(Math.sin(45.92 * Math.PI / 180), 12) - tileY(45.92, 12)) < 1e-9);
    // longitudes past the date line run on past the edge of the map
    assert.equal(tileX(190, 2), tileX(-170, 2) + 4);
    assert.equal(tileUrl(10, 175, 408), 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/10/175/408.png');
});

test('a tile spans the equator divided by the number of tiles, less toward the poles', () => {
    assert.ok(Math.abs(tileGroundSize(0, 0) - 40075016.686) < 0.01);
    assert.ok(Math.abs(tileGroundSize(60, 5) - 40075016.686 / 32 / 2) < 0.01);
});

test('Terrarium colors are heights, and the sea floor comes up to sea level', () => {
    assert.equal(terrariumHeight(128, 0, 0), 0);
    assert.equal(terrariumHeight(134, 87, 128), 1623.5);
    assert.equal(terrariumHeight(0, 0, 0), -32768);
    // Everest, and the bottom of the Mariana Trench
    assert.deepEqual(terrariumColor(8848), [162, 144, 0]);
    const pixels = new Uint8Array([...terrariumColor(8848), ...terrariumColor(-10920), ...terrariumColor(0.25), ...terrariumColor(-0.5)]);
    assert.deepEqual([...terrariumHeights(pixels, 3)], [8848, 0, 0.25, 0]);
    // with an alpha channel, which is skipped
    const rgba = new Uint8Array([...terrariumColor(1234), 255, ...terrariumColor(-5), 255]);
    assert.deepEqual([...terrariumHeights(rgba, 4)], [1234, 0]);
});

test('which pixels are at or below sea level is kept, if asked for, and the heights are the same', () => {
    // the sea floor, the sea as SRTM has it, water that ripples a little above 0 beside the
    // land, the lowest of land, a hill, and land below sea level
    const heights = [-3000, 0, SEA_LEVEL, SEA_LEVEL + 0.25, 120, -86];
    const pixels = new Uint8Array(heights.flatMap((height) => terrariumColor(height)));
    const low = new Uint8Array(heights.length).fill(7);
    const withLow = terrariumHeights(pixels, 3, undefined, low);
    assert.deepEqual([...low], [1, 1, 1, 0, 0, 1]);
    assert.deepEqual([...withLow], [...terrariumHeights(pixels, 3)]);
    assert.deepEqual([...withLow], [0, 0, SEA_LEVEL, SEA_LEVEL + 0.25, 120, 0]);
});

test('decodes RGB and RGBA PNGs with every row filter', async () => {
    const rows = [
        [10, 20, 30, 40, 50, 60, 250, 5, 100],
        [11, 22, 33, 44, 55, 66, 255, 0, 1],
        [200, 100, 0, 0, 100, 200, 7, 7, 7],
        [1, 2, 3, 4, 5, 6, 7, 8, 9],
        [90, 80, 70, 60, 50, 40, 30, 20, 10]
    ];
    const rgb = await decodePng(makePng({ width: 3, height: 5, rows, filters: [0, 1, 2, 3, 4] }));
    assert.deepEqual({ width: rgb.width, height: rgb.height, channels: rgb.channels }, { width: 3, height: 5, channels: 3 });
    assert.deepEqual([...rgb.pixels], rows.flat());

    const rgbaRows = [[1, 2, 3, 255, 4, 5, 6, 255], [9, 8, 7, 255, 6, 5, 4, 0]];
    const rgba = await decodePng(makePng({ width: 2, height: 2, colorType: 6, rows: rgbaRows, filters: [4, 3] }));
    assert.equal(rgba.channels, 4);
    assert.deepEqual([...rgba.pixels], rgbaRows.flat());

    // an ArrayBuffer, as fetch gives, works as well as a Uint8Array
    const png = makePng({ width: 3, height: 5, rows });
    const copy = png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength);
    assert.deepEqual([...(await decodePng(copy)).pixels], rows.flat());
});

test('refuses what a terrain tile never is, and damaged data', async () => {
    const rows = [[1, 2, 3]];
    await assert.rejects(decodePng(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9])), /not a PNG/);
    await assert.rejects(decodePng(makePng({ width: 3, height: 1, colorType: 3, rows })), /unsupported/);
    await assert.rejects(decodePng(makePng({ width: 1, height: 1, bitDepth: 16, rows: [[0, 1, 0, 2, 0, 3]] })), /unsupported/);
    await assert.rejects(decodePng(makePng({ width: 1, height: 1, interlace: 1, rows })), /unsupported/);
    // the picture's data doesn't fill the picture
    await assert.rejects(decodePng(makePng({ width: 2, height: 1, rows })), /wrong amount/);
    // cut off part way through
    const whole = makePng({ width: 1, height: 1, rows });
    await assert.rejects(decodePng(whole.subarray(0, whole.length - 20)));
    // an HTML error page
    await assert.rejects(decodePng(new TextEncoder().encode('<html><body>Service Unavailable</body></html>')), /not a PNG/);
});

test('a terrain tile decodes to its heights, and must be 256 pixels square', async () => {
    const heights = (x, y) => (x === 0 && y === 0 ? -200 : x * 10 + y / 4);
    const rows = [];
    for (let y = 0; y < TILE_SIZE; y++) {
        const row = [];
        for (let x = 0; x < TILE_SIZE; x++) row.push(...terrariumColor(heights(x, y)));
        rows.push(row);
    }
    const decoded = await decodeTerrainTile(makePng({ width: TILE_SIZE, height: TILE_SIZE, rows, filters: rows.map((_, y) => y % 5) }));
    assert.equal(decoded.length, TILE_SIZE * TILE_SIZE);
    assert.equal(decoded[0], 0); // below sea level
    assert.equal(decoded[1], 10);
    assert.equal(decoded[TILE_SIZE * 3 + 7], 70.75);
    assert.equal(decoded[TILE_SIZE * TILE_SIZE - 1], 255 * 10 + 255 / 4);

    // and, asked, says which of its pixels are at or below sea level: the first, and the
    // first of the second row (a quarter of a meter)
    const low = new Uint8Array(TILE_SIZE * TILE_SIZE);
    const again = await decodeTerrainTile(makePng({ width: TILE_SIZE, height: TILE_SIZE, rows }), low);
    assert.deepEqual([...again], [...decoded]);
    assert.equal(low[0], 1);
    assert.equal(low[1], 0);
    assert.equal(low[TILE_SIZE], 1);
    assert.equal(low.reduce((sum, value) => sum + value, 0), 2);

    await assert.rejects(decodeTerrainTile(makePng({ width: 1, height: 1, rows: [[128, 0, 0]] })), /256 x 256/);
});
