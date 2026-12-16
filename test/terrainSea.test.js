import test from 'node:test';
import assert from 'node:assert/strict';
import { TerrainGrid, loadTerrainGrids, horizonFromGrids, destination } from '../src/terrainHorizon.js';
import { TILE_SIZE, SEA_LEVEL, tileX, tileY } from '../src/terrainTile.js';
import { OPEN_SEA_AREA, markSea } from '../src/terrainSea.js';

const DEG = Math.PI / 180;
const EARTH_RADIUS = 6371008.8;

/* A world to look for the sea in: loadTile for loadTerrainGrids() that makes each tile from
 * heightAt(latitude, longitude, zoom), the height (m) at the middle of each pixel as the tiles
 * of that zoom level have it, which is below 0 for the sea floor and for land below sea level.
 * As the page's tiles do, a tile comes as its heights, with everything below sea level brought
 * up to 0, and which of its pixels are at or below sea level. */
function world(heightAt) {
    return async (zoom, x, y) => {
        const size = 2 ** zoom;
        const heights = new Float32Array(TILE_SIZE * TILE_SIZE);
        const low = new Uint8Array(TILE_SIZE * TILE_SIZE);
        for (let j = 0; j < TILE_SIZE; j++) {
            const latitude = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + (j + 0.5) / TILE_SIZE) / size))) / DEG;
            for (let i = 0; i < TILE_SIZE; i++) {
                const height = heightAt(latitude, (x + (i + 0.5) / TILE_SIZE) / size * 360 - 180, zoom);
                heights[j * TILE_SIZE + i] = Math.max(0, height);
                low[j * TILE_SIZE + i] = height <= SEA_LEVEL ? 1 : 0;
            }
        }
        return { heights, low };
    };
}

// The grids of a world around a place, with their sea marked
async function seaAround(latitude, longitude, heightAt) {
    const { rings, grids } = await loadTerrainGrids(latitude, longitude, world(heightAt));
    markSea(grids);
    return { rings, grids };
}

// How much of the ground at a place is sea in a grid, 0 to 1
const seaAt = (grid, latitude, longitude) => grid.seaAt(tileX(longitude, grid.zoom), tileY(latitude, grid.zoom));

// Meters north and east of a place, for a place near it (degrees)
function offset(latitude, longitude, fromLatitude, fromLongitude) {
    return {
        north: (latitude - fromLatitude) * DEG * EARTH_RADIUS,
        east: (longitude - fromLongitude) * DEG * EARTH_RADIUS * Math.cos(fromLatitude * DEG)
    };
}

test('the sea is what is at or below sea level and runs to the edge of the map; a dry basin is not', async () => {
    // Land 300 m high with the ocean to the west of it, 200 km from the observer, who stands
    // in a basin 86 m below sea level and 30 km across (Death Valley is about this)
    const here = [36.2, -116.8];
    const { grids } = await seaAround(...here, (latitude, longitude) => {
        const { north, east } = offset(latitude, longitude, ...here);
        if (east < -200e3) return -3000;
        return Math.hypot(north, east) < 15e3 ? -86 : 300;
    });
    grids.forEach((grid, k) => {
        assert.equal(seaAt(grid, ...here), 0, `the basin in ring ${k}`);
        const rim = destination(...here, 90, 10e3);
        assert.equal(seaAt(grid, rim.latitude, rim.longitude), 0);
        assert.ok(grid.low.some((value) => value === 1), 'which is below sea level all the same');
    });
    // the ocean is sea, in the rings that reach it
    const ocean = destination(...here, 270, 250e3);
    const reached = grids.filter((grid) => seaAt(grid, ocean.latitude, ocean.longitude) === 1);
    assert.ok(reached.length >= 1 && reached.includes(grids[grids.length - 1]));
    // and nothing above sea level is
    for (const grid of grids) {
        for (let i = 0; i < grid.sea.length; i += 97) {
            assert.ok(grid.sea[i] === 0 || grid.low[i] === 1);
        }
    }
});

test('water with no way to the edge of the map is sea if it is as big as a sea', async () => {
    const here = [43, 34];
    const lake = (radius) => (latitude, longitude) => {
        const { north, east } = offset(latitude, longitude, ...here);
        return Math.hypot(north, east) < radius ? -500 : 200;
    };
    // 150 km in radius, 70,000 km2: more than OPEN_SEA_AREA
    assert.ok(Math.PI * 150e3 ** 2 > OPEN_SEA_AREA);
    const large = await seaAround(...here, lake(150e3));
    large.grids.forEach((grid, k) => assert.equal(seaAt(grid, ...here), 1, `ring ${k}`));
    const shore = destination(...here, 40, 170e3);
    assert.equal(seaAt(large.grids[large.grids.length - 1], shore.latitude, shore.longitude), 0);

    // 60 km in radius, 11,000 km2: a basin
    assert.ok(Math.PI * 60e3 ** 2 < OPEN_SEA_AREA);
    const small = await seaAround(...here, lake(60e3));
    small.grids.forEach((grid, k) => assert.equal(seaAt(grid, ...here), 0, `ring ${k}`));
});

