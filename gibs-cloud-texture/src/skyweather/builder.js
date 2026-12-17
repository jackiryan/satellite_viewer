/* One-step "weather around the observer" builder: GOES-18/19 Level 2 clouds and aerosols where a
 * GOES satellite sees the place, and NOAA GFS cloud fields everywhere, for one observer and one
 * time. This is the spike for running the builder in a Worker: it reads only the HDF5 chunks and
 * GRIB2 messages it needs, and reports what that cost.
 *
 * Output, on a latitude/longitude window of +-radiusKm around the observer:
 *   fine    0.04° (about 4 km) RGBA texels from GOES, parallax corrected:
 *             R  total cloud fraction (CCL TCF), 0..1 -> 0..255
 *             G  cloud-top height (ACHA HT), 0..20 km -> 0..255
 *             B  cloud reflectance sqrt(R) * 255, R from optical depth (COD) and phase
 *             A  cloud-top phase (ACTP): 0 clear, 1 liquid, 2 supercooled, 3 mixed, 4 ice,
 *                5 unknown, 255 no data
 *   coarse  0.25° cells on the GFS grid: GFS low/middle/high/total cover (0..1), layer base and
 *           top heights (km, standard atmosphere), cloud fraction on 21 pressure levels, and
 *           GOES AOD (550 nm) and Angstrom exponent averaged over the cell (NaN where none)
 */
import { cloudReflectance } from '../albedo.js';
import { RangeFile, FetchStats } from './rangeFile.js';
import { decodeValues, openHdf5 } from './hdf5.js';
import { PRODUCTS, chooseSatellite, findScan, toScanAngles } from './goes.js';
import { CLOUD_LEVELS, findStep, pressureHeight, readStep } from './gfs.js';

const KM_PER_DEG = 111.195;
const MAX_CLOUD_TOP = 20000;            // m, top of the G channel's range
const PARALLAX_STEPS = 2;
const EDGE_MARGIN = 3;                  // pixels around the region read from each product

export function observerWindow(lat, lon, radiusKm, resolution) {
    const dLat = radiusKm / KM_PER_DEG;
    const dLon = Math.min(180, dLat / Math.max(0.05, Math.cos(lat * Math.PI / 180)));
    const rows = Math.round((2 * dLat) / resolution);
    const cols = Math.round((2 * dLon) / resolution);
    return {
        north: Math.min(89.9, lat + dLat), south: Math.max(-89.9, lat - dLat),
        west: lon - dLon, east: lon + dLon,
        rows, cols, resolution
    };
}

const texelLat = (w, r) => w.north - (r + 0.5) * ((w.north - w.south) / w.rows);
const texelLon = (w, c) => w.west + (c + 0.5) * ((w.east - w.west) / w.cols);

/**
 * Build one step. `probe` is optional instrumentation: probe.mark(stage) is called at the end of
 * each stage (the bench script reads CPU time and memory there).
 */
export async function buildSkyWeather({
    lat, lon, time = Date.now(), radiusKm = 400, resolution = 0.04,
    sources = ['goes', 'gfs'], fetchFn = (input, init) => fetch(input, init), probe = { mark() {} }
}) {
    const started = Date.now();
    const window = observerWindow(lat, lon, radiusKm, resolution);
    const report = { observer: { lat, lon, time: new Date(time).toISOString() }, window, stages: [] };
    const mark = (stage, extra = {}) => {
        report.stages.push({ stage, wallMs: Date.now() - started, ...extra });
        probe.mark(stage);
    };

    const [goes, gfs] = await Promise.all([
        sources.includes('goes') ? buildGoes({ lat, lon, time, window, fetchFn, mark }) : null,
        sources.includes('gfs') ? buildGfs({ time, window, fetchFn, mark }) : null
    ]);
    report.goes = goes?.report ?? null;
    report.gfs = gfs?.report ?? null;
    const coarse = combineCoarse(gfs, goes, window);
    report.coarse = coarse && { rows: coarse.rows, cols: coarse.cols, layers: Object.keys(coarse.layers) };
    report.atObserver = sampleAtObserver(lat, lon, window, goes, coarse);
    report.wallMs = Date.now() - started;
    mark('done');
    return { report, fine: goes?.fine ?? null, coarse };
}

/* ------------------------------------------------------------------------------- GOES */

