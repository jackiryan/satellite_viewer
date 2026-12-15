/* terrainHorizon.js - the horizon that the land makes around the observer of the sky view
 *
 * Over the sea, the horizon is a level line all the way round. On land it is the skyline: the
 * mountains to the north of Pasadena hide the sky to several degrees up, and from the bottom of
 * an Alpine valley a third of the sky is behind rock. This file works that skyline out from a
 * map of the heights of the land (terrainTile.js): for each direction of the compass, how high
 * the land stands against the sky, as seen from eye height above the ground where the observer
 * is. Everything that the horizon hides (observer.js, skySatellites.js, the ground in
 * skyDome.js) uses the result in place of the level horizon.
 *
 * How it is worked out. A ray is walked outward along the ground in each direction (AZIMUTH_BINS
 * of them, half a degree apart), and at each step the height of the land there gives the angle
 * it is seen at, above or below level:
 *
 *   - The Earth curves away under the line of sight, so far land looks lower than its height
 *     alone would put it: a 3000 m ridge 150 km off stands under half a degree above a level
 *     sight line. The air bends light back down toward the ground, which lets one see a little
 *     further over the curve. Surveyors allow for that by doing the geometry on an Earth with
 *     7/6 of its true radius (REFRACTION), and so does this.
 *   - The highest angle along the ray is the skyline in that direction. It can be below level:
 *     from a summit the horizon dips (by almost 2 degrees from the top of Mauna Kea), and even
 *     from 2 m above a calm sea it is 0.04 degrees down. That comes out of the same sum, since
 *     the sea is in the map as land of height 0.
 *
 * What the map has to hold. Near land needs fine detail and far land does not: a pixel of the
 * map 100 km away is as wide, seen from here, as one a hundredth the size 1 km away. So the
 * heights are taken from rings of tiles around the observer, each ring four times coarser and
 * reaching four times further than the one inside it (horizonPlan): about 30 m to a pixel out
 * to 8 km, then 130 m to 32 km, 500 m to 130 km and 2 km out to 340 - 400 km (MAX_RANGE at
 * most), at middle latitudes. Each ring is a block of at most 3 x 3 tiles, 36 in all (MAX_TILES
 * allows for the odd fourth row or column), and anywhere along a ray a pixel is between a
 * quarter and one degree wide. That range is as far as a mountain can be seen over the curve of
 * the Earth from most places: from sea level, the top of a 4000 m mountain goes under the
 * horizon at about 250 km.
 *
 * The same walk along the rays (walkRays) is what terrainPanorama.js makes its picture of the
 * land from, for the ground of the sky view to be lit by: the land that the horizon is the top
 * edge of.
 *
 * Nothing here touches the DOM or three.js, so it can be tested with `npm test`. The tiles are
 * fetched and the horizon worked out off the main thread, in terrainWorker.js.
 */
import { TILE_SIZE, MAX_TILE_LATITUDE, tileX, tileY, tileYFromSine, tileGroundSize } from './terrainTile.js';

const DEG = Math.PI / 180;
const TWO_PI = 2 * Math.PI;

// The horizon is worked out for this many directions, evenly spaced from north through east,
// the first one due north. Between them it is taken to run straight (horizonSineAt).
export const AZIMUTH_BINS = 720;

// How high the observer's eyes are above the ground (m)
export const EYE_HEIGHT = 2;

// The Earth's mean radius (m), for distances along the ground
export const EARTH_RADIUS = 6371008.8;
// Lines of sight are worked out over an Earth this many times larger, which makes up for the
// bending of light by the air (standard refraction, the surveyor's "k = 1/7")
export const REFRACTION = 7 / 6;
export const EFFECTIVE_RADIUS = EARTH_RADIUS * REFRACTION;

