/* terrainPanorama.js - a picture of the land around the observer of the sky view, for the
 * ground to be lit by
 *
 * The horizon (terrainHorizon.js) says where the land ends and the sky begins. This says what
 * is seen below that edge: for every direction the observer can look in that meets the land,
 * how far away the land there is and which way it faces. With those two things the ground's
 * shader (shaders/skyview/groundFragment.glsl) can light the land as the Sun moves, with a
 * few texture lookups per pixel and no walking of rays: a slope turned toward the Sun is
 * bright and one turned away is dark, and a far ridge is paler and bluer than a near one, by
 * the air in between. Nothing about the Sun is in the picture, so it is made once for a place
 * (in terrainWorker.js, in about a fifth of a second).
 *
 * How it is made. The rays that the horizon is worked out from are walked again (walkRays),
 * PANORAMA_COLUMNS of them. Along a ray the land is seen exactly where it stands higher against
 * the sky than everything nearer: so each stretch of ground that raises the highest angle so
 * far is in view, between the old highest angle and the new one, and the picture's column for
 * that ray is filled in from the bottom up as the ray goes out. A pixel of the picture takes in
 * a small range of angles, and holds the average of the land seen within it: a flat plain far
 * off is many steps of the ray squeezed into one pixel, and a slope facing the observer is one
 * step spread over several.
 *
 * The picture has three parts, all small textures of bytes (which every WebGL2 device can
 * filter, unlike float textures):
 *
 *   surface   PANORAMA_COLUMNS x PANORAMA_ROWS, 4 bytes to a pixel (1.8 MB): the east and
 *             north components of the unit normal of the land (encodeLean), in the observer's
 *             own frame; how far away the land is (encodeDistance); and how much of the sky's
 *             light the land's own horizons leave it (0 to 1 as 0 to 255: less in a valley).
 *   shadow    SHADOW_COLUMNS x SHADOW_ROWS, 8 bytes to a pixel (0.9 MB), as two pictures of 4
 *             bytes one above the other: for the land seen there, how high its own horizon
 *             stands (the sine of the altitude, 0 to 1 as 0 to 255) toward each of
 *             SHADOW_SECTORS directions of the compass, the first due north. The Sun lights
 *             that land when it is above that horizon, so this is where the shadows that
 *             mountains cast come from. It is coarser than the surface, since shadows are soft.
 *   water     as many pixels as the surface, a byte each (0.5 MB): how much of what is seen
 *             there is sea (terrainSea.js), 0 to 1 as 0 to 255, which the shader draws as
 *             water. The sea is in the other two parts as well, as level land at height 0.
 *
 * The columns go round from north through east, the first due north, as the horizon's do. The
 * rows go from `top` (an altitude just above the highest point of the skyline, different for
 * each place) down to straight below the observer. They are closest together at the top and
 * spread out below (panoramaRow): about a fifth of a degree apart down to ROW_SPREAD below the
 * top, where the far land is, and wider toward the observer's feet, where a degree is a few
 * centimeters of ground. Above the skyline of its column, a pixel holds the skyline itself
 * (the furthest land seen that way), so that the shader, reading between a column and its
 * higher neighbor, never reads sky. Where the ground ends against the sky is not this
 * picture's business: that edge is the horizon's, and is drawn from it alone.
 *
 * What the shadows are good for. The land's horizons are known toward eight directions, from a
 * walk in long steps over tiles coarser than the land's own, so a shadow's edge is right to a
 * few degrees of the Sun's height, and small things cast none. That shows where the Sun is
 * seen to go behind a mountain while the ground around the observer should darken with it: so
 * near the observer the shader uses the observer's own horizon instead, which is exact.
 *
 * Where there is no terrain (no tiles yet, or none to be had) the same picture is made of a
 * level plain seen from eye height (levelPanorama), so the shader needs no other case.
 *
 * Nothing here touches the DOM or three.js, so it can be tested with `npm test`.
 */
