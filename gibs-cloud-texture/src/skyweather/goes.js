/* GOES-18 / GOES-19 ABI Level 2 full-disk products on AWS Open Data (noaa-goes18, noaa-goes19):
 * which satellite sees a place best, which files hold a given scan, and the ABI fixed grid
 * projection (GOES-R Product User's Guide, volume 5, section 4.2.8), including points above the
 * ground, which is what the parallax correction needs.
 */
import { fetchBytes } from './rangeFile.js';

export const SATELLITES = {
    G19: { bucket: 'noaa-goes19', lon0: -75.0, name: 'GOES-19 (East)' },
    G18: { bucket: 'noaa-goes18', lon0: -137.0, name: 'GOES-18 (West)' }
};

// Past this view zenith angle the products are missing or poor (they stop near 80 degrees)
export const MAX_VIEW_ZENITH = 72;

// Products read by the builder, the variables used from each, and their full-disk grid step
export const PRODUCTS = {
    ACHA: { variables: ['HT'], note: 'cloud-top height, 10 km' },
    CCL: { variables: ['TCF'], note: 'cloud fraction, 10 km, full disk hourly', maxAgeMinutes: 70 },
    COD: { variables: ['COD'], note: 'cloud optical depth, 4 km' },
    ACTP: { variables: ['Phase'], note: 'cloud-top phase, 2 km' },
    AOD: { variables: ['AOD', 'AE1', 'DQF'], note: 'aerosol optical depth at 550 nm and Angstrom exponent, 2 km, daytime' }
};

// GRS80, as in the files' goes_imager_projection variable
const A = 6378137.0;
const B = 6356752.31414;
const E2 = 1 - (B * B) / (A * A);
const PERSPECTIVE = 35786023.0;
const H = PERSPECTIVE + A;
const DEG = Math.PI / 180;

/**
 * Fixed grid scan angles (x, y in radians) of the point at geodetic lat/lon (degrees) and height
 * h (m) above the ellipsoid, seen from a satellite over lon0, and the view zenith angle there
 * (degrees). visible is false behind the Earth's limb.
 */
export function toScanAngles(lat, lon, h, lon0) {
    const phi = lat * DEG;
    const dl = (lon - lon0) * DEG;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    const n = A / Math.sqrt(1 - E2 * sinPhi * sinPhi);
    const px = (n + h) * cosPhi * Math.cos(dl);
    const py = (n + h) * cosPhi * Math.sin(dl);
    const pz = (n * (1 - E2) + h) * sinPhi;
    const sx = H - px;
    const sy = -py;
    const sz = pz;
    const range = Math.hypot(sx, sy, sz);
    const x = Math.asin(-sy / range);
    const y = Math.atan(sz / sx);
    // View zenith: angle between the local vertical and the direction to the satellite
    const cosZ = (cosPhi * Math.cos(dl) * sx - cosPhi * Math.sin(dl) * py + sinPhi * -sz) / range;
    const zenith = Math.acos(Math.max(-1, Math.min(1, cosZ))) / DEG;
    return { x, y, zenith, visible: zenith < 90 };
}

/** The satellite with the smallest view zenith at this place, or null if neither sees it well. */
export function chooseSatellite(lat, lon) {
    let best = null;
    for (const [id, sat] of Object.entries(SATELLITES)) {
        const { zenith } = toScanAngles(lat, lon, 0, sat.lon0);
        if (zenith < MAX_VIEW_ZENITH && (!best || zenith < best.zenith)) best = { id, ...sat, zenith };
    }
    return best;
}

const pad = (n, w = 2) => String(n).padStart(w, '0');

function dayOfYear(date) {
    return Math.floor((date - Date.UTC(date.getUTCFullYear(), 0, 1)) / 86_400_000) + 1;
}

function hourPrefix(product, time) {
    const d = new Date(time);
    return `ABI-L2-${product}F/${d.getUTCFullYear()}/${pad(dayOfYear(d), 3)}/${pad(d.getUTCHours())}/`;
}

// OR_ABI-L2-ACHAF-M6_G19_s20263511700213_e..._c....nc -> scan start time (ms)
export function scanStart(key) {
    const m = /_s(\d{4})(\d{3})(\d{2})(\d{2})(\d{2})(\d)_/.exec(key);
    if (!m) return null;
    const [, y, doy, hh, mm, ss, tenth] = m.map(Number);
    return Date.UTC(y, 0, doy, hh, mm, ss, tenth * 100);
}

export async function listKeys(fetchFn, stats, bucket, prefix) {
    const url = `https://${bucket}.s3.amazonaws.com/?list-type=2&prefix=${encodeURIComponent(prefix)}`;
    const xml = new TextDecoder().decode(await fetchBytes(fetchFn, url, stats));
    return [...xml.matchAll(/<Contents><Key>([^<]+)<\/Key>.*?<Size>(\d+)<\/Size>/g)]
        .map(([, key, size]) => ({ key, size: Number(size), start: scanStart(key) }));
}

/**
 * Files of every product for the newest full-disk scan that started at or before `time` (ms).
 * ACHA (cloud-top height, made first after each 10-minute scan) picks the scan, at most
 * `maxAgeMinutes` old. Each other product uses the same scan if it is out, or else its newest file
 * at or before `time` within its own age limit: CCL full disk is made only once an hour, and the
 * others can lag ACHA by a few minutes. Products with nothing recent come back as null.
 */
export async function findScan({ satellite, time, fetchFn, stats, maxAgeMinutes = 30 }) {
    const prefixesFor = (product) => [hourPrefix(product, time), hourPrefix(product, time - 3_600_000)];
    const listProduct = async (product) => {
        const lists = await Promise.all(prefixesFor(product).map((p) => listKeys(fetchFn, stats, satellite.bucket, p)));
        return lists.flat().filter((f) => f.start <= time).sort((a, b) => b.start - a.start);
    };
    const products = Object.keys(PRODUCTS);
    const lists = await Promise.all(products.map(listProduct));
    const scan = lists[0].find((f) => f.start >= time - maxAgeMinutes * 60_000);
    if (!scan) return null;
    const files = {};
    products.forEach((product, i) => {
        const limit = PRODUCTS[product].maxAgeMinutes ?? maxAgeMinutes;
        const match = lists[i].find((f) => f.start === scan.start)
            ?? lists[i].find((f) => f.start >= scan.start - limit * 60_000);
        files[product] = match ? { ...match, url: `https://${satellite.bucket}.s3.amazonaws.com/${match.key}` } : null;
    });
    return { start: scan.start, files };
}
