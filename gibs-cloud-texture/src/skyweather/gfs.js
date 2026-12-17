/* NOAA GFS 0.25° forecast fields on AWS Open Data (noaa-gfs-bdp-pds): finding the newest run
 * that covers a time, reading the .idx inventory, and fetching and decoding only the messages
 * the builder needs, each cropped to the area around the observer as soon as it is decoded so
 * no more than one global field is ever in memory.
 */
import { fetchBytes } from './rangeFile.js';
import { decodeGrib2, grib2Scratch } from './grib2.js';

export const GFS_BUCKET = 'https://noaa-gfs-bdp-pds.s3.amazonaws.com';
// The cycle's files appear about 3.5 hours after the run time; older runs are tried after
const RUN_HOURS = [0, 6, 12, 18];
const MAX_FORECAST_HOUR = 120;      // hourly steps go this far

// Pressure levels with 3D cloud fraction (TCDC). 50 mb is left out: it is almost always 0.
export const CLOUD_LEVELS = [100, 150, 200, 250, 300, 350, 400, 450, 500, 550, 600, 650, 700, 750,
    800, 850, 900, 925, 950, 975, 1000];

/**
 * Fields the builder reads: [name, idx variable, idx level, match on the time column].
 * The layer bases and tops are only written as averages since the previous output (not at f000).
 */
export function gfsFields() {
    const fields = CLOUD_LEVELS.map((p) => [`tcdc_${p}`, 'TCDC', `${p} mb`, /fcst$|anl$/]);
    fields.push(
        ['low', 'LCDC', 'low cloud layer', /hour fcst$|anl$/],
        ['middle', 'MCDC', 'middle cloud layer', /hour fcst$|anl$/],
        ['high', 'HCDC', 'high cloud layer', /hour fcst$|anl$/],
        ['total', 'TCDC', 'entire atmosphere', /hour fcst$|anl$/]
    );
    for (const layer of ['low', 'middle', 'high']) {
        fields.push([`${layer}_base`, 'PRES', `${layer} cloud bottom level`, /ave fcst$/]);
        fields.push([`${layer}_top`, 'PRES', `${layer} cloud top level`, /ave fcst$/]);
    }
    return fields;
}

const pad = (n) => String(n).padStart(2, '0');

export function gfsUrl(run, hour) {
    const d = new Date(run);
    const day = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
    const cycle = pad(d.getUTCHours());
    return `${GFS_BUCKET}/gfs.${day}/${cycle}/atmos/gfs.t${cycle}z.pgrb2.0p25.f${String(hour).padStart(3, '0')}`;
}

export function parseIdx(text) {
    const lines = text.trim().split('\n').map((line) => line.split(':'));
    return lines.map((p, i) => ({
        offset: Number(p[1]),
        end: i + 1 < lines.length ? Number(lines[i + 1][1]) : null,     // null: to the end of the file
        variable: p[3],
        level: p[4],
        timing: p[5]
    }));
}

/**
 * The newest run whose file for the hour nearest `time` exists, with forecast hour >= 1 (so the
 * averaged layer fields are there). Returns { run, hour, valid, url, inventory }.
 */
export async function findStep({ time, fetchFn, stats, maxRunsBack = 6 }) {
    const valid = Math.round(time / 3_600_000) * 3_600_000;
    // Newest cycle at or before the valid time minus one hour
    const latest = valid - 3_600_000;
    const d = new Date(latest);
    let cycleHour = Math.max(...RUN_HOURS.filter((h) => h <= d.getUTCHours()));
    let run = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), cycleHour);
    for (let tries = 0; tries < maxRunsBack; tries++, run -= 6 * 3_600_000) {
        const hour = (valid - run) / 3_600_000;
        if (hour < 1 || hour > MAX_FORECAST_HOUR) continue;
        const url = gfsUrl(run, hour);
        try {
            const idx = await fetchBytes(fetchFn, `${url}.idx`, stats);
            return { run, hour, valid, url, inventory: parseIdx(new TextDecoder().decode(idx)) };
        } catch {
            // Not published yet (403/404 from S3): try the run before
        }
    }
    throw new Error(`no GFS run found for ${new Date(valid).toISOString()}`);
}

/** Grid indices (rows from 90N down, columns east from 0E) covering a lat/lon window plus a cell. */
export function cropWindow(window, grid) {
    const row0 = Math.max(0, Math.floor((grid.lat1 - window.north) / grid.dj) - 1);
    const row1 = Math.min(grid.nj - 1, Math.ceil((grid.lat1 - window.south) / grid.dj) + 1);
    const col0 = Math.floor((window.west - grid.lon1) / grid.di) - 1;
    const col1 = Math.ceil((window.east - grid.lon1) / grid.di) + 1;
    return { row0, row1, col0, col1 };
}

/**
 * Fetch and decode the builder's fields for one step, keeping only the crop around the window.
 * Up to `concurrency` messages are fetched at once; each is decoded as soon as it arrives.
 */
export async function readStep({ step, window, fetchFn, stats, onField = () => {} }) {
    const wanted = gfsFields().map(([name, variable, level, timing]) => {
        const entry = step.inventory.find((e) => e.variable === variable && e.level === level && timing.test(e.timing));
        return { name, entry };
    });
    const missing = wanted.filter((w) => !w.entry).map((w) => w.name);
    const fields = {};
    let crop = null;
    let decodeMs = 0;
    const queue = wanted.filter((w) => w.entry);
    // Shared by this step's decodes, and dropped with it
    const scratch = grib2Scratch();
    // Once one message fails the step has failed: the other workers stop taking messages
    let failed = false;
    const worker = async () => {
        while (queue.length && !failed) {
            const { name, entry } = queue.shift();
            const bytes = await fetchBytes(fetchFn, step.url, stats, [entry.offset, entry.end]);
            if (failed) return;
            const t0 = Date.now();
            const message = decodeGrib2(bytes, { crop: (grid) => cropWindow(window, grid), scratch });
            crop ??= { ...message.window, grid: message.grid };
            fields[name] = message.values;
            decodeMs += Date.now() - t0;
            onField(name);
        }
    };
    // Workers allow 6 open connections per request; more would only queue
    await Promise.all(Array.from({ length: 6 }, () => worker().catch((error) => {
        failed = true;
        throw error;
    })));
    return { fields, crop, missing, decodeMs };
}

/** Height (m) of a pressure (Pa) in the standard atmosphere (troposphere and lower stratosphere). */
export function pressureHeight(pa) {
    if (!(pa > 0)) return NaN;
    if (pa > 22632) return 44330.8 * (1 - (pa / 101325) ** 0.190263);
    return 11000 + 6341.6 * Math.log(22632 / pa);
}