import { TILE_SIZE, tileX, tileY, tileGroundSize } from './terrainTile.js';
import { EYE_HEIGHT, EFFECTIVE_RADIUS, walkRays, destination } from './terrainHorizon.js';

const DEG = Math.PI / 180;
const TWO_PI = 2 * Math.PI;

// The surface picture's size. The columns are twice the horizon's directions (a quarter of a
// degree, the finest that the tiles show anywhere along a ray); every other one is a ray of
// the horizon's.
export const PANORAMA_COLUMNS = 1440;
export const PANORAMA_ROWS = 320;
// The rows are evenly spaced for about this far (radians) below the top, and further apart
// beyond (see panoramaRow)
export const ROW_SPREAD = 25 * DEG;
// The top row starts this far (radians) above the highest point of the skyline
const TOP_MARGIN = 0.25 * DEG;

// The shadow picture's size, and how many directions of the compass each pixel has a horizon
// for
export const SHADOW_COLUMNS = 720;
export const SHADOW_ROWS = 160;
export const SHADOW_SECTORS = 8;

// Distances are kept between these (m), on a logarithmic scale: a step of a byte is 4%. Nearer
// than the first, the air in between makes no difference to anything.
export const NEAREST = 10;
export const FARTHEST = 500e3;

// Toward its outer edge, over this share of its width, a ring's slopes are blended into those
// of the next ring out, which are smoother (its pixels are four times larger): otherwise the
// change shows as a line across a hillside
const RING_BLEND = 0.25;

// The land's own horizons are looked for out to this far (m) from it, in steps that grow by
// SHADOW_GROWTH each time, starting from a pixel of the tiles,
const SHADOW_REACH = 100e3;
const SHADOW_GROWTH = 1.5;
// and from no nearer the land than this many times the width of ground that a pixel of the
// shadow picture takes in there
const SHADOW_CLEARANCE = 1.5;

// The picture has sea in it if this much (of 255) of any one pixel of the land in view is
// sea: a little under the half at which the shader's shore is drawn (SHORE in
// shaders/skyview/sea.glsl). Less than that everywhere, as where all that shows of the sea is
// a sliver along a far horizon, a tenth of a degree deep, and no water is drawn: the shader
// doesn't look for any.
const SEA_IN_VIEW = 112;

/* The rows */

// The scale of the rows of a picture whose top is at `top` (radians): asinh(below /
// ROW_SPREAD) runs from 0 at the top to 1 / scale straight down
export function panoramaRowScale(top) {
    return 1 / Math.asinh((top + Math.PI / 2) / ROW_SPREAD);
}

// Where an altitude (radians) falls down the rows of a picture, as a fraction: 0 at `top`, 1
// straight down, clamped to that range. Times the number of rows, the whole part is the row
// and the rest the place within it. The shader does the same sum (groundFragment.glsl).
export function panoramaRow(top, altitude) {
    const below = top - altitude;
    return below <= 0 ? 0 : Math.min(1, Math.asinh(below / ROW_SPREAD) * panoramaRowScale(top));
}

// The other way: the altitude (radians) at a fraction of the way down the rows
export function panoramaAltitude(top, fraction) {
    return top - ROW_SPREAD * Math.sinh(fraction / panoramaRowScale(top));
}

/* The bytes */

// A distance (m) as a byte, and back
export function encodeDistance(distance) {
    return encodeLogDistance(Math.log(distance));
}

// The same from the natural logarithm of the distance, which is what the picture's pixels
// are averages of
function encodeLogDistance(logDistance) {
    const fraction = (logDistance - Math.log(NEAREST)) / Math.log(FARTHEST / NEAREST);
    return Math.round(255 * Math.min(1, Math.max(0, fraction)));
}

export function decodeDistance(byte) {
    return NEAREST * Math.exp(byte / 255 * Math.log(FARTHEST / NEAREST));
}

