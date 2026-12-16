/* terrainSea.js - where the sea is, among the heights of the land around the sky view's observer
 *
 * The ground of the sky view is drawn as water where it is sea (terrainPanorama.js keeps how
 * much of each pixel of its picture is, and shaders/skyview/sea.glsl draws it). The elevation
 * tiles (terrainTile.js) don't say what is water. What they do say is what is at or below sea
 * level: the sea is in them at a height of exactly 0 where the land around was measured from
 * orbit (SRTM), and as the sea floor, below 0, everywhere else. But so is the little land that
 * lies below sea level: Death Valley, the shores of the Dead Sea. The two are told apart by
 * what they are joined to:
 *
 *   - In the coarsest tiles, which reach 400 km or more from the observer every way, a stretch
 *     of pixels at or below sea level is sea if it runs to the edge of the tiles, as an ocean
 *     does, or is larger than any dry basin (OPEN_SEA_AREA), as the Black Sea is. Death Valley
 *     is neither.
 *   - In each finer set of tiles, the sea is what is at or below sea level and joined, through
 *     pixels that are too, to a place where the next coarser tiles have sea. So a harbor or a
 *     fjord too narrow to show in the coarse tiles is sea, by way of its mouth, and a basin in
 *     the desert is not, however much of the fine tiles it fills.
 *
 * Where this goes wrong. Land below sea level that is next to the sea, with nothing between
 * them as wide as a pixel of the tiles (30 m at the finest), is taken for sea: polders behind
 * their dikes. So is the dry land around a sea that lies below sea level itself, the Caspian's
 * northern shore. An inlet whose only way to the sea leaves the finest tiles through a channel
 * too narrow for the next coarser ones is taken for land. Lakes and rivers above sea level are
 * not looked for at all: they stay land.
 *
 * Nothing here touches the DOM or three.js, so it can be tested with `npm test`.
 */
import { TILE_SIZE } from './terrainTile.js';

// A stretch at or below sea level that doesn't reach the edge of the coarsest tiles is sea if
// it covers at least this much (square meters: 50,000 km2). The largest dry land below sea
// level, the Qattara Depression, is 20,000 km2; the Black Sea is 440,000.
export const OPEN_SEA_AREA = 50e9;

// Radius (m) of the sphere that Web Mercator is drawn on (as in terrainTile.js)
const MERCATOR_RADIUS = 6378137;

// The area of ground (square meters) that a pixel takes in, for each row of a grid's pixels:
// Web Mercator's pixels are narrower and shorter by the cosine of the latitude
function rowAreas(grid) {
    const across = 2 ** grid.zoom * TILE_SIZE;
    const equator = 2 * Math.PI * MERCATOR_RADIUS / across;
    const areas = new Float64Array(grid.height);
    for (let y = 0; y < grid.height; y++) {
        const side = equator / Math.cosh(Math.PI * (1 - 2 * (grid.y0 * TILE_SIZE + y + 0.5) / across));
        areas[y] = side * side;
    }
    return areas;
}

// Spreads the sea from the pixels listed in queue[0 .. count - 1], which are sea already, to
// every pixel of `low` joined to them (side by side, not corner to corner). Returns how many
// pixels the list has grown to: all of them sea.
function spread(low, sea, width, height, queue, count) {
    for (let head = 0; head < count; head++) {
        const i = queue[head];
        const x = i % width;
        if (x > 0 && low[i - 1] === 1 && sea[i - 1] === 0) {
            sea[i - 1] = 1;
            queue[count++] = i - 1;
        }
        if (x < width - 1 && low[i + 1] === 1 && sea[i + 1] === 0) {
            sea[i + 1] = 1;
            queue[count++] = i + 1;
        }
        if (i >= width && low[i - width] === 1 && sea[i - width] === 0) {
            sea[i - width] = 1;
            queue[count++] = i - width;
        }
        if (i < width * (height - 1) && low[i + width] === 1 && sea[i + width] === 0) {
            sea[i + width] = 1;
            queue[count++] = i + width;
        }
    }
    return count;
}