async function buildGoes({ lat, lon, time, window, fetchFn, mark }) {
    const satellite = chooseSatellite(lat, lon);
    if (!satellite) return { report: { skipped: 'no GOES satellite sees this place within the view angle limit' } };
    const stats = new FetchStats();
    const scan = await findScan({ satellite, time, fetchFn, stats });
    if (!scan) return { report: { satellite: satellite.name, skipped: 'no full-disk scan in the last 30 minutes' } };
    mark('goes_listed', { requests: stats.requests, bytes: stats.bytes });

    // Open every product and read the region of each variable that the window can see
    const products = {};
    await Promise.all(Object.entries(scan.files).filter(([, f]) => f).map(async ([product, file]) => {
        const rangeFile = new RangeFile(file.url, { fetchFn, size: file.size, stats: new FetchStats() });
        const h5 = await openHdf5(rangeFile);
        const [xAttrs, yAttrs, proj] = await Promise.all([
            h5.get('x').then((d) => d.attrs()), h5.get('y').then((d) => d.attrs()),
            h5.get('goes_imager_projection').then((d) => d.attrs())
        ]);
        const first = await h5.get(PRODUCTS[product].variables[0]);
        const grid = {
            x0: xAttrs.add_offset, dx: xAttrs.scale_factor, y0: yAttrs.add_offset, dy: yAttrs.scale_factor,
            lon0: proj.longitude_of_projection_origin, rows: first.shape[0], cols: first.shape[1]
        };
        const region = regionFor(window, grid);
        const variables = {};
        let chunks = 0;
        await Promise.all(PRODUCTS[product].variables.map(async (name) => {
            const ds = name === first.name ? first : await h5.get(name);
            variables[name] = await readVariable(ds, region);
            chunks += ds.lastChunkCount ?? 0;
        }));
        products[product] = { grid, region, variables, file, stats: rangeFile.stats, chunks };
    }));
    let bytes = 0;
    let requests = stats.requests;
    let retries = stats.retries;
    const retried = [...stats.retried];
    for (const p of Object.values(products)) {
        bytes += p.stats.bytes;
        requests += p.stats.requests;
        retries += p.stats.retries;
        retried.push(...p.stats.retried);
    }
    mark('goes_read', { requests, bytes: bytes + stats.bytes });

    const fine = resampleGoes(window, products, satellite.lon0);
    mark('goes_resampled');

    return {
        fine,
        products,
        report: {
            satellite: satellite.name,
            viewZenith: Math.round(satellite.zenith * 10) / 10,
            scanStart: new Date(scan.start).toISOString(),
            ageMinutes: Math.round((time - scan.start) / 60_000),
            files: Object.fromEntries(Object.entries(scan.files).map(([product, f]) => [product, f ? {
                key: f.key.split('/').pop(), scanStart: new Date(f.start).toISOString(), fileBytes: f.size,
                bytesRead: products[product]?.stats.bytes, requests: products[product]?.stats.requests,
                chunks: products[product]?.chunks,
                region: products[product]?.region && {
                    rows: products[product].region.rows, cols: products[product].region.cols
                }
            } : null])),
            listing: { requests: stats.requests, bytes: stats.bytes },
            requests,
            retries,
            retried: retried.slice(0, 20),
            bytesRead: bytes + stats.bytes
        }
    };
}

// netCDF's default fill values, for variables without a _FillValue attribute
const NC_FILL = { int: { 1: -127, 2: -32767, 4: -2147483647 }, uint: { 1: 255, 2: 65535, 4: 4294967295 }, float: 9.969209968386869e36 };
const AS_UNSIGNED = new Map([[Int8Array, Uint8Array], [Int16Array, Uint16Array], [Int32Array, Uint32Array]]);

/**
 * Read a variable's region (or nothing, with no region), and its fill value as the stored type
 * holds it, so `raw === fill` finds it. netCDF writes unsigned integers (GOES HT, COD, AOD, ...)
 * as signed HDF5 types with _Unsigned = "true"; those are reinterpreted as unsigned, fill included.
 */