// The east or north component of a unit normal, -1 to 1, as a byte, and back. The square root
// is kept, with its sign: most land is nearly level, and there the brightness under a low Sun
// turns on small differences in a normal that is nearly straight up, which this keeps (a step
// of a byte is 0.001 degrees of slope for level ground, and half a degree at 15 degrees).
export function encodeLean(component) {
    return Math.round(127.5 + 127.5 * Math.sign(component) * Math.sqrt(Math.abs(component)));
}

export function decodeLean(byte) {
    const root = byte / 127.5 - 1;
    return root * Math.abs(root);
}

/* The slope of the land */

// slopeAt() and toObserverFrame() leave their answers here, so as not to make an object for
// each of a million steps
let slopeEast = 0;
let slopeNorth = 0;
let normalEast = 0;
let normalNorth = 0;
let normalUp = 0;

// How fast the land rises toward the east and the north (m per m) at a place in a grid (x and
// y as TerrainGrid.heightAt), where a pixel of the grid is `pixel` m wide: from the heights a
// pixel away on either side. Level where those aren't known.
function slopeAt(grid, x, y, pixel) {
    const p = 1 / TILE_SIZE;
    const east = grid.heightAt(x + p, y) - grid.heightAt(x - p, y);
    const south = grid.heightAt(x, y + p) - grid.heightAt(x, y - p);
    slopeEast = Number.isNaN(east) ? 0 : east / (2 * pixel);
    slopeNorth = Number.isNaN(south) ? 0 : -south / (2 * pixel);
}

// The unit normal of land with those slopes, turned from the frame of the place where the
// land is (east, north and up there) into the observer's, who is at the latitude with this
// sine and cosine: the land's place has the sine of latitude sinThere and is `turn` radians
// of longitude to the east. Far land leans away over the curve of the Earth, by a degree for
// every 111 km, which matters to how a low Sun lights it.
function toObserverFrame(sinLat, cosLat, sinThere, turn) {
    const length = Math.hypot(slopeEast, slopeNorth, 1);
    const e = -slopeEast / length;
    const n = -slopeNorth / length;
    const u = 1 / length;
    const cosThere = Math.sqrt(Math.max(0, 1 - sinThere * sinThere));
    const sinTurn = Math.sin(turn);
    const cosTurn = Math.cos(turn);
    // in axes fixed to the Earth: x out of the equator at the observer's longitude, y east
    // of that, z toward the north pole
    const x = -e * sinTurn - n * sinThere * cosTurn + u * cosThere * cosTurn;
    const y = e * cosTurn - n * sinThere * sinTurn + u * cosThere * sinTurn;
    const z = n * cosThere + u * sinThere;
    normalEast = y;
    normalNorth = -sinLat * x + cosLat * z;
    normalUp = cosLat * x + sinLat * z;
}

/* The picture */

/* The picture of the land around a place (degrees), from the heights of the land around it
 * (rings and grids as for horizonFromGrids) and the horizon worked out from them (what
 * horizonFromGrids returned, for the same eye height). Returns
 *     { top, columns, rows, surface, shadowColumns, shadowRows, shadow, water, sea }
 * top: the altitude (radians) of the top of the first row (see panoramaRow)
 * surface: columns x rows pixels of 4 bytes, row by row from the top, each row from north
 *     through east: [encodeLean(east), encodeLean(north), encodeDistance(distance), open sky]
 * shadow: shadowColumns x (2 x shadowRows) pixels of 4 bytes: the first shadowRows rows hold
 *     the land's horizons toward the first four sectors, the rest toward the other four
 * water: columns x rows bytes, laid out as the surface: how much of the pixel is sea, where
 *     the grids have their sea marked (markSea() in terrainSea.js), and 0 otherwise
 * sea: whether any sea is in view (a pixel of the land seen, at least SEA_IN_VIEW of which is)
 */