// The sea in the coarsest grid: each stretch of pixels at or below sea level that reaches the
// edge of the grid, or covers OPEN_SEA_AREA
function openSea(grid) {
    const { width, height, low } = grid;
    const sea = new Uint8Array(width * height);
    // 1 for a pixel of a stretch being looked at, or found not to be sea
    const tried = new Uint8Array(width * height);
    const queue = new Int32Array(width * height);
    const areas = rowAreas(grid);
    for (let start = 0; start < low.length; start++) {
        if (low[start] === 0 || tried[start] === 1) continue;
        tried[start] = 1;
        queue[0] = start;
        const count = spread(low, tried, width, height, queue, 1);
        let area = 0;
        let open = false;
        for (let q = 0; q < count && !open; q++) {
            const x = queue[q] % width;
            const y = (queue[q] - x) / width;
            area += areas[y];
            open = x === 0 || y === 0 || x === width - 1 || y === height - 1 || area >= OPEN_SEA_AREA;
        }
        if (open) {
            for (let q = 0; q < count; q++) {
                sea[queue[q]] = 1;
            }
        }
    }
    return sea;
}

// Carries the sea across from one grid to another that covers the same ground, coarser or
// finer: the pixels of `grid` at or below sea level whose middles are sea in `other` are sea,
// and so are all those joined to them. Returns how many pixels of sea that added.
function joinSea(grid, other) {
    const { width, height, low, sea } = grid;
    const queue = new Int32Array(width * height);
    // a pixel of this grid, in pixels of the other
    const scale = 2 ** (other.zoom - grid.zoom);
    // (the grids' columns are counted without wrapping at the date line, each from its own
    // block's west edge: a whole turn of the map apart is the same place)
    const around = 2 ** other.zoom * TILE_SIZE;
    const columns = new Int32Array(width);
    for (let x = 0; x < width; x++) {
        let column = Math.floor((grid.x0 * TILE_SIZE + x + 0.5) * scale) - other.x0 * TILE_SIZE;
        if (column < 0) column += around;
        if (column >= other.width) column -= around;
        columns[x] = column >= 0 && column < other.width ? column : -1;
    }
    let count = 0;
    for (let y = 0; y < height; y++) {
        const row = Math.floor((grid.y0 * TILE_SIZE + y + 0.5) * scale) - other.y0 * TILE_SIZE;
        if (row < 0 || row >= other.height) continue;
        for (let x = 0; x < width; x++) {
            const i = y * width + x;
            if (low[i] === 1 && sea[i] === 0 && columns[x] >= 0 && other.sea[row * other.width + columns[x]] === 1) {
                sea[i] = 1;
                queue[count++] = i;
            }
        }
    }
    return count === 0 ? 0 : spread(low, sea, width, height, queue, count);
}

/* Works out where the sea is in the grids of heights around a place (as loadTerrainGrids()
 * in terrainHorizon.js gives them, from the finest to the coarsest), and leaves it in each
 * grid's `sea`: a byte to a pixel, 1 for sea, which TerrainGrid.seaAt reads. Grids whose tiles
 * came without their pixels at or below sea level (TerrainGrid.low) get no sea, and nor do
 * the others then. */
export function markSea(grids) {
    if (grids.some((grid) => grid.low === null)) {
        for (const grid of grids) {
            grid.sea = null;
        }
        return;
    }
    const last = grids.length - 1;
    grids.forEach((grid, k) => {
        grid.sea = k === last ? openSea(grid) : new Uint8Array(grid.width * grid.height);
    });
    // From the coarsest grid in, and then back out: the tiles of one zoom level are not made
    // from the same measurements as those of the next, and a sound that is open water in the
    // fine tiles can be closed in the coarse ones (or the other way round), so a fjord beyond
    // it has to be reached from whichever side shows the way in. Twice at most, in case the
    // way back out opens another way in.
    for (let round = 0; round < 2; round++) {
        let added = 0;
        for (let k = last - 1; k >= 0; k--) {
            added += joinSea(grids[k], grids[k + 1]);
        }
        for (let k = 1; k <= last; k++) {
            added += joinSea(grids[k], grids[k - 1]);
        }
        if (added === 0) break;
    }
}