// The finest ring's tiles are the zoom level whose pixels come nearest this size (m) at the
// observer's latitude: about what the data has to give over most of the world (SRTM, 30 m)
const FINEST_PIXEL = 30;
// Each ring out is this many zoom levels coarser (so its pixels and its reach are 2^ZOOM_STEP
// times larger)
const ZOOM_STEP = 2;
const RING_COUNT = 4;
// A ring reaches this far from the observer, in widths of its tiles. Just under one, so that
// the tiles it needs are the observer's tile and the eight around it.
const RING_REACH = 0.98;
// No land further than this (m) is looked at
export const MAX_RANGE = 400e3;
// A ring is never more tiles than this: Web Mercator stretches toward the poles, so a far ring
// at a high latitude can need a fourth row. Past this the ring makes do with coarser tiles.
const MAX_RING_TILES = 12;
// The most tiles that one horizon can ask for
export const MAX_TILES = RING_COUNT * MAX_RING_TILES;

// The skyline is never taken to be higher than this (degrees). Real land this steep, seen from
// 30 m or more away, would be a cliff face overhead.
const MAX_ALTITUDE = 75;

/* Lines of sight */

// The angle (radians) above level at which a point of the land is seen: it is `distance` m away
// along the ground and `height` m above sea level, and the eye is `eye` m above sea level. Level
// is square to the plumb line at the eye. Worked out on the refraction-corrected Earth, where
// light goes straight: the eye and the point are two points at their heights above a sphere,
// the angle distance / radius apart as seen from its center.
export function apparentAltitude(distance, height, eye) {
    return Math.atan(apparentTangent(distance, height, eye));
}

function apparentTangent(distance, height, eye) {
    const angle = distance / EFFECTIVE_RADIUS;
    return sightTangent(height, eye, Math.cos(angle), Math.sin(angle));
}

// The same from the cosine and the sine of the angle between the two plumb lines, which all
// the rays of a walk share at one distance (walkRays)
function sightTangent(height, eye, cosSight, sinSight) {
    const r = EFFECTIVE_RADIUS + height;
    // in the plane of the two plumb lines: how far the point is above the eye's level, over
    // how far out it is
    return (r * cosSight - (EFFECTIVE_RADIUS + eye)) / (r * sinSight);
}

// The place reached by going `distance` m from a latitude and longitude (degrees) along the
// great circle that leaves toward `azimuth` (degrees from north through east), on a sphere of
// the Earth's mean radius: { latitude, longitude } in degrees, the longitude not wrapped.
export function destination(latitude, longitude, azimuth, distance) {
    const sinLat = Math.sin(latitude * DEG);
    const cosLat = Math.cos(latitude * DEG);
    const sinArc = Math.sin(distance / EARTH_RADIUS);
    const cosArc = Math.cos(distance / EARTH_RADIUS);
    const sinLatThere = sineOfLatitudeAlong(sinLat, cosLat, Math.cos(azimuth * DEG), sinArc, cosArc);
    const turn = turnAlong(sinLat, cosLat, Math.sin(azimuth * DEG), sinArc, cosArc, sinLatThere);
    return { latitude: Math.asin(Math.max(-1, Math.min(1, sinLatThere))) / DEG, longitude: longitude + turn / DEG };
}

// The two halves of that, from the sines and cosines of the latitude left, of the azimuth left
// toward and of the arc gone (distance / EARTH_RADIUS): the sine of the latitude reached,
function sineOfLatitudeAlong(sinLat, cosLat, cosAzimuth, sinArc, cosArc) {
    return sinLat * cosArc + cosLat * sinArc * cosAzimuth;
}

// and how far east (radians) the longitude reached is of the one left
function turnAlong(sinLat, cosLat, sinAzimuth, sinArc, cosArc, sinLatThere) {
    return Math.atan2(sinAzimuth * sinArc * cosLat, cosArc - sinLat * sinLatThere);
}

/* Which tiles */

