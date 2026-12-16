#!/usr/bin/env node
/* Measures the frame hitches when the globe (satellites.html) loads its larger textures: opens
 * the page in Chrome, waits for the scene to finish loading, zooms all the way in with the mouse
 * wheel, as a viewer would, and records every frame until the larger day, night and cloud
 * textures are on the globe. Prints how long the frames around the texture loads took, which
 * frames were late, and the WebGL texture calls made in each (texStorage2D, texSubImage2D,
 * generateMipmap: what was uploaded, how large, and how long the call held the main thread).
 *
 *   node scripts/perf/zoom-hitch.mjs [options] <urlA> [urlB]
 *
 * With two URLs the runs alternate between them and the medians are printed side by side.
 *
 * Options:
 *   --runs N       runs per URL (default 3); each is a fresh page load in the same browser, so
 *                  from the second on the textures come from its HTTP cache
 *   --width N      window width in CSS pixels (default 1440)
 *   --height N     window height in CSS pixels (default 900)
 *   --dpr N        device pixel ratio (default 2). At 2 the default view already has the
 *                  4096-wide textures, and zooming in loads the 8192-wide ones; at 1 it goes
 *                  from 2048 to 8192.
 *   --headless     run without a window. Frames are then paced by a 60 Hz timer rather than by
 *                  the display, but late frames show up the same way. (With a window, leave it
 *                  alone while it runs: scrolling over it zooms the globe.)
 *   --throttle N   slow the page's main thread down N times, for an idea of a slower computer
 *                  (the GPU is as fast as ever)
 *   --mobile       emulate a phone: a 412 x 915 touch screen at 2.625x, with the user agent of
 *                  Chrome on Android, so that the page takes its settings for mobile devices
 *                  (smaller textures, for one). --width, --height, --dpr and --user-agent
 *                  still say otherwise. Only the page is fooled: the CPU and GPU are this
 *                  computer's (see --throttle), so this shows which texture calls a phone would
 *                  make, not how long they would take it.
 *   --user-agent S the user agent the page sees, instead of Chrome's own (Safari's, say, for
 *                  the settings the page keeps for it)
 *   --gpu-sync     wait for the GPU after every texture call and every frame (by reading a pixel
 *                  back), and report that time too. This shows which call the GPU process spent
 *                  its time on, but it changes the timing: don't compare frame times with and
 *                  without it.
 *   --quiet MS     the texture loads count as finished once there has been no texture upload and
 *                  no request in flight for this long (default 3000)
 *   --timeout MS   give up waiting for them after this long (default 60000)
 *   --out DIR      where to keep the JSON results (default perf-results/zoom-hitch-<date-time>)
 *
 * Needs Node 22 (for its WebSocket) and Chrome (set CHROME_PATH to use another than the
 * installed one); nothing to install. The page needs no changes to be measured, so a deployed
 * site can be compared with a local build:
 *   npx vite build && npx vite preview --port 4174 --strictPort &
 *   node scripts/perf/zoom-hitch.mjs https://jackiepi.xyz/satellites.html http://localhost:4174/satellites.html
 *
 * What the numbers mean. The frame interval is the time between one requestAnimationFrame
 * callback and the next; the refresh interval is its median while nothing is loading (16.7 ms
 * on a 60 Hz display). For the frames from the start of the zoom to the end of the loads:
 *   worst frame      the longest interval
 *   late frames      intervals over 1.5 refresh intervals
 *   dropped frames   refreshes that passed without a frame, summed over the late frames
 *   hitch time       how far the late frames ran over one refresh interval, summed
 *   over 50 ms       late frames long enough to be seen as a stutter on their own
 *   main thread      time inside WebGL texture calls (the browser copying or converting pixels)
 * Each run also lists its longest late frames with what happened in them: when the frame began
 * (seconds after the start of the zoom), how long it lasted, how long the page's
 * requestAnimationFrame callbacks ran in it ("script"; work done in promise callbacks isn't in
 * that), and the texture calls made before the next frame came.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const option = (name, fallback) => {
    const i = args.indexOf(name);
    if (i === -1) return fallback;
    const value = args[i + 1];
    args.splice(i, 2);
    return value;
};
const flag = (name) => {
    const i = args.indexOf(name);
    if (i === -1) return false;
    args.splice(i, 1);
    return true;
};
const runs = Number(option('--runs', '3'));
const mobile = flag('--mobile');
const width = Number(option('--width', mobile ? '412' : '1440'));
const height = Number(option('--height', mobile ? '915' : '900'));
const dpr = Number(option('--dpr', mobile ? '2.625' : '2'));
const userAgent = option('--user-agent', null);
const quietMs = Number(option('--quiet', '3000'));
const timeoutMs = Number(option('--timeout', '60000'));
const outDir = option('--out', path.join('perf-results',
    `zoom-hitch-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`));
const throttle = Number(option('--throttle', '1'));
const headless = flag('--headless');
const gpuSync = flag('--gpu-sync');
const urls = args;
if (urls.length < 1 || urls.length > 2 || !(runs >= 1) || typeof WebSocket === 'undefined') {
    console.error('usage: node scripts/perf/zoom-hitch.mjs [--runs N] [--width N] [--height N] [--dpr N] ' +
        '[--headless] [--throttle N] [--mobile] [--user-agent S] [--gpu-sync] [--quiet MS] [--timeout MS] ' +
        '[--out DIR] <urlA> [urlB]');
    if (typeof WebSocket === 'undefined') console.error('(this needs Node 22 or later)');
    process.exit(1);
}

// Texture calls smaller than this (in texels) are left out of the record unless they were slow
const MIN_TEXELS = 512 * 512;
// A frame is late when it comes this many refresh intervals after the one before
const LATE = 1.5;

/* ---- In the page ---- */

