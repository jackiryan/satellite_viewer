/* Time the one-step sky weather builder in Node, with the same code the Worker runs, and report
 * CPU time and memory per stage (things a local Worker can't measure: Workers' clocks only move
 * on I/O, and workerd doesn't expose heap use).
 *
 *   node --expose-gc bench/sky-weather.mjs --lat 47.61 --lon -122.33 [--time 2026-12-17T18:00Z]
 *        [--radius 400] [--sources goes,gfs] [--runs 1] [--out frame.bin] [--cache dir]
 *
 * --cache dir keeps every response in dir and replays it on later runs, so a second run measures
 * the builder's own CPU time without network and TLS work (which a Worker doesn't pay as CPU).
 *
 * Memory is the isolate's share as a Worker counts it: V8 heap in use plus ArrayBuffers,
 * sampled every 5 ms and at each stage. Node needs NODE_USE_ENV_PROXY=1 behind a proxy.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { buildSkyWeather, packFrame } from '../src/skyweather/builder.js';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]]);
    return acc;
}, []));
const lat = Number(args.lat ?? 47.61);
const lon = Number(args.lon ?? -122.33);
const time = args.time ? Date.parse(args.time) : Date.now();
const runs = Number(args.runs ?? 1);
const sources = (args.sources ?? 'goes,gfs').split(',');

let network = 0;
async function cachedFetch(url, init = {}) {
    const range = init.headers?.Range ?? '';
    if (!args.cache) {
        network++;
        return fetch(url, init);
    }
    const file = `${args.cache}/${createHash('sha1').update(`${url} ${range}`).digest('hex')}`;
    try {
        const body = await readFile(file);
        return new Response(body, { status: range ? 206 : 200 });
    } catch {
        network++;
        const response = await fetch(url, init);
        if (!response.ok) return response;
        const body = new Uint8Array(await response.arrayBuffer());
        await mkdir(args.cache, { recursive: true });
        await writeFile(file, body);
        return new Response(body, { status: response.status });
    }
}

const isolateBytes = () => {
    const m = process.memoryUsage();
    return m.heapUsed + m.arrayBuffers;
};

for (let run = 1; run <= runs; run++) {
    network = 0;
    globalThis.gc?.();
    const baseline = isolateBytes();
    let peak = baseline;
    const sampler = setInterval(() => { peak = Math.max(peak, isolateBytes()); }, 5);
    const cpu0 = process.cpuUsage();
    const t0 = performance.now();
    const stages = [];
    const probe = {
        mark(stage) {
            const cpu = process.cpuUsage(cpu0);
            const now = isolateBytes();
            peak = Math.max(peak, now);
            stages.push({ stage, wallMs: Math.round(performance.now() - t0), cpuMs: Math.round((cpu.user + cpu.system) / 1000),
                heapMB: +(now / 2 ** 20).toFixed(1) });
        }
    };
    const built = await buildSkyWeather({ lat, lon, time, radiusKm: Number(args.radius ?? 400), sources, probe, fetchFn: cachedFetch });
    const packed = packFrame(built);
    clearInterval(sampler);
    const cpu = process.cpuUsage(cpu0);
    const summary = {
        run,
        wallMs: Math.round(performance.now() - t0),
        cpuMs: Math.round((cpu.user + cpu.system) / 1000),
        peakMB: +((peak) / 2 ** 20).toFixed(1),
        peakAboveBaselineMB: +((peak - baseline) / 2 ** 20).toFixed(1),
        requests: (built.report.goes?.requests ?? 0) + (built.report.gfs?.requests ?? 0),
        bytesRead: (built.report.goes?.bytesRead ?? 0) + (built.report.gfs?.bytesRead ?? 0),
        packedBytes: packed.length,
        networkRequests: network
    };
    console.log(JSON.stringify({ summary, stages, report: built.report }, null, 2));
    if (args.out) await writeFile(args.out, packed);
}