// The block of tiles of a zoom level that covers everything within `radius` m of a place:
// { zoom, x0, y0, columns, rows }. x0 is the west-most column, counted without wrapping, so it
// can be negative or run past the edge of the map where the block crosses the date line
// (TerrainGrid.tiles wraps it). Rows past the edges of the map, beyond 85 degrees, are left out.
function tileBlock(latitude, longitude, radius, zoom) {
    const size = 2 ** zoom;
    const reach = radius / EARTH_RADIUS;
    const north = Math.min(latitude + reach / DEG, MAX_TILE_LATITUDE);
    const south = Math.max(latitude - reach / DEG, -MAX_TILE_LATITUDE);
    // How far east and west a circle around the place reaches: more degrees of longitude than
    // of latitude away from the equator, and all the way round if a pole is inside it
    const sinTurn = Math.sin(reach) / Math.cos(latitude * DEG);
    const turn = Math.abs(latitude) + reach / DEG >= 90 || sinTurn >= 1 ? 180 : Math.asin(sinTurn) / DEG;

    const x0 = Math.floor(tileX(longitude - turn, zoom));
    const x1 = Math.floor(tileX(longitude + turn, zoom));
    const y0 = Math.min(size - 1, Math.max(0, Math.floor(tileY(north, zoom))));
    const y1 = Math.min(size - 1, Math.max(0, Math.floor(tileY(south, zoom))));
    return { zoom, x0, y0, columns: Math.min(x1 - x0 + 1, size), rows: y1 - y0 + 1 };
}

/* The rings of tiles that the horizon at a place (degrees) is worked out from, from the
 * innermost out. Each is
 *     { zoom, x0, y0, columns, rows, inner, outer, step }
 * the block of tiles it needs (tileBlock), the distances (m) from the observer between which
 * the rays read their heights from it, and how far apart along a ray (a pixel of its tiles).
 * null beyond the latitudes that the tiles cover. */
export function horizonPlan(latitude, longitude) {
    if (!(Math.abs(latitude) < MAX_TILE_LATITUDE)) {
        return null;
    }
    const finest = Math.round(Math.log2(tileGroundSize(latitude, 0) / TILE_SIZE / FINEST_PIXEL));
    const rings = [];
    let inner = 0;
    for (let k = 0; k < RING_COUNT && inner < MAX_RANGE; k++) {
        let zoom = Math.max(0, finest - k * ZOOM_STEP);
        const outer = Math.min(RING_REACH * tileGroundSize(latitude, zoom), MAX_RANGE);
        let block = tileBlock(latitude, longitude, outer, zoom);
        while (block.columns * block.rows > MAX_RING_TILES && zoom > 0) {
            zoom--;
            block = tileBlock(latitude, longitude, outer, zoom);
        }
        rings.push({ ...block, inner, outer, step: tileGroundSize(latitude, zoom) / TILE_SIZE });
        inner = outer;
    }
    return rings;
}

/* The heights of the land over a block of tiles (tileBlock), put together into one grid so that
 * a height can be read anywhere in it without minding where one tile ends and the next begins */
export class TerrainGrid {
    constructor({ zoom, x0, y0, columns, rows }) {
        this.zoom = zoom;
        this.x0 = x0;
        this.y0 = y0;
        this.columns = columns;
        this.rows = rows;
        this.width = columns * TILE_SIZE;
        this.height = rows * TILE_SIZE;
        this.heights = new Float32Array(this.width * this.height);
        // Which pixels are at or below sea level in the tiles (a byte each, 1 or 0), where the
        // tiles came with that (setTile); and which of those are sea, once that has been
        // worked out (markSea() in terrainSea.js). null until then: no sea is known of.
        this.low = null;
        this.sea = null;
    }

    // The tiles the grid is made of, as [{ zoom, x, y, column, row }]: x and y name the tile
    // (x wrapped around the date line), column and row are where it goes in the grid
    tiles() {
        const size = 2 ** this.zoom;
        const tiles = [];
        for (let row = 0; row < this.rows; row++) {
            for (let column = 0; column < this.columns; column++) {
                const x = ((this.x0 + column) % size + size) % size;
                tiles.push({ zoom: this.zoom, x, y: this.y0 + row, column, row });
            }
        }
        return tiles;
    }