test('a harbor is sea by way of its mouth', async () => {
    // A coast running north and south 4 km east of the observer, the sea beyond it. A bay
    // 1 km across lies 1 km east of the observer, joined to the sea by a channel 150 m wide:
    // too narrow for any tiles but the finest. A pond the same size, to the west, is joined
    // to nothing.
    const here = [-33.86, 151.2];
    const { grids } = await seaAround(...here, (latitude, longitude) => {
        const { north, east } = offset(latitude, longitude, ...here);
        if (east > 4000) return -20;
        if (Math.hypot(north, east - 1000) < 500) return 0;
        if (east > 1000 && Math.abs(north) < 75) return 0;
        if (Math.hypot(north, east + 1500) < 500) return -2;
        return 25;
    });
    const bay = destination(...here, 90, 1000);
    const pond = destination(...here, 270, 1500);
    const offshore = destination(...here, 90, 6000);
    assert.equal(seaAt(grids[0], bay.latitude, bay.longitude), 1);
    assert.equal(seaAt(grids[0], pond.latitude, pond.longitude), 0);
    assert.equal(seaAt(grids[0], offshore.latitude, offshore.longitude), 1);
    assert.equal(seaAt(grids[0], ...here), 0);
    // across the coast the share that is sea goes from none to all, by way of in between
    // (a kilometer north of the channel)
    const north = destination(...here, 0, 1000);
    const shares = [];
    for (let east = 3900; east <= 4100; east += 5) {
        const place = destination(north.latitude, north.longitude, 90, east);
        shares.push(seaAt(grids[0], place.latitude, place.longitude));
    }
    assert.equal(shares[0], 0);
    assert.equal(shares[shares.length - 1], 1);
    assert.ok(shares.some((share) => share > 0 && share < 1));
    assert.ok(shares.every((share, i) => i === 0 || share >= shares[i - 1]));
});

test('a fjord shut off in the coarser tiles is sea by way of the finer ones', async () => {
    // The open sea 30 km to the north, and a fjord 3 km wide running south from it past the
    // observer (who stands on its shore) for 40 km more. In the tiles of the second ring
    // alone, a bar lies across the fjord 3 km north of the observer, as where such tiles
    // were made from measurements too coarse to show the sound.
    const here = [69.65, 19];
    let barZoom = -1;
    const heightAt = (latitude, longitude, zoom) => {
        const { north, east } = offset(latitude, longitude, ...here);
        if (north > 30e3) return -200;
        if (zoom === barZoom && Math.abs(north - 3000) < 600) return 40;
        return Math.abs(east - 2000) < 1500 && north > -40e3 ? -60 : 400;
    };
    const open = await seaAround(...here, heightAt);
    barZoom = open.rings[1].zoom;
    assert.notEqual(barZoom, open.rings[0].zoom);
    const { rings, grids } = await seaAround(...here, heightAt);

    const along = (north) => {
        const place = destination(...here, 0, north);
        return [place.latitude, place.longitude + 2000 / (EARTH_RADIUS * Math.cos(here[0] * DEG)) / DEG];
    };
    // the bar is there, in the second ring's tiles
    assert.equal(grids[1].low[0] !== undefined && seaAt(grids[1], ...along(3000)), 0);
    // beyond it, 20 km south of the observer and outside the finest tiles, the fjord is sea
    assert.ok(20e3 > rings[0].outer);
    assert.equal(seaAt(grids[1], ...along(-20e3)), 1);
    // as it is beside the observer in the finest
    assert.equal(seaAt(grids[0], ...along(0)), 1);
    assert.equal(seaAt(grids[0], ...along(3000)), 1);
    // and the land beside it is not
    assert.equal(seaAt(grids[0], ...here), 0);
});

test('with no word of what is at sea level, there is no sea, and the horizon is the same either way', async () => {
    const here = [8.72, 167.73];
    const heightAt = (latitude, longitude) => {
        const { north, east } = offset(latitude, longitude, ...here);
        return Math.hypot(north, east) < 400 ? 3 : -40;
    };
    const withSea = await seaAround(...here, heightAt);
    assert.equal(seaAt(withSea.grids[0], here[0] + 0.02, here[1]), 1);

    // tiles that come as their heights alone
    const plain = world(heightAt);
    const { rings, grids } = await loadTerrainGrids(...here, async (zoom, x, y) => (await plain(zoom, x, y)).heights);
    markSea(grids);
    for (const grid of grids) {
        assert.equal(grid.low, null);
        assert.equal(grid.sea, null);
        assert.equal(seaAt(grid, here[0] + 0.02, here[1]), 0);
    }
    const a = horizonFromGrids(...here, withSea.rings, withSea.grids);
    const b = horizonFromGrids(...here, rings, grids);
    assert.deepEqual(a.sines, b.sines);
    assert.deepEqual(a.distances, b.distances);
    assert.equal(a.height, b.height);
});

test('a grid reads no sea outside itself', () => {
    const grid = new TerrainGrid({ zoom: 5, x0: 10, y0: 12, columns: 1, rows: 1 });
    grid.setTile(0, 0, new Float32Array(TILE_SIZE * TILE_SIZE), new Uint8Array(TILE_SIZE * TILE_SIZE).fill(1));
    assert.equal(grid.seaAt(10.5, 12.5), 0, 'before the sea is marked');
    markSea([grid]);
    assert.equal(grid.seaAt(10.5, 12.5), 1);
    assert.equal(grid.seaAt(9.9, 12.5), 0);
    assert.equal(grid.seaAt(10.5, 13.1), 0);
});
