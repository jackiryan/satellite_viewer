import test from 'node:test';
import assert from 'node:assert/strict';
import {
    AZIMUTH_BINS, EYE_HEIGHT, REFRACTION, MAX_RANGE, MAX_TILES,
    apparentAltitude, destination, horizonPlan, TerrainGrid, loadTerrainGrids, walkRays, terrainHorizon,
    horizonSineAt, horizonExtremes
} from '../src/terrainHorizon.js';
import { TILE_SIZE, tileX, tileY, tileGroundSize } from '../src/terrainTile.js';

const DEG = Math.PI / 180;
const EARTH_RADIUS = 6371008.8;
const EFFECTIVE_RADIUS = EARTH_RADIUS * REFRACTION;

// How far the sea horizon is below level from `height` m up (degrees, positive)
function dip(height) {
    return Math.acos(EFFECTIVE_RADIUS / (EFFECTIVE_RADIUS + height)) / DEG;
}

// Great-circle distance (m) between two places (degrees)
function distanceBetween(lat1, lon1, lat2, lon2) {
    const a = Math.sin((lat2 - lat1) * DEG / 2) ** 2 +
        Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin((lon2 - lon1) * DEG / 2) ** 2;
    return 2 * EARTH_RADIUS * Math.asin(Math.sqrt(a));
}

/* A world to work a horizon out over: loadTile for terrainHorizon() that makes each tile from
 * heightAt(latitude, longitude), the height (m) of the land at the middle of each pixel.
 * loadTile.calls lists the tiles asked for, in order. */
function world(heightAt) {
    const calls = [];
    const loadTile = async (zoom, x, y) => {
        calls.push(`${zoom}/${x}/${y}`);
        const size = 2 ** zoom;
        const heights = new Float32Array(TILE_SIZE * TILE_SIZE);
        for (let j = 0; j < TILE_SIZE; j++) {
            const latitude = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + (j + 0.5) / TILE_SIZE) / size))) / DEG;
            for (let i = 0; i < TILE_SIZE; i++) {
                const longitude = (x + (i + 0.5) / TILE_SIZE) / size * 360 - 180;
                heights[j * TILE_SIZE + i] = heightAt(latitude, longitude);
            }
        }
        return heights;
    };
    loadTile.calls = calls;
    return loadTile;
}

const altitudeAt = (terrain, azimuth) => Math.asin(horizonSineAt(terrain.sines, azimuth * DEG)) / DEG;

test('land looks lower the further off it is, by the curve of the Earth less the bending of light', () => {
    // level with the eye, 10 km off: down by half the angle the 10 km takes up on the refracted Earth
    const level = apparentAltitude(10e3, 100, 100) / DEG;
    assert.ok(Math.abs(level - (-(10e3 / EFFECTIVE_RADIUS) / 2 / DEG)) < 1e-4, `${level}`);
    // a 1000 m wall 10 km away is nearly atan(1/10) up
    const wall = apparentAltitude(10e3, 1000, 0) / DEG;
    assert.ok(Math.abs(wall - (Math.atan(0.1) / DEG - 0.0385)) < 0.002, `${wall}`);
    // a 3000 m ridge 150 km off is under half a degree up: on a flat Earth it would be over a degree
    const ridge = apparentAltitude(150e3, 3000, 2) / DEG;
    assert.ok(ridge > 0.5 && ridge < 0.6, `${ridge}`);
    // and a 4000 m mountain is right on the sea-level observer's horizon at about 244 km
    assert.ok(Math.abs(apparentAltitude(Math.sqrt(2 * EFFECTIVE_RADIUS * 4000), 4000, 0)) / DEG < 0.01);
    // the sea, seen from 100 m up, is highest (least far below level) at the horizon's distance
    const horizonDistance = Math.sqrt(2 * EFFECTIVE_RADIUS * 100);
    const atHorizon = apparentAltitude(horizonDistance, 0, 100) / DEG;
    assert.ok(Math.abs(atHorizon + dip(100)) < 1e-4, `${atHorizon} vs ${-dip(100)}`);
    assert.ok(apparentAltitude(horizonDistance * 0.8, 0, 100) / DEG < atHorizon);
    assert.ok(apparentAltitude(horizonDistance * 1.2, 0, 100) / DEG < atHorizon);
});