    // Put a tile's heights (terrainTile.js) in their place, and with them, if they are given,
    // which of its pixels are at or below sea level (`low`, as terrariumHeights fills it in)
    setTile(column, row, heights, low = null) {
        if (low !== null && this.low === null) {
            this.low = new Uint8Array(this.width * this.height);
        }
        for (let y = 0; y < TILE_SIZE; y++) {
            const to = (row * TILE_SIZE + y) * this.width + column * TILE_SIZE;
            this.heights.set(heights.subarray(y * TILE_SIZE, (y + 1) * TILE_SIZE), to);
            if (low !== null) {
                this.low.set(low.subarray(y * TILE_SIZE, (y + 1) * TILE_SIZE), to);
            }
        }
    }

    // The height (m) at a place given in tiles across and down the whole map at this zoom
    // (tileX and tileY, x counted without wrapping like x0), interpolated between the four
    // pixels around it. NaN outside the grid.
    heightAt(x, y) {
        const column = x - this.x0;
        const row = y - this.y0;
        if (!(column >= 0 && column <= this.columns && row >= 0 && row <= this.rows)) {
            return NaN;
        }
        // a pixel's height is the height at its middle; at the edges, the last pixel's
        const px = Math.min(this.width - 1, Math.max(0, column * TILE_SIZE - 0.5));
        const py = Math.min(this.height - 1, Math.max(0, row * TILE_SIZE - 0.5));
        const i = Math.min(this.width - 2, Math.floor(px));
        const j = Math.min(this.height - 2, Math.floor(py));
        const fx = px - i;
        const fy = py - j;
        const h = this.heights;
        const o = j * this.width + i;
        const top = h[o] + (h[o + 1] - h[o]) * fx;
        const bottom = h[o + this.width] + (h[o + this.width + 1] - h[o + this.width]) * fx;
        return top + (bottom - top) * fy;
    }

    // How much of the ground at a place (x and y as heightAt) is sea, 0 to 1: read between the
    // four pixels around it as a height is. 0 outside the grid, and where no sea is known of.
    seaAt(x, y) {
        const column = x - this.x0;
        const row = y - this.y0;
        if (this.sea === null || !(column >= 0 && column <= this.columns && row >= 0 && row <= this.rows)) {
            return 0;
        }
        const px = Math.min(this.width - 1, Math.max(0, column * TILE_SIZE - 0.5));
        const py = Math.min(this.height - 1, Math.max(0, row * TILE_SIZE - 0.5));
        const i = Math.min(this.width - 2, Math.floor(px));
        const j = Math.min(this.height - 2, Math.floor(py));
        const fx = px - i;
        const fy = py - j;
        const s = this.sea;
        const o = j * this.width + i;
        const top = s[o] + (s[o + 1] - s[o]) * fx;
        const bottom = s[o + this.width] + (s[o + this.width + 1] - s[o + this.width]) * fx;
        return top + (bottom - top) * fy;
    }
}

/* Walking the rays */

/* Walks a ray outward along the ground from a place (degrees) in each of `count` directions,
 * evenly spaced from north through east, the first due north, over the heights of the land
 * around the place: grids holds a filled TerrainGrid for each ring of horizonPlan(latitude,
 * longitude), in the same order. A ray is stepped through each ring a pixel of its tiles at a
 * time, and at each step
 *     visit(ray, ring, distance, height, tangent, x, y, sinLatitude, turn)
 * is called, a ray's steps in order of distance (and every ray's step at one distance before
 * any at the next):
 * ray: which direction, from 0; ring: the index of the ring the height was read from
 * distance: how far along the ground (m); height: of the land there (m above sea level)
 * tangent: of the angle above level at which the land there is seen (apparentAltitude) from
 *     `eye` m above sea level at the place
 * x, y: where that is in the ring's grid (TerrainGrid.heightAt)
 * sinLatitude, turn: the sine of the latitude there, and how far east (radians) its longitude
 *     is of the place's
 * Steps past the edge of the map (beyond 85 degrees), where nothing is known, are left out. */
