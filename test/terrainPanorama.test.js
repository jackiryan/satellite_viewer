import test from 'node:test';
import assert from 'node:assert/strict';
import { EYE_HEIGHT, loadTerrainGrids, horizonFromGrids, horizonSineAt } from '../src/terrainHorizon.js';
import {
    PANORAMA_ROWS, SHADOW_ROWS, SHADOW_SECTORS, NEAREST, FARTHEST, ROW_SPREAD,
    panoramaRow, panoramaAltitude, panoramaRowScale, encodeDistance, decodeDistance, encodeLean, decodeLean,
    terrainPanorama, levelPanorama
} from '../src/terrainPanorama.js';
import { TILE_SIZE, SEA_LEVEL } from '../src/terrainTile.js';
import { markSea } from '../src/terrainSea.js';

const DEG = Math.PI / 180;
const EARTH_RADIUS = 6371008.8;

/* A world to make a picture of: loadTile for loadTerrainGrids() that makes each tile from
 * heightAt(latitude, longitude), the height (m) of the land at the middle of each pixel. */
function world(heightAt) {
    return async (zoom, x, y) => {
        const size = 2 ** zoom;
        const heights = new Float32Array(TILE_SIZE * TILE_SIZE);
        for (let j = 0; j < TILE_SIZE; j++) {
            const latitude = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + (j + 0.5) / TILE_SIZE) / size))) / DEG;
            for (let i = 0; i < TILE_SIZE; i++) {
                heights[j * TILE_SIZE + i] = heightAt(latitude, (x + (i + 0.5) / TILE_SIZE) / size * 360 - 180);
            }
        }
        return heights;
    };
}

// The horizon and the picture of a world from a place, the picture smaller than the page's so
// the tests are quick: { horizon, panorama }
async function picture(latitude, longitude, heightAt, options = { columns: 180, shadowColumns: 90 }) {
    const { rings, grids } = await loadTerrainGrids(latitude, longitude, world(heightAt));
    const horizon = horizonFromGrids(latitude, longitude, rings, grids);
    return { horizon, panorama: terrainPanorama(latitude, longitude, rings, grids, horizon, options) };
}

// What a picture holds toward an azimuth and altitude (degrees), from the pixel that is in:
// { east, north, distance, open, horizons } with the normal's components and the distance
// decoded, open from 0 to 1, and horizons the altitudes (degrees) of the land's own horizon
// toward each sector
function seen(panorama, azimuth, altitude) {
    const { top, columns, rows, surface, shadowColumns, shadowRows, shadow } = panorama;
    const fraction = panoramaRow(top, altitude * DEG);
    const c = Math.round(azimuth / 360 * columns) % columns;
    const o = (Math.min(rows - 1, Math.floor(fraction * rows)) * columns + c) * 4;
    const sc = Math.round(azimuth / 360 * shadowColumns) % shadowColumns;
    const so = (Math.min(shadowRows - 1, Math.floor(fraction * shadowRows)) * shadowColumns + sc) * 4;
    const horizons = [];
    for (let m = 0; m < SHADOW_SECTORS; m++) {
        const byte = shadow[so + (m < 4 ? 0 : shadowColumns * shadowRows * 4) + m % 4];
        horizons.push(Math.asin(byte / 255) / DEG);
    }
    return {
        east: decodeLean(surface[o]),
        north: decodeLean(surface[o + 1]),
        distance: decodeDistance(surface[o + 2]),
        open: surface[o + 3] / 255,
        horizons
    };
}

/* Two ridges running east and west, north of an observer on the equator at 20 degrees east,
 * with level ground at sea level everywhere else. The near one is 400 m high, its crest 6 km
 * north, its sides rising 1 in 5. The far one is 4000 m high, its crest 30 km north, its sides
 * rising 1 in 2: from the observer its top stands above the near ridge, and the valley between
 * the two is hidden. */
const RIDGES = (latitude) => {
    const northing = latitude * DEG * EARTH_RADIUS;
    return Math.max(0, 400 - Math.abs(northing - 6000) * 0.2, 4000 - Math.abs(northing - 30000) * 0.5);
};