test('destination follows the great circle', () => {
    const degree = EARTH_RADIUS * DEG;
    const north = destination(0, 10, 0, degree);
    assert.ok(Math.abs(north.latitude - 1) < 1e-9 && Math.abs(north.longitude - 10) < 1e-9);
    const east = destination(0, 10, 90, degree);
    assert.ok(Math.abs(east.latitude) < 1e-9 && Math.abs(east.longitude - 11) < 1e-9);
    // a degree of longitude is half as long at 60 degrees north
    const west = destination(60, 0, 270, degree / 2);
    assert.ok(Math.abs(west.longitude + 1) < 0.01 && Math.abs(west.latitude - 60) < 0.01);
    // across the date line the longitude runs on, for the caller to wrap
    assert.ok(Math.abs(destination(0, 179.5, 90, degree).longitude - 180.5) < 1e-9);
    const there = destination(34.2, -118.17, 37, 80e3);
    assert.ok(Math.abs(distanceBetween(34.2, -118.17, there.latitude, there.longitude) - 80e3) < 1);
});

test('the rings of tiles reach from the observer to MAX_RANGE within the budget', () => {
    for (const latitude of [-84, -70, -45, -33.86, -0.01, 0, 19.82, 34.2, 45.92, 51.48, 60, 69.65, 80, 85]) {
        for (const longitude of [-180, -179.99, -118.17, -0.0005, 0, 6.87, 151.2, 179.99, 180]) {
            const rings = horizonPlan(latitude, longitude);
            const where = `at ${latitude}, ${longitude}`;
            assert.ok(rings.length >= 1 && rings.length <= 4, where);
            assert.equal(rings[0].inner, 0, where);
            // the last ring reaches MAX_RANGE or, where its tiles are on the small side, a
            // little less
            assert.ok(rings.at(-1).outer > 330e3 && rings.at(-1).outer <= MAX_RANGE, `${rings.at(-1).outer} ${where}`);
            let tiles = 0;
            rings.forEach((ring, k) => {
                if (k > 0) {
                    assert.equal(ring.inner, rings[k - 1].outer, where);
                    assert.ok(ring.zoom < rings[k - 1].zoom, where);
                }
                assert.ok(ring.outer > ring.inner, where);
                // a step is a pixel of the ring's tiles
                assert.ok(Math.abs(ring.step - tileGroundSize(latitude, ring.zoom) / TILE_SIZE) < 1e-6, where);
                assert.ok(ring.columns * ring.rows <= 12, `${ring.columns} x ${ring.rows} ${where}`);
                tiles += ring.columns * ring.rows;
                // every tile exists
                for (const tile of new TerrainGrid(ring).tiles()) {
                    assert.ok(tile.x >= 0 && tile.x < 2 ** ring.zoom && tile.y >= 0 && tile.y < 2 ** ring.zoom, where);
                }
            });
            assert.ok(tiles <= MAX_TILES, `${tiles} tiles ${where}`);
            if (Math.abs(latitude) <= 60) {
                assert.ok(tiles <= 36, `${tiles} tiles ${where}`);
            }
            // the finest ring is about 30 m to a pixel
            assert.ok(rings[0].step > 20 && rings[0].step < 45, `${rings[0].step} m ${where}`);
        }
    }
});

test('the rings cover everything within their reach of the observer', () => {
    for (const [latitude, longitude] of [[34.2, -118.17], [69.65, 18.96], [-16.5, 179.99], [0, 0], [84, 10]]) {
        for (const ring of horizonPlan(latitude, longitude)) {
            const grid = new TerrainGrid(ring);
            for (let azimuth = 0; azimuth < 360; azimuth += 7.5) {
                const there = destination(latitude, longitude, azimuth, ring.outer);
                // (beyond 85 degrees there are no tiles to cover it with)
                if (Math.abs(there.latitude) > 85) continue;
                const x = tileX(longitude, ring.zoom) + (there.longitude - longitude) / 360 * 2 ** ring.zoom;
                const height = grid.heightAt(x, tileY(there.latitude, ring.zoom));
                assert.ok(!Number.isNaN(height), `ring z${ring.zoom} at ${latitude}, ${longitude} toward ${azimuth}`);
            }
        }
    }
});