async function readVariable(ds, region) {
    const attrs = await ds.attrs();
    const { cls, size, signed } = ds.type;
    let fill = decodeValues(new Uint8Array(size), ds.type, 1);       // one value of the stored type
    fill[0] = attrs._FillValue ?? (cls === 1 ? NC_FILL.float : NC_FILL[signed ? 'int' : 'uint'][size]);
    let values = region ? await ds.readRegion(region.rows, region.cols, fill[0]) : null;
    const Unsigned = attrs._Unsigned === 'true' && AS_UNSIGNED.get(fill.constructor);
    if (Unsigned) {
        fill = new Unsigned(fill.buffer, fill.byteOffset, 1);
        if (values) values = new Unsigned(values.buffer, values.byteOffset, values.length);
    }
    return { values, fill: fill[0], scale: attrs.scale_factor ?? 1, offset: attrs.add_offset ?? 0 };
}

/** Rows and columns of a product's grid that the window's points can appear in, cloud tops included. */
function regionFor(window, grid) {
    let rMin = Infinity, rMax = -Infinity, cMin = Infinity, cMax = -Infinity;
    const steps = 24;
    for (let i = 0; i <= steps; i++) {
        for (let j = 0; j <= steps; j++) {
            const la = window.south + (window.north - window.south) * (i / steps);
            const lo = window.west + (window.east - window.west) * (j / steps);
            for (const h of [0, MAX_CLOUD_TOP]) {
                const p = toScanAngles(la, lo, h, grid.lon0);
                if (!p.visible) continue;
                const c = (p.x - grid.x0) / grid.dx;
                const r = (p.y - grid.y0) / grid.dy;
                rMin = Math.min(rMin, r); rMax = Math.max(rMax, r);
                cMin = Math.min(cMin, c); cMax = Math.max(cMax, c);
            }
        }
    }
    if (rMin === Infinity) return null;
    const clamp = (v, n) => Math.max(0, Math.min(n, v));
    return {
        rows: [clamp(Math.floor(rMin) - EDGE_MARGIN, grid.rows), clamp(Math.ceil(rMax) + EDGE_MARGIN + 1, grid.rows)],
        cols: [clamp(Math.floor(cMin) - EDGE_MARGIN, grid.cols), clamp(Math.ceil(cMax) + EDGE_MARGIN + 1, grid.cols)]
    };
}

/** Raw stored value of a variable at scan angles (x, y), nearest pixel, or its fill value. */
function sample(product, name, x, y) {
    const v = product.variables[name];
    if (!v.values || !product.region) return v.fill;
    const { grid, region } = product;
    const c = Math.round((x - grid.x0) / grid.dx) - region.cols[0];
    const r = Math.round((y - grid.y0) / grid.dy) - region.rows[0];
    const width = region.cols[1] - region.cols[0];
    if (c < 0 || r < 0 || c >= width || r >= region.rows[1] - region.rows[0]) return v.fill;
    return v.values[r * width + c];
}

function scaled(product, name, raw) {
    const v = product.variables[name];
    return raw === v.fill ? NaN : raw * v.scale + v.offset;
}

function resampleGoes(window, products, lon0) {
    const { rows, cols } = window;
    const rgba = new Uint8Array(rows * cols * 4);
    const aod = new Float32Array(rows * cols).fill(NaN);
    const angstrom = new Float32Array(rows * cols).fill(NaN);
    const { ACHA, CCL, COD, ACTP, AOD } = products;
    for (let r = 0; r < rows; r++) {
        const la = texelLat(window, r);
        for (let c = 0; c < cols; c++) {
            const lo = texelLon(window, c);
            const ground = toScanAngles(la, lo, 0, lon0);
            const i = r * cols + c;
            if (!ground.visible) {
                rgba[i * 4 + 3] = 255;
                continue;
            }
            // Parallax: a cloud top at height h over this texel shows up where the line from the
            // satellite through it meets the image; iterate with the height found there
            let p = ground;
            let height = 0;
            for (let k = 0; k < PARALLAX_STEPS && ACHA; k++) {
                const h = scaled(ACHA, 'HT', sample(ACHA, 'HT', p.x, p.y));
                if (!(h > 0)) break;
                height = h;
                p = toScanAngles(la, lo, h, lon0);
            }
            const tcf = CCL ? scaled(CCL, 'TCF', sample(CCL, 'TCF', p.x, p.y)) : NaN;
            const cod = COD ? scaled(COD, 'COD', sample(COD, 'COD', p.x, p.y)) : NaN;
            const phaseRaw = ACTP ? sample(ACTP, 'Phase', p.x, p.y) : 255;
            const phase = phaseRaw === ACTP?.variables.Phase.fill ? 255 : phaseRaw;
            const reflectance = cod > 0 ? cloudReflectance(cod, phase === 4 || phase === 3 ? 'ice' : 'water') : 0;
            rgba[i * 4] = Number.isFinite(tcf) ? Math.round(Math.min(1, Math.max(0, tcf)) * 255) : 0;
            rgba[i * 4 + 1] = Math.round(Math.min(1, height / MAX_CLOUD_TOP) * 255);
            rgba[i * 4 + 2] = Math.round(Math.sqrt(reflectance) * 255);
            rgba[i * 4 + 3] = phase;
            // Aerosols are at the ground: no parallax. Keep good and medium quality only.
            if (AOD) {
                const dqf = sample(AOD, 'DQF', ground.x, ground.y);
                if (dqf <= 1) {
                    aod[i] = scaled(AOD, 'AOD', sample(AOD, 'AOD', ground.x, ground.y));
                    angstrom[i] = scaled(AOD, 'AE1', sample(AOD, 'AE1', ground.x, ground.y));
                }
            }
        }
    }
    return { rows, cols, rgba, aod, angstrom };
}