test('the rows run from the top of the picture to straight down, closest together at the top', () => {
    for (const top of [-2 * DEG, 0, 14 * DEG, 35 * DEG]) {
        assert.equal(panoramaRow(top, top), 0);
        assert.equal(panoramaRow(top, top + 0.1), 0, 'above the top is the top');
        assert.ok(Math.abs(panoramaRow(top, -90 * DEG) - 1) < 1e-12);
        // there and back
        for (const fraction of [0, 0.1, 0.5, 0.9, 1]) {
            assert.ok(Math.abs(panoramaRow(top, panoramaAltitude(top, fraction)) - fraction) < 1e-12);
        }
        // a row at the top is about a fifth of a degree, and the rows widen all the way down
        let last = 0;
        for (let j = 0; j < PANORAMA_ROWS; j += 40) {
            const height = panoramaAltitude(top, j / PANORAMA_ROWS) - panoramaAltitude(top, (j + 1) / PANORAMA_ROWS);
            assert.ok(height > last, `row ${j}`);
            last = height;
        }
        const first = (top - panoramaAltitude(top, 1 / PANORAMA_ROWS)) / DEG;
        assert.ok(first > 0.14 && first < 0.2, `${first}`);
        // what the shader is given to do the same sum
        assert.ok(Math.abs(Math.asinh((top + Math.PI / 2) / ROW_SPREAD) * panoramaRowScale(top) - 1) < 1e-12);
    }
});

test('distances and normals survive being kept as bytes', () => {
    for (const distance of [10, 37, 500, 4321, 60e3, 399e3]) {
        const back = decodeDistance(encodeDistance(distance));
        assert.ok(Math.abs(back / distance - 1) < 0.022, `${distance} -> ${back}`);
    }
    assert.equal(encodeDistance(1), 0);
    assert.equal(encodeDistance(1e9), 255);
    assert.ok(Math.abs(decodeDistance(0) - NEAREST) < 1e-9);
    assert.ok(Math.abs(decodeDistance(255) - FARTHEST) < 1e-6);

    for (const lean of [-1, -0.7, -0.2, -0.01, 0.003, 0.1, 0.5, 1]) {
        const back = decodeLean(encodeLean(lean));
        // within half a step of the square root: finest for level ground
        assert.ok(Math.abs(back - lean) < 0.0085 * Math.sqrt(Math.abs(lean)) + 2e-5, `${lean} -> ${back}`);
    }
    // level ground is level to a thousandth of a degree
    assert.ok(Math.abs(decodeLean(encodeLean(0))) < 2e-5);
});

test('without terrain the picture is of a level plain seen from eye height', () => {
    const panorama = levelPanorama();
    // the middle of the first row is the level horizon
    assert.ok(Math.abs(panoramaAltitude(panorama.top, 0.5 / PANORAMA_ROWS)) < 1e-9);
    assert.equal(panorama.columns, 1);
    assert.equal(panorama.rows, PANORAMA_ROWS);
    assert.equal(panorama.surface.length, PANORAMA_ROWS * 4);
    assert.equal(panorama.shadow.length, SHADOW_ROWS * 2 * 4);
    assert.ok(panorama.shadow.every((byte) => byte === 0), 'nothing stands around a plain');
    for (const altitude of [-0.5, -2, -5, -10]) {
        const { east, north, distance, open } = seen(panorama, 123, altitude);
        assert.ok(Math.abs(east) < 1e-4 && Math.abs(north) < 1e-4);
        assert.equal(open, 1);
        // the ground that far below level is eye height / tan(angle) away, to within a row
        // and a step of a byte
        const expected = EYE_HEIGHT / Math.tan(-altitude * DEG);
        assert.ok(Math.abs(distance / expected - 1) < 0.25, `${altitude}: ${distance} m, not ${expected}`);
    }
    // straight down is as near as distances go, and the horizon is where the plain curves
    // out of sight, 5.5 km off, not at infinity
    assert.ok(seen(panorama, 0, -89).distance < 10.5);
    const farthest = decodeDistance(panorama.surface[2]);
    assert.ok(Math.abs(farthest / 5450 - 1) < 0.03, `${farthest}`);
});