test('there is no plan where there are no tiles', () => {
    assert.equal(horizonPlan(85.2, 0), null);
    assert.equal(horizonPlan(-90, 0), null);
    assert.equal(horizonPlan(NaN, 0), null);
});

test('a grid reads heights across the seams between its tiles', () => {
    const grid = new TerrainGrid({ zoom: 4, x0: 15, y0: 3, columns: 2, rows: 2 });
    // the block runs over the date line: column 0 is tile x 15, column 1 is tile x 0
    assert.deepEqual(grid.tiles().map((t) => `${t.x}/${t.y}@${t.column},${t.row}`),
        ['15/3@0,0', '0/3@1,0', '15/4@0,1', '0/4@1,1']);
    // a slope east and a step south: height = 10 * (pixels east) + 1000 * (tiles south)
    for (const { column, row } of grid.tiles()) {
        const heights = new Float32Array(TILE_SIZE * TILE_SIZE);
        for (let j = 0; j < TILE_SIZE; j++) {
            for (let i = 0; i < TILE_SIZE; i++) {
                heights[j * TILE_SIZE + i] = 10 * (column * TILE_SIZE + i) + 1000 * row;
            }
        }
        grid.setTile(column, row, heights);
    }
    const pixel = 1 / TILE_SIZE;
    // the middle of a pixel is that pixel's height
    assert.equal(grid.heightAt(15 + 10.5 * pixel, 3 + 20.5 * pixel), 100);
    // between two pixels, half way
    assert.equal(grid.heightAt(15 + 11 * pixel, 3 + 20.5 * pixel), 105);
    // across the seam between the two columns the slope carries on
    assert.equal(grid.heightAt(16, 3.5), 10 * 255.5);
    // across the seam between the two rows, from one step to the other
    assert.equal(grid.heightAt(15 + 0.5 * pixel, 4), 500);
    // at the very edge, the last pixel's height
    assert.equal(grid.heightAt(15, 3), 0);
    assert.equal(grid.heightAt(17, 5), 10 * 511 + 1000);
    // outside
    assert.ok(Number.isNaN(grid.heightAt(14.99, 3.5)));
    assert.ok(Number.isNaN(grid.heightAt(17.01, 3.5)));
    assert.ok(Number.isNaN(grid.heightAt(16, 2.99)));
    assert.ok(Number.isNaN(grid.heightAt(16, Infinity)));
});

test('over the sea the horizon is level all round, a touch below zero', async () => {
    const terrain = await terrainHorizon(0, -30, world(() => 0));
    assert.equal(terrain.height, 0);
    assert.equal(terrain.eyeHeight, EYE_HEIGHT);
    assert.equal(terrain.sines.length, AZIMUTH_BINS);
    assert.deepEqual([terrain.latitude, terrain.longitude], [0, -30]);
    const { min, max } = horizonExtremes(terrain.sines);
    // 2 m up, the sea horizon is 5.5 km away and 0.042 degrees down
    assert.ok(Math.abs(max.altitude + dip(EYE_HEIGHT)) < 0.001, `${max.altitude}`);
    assert.ok(Math.abs(min.altitude + dip(EYE_HEIGHT)) < 0.001, `${min.altitude}`);
    assert.ok(Math.abs(terrain.distances[0] - Math.sqrt(2 * EFFECTIVE_RADIUS * EYE_HEIGHT)) < 60);
});

test('on a plain the horizon is the same, whatever the height of the plain', async () => {
    const terrain = await terrainHorizon(38.5, -98.5, world(() => 550));
    assert.equal(terrain.height, 550);
    const { min, max } = horizonExtremes(terrain.sines);
    assert.ok(Math.abs(max.altitude + dip(EYE_HEIGHT)) < 0.001 && Math.abs(min.altitude + dip(EYE_HEIGHT)) < 0.001);
});