// Runs in the page before any of its scripts. Records the time of every frame, how long the
// page's requestAnimationFrame callbacks ran in it, and the WebGL texture calls.
function recorder(gpuSync, minTexels) {
    const record = { frames: [], gl: [], longTasks: [] };
    window.__zoomHitch = record;

    const raf = window.requestAnimationFrame.bind(window);
    let frame = null;
    let context = null;
    // Chrome's gl.finish() doesn't wait for anything; reading a pixel back does
    const pixel = new Uint8Array(4);
    const waitForGpu = (gl) => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    // Asked for first in every frame, so it runs before the page's own callbacks
    const tick = (t) => {
        frame = { t, script: 0, gpu: 0 };
        record.frames.push(frame);
        raf(tick);
    };
    raf(tick);
    window.requestAnimationFrame = (callback) => raf((t) => {
        const start = performance.now();
        try {
            callback(t);
        } finally {
            const end = performance.now();
            if (frame !== null) {
                frame.script += end - start;
                if (gpuSync && context !== null) {
                    waitForGpu(context);
                    frame.gpu += performance.now() - end;
                }
            }
        }
    });

    if (typeof WebGL2RenderingContext === 'undefined') return;
    const gl = WebGL2RenderingContext.prototype;
    const TEXTURE_2D = 0x0DE1;
    // The size of each texture, for generateMipmap, which isn't told it
    const sizes = new WeakMap();
    let bound = null;
    const bindTexture = gl.bindTexture;
    gl.bindTexture = function (target, texture) {
        if (target === TEXTURE_2D) bound = texture;
        return bindTexture.call(this, target, texture);
    };
    const sourceSize = (source) => ({
        width: source?.videoWidth ?? source?.naturalWidth ?? source?.width ?? 0,
        height: source?.videoHeight ?? source?.naturalHeight ?? source?.height ?? 0
    });
    const sourceName = (source) => (source === null || source === undefined ? 'none' : source.constructor.name);
    const describe = {
        texStorage2D: (a) => {
            if (bound !== null) sizes.set(bound, { width: a[3], height: a[4] });
            return { width: a[3], height: a[4], source: 'none' };
        },
        // (target, level, internalformat, width, height, border, format, type, pixels) or
        // (target, level, internalformat, format, type, source)
        texImage2D: (a) => {
            const size = a.length >= 9 ? { width: a[3], height: a[4] } : sourceSize(a[5]);
            if (bound !== null && a[1] === 0) sizes.set(bound, size);
            return { ...size, level: a[1], source: sourceName(a.length >= 9 ? a[8] : a[5]) };
        },
        // (target, level, x, y, width, height, format, type, pixels) or
        // (target, level, x, y, format, type, source)
        texSubImage2D: (a) => {
            const size = a.length >= 9 ? { width: a[4], height: a[5] } : sourceSize(a[6]);
            return { ...size, level: a[1], source: sourceName(a.length >= 9 ? a[8] : a[6]) };
        },
        generateMipmap: () => ({ ...(sizes.get(bound) ?? { width: 0, height: 0 }), source: 'none' })
    };
    for (const name of Object.keys(describe)) {
        const original = gl[name];
        gl[name] = function (...a) {
            context = this;
            const start = performance.now();
            const result = original.apply(this, a);
            const cpu = performance.now() - start;
            let gpu = 0;
            if (gpuSync) {
                waitForGpu(this);
                gpu = performance.now() - start - cpu;
            }
            const info = describe[name](a);
            if (info.width * info.height >= minTexels || cpu + gpu >= 1) {
                record.gl.push({ t: start, name, cpu, gpu, ...info });
            }
            return result;
        };
    }

    if (PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
        new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
                record.longTasks.push({ t: entry.startTime, ms: entry.duration });
            }
        }).observe({ type: 'longtask', buffered: true });
    }
}