test('over the sea the picture is the level plain, the same all round', async () => {
    const { panorama } = await picture(0, -30, () => 0);
    const level = levelPanorama();
    // the top is just above the sea horizon, which is a touch below level
    assert.ok(panorama.top / DEG > 0.15 && panorama.top / DEG < 0.25, `${panorama.top / DEG}`);
    assert.ok(panorama.shadow.every((byte) => byte === 0));
    for (const azimuth of [0, 77, 180, 271]) {
        for (const altitude of [-0.3, -1, -3, -8, -30]) {
            const { east, north, distance, open } = seen(panorama, azimuth, altitude);
            // level, but for the curve of the Earth
            assert.ok(Math.abs(east) < 0.002 && Math.abs(north) < 0.002, `${azimuth} ${altitude}: ${east} ${north}`);
            assert.equal(open, 1);
            const expected = Math.max(NEAREST, EYE_HEIGHT / Math.tan(-altitude * DEG));
            assert.ok(Math.abs(distance / expected - 1) < 0.25, `${azimuth} ${altitude}: ${distance} m, not ${expected}`);
            // (the two pictures' rows are not the same, and near the horizon a row is a long way)
            if (altitude <= -1) {
                assert.ok(Math.abs(distance / seen(level, 0, altitude).distance - 1) < 0.25, `${azimuth} ${altitude}`);
            }
        }
    }
});

test('a slope facing the observer is where it should be, leaning the way it should', async () => {
    const { horizon, panorama } = await picture(0, 20, RIDGES);
    // 3 degrees up to the north is the near ridge's south side: 2 m above sea level, the line
    // of sight meets ground rising 1 in 5 from 4 km at 5.42 km
    const near = seen(panorama, 0, 3);
    assert.ok(Math.abs(near.distance / 5420 - 1) < 0.05, `${near.distance}`);
    // its normal leans south by the slope, atan(0.2), and not east or west
    assert.ok(Math.abs(near.north - -Math.sin(Math.atan(0.2))) < 0.02, `${near.north}`);
    assert.ok(Math.abs(near.east) < 0.01, `${near.east}`);

    // the same ridge seen to the north-east is further off, and leans the same way
    const aslant = seen(panorama, 40, 2);
    assert.ok(aslant.distance > 5800 && aslant.distance < 7500, `${aslant.distance}`);
    assert.ok(Math.abs(aslant.north - -Math.sin(Math.atan(0.2))) < 0.02, `${aslant.north}`);

    // to the south there is only the plain
    const plain = seen(panorama, 180, -1);
    assert.ok(Math.abs(plain.north) < 0.002 && Math.abs(plain.east) < 0.002);
    assert.ok(Math.abs(plain.distance / (EYE_HEIGHT / Math.tan(1 * DEG)) - 1) < 0.25, `${plain.distance}`);

    // the picture's top is just above the highest of the skyline, the far ridge's crest
    const skyline = Math.asin(horizonSineAt(horizon.sines, 0)) / DEG;
    assert.ok(skyline > 7.3 && skyline < 7.6, `${skyline}`);
    assert.ok(panorama.top / DEG > skyline && panorama.top / DEG < skyline + 0.3, `${panorama.top / DEG}`);
});

test('land hidden behind nearer land is not in the picture', async () => {
    const { panorama } = await picture(0, 20, RIDGES);
    // Going up from the near ridge's crest (3.8 degrees), the next land seen is the far ridge's
    // south side, over 25 km away: nothing of the near ridge's far side or the valley between
    for (let altitude = 1; altitude <= 7; altitude += 0.25) {
        const { distance, north } = seen(panorama, 0, altitude);
        if (altitude <= 3.5) {
            assert.ok(distance > 4000 && distance < 6000, `${altitude}: ${distance}`);
        } else if (altitude >= 4.25) {
            assert.ok(distance > 25e3 && distance < 30.5e3, `${altitude}: ${distance}`);
            // steeper, and leaning south (less a quarter of a degree for the curve of the Earth)
            assert.ok(Math.abs(north - -Math.sin(Math.atan(0.5) - 0.24 * DEG)) < 0.03, `${altitude}: ${north}`);
        }
    }
    // 5 degrees up: 0.5 (d - 22 km) less the curve of the Earth is d tan(5 degrees) at about 26.8 km
    assert.ok(Math.abs(seen(panorama, 0, 5).distance / 26800 - 1) < 0.06, `${seen(panorama, 0, 5).distance}`);
});