export function walkRays(latitude, longitude, rings, grids, count, eye, visit) {
    const sinLat = Math.sin(latitude * DEG);
    const cosLat = Math.cos(latitude * DEG);
    const sinAzimuth = new Float64Array(count);
    const cosAzimuth = new Float64Array(count);
    for (let b = 0; b < count; b++) {
        sinAzimuth[b] = Math.sin(b / count * TWO_PI);
        cosAzimuth[b] = Math.cos(b / count * TWO_PI);
    }

    for (let k = 0; k < rings.length; k++) {
        const ring = rings[k];
        const grid = grids[k];
        const size = 2 ** ring.zoom;
        const xObserver = tileX(longitude, ring.zoom);
        const steps = Math.floor((ring.outer - ring.inner) / ring.step);
        for (let s = 1; s <= steps; s++) {
            const distance = ring.inner + s * ring.step;
            // along the ground on the true Earth; the line of sight on the refracted one
            const sinArc = Math.sin(distance / EARTH_RADIUS);
            const cosArc = Math.cos(distance / EARTH_RADIUS);
            const sinSight = Math.sin(distance / EFFECTIVE_RADIUS);
            const cosSight = Math.cos(distance / EFFECTIVE_RADIUS);
            for (let b = 0; b < count; b++) {
                // the place this far along the ray, in tiles
                const sinLatThere = sineOfLatitudeAlong(sinLat, cosLat, cosAzimuth[b], sinArc, cosArc);
                const turn = turnAlong(sinLat, cosLat, sinAzimuth[b], sinArc, cosArc, sinLatThere);
                const x = xObserver + turn / TWO_PI * size;
                const y = tileYFromSine(sinLatThere, ring.zoom);
                const there = grid.heightAt(x, y);
                // past the edge of the map: nothing known, taken as nothing there
                if (Number.isNaN(there)) continue;
                visit(b, k, distance, there, sightTangent(there, eye, cosSight, sinSight), x, y, sinLatThere, turn);
            }
        }
    }
}

/* The horizon */

/* The horizon around a place (degrees) from the heights of the land around it: grids holds a
 * filled TerrainGrid for each ring of horizonPlan(latitude, longitude), in the same order.
 * Returns
 *     { latitude, longitude, height, eyeHeight, sines, distances }
 * height: of the ground at the place (m above sea level); the eye is eyeHeight above that
 * sines: for each of `bins` directions from north through east, the sine of the altitude of
 *     the skyline there, as a Float32Array (see horizonSineAt for why sines)
 * distances: how far away (m) the land that makes the skyline in each direction is
 */
export function horizonFromGrids(latitude, longitude, rings, grids, { bins = AZIMUTH_BINS, eyeHeight = EYE_HEIGHT } = {}) {
    const height = grids[0].heightAt(tileX(longitude, rings[0].zoom), tileY(latitude, rings[0].zoom));
    if (!Number.isFinite(height)) {
        throw new Error('no height for the observer');
    }

    // the highest tangent of the altitude found along each ray so far, and where
    const tangents = new Float64Array(bins).fill(-Infinity);
    const distances = new Float32Array(bins);
    walkRays(latitude, longitude, rings, grids, bins, height + eyeHeight, (b, ring, distance, there, tangent) => {
        if (tangent > tangents[b]) {
            tangents[b] = tangent;
            distances[b] = distance;
        }
    });

    const highest = Math.tan(MAX_ALTITUDE * DEG);
    const sines = new Float32Array(bins);
    for (let b = 0; b < bins; b++) {
        // a ray with no land along it at all is left level
        const tangent = tangents[b] === -Infinity ? 0 : Math.min(tangents[b], highest);
        sines[b] = tangent / Math.hypot(1, tangent);
    }
    return { latitude, longitude, height, eyeHeight, sines, distances };
}