test('from a summit the horizon dips', async () => {
    // a cone 3000 m high and 20 km across at the foot, alone in the sea
    const peak = [19.8, -155.5];
    const terrain = await terrainHorizon(peak[0], peak[1], world((latitude, longitude) =>
        Math.max(0, 3000 * (1 - distanceBetween(peak[0], peak[1], latitude, longitude) / 10e3))));
    // the tiles' pixels round the summit off a little
    assert.ok(terrain.height > 2985 && terrain.height <= 3000, `${terrain.height}`);
    const { min, max } = horizonExtremes(terrain.sines);
    const expected = -dip(terrain.height + EYE_HEIGHT);
    assert.ok(expected < -1.6, `${expected}`);
    // the sea horizon is 211 km off, read from tiles 2 km to a pixel
    assert.ok(Math.abs(min.altitude - expected) < 0.01 && Math.abs(max.altitude - expected) < 0.01,
        `${min.altitude} to ${max.altitude}, expected ${expected}`);
});

test('a mountain stands where it should, as high as it should', async () => {
    // from Pasadena: a ridge 1500 m high, 2 km wide, 30 km long, 12 km to the north
    const [latitude, longitude] = [34.2, -118.17];
    const ridge = destination(latitude, longitude, 0, 12e3);
    // ... and a sharp peak of 2500 m, 60 km to the east-south-east
    const peak = destination(latitude, longitude, 110, 60e3);
    const loadTile = world((lat, lon) => {
        const north = (lat - ridge.latitude) * DEG * EARTH_RADIUS;
        const east = (lon - longitude) * DEG * EARTH_RADIUS * Math.cos(lat * DEG);
        const onRidge = Math.abs(north) < 1000 && Math.abs(east) < 15e3 ? 1500 : 0;
        const onPeak = Math.max(0, 2500 * (1 - distanceBetween(peak.latitude, peak.longitude, lat, lon) / 5e3));
        return 300 + Math.max(onRidge, onPeak);
    });
    const terrain = await terrainHorizon(latitude, longitude, loadTile);
    assert.ok(Math.abs(terrain.height - 300) < 1e-3);
    const eye = 300 + EYE_HEIGHT;

    // Due north, the near edge of the ridge's top, 11 km off. The ridge is read from the second
    // ring's tiles, whose pixels (about 126 m) blur its edge, so its full height is first met
    // up to two or three pixels further on.
    const pixel = horizonPlan(latitude, longitude)[1].step;
    const within = (actual, distance, height, pixels) => {
        const nearest = apparentAltitude(distance, height, eye) / DEG;
        const furthest = apparentAltitude(distance + pixels * pixel, height, eye) / DEG;
        return actual <= nearest + 0.01 && actual >= furthest - 0.01;
    };
    assert.ok(within(altitudeAt(terrain, 0), 11e3, 1800, 3), `${altitudeAt(terrain, 0)}`);
    assert.ok(altitudeAt(terrain, 0) > 7.4 && altitudeAt(terrain, 0) < 7.75);
    assert.ok(terrain.distances[0] >= 11e3 && terrain.distances[0] < 11e3 + 3 * pixel, `${terrain.distances[0]}`);
    // the ridge ends where its ends are seen: atan(15 / 12) = 51 degrees either side of north
    assert.ok(altitudeAt(terrain, 45) > 4 && altitudeAt(terrain, 315) > 4);
    assert.ok(altitudeAt(terrain, 58) < 0.1 && altitudeAt(terrain, 302) < 0.1);
    // toward its ends the ridge is further off, so lower: 11 km / cos(40 degrees) away
    const oblique = 11e3 / Math.cos(40 * DEG);
    assert.ok(within(altitudeAt(terrain, 40), oblique, 1800, 4), `${altitudeAt(terrain, 40)}`);
    assert.ok(within(altitudeAt(terrain, 320), oblique, 1800, 4), `${altitudeAt(terrain, 320)}`);
    assert.ok(altitudeAt(terrain, 40) < altitudeAt(terrain, 0) - 1.5);

    // The peak: the highest thing east of north, at azimuth 110, read from the third ring. Its
    // pixels (about 500 m) take up to 180 m off the tip of a cone this sharp.
    const expectedPeak = apparentAltitude(60e3, 2800, eye) / DEG;
    assert.ok(altitudeAt(terrain, 110) <= expectedPeak && altitudeAt(terrain, 110) > expectedPeak - 0.25,
        `${altitudeAt(terrain, 110)} vs ${expectedPeak}`);
    assert.ok(Math.abs(terrain.distances[220] - 60e3) < 1500, `${terrain.distances[220]}`);
    assert.ok(altitudeAt(terrain, 110) > altitudeAt(terrain, 108) && altitudeAt(terrain, 110) > altitudeAt(terrain, 112));
    // and nowhere else is there anything: the plain's own horizon
    for (const azimuth of [80, 135, 180, 225, 270]) {
        assert.ok(Math.abs(altitudeAt(terrain, azimuth) + dip(EYE_HEIGHT)) < 0.01, `${azimuth}: ${altitudeAt(terrain, azimuth)}`);
    }
    const { max } = horizonExtremes(terrain.sines);
    assert.ok(Math.abs(max.azimuth) < 30 || max.azimuth > 330);
});