export function terrainPanorama(latitude, longitude, rings, grids, horizon, {
    columns = PANORAMA_COLUMNS, rows = PANORAMA_ROWS, shadowColumns = SHADOW_COLUMNS, shadowRows = SHADOW_ROWS
} = {}) {
    const eye = horizon.height + horizon.eyeHeight;
    let highest = -1;
    for (let b = 0; b < horizon.sines.length; b++) {
        highest = Math.max(highest, horizon.sines[b]);
    }
    const top = Math.asin(highest) + TOP_MARGIN;
    const perRow = rows * panoramaRowScale(top);
    // the tangent of the altitude at the top of each row, and of the bottom of the last
    const edges = new Float64Array(rows + 1);
    for (let j = 0; j <= rows; j++) {
        edges[j] = Math.tan(Math.max(panoramaAltitude(top, j / rows), -89.99 * DEG));
    }
    const rowOf = (tangent) => {
        const below = top - Math.atan(tangent);
        return below <= 0 ? 0 : Math.min(rows, perRow * Math.asinh(below / ROW_SPREAD));
    };

    const sinLat = Math.sin(latitude * DEG);
    const cosLat = Math.cos(latitude * DEG);
    // a pixel of each ring's tiles at the equator (m): narrower by the cosine of the latitude
    const pixels = rings.map((ring) => tileGroundSize(0, ring.zoom) / TILE_SIZE);

    // The normal of the land at a step of a ray, as walkRays gives the step, in the
    // observer's frame: left in normalEast, normalNorth and normalUp
    const normalAt = (k, distance, x, y, sinThere, turn) => {
        const ring = rings[k];
        const cosThere = Math.sqrt(Math.max(0, 1 - sinThere * sinThere));
        slopeAt(grids[k], x, y, pixels[k] * cosThere);
        const outward = (distance - ring.inner) / (ring.outer - ring.inner);
        if (k + 1 < rings.length && outward > 1 - RING_BLEND) {
            const east = slopeEast;
            const north = slopeNorth;
            const zoom = 2 ** (rings[k + 1].zoom - ring.zoom);
            slopeAt(grids[k + 1], x * zoom, y * zoom, pixels[k + 1] * cosThere);
            const t = (outward - (1 - RING_BLEND)) / RING_BLEND;
            const blend = t * t * (3 - 2 * t);
            slopeEast = east + (slopeEast - east) * blend;
            slopeNorth = north + (slopeNorth - north) * blend;
        }
        toObserverFrame(sinLat, cosLat, sinThere, turn);
    };

    // Along each ray so far: the highest tangent of the altitude and the row that is at, and
    // the last step: its distance, its height above the eye's level as seen (the tangent times
    // the distance, which is a straight line between two steps), and where it was, to work its
    // normal out from if the next step turns out to be in view (most steps are hidden, and
    // need none). The ray starts on the ground under the eye.
    const highestTangent = new Float64Array(columns).fill(-Infinity);
    const highestRow = new Float64Array(columns).fill(rows);
    const lastDistance = new Float64Array(columns);
    const lastRise = new Float64Array(columns).fill(-horizon.eyeHeight);
    const lastRing = new Uint8Array(columns);
    const lastX = new Float64Array(columns).fill(tileX(longitude, rings[0].zoom));
    const lastY = new Float64Array(columns).fill(tileY(latitude, rings[0].zoom));
    const lastSine = new Float64Array(columns).fill(sinLat);
    const lastTurn = new Float64Array(columns);
    const lastNormal = new Float32Array(columns * 3);
    const lastHasNormal = new Uint8Array(columns);
    // (how much of the ground at that step is sea: kept and worked out with its normal)
    const lastSea = new Float32Array(columns).fill(grids[0].seaAt(lastX[0], lastY[0]));
    // and how far away the land that stands highest is: the skyline
    const skylineDistance = new Float64Array(columns);

    // For each pixel: how much of it has been filled in, and the sums over that of the normal,
    // of the logarithm of the distance and of the share that is sea; and the distance of the
    // one stretch of ground that fills the most of it, for the shadows
    const weights = new Float32Array(columns * rows);
    const sums = new Float32Array(columns * rows * 4);
    const seaSums = new Float32Array(columns * rows);
    const mostWeight = new Float32Array(columns * rows);
    const mostDistance = new Float32Array(columns * rows);

    walkRays(latitude, longitude, rings, grids, columns, eye, (c, k, distance, height, tangent, x, y, sinThere, turn) => {
        const rise = tangent * distance;
        const bottom = highestRow[c];
        // in view where it stands above everything nearer; nothing to fill in once the ray
        // has reached the top of the picture
        if (tangent > highestTangent[c] && bottom > 0) {
            if (lastHasNormal[c] === 0) {
                normalAt(lastRing[c], lastDistance[c], lastX[c], lastY[c], lastSine[c], lastTurn[c]);
                lastNormal[c * 3] = normalEast;
                lastNormal[c * 3 + 1] = normalNorth;
                lastNormal[c * 3 + 2] = normalUp;
                lastSea[c] = grids[lastRing[c]].seaAt(lastX[c], lastY[c]);
            }
            normalAt(k, distance, x, y, sinThere, turn);
            const seaHere = grids[k].seaAt(x, y);

            // The stretch of ground from the last step to this one is seen between the highest
            // angle so far and this step's: share it out among the rows that takes in
            const from = rowOf(tangent);
            const d0 = lastDistance[c];
            const z0 = lastRise[c];
            const e0 = lastNormal[c * 3];
            const n0 = lastNormal[c * 3 + 1];
            const u0 = lastNormal[c * 3 + 2];
            const s0 = lastSea[c];
            for (let j = Math.floor(from); j < bottom; j++) {
                const a = Math.max(from, j);
                const b = Math.min(bottom, j + 1);
                const weight = b - a;
                if (weight <= 0) continue;
                // the line of sight through the middle of that part of the row meets the
                // stretch this far along it, 0 at the last step and 1 at this one
                const sight = edges[j] + (edges[j + 1] - edges[j]) * ((a + b) / 2 - j);
                const along = Math.min(1, Math.max(0, (sight * d0 - z0) / ((rise - z0) - sight * (distance - d0))));
                const there = Math.max(NEAREST, d0 + along * (distance - d0));
                const i = j * columns + c;
                weights[i] += weight;
                sums[i * 4] += weight * (e0 + (normalEast - e0) * along);
                sums[i * 4 + 1] += weight * (n0 + (normalNorth - n0) * along);
                sums[i * 4 + 2] += weight * (u0 + (normalUp - u0) * along);
                sums[i * 4 + 3] += weight * Math.log(there);
                seaSums[i] += weight * (s0 + (seaHere - s0) * along);
                if (weight > mostWeight[i]) {
                    mostWeight[i] = weight;
                    mostDistance[i] = there;
                }
            }
            highestTangent[c] = tangent;
            highestRow[c] = from;
            skylineDistance[c] = distance;
            lastNormal[c * 3] = normalEast;
            lastNormal[c * 3 + 1] = normalNorth;
            lastNormal[c * 3 + 2] = normalUp;
            lastSea[c] = seaHere;
            lastHasNormal[c] = 1;
        } else {
            lastHasNormal[c] = 0;
            if (tangent > highestTangent[c]) {
                highestTangent[c] = tangent;
            }
        }
        lastDistance[c] = distance;
        lastRise[c] = rise;
        lastRing[c] = k;
        lastX[c] = x;
        lastY[c] = y;
        lastSine[c] = sinThere;
        lastTurn[c] = turn;
    });

    // The pixels' bytes. Above its skyline a column holds the skyline itself, the furthest
    // land seen along the ray, so that just under the skyline the picture runs out to that
    // (the skyline's own pixel is the average of all it takes in, some of it much nearer). A
    // pixel that nothing filled lower down (where the map ran out) takes what the one below has.
    // The water goes the same way: sky above a skyline that is the sea's horizon is water.
    const surface = new Uint8Array(columns * rows * 4);
    const water = new Uint8Array(columns * rows);
    let sea = false;
    for (let c = 0; c < columns; c++) {
        const seen = skylineDistance[c] > 0;
        const skyline = [
            encodeLean(seen ? lastNormal[c * 3] : 0),
            encodeLean(seen ? lastNormal[c * 3 + 1] : 0),
            encodeDistance(seen ? skylineDistance[c] : NEAREST)
        ];
        const skylineWater = seen ? Math.round(255 * lastSea[c]) : 0;
        let below = -1;
        for (let j = rows - 1; j >= 0; j--) {
            const i = j * columns + c;
            const o = i * 4;
            if (weights[i] > 0) {
                const length = Math.hypot(sums[o], sums[o + 1], sums[o + 2]) || 1;
                surface[o] = encodeLean(sums[o] / length);
                surface[o + 1] = encodeLean(sums[o + 1] / length);
                surface[o + 2] = encodeLogDistance(sums[o + 3] / weights[i]);
                water[i] = Math.round(255 * Math.min(1, seaSums[i] / weights[i]));
            } else if (j < Math.floor(highestRow[c]) || below < 0) {
                surface.set(skyline, o);
                water[i] = skylineWater;
                mostDistance[i] = Math.max(NEAREST, skylineDistance[c]);
            } else {
                surface[o] = surface[below];
                surface[o + 1] = surface[below + 1];
                surface[o + 2] = surface[below + 2];
                water[i] = water[below / 4];
                mostDistance[i] = mostDistance[below / 4];
            }
            // (only what is seen counts: not the skyline repeated above itself)
            sea ||= weights[i] > 0 && water[i] >= SEA_IN_VIEW;
            below = o;
        }
    }

    const { shadow, open } = landHorizons(latitude, longitude, rings, grids, mostDistance, columns, rows, shadowColumns, shadowRows);

    // How much of the sky is open to the land goes in the surface picture's fourth byte, read
    // between the four pixels of the coarser shadow picture around each of its own
    for (let j = 0; j < rows; j++) {
        const y = Math.min(shadowRows - 1, Math.max(0, (j + 0.5) * shadowRows / rows - 0.5));
        const j0 = Math.max(0, Math.min(shadowRows - 2, Math.floor(y)));
        const j1 = Math.min(shadowRows - 1, j0 + 1);
        const fy = y - j0;
        for (let c = 0; c < columns; c++) {
            const x = c * shadowColumns / columns;
            const c0 = Math.floor(x) % shadowColumns;
            const c1 = (c0 + 1) % shadowColumns;
            const fx = x - Math.floor(x);
            const upper = open[j0 * shadowColumns + c0] + (open[j0 * shadowColumns + c1] - open[j0 * shadowColumns + c0]) * fx;
            const lower = open[j1 * shadowColumns + c0] + (open[j1 * shadowColumns + c1] - open[j1 * shadowColumns + c0]) * fx;
            surface[(j * columns + c) * 4 + 3] = Math.round(upper + (lower - upper) * fy);
        }
    }
    return { top, columns, rows, surface, shadowColumns, shadowRows, shadow, water, sea };
}