test('above its skyline a column holds the skyline, the furthest land seen', async () => {
    const { panorama } = await picture(0, 20, RIDGES);
    // to the south the skyline is the sea horizon, 5.5 km off, and the picture's top is 7.5
    // degrees up
    const above = seen(panorama, 180, 0.5);
    assert.ok(Math.abs(above.distance / 5450 - 1) < 0.05, `${above.distance}`);
    assert.ok(Math.abs(above.north) < 0.002 && Math.abs(above.east) < 0.002);
    for (const altitude of [3, 7]) {
        assert.deepEqual(seen(panorama, 180, altitude), above, `${altitude}`);
    }
    // the skyline's own pixel takes in nearer ground as well
    assert.ok(seen(panorama, 180, -0.1).distance < above.distance);
    // to the north it is the far ridge's crest
    const crest = seen(panorama, 0, 7.7);
    assert.ok(Math.abs(crest.distance / 30000 - 1) < 0.05, `${crest.distance}`);
    // and every pixel has been filled in
    for (let i = 0; i < panorama.surface.length; i += 4) {
        assert.ok(panorama.surface[i] > 0 && panorama.surface[i + 1] > 0, `pixel ${i / 4}`);
    }
});

test('the land has its own horizons, for its shadows', async () => {
    const { panorama } = await picture(0, 20, RIDGES);
    // On the near ridge's south side the crest stands atan(0.2) = 11.3 degrees up to the north
    // and less to the north-east and north-west; along the ridge and to the south nothing does
    const { horizons, open } = seen(panorama, 0, 3);
    assert.ok(Math.abs(horizons[0] - 11.3) < 1, `north: ${horizons[0]}`);
    for (const m of [1, 7]) {
        assert.ok(horizons[m] > 5 && horizons[m] < 9.5, `sector ${m}: ${horizons[m]}`);
    }
    for (const m of [2, 3, 4, 5, 6]) {
        assert.ok(horizons[m] < 0.5, `sector ${m}: ${horizons[m]}`);
    }
    // which hides little of the sky
    assert.ok(open > 0.97 && open < 1, `${open}`);

    // From the plain at the observer's feet the ridges stand to the north (the near one's
    // crest 3.8 degrees up, the far one's 7.5; the walk's long steps can miss a crest, so the
    // horizon found is between the two) and nothing does to the south
    const plain = seen(panorama, 180, -1);
    assert.ok(plain.horizons[0] > 3 && plain.horizons[0] < 8, `${plain.horizons[0]}`);
    for (const m of [3, 4, 5]) {
        assert.equal(plain.horizons[m], 0, `sector ${m}`);
    }
    assert.ok(plain.open > 0.99, `${plain.open}`);

    // and the same from the plain a kilometer out toward the ridges
    const before = seen(panorama, 0, -0.1);
    assert.ok(before.distance > 800 && before.distance < 1600, `${before.distance}`);
    assert.ok(before.horizons[0] > 3 && before.horizons[0] < 8, `${before.horizons[0]}`);
    assert.equal(before.horizons[4], 0);
});

/* The sea */

// As world(), for a world with a sea in it: heightAt can be below 0, and a tile comes with
// which of its pixels are at or below sea level, as the page's tiles do
function worldWithSea(heightAt) {
    const plain = world(heightAt);
    return async (zoom, x, y) => {
        const raw = await plain(zoom, x, y);
        return { heights: raw.map((height) => Math.max(0, height)), low: Uint8Array.from(raw, (height) => (height <= SEA_LEVEL ? 1 : 0)) };
    };
}

// As picture(), with the sea marked in the grids first
async function pictureWithSea(latitude, longitude, heightAt, options = { columns: 180, shadowColumns: 90 }) {
    const { rings, grids } = await loadTerrainGrids(latitude, longitude, worldWithSea(heightAt));
    markSea(grids);
    const horizon = horizonFromGrids(latitude, longitude, rings, grids);
    return { horizon, panorama: terrainPanorama(latitude, longitude, rings, grids, horizon, options) };
}

// How much of what a picture has toward an azimuth and altitude (degrees) is sea, 0 to 1
function waterSeen(panorama, azimuth, altitude) {
    const { top, columns, rows, water } = panorama;
    const c = Math.round(azimuth / 360 * columns) % columns;
    return water[Math.min(rows - 1, Math.floor(panoramaRow(top, altitude * DEG) * rows)) * columns + c] / 255;
}