test('a slope under the observer is the horizon uphill', async () => {
    // ground rising to the east at 1 in 5 (11.3 degrees), on the equator
    const terrain = await terrainHorizon(0, 20, world((latitude, longitude) =>
        Math.max(0, 1000 + (longitude - 20) * DEG * EARTH_RADIUS / 5)));
    assert.ok(Math.abs(terrain.height - 1000) < 1);
    const slope = Math.atan(1 / 5) / DEG;
    // (a little under: the eye is 2 m above the slope, and the slope stops at the ring's edge)
    assert.ok(altitudeAt(terrain, 90) > slope - 0.1 && altitudeAt(terrain, 90) <= slope, `${altitudeAt(terrain, 90)}`);
    // downhill the ground falls away out of sight, and the horizon is the sea's from 1002 m up
    assert.ok(Math.abs(altitudeAt(terrain, 270) + dip(1002)) < 0.01, `${altitudeAt(terrain, 270)}`);
    // along the slope the ground is level with the observer's feet
    assert.ok(Math.abs(altitudeAt(terrain, 0) + dip(EYE_HEIGHT)) < 0.01 && Math.abs(altitudeAt(terrain, 180) + dip(EYE_HEIGHT)) < 0.01);
    // and in between, the slope's rise in that direction
    const diagonal = Math.atan(Math.sin(45 * DEG) / 5) / DEG;
    assert.ok(Math.abs(altitudeAt(terrain, 45) - diagonal) < 0.1 && Math.abs(altitudeAt(terrain, 135) - diagonal) < 0.1);
});

test('the tiles are asked for once each, the observer\'s own first', async () => {
    const loadTile = world(() => 0);
    const terrain = await terrainHorizon(45.92, 6.87, loadTile);
    assert.equal(loadTile.calls.length, terrain.tiles);
    assert.equal(new Set(loadTile.calls).size, loadTile.calls.length);
    assert.ok(terrain.tiles <= 36);
    const zoom = horizonPlan(45.92, 6.87)[0].zoom;
    assert.equal(loadTile.calls[0], `${zoom}/${Math.floor(tileX(6.87, zoom))}/${Math.floor(tileY(45.92, zoom))}`);
});

test('when the first tile can\'t be had, no other is asked for', async () => {
    let calls = 0;
    await assert.rejects(terrainHorizon(45.92, 6.87, async () => {
        calls++;
        throw new Error('offline');
    }), /offline/);
    assert.equal(calls, 1);
});

test('one missing tile fails the whole horizon', async () => {
    const loadTile = world(() => 0);
    let calls = 0;
    await assert.rejects(terrainHorizon(45.92, 6.87, async (zoom, x, y) => {
        if (++calls === 20) throw new Error('HTTP 404');
        return loadTile(zoom, x, y);
    }), /HTTP 404/);
    await assert.rejects(terrainHorizon(89, 0, loadTile), /poles/);
});