/* The shadow picture (see the top of the file): for the land seen at each of its pixels, the
 * sine of the altitude of that land's own horizon toward each of SHADOW_SECTORS directions.
 * distances holds how far away the land seen at each pixel of the surface picture is.
 *
 * From the land's place a ray is walked toward each direction, in steps that grow with the
 * distance gone, reading the heights from coarser tiles as the steps get longer (a ring's
 * tiles cover everything inside the ring as well), and the highest angle found is the
 * horizon. That leaves out what a finer walk would find between the steps: a shadow's edge is
 * right to a few degrees of the Sun's height, and is drawn soft to match.
 *
 * Returns { shadow, open }: the picture, and for each of its pixels (shadowColumns x
 * shadowRows of them) how much of the sky's light the horizons leave the land, 0 to 255: a
 * level surface under an even sky gets the cosine squared of the horizon's altitude of it,
 * from each direction. */
function landHorizons(latitude, longitude, rings, grids, distances, columns, rows, shadowColumns, shadowRows) {
    const shadow = new Uint8Array(shadowColumns * shadowRows * 2 * 4);
    const open = new Uint8Array(shadowColumns * shadowRows);
    const sectorSin = new Float64Array(SHADOW_SECTORS);
    const sectorCos = new Float64Array(SHADOW_SECTORS);
    for (let m = 0; m < SHADOW_SECTORS; m++) {
        sectorSin[m] = Math.sin(m / SHADOW_SECTORS * TWO_PI);
        sectorCos[m] = Math.cos(m / SHADOW_SECTORS * TWO_PI);
    }
    // nothing stands higher than this (m), so a walk can stop once that couldn't raise the horizon
    let summit = 0;
    for (const grid of grids) {
        const heights = grid.heights;
        for (let i = 0; i < heights.length; i++) {
            if (heights[i] > summit) summit = heights[i];
        }
    }
    if (summit === 0) {
        // the open sea: nothing stands anywhere
        return { shadow, open: open.fill(255) };
    }
    const last = rings.length - 1;
    const drop = 1 / (2 * EFFECTIVE_RADIUS);
    // the land's place in each ring's grid, tiles to the meter there, and its height there
    const px = new Float64Array(rings.length);
    const py = new Float64Array(rings.length);
    const perMeter = new Float64Array(rings.length);
    const base = new Float64Array(rings.length);
    const sines = new Uint8Array(SHADOW_SECTORS);
    // tiles across the whole map in each ring: a place in tiles of zoom 0, times this, is in the ring's
    const tilesAcross = rings.map((ring) => 2 ** ring.zoom);

    for (let cs = 0; cs < shadowColumns; cs++) {
        const azimuth = cs / shadowColumns * 360;
        // the surface picture's column in the same direction
        const c = Math.round(cs * columns / shadowColumns) % columns;
        let worked = -1;
        let openness = 255;
        for (let rs = shadowRows - 1; rs >= 0; rs--) {
            // the land seen at the middle of this pixel
            const j = Math.min(rows - 1, Math.floor((rs + 0.5) * rows / shadowRows));
            const distance = distances[j * columns + c];
            // the same land as the pixel below (as all of them are at the observer's feet,
            // and above the skyline): the same horizons
            if (!(Math.abs(distance - worked) <= 0.02 * worked)) {
                worked = distance;
                sines.fill(0);
                openness = 255;
                const place = destination(latitude, longitude, azimuth, distance);
                const x = tileX(place.longitude, 0);
                const y = tileY(place.latitude, 0);
                const ground = tileGroundSize(place.latitude, 0);
                let k = 0;
                while (k < last && distance > rings[k].outer) k++;
                const height = grids[k].heightAt(x * tilesAcross[k], y * tilesAcross[k]);
                if (!Number.isNaN(height)) {
                    for (let l = k; l <= last; l++) {
                        px[l] = x * tilesAcross[l];
                        py[l] = y * tilesAcross[l];
                        perMeter[l] = tilesAcross[l] / ground;
                        // Coarser tiles smooth the land: where that lifts the land's own place
                        // (in a gully, say), heights read from them are measured from the
                        // lifted place, or the smoothing alone would cast a shadow
                        const smoothed = grids[l].heightAt(px[l], py[l]);
                        base[l] = Number.isNaN(smoothed) ? height : Math.max(height, smoothed);
                    }
                    // What stands nearer the land than about the width of ground this pixel
                    // takes in can only shade a part of it: that is left to the slope's own
                    // shading, or it shows as specks, a pixel of the picture lit or not
                    const first = Math.max(rings[k].step, SHADOW_CLEARANCE * distance * TWO_PI / shadowColumns);
                    let hidden = 0;
                    for (let m = 0; m < SHADOW_SECTORS; m++) {
                        let tangent = 0;
                        let l = k;
                        for (let t = first; t < SHADOW_REACH; t *= SHADOW_GROWTH) {
                            // the highest land there is, this far off, would be below the horizon found
                            if ((summit - height) / t - t * drop <= tangent) break;
                            // tiles whose pixels are at least a quarter of the way gone
                            while (l < last && rings[l].step < 0.25 * t) l++;
                            let there = grids[l].heightAt(px[l] + t * sectorSin[m] * perMeter[l], py[l] - t * sectorCos[m] * perMeter[l]);
                            while (Number.isNaN(there) && l < last) {
                                l++;
                                there = grids[l].heightAt(px[l] + t * sectorSin[m] * perMeter[l], py[l] - t * sectorCos[m] * perMeter[l]);
                            }
                            if (Number.isNaN(there)) break;
                            // lower by the curve of the Earth, as along the observer's rays
                            tangent = Math.max(tangent, (there - base[l]) / t - t * drop);
                        }
                        sines[m] = Math.round(255 * tangent / Math.hypot(1, tangent));
                        // the sine squared
                        hidden += tangent * tangent / (1 + tangent * tangent);
                    }
                    openness = Math.round(255 * (1 - hidden / SHADOW_SECTORS));
                }
            }
            const o = (rs * shadowColumns + cs) * 4;
            shadow.set(sines.subarray(0, 4), o);
            shadow.set(sines.subarray(4, 8), o + shadowRows * shadowColumns * 4);
            open[rs * shadowColumns + cs] = openness;
        }
    }
    return { shadow, open };
}

