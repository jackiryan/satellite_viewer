/* terrainTile.js - the elevation tiles that the sky view's terrain horizon is worked out from
 * (terrainHorizon.js)
 *
 * The heights of the land come from the "Terrain Tiles" open data set on AWS (made by Mapzen):
 * the usual 256 pixel web map tiles (Web Mercator, tile 0/0/0 is the whole world, y counted
 * from the north), in the "Terrarium" encoding, where each pixel's color is a height in meters:
 *
 *     height = red * 256 + green + blue / 256 - 32768
 *
 * They are fetched straight from the public S3 bucket, which needs no key and answers with
 * Access-Control-Allow-Origin: *, so the page can read them although it is cross-origin isolated
 * (COEP: require-corp, for the satellite workers' SharedArrayBuffer) and no server of ours is
 * involved. See README.md for the data's sources and their attribution.
 *
 * The heights are above mean sea level (the geoid), not above the WGS84 ellipsoid that the
 * observer's position is worked out on. The two differ by under about 100 m, which moves the
 * horizon of a satellite hundreds of km away by far less than a pixel, so the difference is
 * ignored. The sea floor is in the tiles too (as negative heights); since what is seen there is
 * the water, everything below sea level is brought up to 0. (That also flattens the little land
 * that lies below sea level, like the shores of the Dead Sea.) Which pixels were at or below sea
 * level to begin with can be kept as well (`low`): that is where the sea is looked for
 * (terrainSea.js), to be drawn as water. "At sea level" takes in a little above 0 (SEA_LEVEL),
 * because the sea is not quite flat in the tiles: next to land, where the heights were
 * resampled, level water ripples a few centimeters either side of 0.
 *
 * The tiles are PNGs. They are decoded here, with the browser's own zlib (DecompressionStream),
 * rather than by drawing them to a canvas and reading the pixels back: browsers that guard
 * against canvas fingerprinting add noise to pixels read from a canvas, and one step of red is
 * 256 m. It also works the same in a worker, in Node (for the tests) and in every browser.
 *
 * Nothing here touches the DOM or three.js, so it can be tested with `npm test`.
 */

export const TILE_SIZE = 256;

// A pixel no higher than this (m) is at sea level (see above). Real land this low is tidal flat.
export const SEA_LEVEL = 0.25;

// Web Mercator stops at this latitude (degrees), where the world map becomes a square
export const MAX_TILE_LATITUDE = 85.0511287798066;

// Radius (m) of the sphere that Web Mercator is drawn on: the WGS84 equatorial radius
const MERCATOR_RADIUS = 6378137;

const TERRARIUM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';

export function tileUrl(zoom, x, y) {
    return `${TERRARIUM_URL}/${zoom}/${x}/${y}.png`;
}

/* Tile addressing */

// Where a longitude (degrees) falls across the tiles of a zoom level, in tiles from the left
// edge of the map (180 degrees west). The whole part is the tile's x, the rest the place within
// it. A longitude outside -180..180 gives an x outside 0..2^zoom, to be wrapped by the caller.
export function tileX(longitude, zoom) {
    return (longitude + 180) / 360 * 2 ** zoom;
}

// The same from north to south for a latitude (degrees), in tiles from the top edge of the map
export function tileY(latitude, zoom) {
    return tileYFromSine(Math.sin(latitude * Math.PI / 180), zoom);
}

// tileY from the sine of the latitude, which the horizon's rays have at hand
export function tileYFromSine(sinLatitude, zoom) {
    return (0.5 - Math.log((1 + sinLatitude) / (1 - sinLatitude)) / (4 * Math.PI)) * 2 ** zoom;
}

// How many meters of ground one tile of a zoom level spans at a latitude (degrees). Web Mercator
// keeps shapes, so this is the tile's width and its height.
export function tileGroundSize(latitude, zoom) {
    return 2 * Math.PI * MERCATOR_RADIUS * Math.cos(latitude * Math.PI / 180) / 2 ** zoom;
}

/* Terrarium heights */

// The height (m) that a Terrarium pixel stands for
export function terrariumHeight(red, green, blue) {
    return red * 256 + green + blue / 256 - 32768;
}

// The heights (m) of a tile's pixels, row by row from the north-west corner, with everything
// below sea level brought up to 0. pixels holds `channels` bytes to a pixel, red first. If
// `low` is given (a Uint8Array, a byte to a pixel), it is set to 1 for each pixel that is at or
// below sea level in the tile, and to 0 for the rest.
export function terrariumHeights(pixels, channels, target = new Float32Array(pixels.length / channels), low = null) {
    for (let i = 0, p = 0; i < target.length; i++, p += channels) {
        const height = terrariumHeight(pixels[p], pixels[p + 1], pixels[p + 2]);
        target[i] = Math.max(0, height);
        if (low !== null) {
            low[i] = height <= SEA_LEVEL ? 1 : 0;
        }
    }
    return target;
}