/* -------------------------------------------------------------------------------- GFS */

async function buildGfs({ time, window, fetchFn, mark }) {
    const stats = new FetchStats();
    const step = await findStep({ time, fetchFn, stats });
    mark('gfs_inventory', { requests: stats.requests, bytes: stats.bytes });
    const { fields, crop, missing, decodeMs } = await readStep({ step, window, fetchFn, stats });
    mark('gfs_read', { requests: stats.requests, bytes: stats.bytes });
    return {
        fields, crop,
        report: {
            run: new Date(step.run).toISOString(), forecastHour: step.hour, valid: new Date(step.valid).toISOString(),
            fields: Object.keys(fields).length, missing, requests: stats.requests, bytesRead: stats.bytes,
            retries: stats.retries, retried: stats.retried,
            decodeMs
        }
    };
}

function combineCoarse(gfs, goes, window) {
    if (!gfs?.crop) return null;
    const { crop, fields } = gfs;
    const rows = crop.row1 - crop.row0 + 1;
    const cols = crop.col1 - crop.col0 + 1;
    const n = rows * cols;
    const layers = {};
    for (const name of ['low', 'middle', 'high', 'total']) {
        layers[name] = (fields[name] ?? new Float32Array(n).fill(NaN)).map((v) => v / 100);
    }
    for (const layer of ['low', 'middle', 'high']) {
        for (const end of ['base', 'top']) {
            const pa = fields[`${layer}_${end}`];
            layers[`${layer}_${end}_km`] = pa ? pa.map((v) => pressureHeight(v) / 1000) : new Float32Array(n).fill(NaN);
        }
    }
    layers.profile = new Float32Array(n * CLOUD_LEVELS.length);
    CLOUD_LEVELS.forEach((p, k) => {
        const f = fields[`tcdc_${p}`];
        for (let i = 0; i < n; i++) layers.profile[i * CLOUD_LEVELS.length + k] = f ? f[i] / 100 : NaN;
    });
    // GOES aerosols averaged into the GFS cells
    const aod = new Float32Array(n).fill(NaN);
    const angstrom = new Float32Array(n).fill(NaN);
    if (goes?.fine) {
        const sum = new Float64Array(n), sumAe = new Float64Array(n), count = new Uint32Array(n), countAe = new Uint32Array(n);
        const { grid } = crop;
        for (let r = 0; r < window.rows; r++) {
            const cellRow = Math.round((grid.lat1 - texelLat(window, r)) / grid.dj) - crop.row0;
            for (let c = 0; c < window.cols; c++) {
                const cellCol = Math.round((texelLon(window, c) - grid.lon1) / grid.di) - crop.col0;
                if (cellRow < 0 || cellRow >= rows || cellCol < 0 || cellCol >= cols) continue;
                const i = r * window.cols + c;
                const k = cellRow * cols + cellCol;
                const a = goes.fine.aod[i];
                if (Number.isFinite(a)) { sum[k] += a; count[k]++; }
                const e = goes.fine.angstrom[i];
                if (Number.isFinite(e)) { sumAe[k] += e; countAe[k]++; }
            }
        }
        for (let k = 0; k < n; k++) {
            if (count[k]) aod[k] = sum[k] / count[k];
            if (countAe[k]) angstrom[k] = sumAe[k] / countAe[k];
        }
    }
    layers.aod = aod;
    layers.angstrom = angstrom;
    return {
        rows, cols, levels: CLOUD_LEVELS,
        north: crop.grid.lat1 - crop.row0 * crop.grid.dj, west: crop.grid.lon1 + crop.col0 * crop.grid.di,
        step: crop.grid.di, layers
    };
}