/* ---- Chrome, driven over the DevTools protocol ---- */

function findChrome() {
    const candidates = [
        process.env.CHROME_PATH,
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    ];
    const found = candidates.find((file) => file && fs.existsSync(file));
    if (!found) {
        throw new Error('Chrome not found: set CHROME_PATH');
    }
    return found;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function launchChrome() {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'zoom-hitch-'));
    const chromeArgs = [
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        `--window-size=${width},${height + 90}`,
        '--no-first-run',
        '--no-default-browser-check',
        // keep the frames coming if another window covers this one
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-background-timer-throttling'
    ];
    if (headless) {
        // (headless Chrome draws with a software renderer unless told which GPU backend to use)
        chromeArgs.push('--headless=new', ...(process.platform === 'darwin' ? ['--use-angle=metal'] : []));
    }
    const child = spawn(findChrome(), [...chromeArgs, 'about:blank'], { stdio: 'ignore' });
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let waited = 0; !fs.existsSync(portFile) || fs.readFileSync(portFile, 'utf8').split('\n').length < 2; waited += 100) {
        if (waited > 20000) throw new Error('Chrome did not start');
        await sleep(100);
    }
    const [port, browserPath] = fs.readFileSync(portFile, 'utf8').trim().split('\n');
    const socket = new WebSocket(`ws://127.0.0.1:${port}${browserPath}`);
    await new Promise((resolve, reject) => {
        socket.addEventListener('open', resolve, { once: true });
        socket.addEventListener('error', () => reject(new Error('could not connect to Chrome')), { once: true });
    });

    let nextId = 1;
    const pending = new Map();
    const listeners = new Set();
    socket.addEventListener('message', (event) => {
        const message = JSON.parse(event.data);
        if (message.id !== undefined) {
            const { resolve, reject } = pending.get(message.id);
            pending.delete(message.id);
            if (message.error) reject(new Error(message.error.message));
            else resolve(message.result);
        } else {
            for (const listener of listeners) listener(message);
        }
    });
    return {
        send(method, params = {}, sessionId) {
            const id = nextId++;
            socket.send(JSON.stringify({ id, method, params, sessionId }));
            return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
        },
        on(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        async close() {
            socket.close();
            child.kill('SIGKILL');
            await sleep(200);
            fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
        }
    };
}

// The user agent of this version of Chrome on an Android phone
async function androidUserAgent(chrome) {
    const { product } = await chrome.send('Browser.getVersion');
    const major = /\/(\d+)/.exec(product)?.[1] ?? '130';
    return `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`;
}