/* PNG */

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
// Bytes to a pixel by color type, for the two kinds of PNG the tiles can be: RGB, and RGBA
const PNG_CHANNELS = { 2: 3, 6: 4 };

/* Decode a PNG of 8-bit RGB or RGBA pixels that isn't interlaced, which is what every terrain
 * tile is. Returns { width, height, channels, pixels }, pixels being a Uint8Array of `channels`
 * bytes to a pixel, row by row from the top. Throws on anything else, and on damaged data. */
export async function decodePng(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (bytes.length < 8 || PNG_SIGNATURE.some((value, i) => bytes[i] !== value)) {
        throw new Error('not a PNG');
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    // A PNG is a list of chunks: a length, a four letter type, that many bytes, and a checksum.
    // IHDR describes the picture, and the IDAT chunks together are its zlib stream.
    let header = null;
    const data = [];
    for (let offset = 8; offset + 12 <= bytes.length;) {
        const length = view.getUint32(offset);
        const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
        const start = offset + 8;
        if (start + length + 4 > bytes.length) {
            throw new Error('PNG is cut short');
        }
        if (type === 'IHDR') {
            header = {
                width: view.getUint32(start),
                height: view.getUint32(start + 4),
                bitDepth: bytes[start + 8],
                colorType: bytes[start + 9],
                interlace: bytes[start + 12]
            };
        } else if (type === 'IDAT') {
            data.push(bytes.subarray(start, start + length));
        } else if (type === 'IEND') {
            break;
        }
        offset = start + length + 4;
    }
    if (header === null || data.length === 0) {
        throw new Error('PNG has no picture');
    }
    const { width, height, bitDepth, colorType, interlace } = header;
    const channels = PNG_CHANNELS[colorType];
    if (bitDepth !== 8 || channels === undefined || interlace !== 0) {
        throw new Error(`unsupported kind of PNG (bit depth ${bitDepth}, color type ${colorType}, interlace ${interlace})`);
    }

    // Each row of the picture is one byte that says how the row was filtered, then its pixels
    const stride = width * channels;
    const inflated = new Uint8Array(await new Response(
        new Blob(data).stream().pipeThrough(new DecompressionStream('deflate'))
    ).arrayBuffer());
    if (inflated.length !== height * (stride + 1)) {
        throw new Error('PNG has the wrong amount of data');
    }

    // Undo the filters: each byte was stored as its difference from a prediction made from the
    // bytes already seen (a: the pixel to the left, b: the pixel above, c: above and to the left)
    const pixels = new Uint8Array(height * stride);
    for (let row = 0; row < height; row++) {
        const filter = inflated[row * (stride + 1)];
        const source = row * (stride + 1) + 1;
        const out = row * stride;
        const above = out - stride;
        for (let i = 0; i < stride; i++) {
            const a = i >= channels ? pixels[out + i - channels] : 0;
            const b = row > 0 ? pixels[above + i] : 0;
            const c = row > 0 && i >= channels ? pixels[above + i - channels] : 0;
            let predicted;
            switch (filter) {
                case 0: predicted = 0; break;
                case 1: predicted = a; break;
                case 2: predicted = b; break;
                case 3: predicted = (a + b) >> 1; break;
                case 4: {
                    // Paeth: whichever of a, b, c is nearest to a + b - c
                    const pa = Math.abs(b - c);
                    const pb = Math.abs(a - c);
                    const pc = Math.abs(a + b - 2 * c);
                    predicted = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
                    break;
                }
                default:
                    throw new Error(`PNG has an unknown row filter (${filter})`);
            }
            pixels[out + i] = inflated[source + i] + predicted;
        }
    }
    return { width, height, channels, pixels };
}

// The heights (m) of a terrain tile from the bytes of its PNG, as a Float32Array of TILE_SIZE
// rows of TILE_SIZE heights from the north-west corner. `low`, if given, is filled in as by
// terrariumHeights: a Uint8Array of TILE_SIZE x TILE_SIZE bytes.
export async function decodeTerrainTile(buffer, low = null) {
    const { width, height, channels, pixels } = await decodePng(buffer);
    if (width !== TILE_SIZE || height !== TILE_SIZE) {
        throw new Error(`terrain tile is ${width} x ${height} pixels, not ${TILE_SIZE} x ${TILE_SIZE}`);
    }
    return terrariumHeights(pixels, channels, undefined, low);
}
