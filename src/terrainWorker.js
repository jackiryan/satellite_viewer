/* terrainWorker.js - works out the sky view's terrain horizon (terrainHorizon.js) and the
 * picture of the land below it (terrainPanorama.js) off the main thread: fetching some thirty
 * elevation tiles, decoding them and walking the rays takes a second or so, most of it waiting
 * for the network, and none of it should hold up a frame.
 *
 * The page (terrainHorizonLoader.js) posts
 *     { action: 'horizon', data: { id, latitude, longitude } }    work out the horizon there
 *     { action: 'cancel' }                                        never mind
 * and gets back one of
 *     { type: 'horizon', id, terrain }    terrain as terrainHorizon() gives it, and with it
 *                                         terrain.panorama, as terrainPanorama() gives it
 *     { type: 'failed', id, reason }      a tile couldn't be had, or it took too long
 * Only the place asked for last matters, so a new request drops the one before it: its fetches
 * are aborted and it is never answered.
 *
 * The heights of the tiles already fetched are kept (the last MAX_CACHED_TILES of them), so
 * going back to a place, or to one nearby, which shares the coarse tiles, asks for few or none.
 */
import { loadTerrainGrids, horizonFromGrids } from './terrainHorizon.js';
import { terrainPanorama } from './terrainPanorama.js';
import { tileUrl, decodeTerrainTile } from './terrainTile.js';

// About two places' worth of tiles, 256 KB each
const MAX_CACHED_TILES = 80;
// Give up on a horizon whose tiles haven't all come after this long (ms)
const TIMEOUT = 30000;

// Heights of the tiles fetched so far, by 'zoom/x/y', the least recently used first
const tiles = new Map();
// The request being worked on, as { id, controller }, or null
let current = null;

self.onmessage = (e) => {
    const { action, data } = e.data;
    switch (action) {
        case 'horizon':
            workOutHorizon(data);
            break;
        case 'cancel':
            current?.controller.abort();
            current = null;
            break;
        default:
            break;
    }
};

async function loadTile(zoom, x, y, signal) {
    const key = `${zoom}/${x}/${y}`;
    const cached = tiles.get(key);
    if (cached !== undefined) {
        // used again: move it to the back of the queue to be dropped
        tiles.delete(key);
        tiles.set(key, cached);
        return cached;
    }
    const response = await fetch(tileUrl(zoom, x, y), { signal });
    if (!response.ok) {
        throw new Error(`HTTP ${response.status} for terrain tile ${key}`);
    }
    const heights = await decodeTerrainTile(await response.arrayBuffer());
    tiles.set(key, heights);
    while (tiles.size > MAX_CACHED_TILES) {
        tiles.delete(tiles.keys().next().value);
    }
    return heights;
}

async function workOutHorizon({ id, latitude, longitude }) {
    current?.controller.abort();
    const controller = new AbortController();
    const request = { id, controller };
    current = request;
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, TIMEOUT);

    try {
        const { rings, grids, tiles: count } = await loadTerrainGrids(latitude, longitude,
            (zoom, x, y) => loadTile(zoom, x, y, controller.signal));
        if (current !== request) {
            return;
        }
        const terrain = { ...horizonFromGrids(latitude, longitude, rings, grids), tiles: count };
        terrain.panorama = terrainPanorama(latitude, longitude, rings, grids, terrain);
        // the arrays are handed over, not copied
        self.postMessage({ type: 'horizon', id, terrain },
            [terrain.sines.buffer, terrain.distances.buffer, terrain.panorama.surface.buffer, terrain.panorama.shadow.buffer]);
    } catch (error) {
        // one tile failed: the others are no use now
        controller.abort();
        // a request that was dropped for a newer one fails by being aborted; nobody is waiting
        if (current === request) {
            const reason = timedOut ? 'the terrain tiles took too long' : String(error?.message ?? error);
            self.postMessage({ type: 'failed', id, reason });
        }
    } finally {
        clearTimeout(timer);
        if (current === request) {
            current = null;
        }
    }
}