// One page load: wait for the scene, zoom in, wait for the larger textures, return the record
async function measure(chrome, url) {
    const { targetId } = await chrome.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await chrome.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => chrome.send(method, params, sessionId);
    const evaluate = async (expression) => {
        const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true });
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        return result.value;
    };

    // Requests in flight, from the page and from its workers. Scripts are left out: none is a
    // texture, and Chrome never reports that the request for a worker's own script has finished.
    const inFlight = new Map();
    let lastRequestAt = Date.now();
    const off = chrome.on(({ method, params, sessionId: from }) => {
        if (method === 'Target.attachedToTarget') {
            chrome.send('Network.enable', {}, params.sessionId).catch(() => { });
        } else if (method === 'Network.requestWillBeSent' && params.type !== 'Script') {
            inFlight.set(`${from}:${params.requestId}`, params.request.url);
        } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
            inFlight.delete(`${from}:${params.requestId}`);
            lastRequestAt = Date.now();
        }
    });

    try {
        await send('Page.enable');
        await send('Network.enable');
        await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
        await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile });
        if (mobile) {
            await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
        }
        const agent = userAgent ?? (mobile ? await androidUserAgent(chrome) : null);
        if (agent !== null) {
            await send('Emulation.setUserAgentOverride', { userAgent: agent });
        }
        if (throttle > 1) {
            await send('Emulation.setCPUThrottlingRate', { rate: throttle });
        }
        await send('Page.addScriptToEvaluateOnNewDocument', {
            source: `(${recorder})(${gpuSync}, ${MIN_TEXELS});`
        });
        await send('Page.navigate', { url });

        // Texture loads are over once nothing has been requested or uploaded for a while
        const quiet = async (deadline, needUploadSince = null) => {
            for (;;) {
                const state = await evaluate(`(() => {
                    const gl = window.__zoomHitch?.gl ?? [];
                    return { now: performance.now(), lastUpload: gl.length ? gl[gl.length - 1].t : 0 };
                })()`);
                const sinceUpload = state.now - state.lastUpload;
                const sinceRequest = inFlight.size > 0 ? 0 : Date.now() - lastRequestAt;
                const uploaded = needUploadSince === null || state.lastUpload > needUploadSince;
                if (uploaded && sinceUpload > quietMs && sinceRequest > quietMs) return true;
                if (Date.now() > deadline) {
                    if (inFlight.size > 0) console.warn(`  (still waiting for ${[...new Set(inFlight.values())].join(', ')})`);
                    return false;
                }
                await sleep(100);
            }
        };

        // The scene is complete (src/perfMarks.js), then whatever it loads straight after (the
        // 4096-wide textures on a high-DPI screen) has arrived
        const loadDeadline = Date.now() + timeoutMs;
        while (Date.now() < loadDeadline &&
            !(await evaluate(`performance.getEntriesByName('sv:scene-complete').length > 0`))) {
            await sleep(100);
        }
        if (!(await quiet(loadDeadline))) {
            console.warn('  (the page was still loading at the timeout)');
        }
        const zoomStart = await evaluate('performance.now()');

        // Zoom in to the closest view, as a wheel or trackpad gesture over the globe would
        for (let i = 0; i < 60; i++) {
            await send('Input.dispatchMouseEvent', {
                type: 'mouseWheel', x: width / 2, y: height / 2, deltaX: 0, deltaY: -100
            });
            await sleep(16);
        }
        const loaded = await quiet(Date.now() + timeoutMs, zoomStart);
        const record = await evaluate('window.__zoomHitch');
        return { url, zoomStart, loaded, ...record };
    } finally {
        off();
        await chrome.send('Target.closeTarget', { targetId }).catch(() => { });
    }
}

/* ---- Results ---- */