function sampleAtObserver(lat, lon, window, goes, coarse) {
    const out = {};
    if (goes?.fine) {
        const r = Math.floor((window.north - lat) / ((window.north - window.south) / window.rows));
        const c = Math.floor((lon - window.west) / ((window.east - window.west) / window.cols));
        const i = r * window.cols + c;
        const px = goes.fine.rgba.subarray(i * 4, i * 4 + 4);
        out.goes = {
            cloudFraction: +(px[0] / 255).toFixed(2), cloudTopKm: +(px[1] / 255 * 20).toFixed(1),
            reflectance: +((px[2] / 255) ** 2).toFixed(2), phase: px[3]
        };
        // Share of the window with cloud, as a quick look at the scene
        let cloudy = 0, valid = 0;
        for (let k = 0; k < goes.fine.rows * goes.fine.cols; k++) {
            if (goes.fine.rgba[k * 4 + 3] !== 255) { valid++; if (goes.fine.rgba[k * 4] >= 128) cloudy++; }
        }
        out.goes.windowCloudyShare = valid ? +(cloudy / valid).toFixed(2) : null;
    }
    if (coarse) {
        const r = Math.round((coarse.north - lat) / coarse.step);
        const c = Math.round((((lon - coarse.west) % 360) + 360) % 360 / coarse.step);
        const i = r * coarse.cols + c;
        const L = coarse.layers;
        const f = (v) => (Number.isFinite(v) ? +v.toFixed(2) : null);
        out.gfs = {
            low: f(L.low[i]), middle: f(L.middle[i]), high: f(L.high[i]), total: f(L.total[i]),
            lowBaseKm: f(L.low_base_km[i]), lowTopKm: f(L.low_top_km[i]),
            highBaseKm: f(L.high_base_km[i]), highTopKm: f(L.high_top_km[i])
        };
        out.aod = { aod550: f(L.aod[i]), angstrom: f(L.angstrom[i]) };
    }
    return out;
}

/**
 * Pack a built step into one binary frame, as it would be stored: a little-endian u32 header
 * length, the JSON header (sizes, layer order, report), the fine RGBA texels, then the coarse
 * layers as float32 in header order.
 */
export function packFrame({ report, fine, coarse }) {
    const layers = coarse ? Object.entries(coarse.layers) : [];
    const header = new TextEncoder().encode(JSON.stringify({
        version: 1,
        window: report.window,
        fine: fine && { rows: fine.rows, cols: fine.cols, channels: ['tcf', 'top', 'reflectance', 'phase'] },
        coarse: coarse && {
            rows: coarse.rows, cols: coarse.cols, north: coarse.north, west: coarse.west, step: coarse.step,
            levels: coarse.levels, layers: layers.map(([name, v]) => ({ name, length: v.length }))
        },
        goes: report.goes, gfs: report.gfs
    }));
    const pad = (4 - ((4 + header.length) % 4)) % 4;
    const fineBytes = fine ? fine.rgba.length : 0;
    const coarseBytes = layers.reduce((a, [, v]) => a + v.length * 4, 0);
    const out = new Uint8Array(4 + header.length + pad + fineBytes + coarseBytes);
    new DataView(out.buffer).setUint32(0, header.length + pad, true);
    out.set(header, 4);
    out.fill(0x20, 4 + header.length, 4 + header.length + pad);
    let at = 4 + header.length + pad;
    if (fine) { out.set(fine.rgba, at); at += fineBytes; }
    for (const [, v] of layers) {
        out.set(new Uint8Array(v.buffer, v.byteOffset, v.byteLength), at);
        at += v.byteLength;
    }
    return out;
}