/* The picture of a level plain seen from eyeHeight m above it, with the same rows as a
 * terrain's and a single column, since it looks the same all round: for where there is no
 * terrain. The plain is the sea-level sphere, so the ground goes no further than its horizon,
 * 5 km off for an eye 2 m up. Returned as terrainPanorama returns it: it is land, with no sea
 * (what is there isn't known without the tiles). */
export function levelPanorama({ eyeHeight = EYE_HEIGHT, rows = PANORAMA_ROWS, shadowRows = SHADOW_ROWS } = {}) {
    // The top is half a row above level, so that the middle of the first row is the level
    // horizon and holds the plain's far edge (found by trying: the rows' scale depends on
    // the top)
    let top = 0;
    for (let i = 0; i < 4; i++) {
        top = ROW_SPREAD * Math.sinh(0.5 / rows / panoramaRowScale(top));
    }
    const surface = new Uint8Array(rows * 4);
    for (let j = 0; j < rows; j++) {
        // where the line of sight through the middle of the row meets the sphere: it is
        // eyeHeight + distance^2 / (2 radius) below the eye's level at a distance
        const tangent = Math.tan(Math.max(panoramaAltitude(top, (j + 0.5) / rows), -89.99 * DEG));
        const reach = tangent * tangent - 2 * eyeHeight / EFFECTIVE_RADIUS;
        const distance = tangent < 0 && reach > 0 ? EFFECTIVE_RADIUS * (-tangent - Math.sqrt(reach))
            : Math.sqrt(2 * EFFECTIVE_RADIUS * eyeHeight);
        surface.set([encodeLean(0), encodeLean(0), encodeDistance(distance), 255], j * 4);
    }
    return {
        top, columns: 1, rows, surface, shadowColumns: 1, shadowRows, shadow: new Uint8Array(shadowRows * 2 * 4),
        water: new Uint8Array(rows), sea: false
    };
}