const median = (list) => {
    if (list.length === 0) return NaN;
    const s = [...list].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
const ms = (v) => (Number.isFinite(v) ? `${v.toFixed(v < 10 ? 1 : 0)} ms` : '-');

function analyze(record) {
    const { frames, gl, zoomStart } = record;
    const intervals = [];
    for (let i = 1; i < frames.length; i++) {
        // what ran between this frame's start and the next one's is what made the next one late
        intervals.push({ start: frames[i - 1].t, ms: frames[i].t - frames[i - 1].t, script: frames[i - 1].script, gpu: frames[i - 1].gpu });
    }
    // the last second and a half before the zoom, when nothing is loading
    const refresh = median(intervals.filter((f) => f.start > zoomStart - 1500 && f.start < zoomStart).map((f) => f.ms));
    const after = intervals.filter((f) => f.start >= zoomStart);
    const late = after.filter((f) => f.ms > LATE * refresh);
    const uploads = gl.filter((call) => call.t >= zoomStart);
    for (const frame of late) {
        frame.calls = uploads.filter((call) => call.t >= frame.start && call.t < frame.start + frame.ms);
    }
    return {
        refresh,
        frames: after.length,
        worst: Math.max(0, ...after.map((f) => f.ms)),
        late: late.length,
        over50: late.filter((f) => f.ms > 50).length,
        dropped: late.reduce((sum, f) => sum + Math.round(f.ms / refresh) - 1, 0),
        hitchTime: late.reduce((sum, f) => sum + f.ms - refresh, 0),
        mainThread: uploads.reduce((sum, call) => sum + call.cpu, 0),
        longestCall: Math.max(0, ...uploads.map((call) => call.cpu)),
        longTasks: record.longTasks.filter((task) => task.t >= zoomStart).length,
        duration: uploads.length ? uploads[uploads.length - 1].t - zoomStart : NaN,
        lateFrames: late,
        uploads
    };
}

// The texture calls of a frame, with a run of the same call (the strips of one texture, say)
// as one entry
function describeCalls(calls) {
    const runs = [];
    for (const call of calls) {
        const what = `${call.name} ${call.width}x${call.height}` +
            `${call.level ? ` level ${call.level}` : ''}${call.source !== 'none' ? ` ${call.source}` : ''}`;
        const last = runs[runs.length - 1];
        if (last?.what === what) {
            last.count++;
            last.cpu += call.cpu;
            last.gpu += call.gpu;
        } else {
            runs.push({ what, count: 1, cpu: call.cpu, gpu: call.gpu });
        }
    }
    return runs.map((run) => `${run.count > 1 ? `${run.count} x ` : ''}${run.what} ${ms(run.cpu)}` +
        `${gpuSync ? ` + GPU ${ms(run.gpu)}` : ''}`).join(', ');
}

function printRun(result) {
    console.log(`  refresh ${ms(result.refresh)}, ${result.frames} frames, worst ${ms(result.worst)}, ` +
        `${result.late} late (${result.over50} over 50 ms), ${result.dropped} dropped, hitch time ${ms(result.hitchTime)}`);
    const largest = [...result.lateFrames].sort((a, b) => b.ms - a.ms).slice(0, 8).sort((a, b) => a.start - b.start);
    for (const frame of largest) {
        console.log(`    +${((frame.start - result.zoomStart) / 1000).toFixed(2)} s  ${ms(frame.ms)}` +
            ` (script ${ms(frame.script)}${gpuSync ? `, GPU ${ms(frame.gpu)}` : ''})` +
            `${frame.calls.length ? ': ' + describeCalls(frame.calls) : ''}`);
    }
}

const metrics = [
    ['Worst frame', (r) => r.worst, 'ms'],
    ['Late frames', (r) => r.late, ''],
    ['Late frames over 50 ms', (r) => r.over50, ''],
    ['Dropped frames', (r) => r.dropped, ''],
    ['Hitch time', (r) => r.hitchTime, 'ms'],
    ['Main thread in texture calls', (r) => r.mainThread, 'ms'],
    ['Longest texture call', (r) => r.longestCall, 'ms'],
    ['Long tasks (over 50 ms)', (r) => r.longTasks, ''],
    ['Zoom to last texture call', (r) => r.duration, 'ms'],
    ['Refresh interval', (r) => r.refresh, 'ms']
];

fs.mkdirSync(outDir, { recursive: true });
const chrome = await launchChrome();
const results = urls.map(() => []);
try {
    for (let run = 1; run <= runs; run++) {
        for (const [u, url] of urls.entries()) {
            const label = urls.length === 2 ? 'AB'[u] : 'A';
            console.log(`run ${run}/${runs} ${label} ${url}`);
            try {
                const record = await measure(chrome, url);
                const result = { ...analyze(record), zoomStart: record.zoomStart, loaded: record.loaded };
                fs.writeFileSync(path.join(outDir, `${label}-${run}.json`), JSON.stringify({ ...record, result }));
                if (result.uploads.length === 0) {
                    console.log('  no texture was uploaded after zooming in: nothing measured');
                    continue;
                }
                if (!result.loaded) console.log('  (textures were still loading at the timeout)');
                printRun(result);
                results[u].push(result);
            } catch (error) {
                console.log(`  failed: ${error.message}`);
            }
        }
    }
} finally {
    await chrome.close();
}

const format = (v, unit) => (Number.isFinite(v) ? (unit === 'ms' ? v.toFixed(v < 100 ? 1 : 0) : String(Math.round(v * 10) / 10)) + (unit ? ` ${unit}` : '') : '-');
const header = urls.length === 2 ? '| Median | A | B | B - A |\n|---|---:|---:|---:|' : '| Median | A |\n|---|---:|';
const rows = metrics.map(([name, get, unit]) => {
    const a = median(results[0].map(get));
    if (urls.length === 1) return `| ${name} | ${format(a, unit)} |`;
    const b = median(results[1].map(get));
    const diff = b - a;
    return `| ${name} | ${format(a, unit)} | ${format(b, unit)} | ${Number.isFinite(diff) ? (diff > 0 ? '+' : '') + format(diff, unit) : '-'} |`;
});
const summary = [
    `Zoom hitch, ${width} x ${height} at ${dpr}x${headless ? ', headless' : ''}` +
    `${mobile ? ', as a phone' : ''}${userAgent !== null ? `, user agent "${userAgent}"` : ''}` +
    `${throttle > 1 ? `, main thread slowed ${throttle}x` : ''}` +
    `${gpuSync ? ', waiting for the GPU after every call' : ''}, ${runs} run(s) per URL`,
    ...urls.map((url, u) => `${urls.length === 2 ? 'AB'[u] : 'A'}: ${url}`),
    '',
    header,
    ...rows,
    '',
    'Frames from the start of the zoom until the larger textures were on the globe.'
].join('\n');
fs.writeFileSync(path.join(outDir, 'summary.md'), summary + '\n');
console.log('\n' + summary + `\n\nResults and summary.md are in ${outDir}`);
