/* GET /sky-weather-test: build one step of "weather around the observer" for one place and
 * time, and say what it cost. A spike, not a product route: it is switched off unless the
 * SKY_WEATHER_TEST variable is "1" (each call takes about a second of CPU and reads ~20 MB), and
 * it stores nothing.
 *
 *   GET /sky-weather-test?lat=47.61&lon=-122.33[&time=2026-12-17T18:40Z][&radius=400]
 *       [&sources=goes,gfs][&format=json|png|bin]
 *
 * json  the build report: files and bytes read, requests, stages with wall-clock times, values
 *       at the observer, and the packed frame size (default)
 * png   the GOES fine grid as a picture: red cloud fraction, green cloud-top height, blue cloud
 *       reflectance (opaque)
 * bin   the packed frame (builder.js packFrame), as it would be stored
 *
 * Inside a deployed Worker, Date.now() only moves forward on I/O, so wall times here undercount
 * CPU-bound stages; Cloudflare's own CPU time for the request is in the Workers dashboard and in
 * `wrangler tail`.
 */
import { buildSkyWeather, packFrame } from './builder.js';
import { PngStreamEncoder, filterScanline } from '../png.js';

export const SKY_WEATHER_TEST_PATH = '/sky-weather-test';

const MAX_RADIUS_KM = 800;

export async function handleSkyWeatherTest({ url, env, cors }) {
    const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body, null, 2), {
        status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
    });
    if (env.SKY_WEATHER_TEST !== '1') {
        return jsonResponse({ error: 'The sky weather test route is switched off (set SKY_WEATHER_TEST to "1")' }, 404);
    }
    const p = url.searchParams;
    const lat = Number(p.get('lat'));
    const lon = Number(p.get('lon'));
    if (!p.has('lat') || !p.has('lon') || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85 || Math.abs(lon) > 180) {
        return jsonResponse({ error: 'lat (-85 to 85) and lon (-180 to 180) are required' }, 400);
    }
    const time = p.has('time') ? Date.parse(p.get('time')) : Date.now();
    if (!Number.isFinite(time) || time > Date.now() + 60_000) {
        return jsonResponse({ error: 'time must be an ISO 8601 time, not in the future' }, 400);
    }
    const radiusKm = Math.min(MAX_RADIUS_KM, Math.max(50, Number(p.get('radius') ?? 400) || 400));
    const sources = (p.get('sources') ?? 'goes,gfs').split(',').filter((s) => s === 'goes' || s === 'gfs');
    const format = p.get('format') ?? 'json';

    let built;
    try {
        built = await buildSkyWeather({ lat, lon, time, radiusKm, sources });
    } catch (error) {
        console.error(JSON.stringify({ event: 'sky_weather_test_error', message: error.message }));
        return jsonResponse({ error: error.message }, 502);
    }
    const packed = packFrame(built);
    const r = built.report;
    console.log(JSON.stringify({
        event: 'sky_weather_test', lat, lon, satellite: r.goes?.satellite, wallMs: r.wallMs,
        goesBytes: r.goes?.bytesRead, gfsBytes: r.gfs?.bytesRead,
        requests: (r.goes?.requests ?? 0) + (r.gfs?.requests ?? 0), packedBytes: packed.length
    }));

    if (format === 'bin') {
        return new Response(packed, { headers: { ...cors, 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' } });
    }
    if (format === 'png') {
        if (!built.fine) return jsonResponse({ error: 'no GOES data for this place and time', report: r }, 404);
        return new Response(finePng(built.fine), { headers: { ...cors, 'Content-Type': 'image/png', 'Cache-Control': 'no-store' } });
    }
    return jsonResponse({
        ...r,
        totals: {
            requests: (r.goes?.requests ?? 0) + (r.gfs?.requests ?? 0),
            bytesRead: (r.goes?.bytesRead ?? 0) + (r.gfs?.bytesRead ?? 0),
            packedFrameBytes: packed.length
        }
    });
}

function finePng(fine) {
    const encoder = new PngStreamEncoder(fine.cols, fine.rows, 4);
    const rowBytes = fine.cols * 4;
    (async () => {
        let previous = null;
        for (let r = 0; r < fine.rows; r++) {
            const row = fine.rgba.slice(r * rowBytes, (r + 1) * rowBytes);
            for (let i = 3; i < rowBytes; i += 4) row[i] = 255;
            const line = new Uint8Array(rowBytes + 1);
            filterScanline(line, row, previous);
            await encoder.write(line);
            previous = row;
        }
        await encoder.close();
    })().catch((error) => encoder.abort(error));
    return encoder.readable;
}