/* The heights of the land around a place (degrees), as { rings, grids, tiles }: the rings of
 * horizonPlan(latitude, longitude), a filled TerrainGrid for each, and how many tiles that
 * took. The tiles are fetched with loadTile(zoom, x, y), which gives a promise of a tile's
 * heights (terrainTile.js), or of { heights, low } to say as well which of its pixels are at
 * or below sea level (TerrainGrid.setTile). The tile the observer stands on is asked for first,
 * by itself, so that when the tiles can't be had (no network, say) one request fails rather
 * than dozens. Rejects if any tile can't be had: a horizon with a hole in it would be worse
 * than the level one. */
export async function loadTerrainGrids(latitude, longitude, loadTile) {
    const rings = horizonPlan(latitude, longitude);
    if (rings === null) {
        throw new Error('there are no terrain tiles this near the poles');
    }
    const grids = rings.map((ring) => new TerrainGrid(ring));

    const wanted = [];
    grids.forEach((grid) => {
        for (const tile of grid.tiles()) {
            wanted.push({ grid, tile });
        }
    });
    const fill = async ({ grid, tile }) => {
        const loaded = await loadTile(tile.zoom, tile.x, tile.y);
        grid.setTile(tile.column, tile.row, loaded.heights ?? loaded, loaded.low ?? null);
    };

    const x = Math.floor(tileX(longitude, rings[0].zoom)) - rings[0].x0;
    const y = Math.floor(tileY(latitude, rings[0].zoom)) - rings[0].y0;
    const first = wanted.findIndex(({ grid, tile }) => grid === grids[0] && tile.column === x && tile.row === y);
    if (first >= 0) {
        await fill(wanted.splice(first, 1)[0]);
    }
    await Promise.all(wanted.map(fill));

    return { rings, grids, tiles: wanted.length + (first >= 0 ? 1 : 0) };
}

// The horizon around a place (degrees), as horizonFromGrids, fetching the tiles it needs as
// loadTerrainGrids does
export async function terrainHorizon(latitude, longitude, loadTile, options) {
    const { rings, grids, tiles } = await loadTerrainGrids(latitude, longitude, loadTile);
    return { ...horizonFromGrids(latitude, longitude, rings, grids, options), tiles };
}

/* Reading the horizon */

/* The sine of the altitude of the horizon toward an azimuth (radians from north through east,
 * any number of turns), from the sines for evenly spaced directions that horizonFromGrids gives:
 * a straight line between the two directions on either side.
 *
 * Sines rather than angles because that is what the horizon is compared with: something in the
 * direction of a unit vector d is above the horizon when d . up, the sine of its altitude, is
 * at least this. The shaders read the same numbers the same way (shaders/skyview/
 * terrainHorizon.glsl), so that what is drawn and what the page says is up agree. */
export function horizonSineAt(sines, azimuth) {
    const bins = sines.length;
    const turns = azimuth / TWO_PI;
    const x = (turns - Math.floor(turns)) * bins;
    // x can round up to bins for an azimuth a hair under a whole turn
    const i = Math.floor(x) % bins;
    const j = (i + 1) % bins;
    return sines[i] + (sines[j] - sines[i]) * (x - Math.floor(x));
}

// The lowest and the highest points of a horizon's skyline, for a look at what was worked out:
// { min, max }, each { altitude, azimuth } in degrees
export function horizonExtremes(sines) {
    let low = 0;
    let high = 0;
    for (let b = 1; b < sines.length; b++) {
        if (sines[b] < sines[low]) low = b;
        if (sines[b] > sines[high]) high = b;
    }
    const at = (b) => ({ altitude: Math.asin(sines[b]) / DEG, azimuth: b * 360 / sines.length });
    return { min: at(low), max: at(high) };
}