// An observer on a low island 600 m across, 3 m high, in an ocean; and a shore: the sea
// east of a line 300 m east of the observer, land 5 m high to the west
const ISLAND = (latitude, longitude) => (Math.hypot(latitude * DEG * EARTH_RADIUS, (longitude - 20) * DEG * EARTH_RADIUS) < 300 ? 3 : -4000);
const SHORE = (latitude, longitude) => ((longitude - 20) * DEG * EARTH_RADIUS > 300 ? -30 : 5);

test('from an island, the picture is water all round beyond the beach', async () => {
    const { horizon, panorama } = await pictureWithSea(0, 20, ISLAND);
    assert.equal(panorama.sea, true);
    assert.equal(panorama.water.length, panorama.columns * panorama.rows);
    assert.equal(horizon.height, 3);
    // The island is level, so its edge, 300 m off, is seen eye height below level, and the
    // sea beyond is seen over that edge: from there up to its horizon
    const edge = -Math.atan(EYE_HEIGHT / 300) / DEG;
    for (const azimuth of [0, 90, 180, 270, 316]) {
        assert.equal(waterSeen(panorama, azimuth, -0.1), 1, `toward ${azimuth}`);
        assert.equal(waterSeen(panorama, azimuth, edge + 0.15), 1);
        assert.equal(waterSeen(panorama, azimuth, edge - 0.5), 0);
        assert.equal(waterSeen(panorama, azimuth, -45), 0);
        // above the sea's horizon the picture holds the horizon itself, which is water
        assert.equal(waterSeen(panorama, azimuth, 0.1), 1);
    }
});

test('on a shore, the picture is water toward the sea and land the other way', async () => {
    const { panorama } = await pictureWithSea(0, 20, SHORE);
    assert.equal(panorama.sea, true);
    // (the sea is seen over the edge of the land, which is eye height below level 300 m off)
    for (const altitude of [-0.05, -0.2]) {
        assert.equal(waterSeen(panorama, 90, altitude), 1);
        assert.equal(waterSeen(panorama, 270, altitude), 0);
    }
    assert.equal(waterSeen(panorama, 90, -30), 0, 'the land at the observer\'s feet');
    // to the north-east the shore is further off, and the sea is seen beyond it all the same
    assert.equal(waterSeen(panorama, 45, -0.05), 1);
    assert.equal(waterSeen(panorama, 315, -0.05), 0);
    // where the shore crosses a pixel, the pixel is part sea
    assert.ok(panorama.water.some((value) => value > 0 && value < 255));
});

test('the rest of the picture is the same with the sea marked or not, and inland has none', async () => {
    const marked = await pictureWithSea(0, 20, SHORE);
    const unmarked = await picture(0, 20, (latitude, longitude) => Math.max(0, SHORE(latitude, longitude)));
    assert.deepEqual(marked.horizon.sines, unmarked.horizon.sines);
    assert.equal(marked.panorama.top, unmarked.panorama.top);
    assert.deepEqual(marked.panorama.surface, unmarked.panorama.surface);
    assert.deepEqual(marked.panorama.shadow, unmarked.panorama.shadow);
    // tiles that don't say what is at sea level give a picture with no sea
    assert.equal(unmarked.panorama.sea, false);
    assert.ok(unmarked.panorama.water.every((value) => value === 0));

    // land below sea level, with no sea to be joined to, is land
    const basin = await pictureWithSea(0, 20, () => -80);
    assert.equal(basin.panorama.sea, true, 'a world below sea level to the edge of the map is all sea');
    const dry = await pictureWithSea(0, 20, (latitude, longitude) =>
        (Math.hypot(latitude * DEG * EARTH_RADIUS, (longitude - 20) * DEG * EARTH_RADIUS) < 20e3 ? -80 : 300));
    assert.equal(dry.panorama.sea, false);
    assert.ok(dry.panorama.water.every((value) => value === 0));

    // and the level plain that stands in where there is no terrain has none
    const level = levelPanorama();
    assert.equal(level.sea, false);
    assert.equal(level.water.length, level.rows);
    assert.ok(level.water.every((value) => value === 0));
});