test('a walk takes each ray outward through the rings, a pixel at a time', async () => {
    const latitude = 45.92;
    const longitude = 6.87;
    const height = (lat, lon) => 500 + 100 * (lat - latitude) + 50 * (lon - longitude);
    const { rings, grids, tiles } = await loadTerrainGrids(latitude, longitude, world(height));
    assert.equal(tiles, rings.reduce((sum, ring) => sum + ring.columns * ring.rows, 0));

    const rays = 8;
    const eye = 500 + EYE_HEIGHT;
    const last = new Float64Array(rays);
    const ring = new Int8Array(rays);
    let steps = 0;
    walkRays(latitude, longitude, rings, grids, rays, eye, (ray, k, distance, there, tangent, x, y, sinLatitude, turn) => {
        // further out each time, never back to an inner ring, and by a pixel of the ring's tiles
        assert.ok(distance > last[ray] && k >= ring[ray]);
        assert.ok(distance > rings[k].inner && distance <= rings[k].outer);
        if (k === ring[ray] && last[ray] > 0) {
            assert.ok(Math.abs(distance - last[ray] - rings[k].step) < 1e-6);
        }
        last[ray] = distance;
        ring[ray] = k;
        if (steps++ % 61 === 0) {
            // the place is where destination() says, the height is the land's there, and it
            // is seen where apparentAltitude() says
            const place = destination(latitude, longitude, ray * 360 / rays, distance);
            assert.ok(Math.abs(Math.asin(sinLatitude) / DEG - place.latitude) < 1e-9);
            assert.ok(Math.abs(longitude + turn / DEG - place.longitude) < 1e-9);
            assert.ok(Math.abs(x - tileX(place.longitude, rings[k].zoom)) < 1e-9);
            assert.ok(Math.abs(y - tileY(place.latitude, rings[k].zoom)) < 1e-9);
            assert.ok(Math.abs(there - height(place.latitude, place.longitude)) < 0.05, `${there}`);
            assert.ok(Math.abs(Math.atan(tangent) - apparentAltitude(distance, there, eye)) < 1e-12);
        }
    });
    // every ray went the whole way
    const reach = rings[rings.length - 1];
    assert.ok(last.every((distance) => distance > reach.outer - reach.step && distance <= reach.outer));
    assert.equal(steps, rays * rings.reduce((sum, r) => sum + Math.floor((r.outer - r.inner) / r.step), 0));
});

test('the horizon between two directions is a straight line, right round', () => {
    // four directions: north, east, south, west
    const sines = new Float32Array([0, 0.1, 0.2, 0.3]);
    assert.equal(horizonSineAt(sines, 0), 0);
    assert.ok(Math.abs(horizonSineAt(sines, 90 * DEG) - 0.1) < 1e-7);
    assert.ok(Math.abs(horizonSineAt(sines, 45 * DEG) - 0.05) < 1e-7);
    assert.ok(Math.abs(horizonSineAt(sines, 225 * DEG) - 0.25) < 1e-7);
    // from west back round to north
    assert.ok(Math.abs(horizonSineAt(sines, 315 * DEG) - 0.15) < 1e-7);
    assert.ok(Math.abs(horizonSineAt(sines, 337.5 * DEG) - 0.075) < 1e-7);
    // azimuths as atan2 gives them, and more than a turn
    assert.ok(Math.abs(horizonSineAt(sines, -45 * DEG) - 0.15) < 1e-7);
    assert.ok(Math.abs(horizonSineAt(sines, -180 * DEG) - 0.2) < 1e-7);
    assert.ok(Math.abs(horizonSineAt(sines, (45 + 720) * DEG) - 0.05) < 1e-7);
    // a hair under a whole turn
    assert.ok(Math.abs(horizonSineAt(sines, 2 * Math.PI - 1e-17)) < 1e-7);
    assert.ok(Math.abs(horizonSineAt(sines, -1e-17)) < 1e-7);
    for (let azimuth = -7; azimuth < 7; azimuth += 0.01) {
        const sine = horizonSineAt(sines, azimuth);
        assert.ok(sine >= 0 && sine <= 0.3 + 1e-7, `${azimuth}: ${sine}`);
    }
});

test('horizonExtremes finds the lowest and highest of the skyline', () => {
    const sines = new Float32Array(AZIMUTH_BINS);
    sines[12] = Math.sin(13.8 * DEG);
    sines[369] = Math.sin(-1.5 * DEG);
    const { min, max } = horizonExtremes(sines);
    assert.equal(max.azimuth, 6);
    assert.ok(Math.abs(max.altitude - 13.8) < 1e-4);
    assert.equal(min.azimuth, 184.5);
    assert.ok(Math.abs(min.altitude + 1.5) < 1e-4);
});
