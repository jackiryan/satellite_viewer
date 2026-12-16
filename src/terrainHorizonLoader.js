/* terrainHorizonLoader.js - gets the terrain horizon (terrainHorizon.js) of the place the sky
 * view's observer stands, and with it the picture of the land below that horizon
 * (terrainPanorama.js), from the worker that fetches the elevation tiles and works them out
 * (terrainWorker.js).
 *
 * The page asks for a place with request() each time the observer moves. The horizon comes
 * about a second later, through the callback, and only if the observer hasn't been moved again
 * in the meantime: an answer for a place that is no longer wanted is dropped, whatever order
 * the answers come in. Horizons already worked out are remembered, so going back to a place
 * gets its horizon at once, from request() itself.
 *
 * When the tiles can't be had (no network, the tile server is down or says no) nothing is
 * called and the page keeps the level horizon it has without one. One warning goes to the
 * console, and the place is tried again a couple of times, and when the browser comes back
 * online.
 */
import TerrainWorker from './terrainWorker.js?worker';
import { MAX_TILE_LATITUDE } from './terrainTile.js';

// After the observer moves, wait this long (ms) for them to stay put before asking: holding an
// arrow key down on the Location menu's map moves them a degree at a time
const SETTLE_DELAY = 200;
// After a failure, try again after these delays (ms), then leave it until the place changes
const RETRY_DELAYS = [15000, 60000];
// This many horizons are remembered. Each comes with the picture of the land below it
// (terrainPanorama.js), 3.2 MB in all, so this is 19 MB at most; a place that has dropped out
// is worked out again, from tiles that the browser's cache usually still has.
const MAX_CACHED = 6;

export class TerrainHorizonLoader {
    // onTerrain(terrain) is called with the terrain of the place asked for last, as
    // terrainHorizon() gives it, once it has been worked out
    constructor(onTerrain) {
        this.onTerrain = onTerrain;
        // the terrains worked out so far, by place, the least recently used first
        this.cache = new Map();
        // the place asked for last, as { key, latitude, longitude, background, attempts },
        // while its terrain is still to come
        this.wanted = null;
        // the id of the last request posted to the worker; only its answer counts
        this.lastId = 0;
        this.timer = null;
        this.warned = false;

        try {
            this.worker = new TerrainWorker();
            this.worker.onmessage = (event) => this.onMessage(event.data);
            // the worker's script didn't load, or something in it threw
            this.worker.onerror = (event) => {
                event.preventDefault?.();
                this.failed(this.lastId, event.message || 'the terrain worker failed');
            };
        } catch (error) {
            // no workers here: the horizon stays level
            this.worker = null;
        }

        this.onOnline = () => {
            if (this.wanted !== null) {
                this.wanted.attempts = 0;
                this.send();
            }
        };
        window.addEventListener('online', this.onOnline);
    }

    // Ask for the terrain at a place (degrees). Returns it if it is known already; otherwise
    // returns null, and onTerrain is called with it later, unless another place is asked for
    // first or it can't be had. `now` skips the wait for the observer to stay put. `background`
    // is for a place that nobody has just picked (the one the page opens at): its tiles are
    // fetched at a low priority, after whatever else the page is waiting for.
    request(latitude, longitude, now = false, background = false) {
        clearTimeout(this.timer);
        this.timer = null;
        this.wanted = null;
        // whatever the worker is doing is for a place no longer wanted
        this.lastId++;
        this.worker?.postMessage({ action: 'cancel' });

        const key = `${latitude},${longitude}`;
        const known = this.cache.get(key);
        if (known !== undefined) {
            this.cache.delete(key);
            this.cache.set(key, known);
            return known;
        }
        // nothing to ask for without a worker, or where there are no tiles (the last few degrees
        // before the poles): the horizon stays level
        if (this.worker === null || !(Math.abs(latitude) < MAX_TILE_LATITUDE)) {
            return null;
        }
        this.wanted = { key, latitude, longitude, background, attempts: 0 };
        if (now) {
            this.send();
        } else {
            this.timer = setTimeout(() => this.send(), SETTLE_DELAY);
        }
        return null;
    }

    send() {
        clearTimeout(this.timer);
        this.timer = null;
        const { latitude, longitude, background } = this.wanted;
        this.wanted.attempts++;
        this.worker.postMessage({ action: 'horizon', data: { id: ++this.lastId, latitude, longitude, background } });
    }

    onMessage({ type, id, terrain, reason }) {
        // an answer to a request since replaced or cancelled
        if (id !== this.lastId || this.wanted === null) {
            return;
        }
        if (type === 'failed') {
            this.failed(id, reason);
            return;
        }
        if (type !== 'horizon') {
            return;
        }
        this.cache.set(this.wanted.key, terrain);
        while (this.cache.size > MAX_CACHED) {
            this.cache.delete(this.cache.keys().next().value);
        }
        this.wanted = null;
        this.warned = false;
        this.onTerrain(terrain);
    }

    failed(id, reason) {
        if (id !== this.lastId || this.wanted === null) {
            return;
        }
        if (!this.warned) {
            // once, until a horizon next comes through
            this.warned = true;
            console.warn(`No terrain for the horizon, which stays level: ${reason}`);
        }
        const delay = RETRY_DELAYS[this.wanted.attempts - 1];
        if (delay !== undefined) {
            this.timer = setTimeout(() => this.send(), delay);
        }
    }

    dispose() {
        clearTimeout(this.timer);
        window.removeEventListener('online', this.onOnline);
        this.worker?.terminate();
        this.worker = null;
        this.wanted = null;
        this.cache.clear();
    }
}
