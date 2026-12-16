
import * as satellite from 'satellite.js';
import { simTimeAt } from './simClock.js';
import { DEFAULT_RATE, MIN_RATE, pacedInterval } from './satelliteRate.js';
import { SNAPSHOT_STRIDE, SnapshotWriter } from './satelliteSnapshot.js';

// global state for this thread that holds one entry for each initialized group
// see workerInitGroup for the layout of the object at each entry
let satelliteMap = new Map();
let started = false;

/* When the positions are worked out (updatePositions): `rate` times a second, which the page
 * sets ('setRate', see satelliteRate.js), but leaving at least twice as long as an update
 * takes between the end of one and the start of the next (pacedInterval), and not at all
 * while the page is hidden ('pause', until 'resume'). A change that would otherwise show a
 * stale position for a while is followed by an update straight away: the clock being set, a
 * group being shown again, and the page coming back into view. */
let rate = DEFAULT_RATE;
let paused = false;
// the timeout for the next update, and when the last one was due (performance.now(), ms)
let timer = null;
let lastDue = 0;
// how long an update has been taking (ms), smoothed over the last few
let updateCost = 0;

// scaleRadius and scaleFactor must be updated if the radius of the earth object ever changes,
// will have to do for now since passing that state is annoying.
// radius at which satellite scale is 1.0
const scaleRadius = 5.3;
// default scaling to apply to the glb model to have it look correct in the scene
const defaultScale = 0.02;
// deprecated default scaling used when iso spheres were used for satellite geo
//const defaultScale = 0.1;
// max size the satellite is allowed to be
const maxScale = 4.0 * defaultScale;

// this is a different scale, used to convert positions from km -> scene units
const scaleFactor = 5 / 6371;
// scene radius follows a square root relationship with km/s -> u/s conversion
const velScale = Math.sqrt(5) * 7.91;

// maximum allowed instantaneous velocity from satellite.js
// sometimes TLEs are invalid and describe non-physical orbits,
// this heuristic is intended to catch that.
const velMax = 11.2; // km/s

const MINUTES_PER_DAY = 1440;


// The simulation clock's anchor, posted by the main thread (see simClock.js). Until it
// arrives, run in real time.
let clock = { wallMs: Date.now(), simMs: Date.now(), speed: 1 };

self.onmessage = function (e) {
    const { action, data } = e.data;

    switch (action) {
        case 'init':
            workerInitGroup(data);
            break;
        case 'display':
            workerDisplayGroup(data);
            break;
        case 'hide':
            workerHideGroup(data);
            break;
        case 'setClock':
            clock = data;
            // a jump in time shows on the page's next frame, whatever the rate
            updateNow();
            break;
        case 'setRate':
            rate = Math.min(Math.max(data.rate, MIN_RATE), DEFAULT_RATE);
            scheduleUpdate();
            break;
        case 'pause':
            paused = true;
            scheduleUpdate();
            break;
        case 'resume':
            paused = false;
            updateNow();
            // the positions are those of the present again: the page waits for this before it
            // draws them (SatelliteGroupMap.positionsCurrent)
            postMessage({ type: 'resumed', payload: data.id });
            break;
        case 'getPosVel':
            getPosVel(data);
            break;
    }
};

// Work the positions out, and set the timer for the next time. dueAt is when this update was
// meant to run.
function runUpdate(dueAt) {
    const start = performance.now();
    updatePositions();
    const took = performance.now() - start;
    updateCost = updateCost === 0 ? took : updateCost + 0.2 * (took - updateCost);
    // The next is due an interval after this one was due, not after it ran: timers fire a
    // little late, and the lateness would add up. One that ran a whole interval late (the
    // thread was busy, or the browser held its timers back) is not caught up on.
    lastDue = start - dueAt > pacedInterval(rate, updateCost) ? start : dueAt;
    scheduleUpdate();
}

// Set the timer for the next update, or clear it while there is nothing to do
function scheduleUpdate() {
    clearTimeout(timer);
    timer = null;
    if (!started || paused) {
        return;
    }
    const dueAt = lastDue + pacedInterval(rate, updateCost);
    timer = setTimeout(() => runUpdate(dueAt), Math.max(0, dueAt - performance.now()));
}

// An update out of turn, after which the updates carry on from now
function updateNow() {
    if (started && !paused) {
        runUpdate(performance.now());
    }
}

/* A group comes in one of two layouts, by what draws it:
 *   - the globe's (satelliteGroupMap.js): `buffer` holds an instance matrix for each satellite,
 *     which places its model and turns it to face along its orbit (writeMatrices)
 *   - the sky view's (skySatellites.js), which comes with `control` as well: snapshots of each
 *     satellite's position and velocity, handed over to the page through a triple buffer
 *     (writeSnapshot, satelliteSnapshot.js) */
function workerInitGroup(data) {
    const { url, groupData, buffer, control } = data;
    const dataString = new TextDecoder().decode(groupData);
    const groupDb = JSON.parse(dataString);
    const groupAttribs = Object.values(groupDb.entities);

    const satRecs = groupAttribs.map((attribs) => initSatrec(attribs));
    const groupObj = {
        displayed: true,
        count: satRecs.length,
        satrecs: satRecs
    };
    if (control !== undefined) {
        groupObj.snapshot = new SnapshotWriter({ data: buffer, control });
    } else {
        // This is not the full instance Matrix, but merely a view to the
        // instanceMatrix.array's buffer
        const instanceMatrix = new Float32Array(buffer);
        // If any satellites are unable to be instantiated, they will cause the
        // instance matrix to be too large. Because of the strange random positioning code
        // on the main thread, we will want to fill the excess area of the matrix with 0s.
        for (let i = satRecs.length * 16; i < instanceMatrix.length; i++) {
            instanceMatrix[i] = 0.0;
        }
        groupObj.matrix = instanceMatrix;
    }
    satelliteMap.set(url, groupObj);
    // call update positions in a blocking way the first time around. This ensures
    // that the bounding sphere can be computed correctly on the main thread as soon
    // as the message is posted
    updatePositions();
    if (!started) {
        started = true;
        lastDue = performance.now();
        scheduleUpdate();
    }
    postMessage({
        type: 'eventLoopStarted',
        payload: url
    });
}

function initSatrec(satAttribs) {
    try {
        const satrec = satellite.twoline2satrec(
            satAttribs.tleLine1,
            satAttribs.tleLine2
        );
        return satrec;
    } catch (error) {
        console.error('There was a problem creating the satellite record:', error);
        return undefined;
    }
}

function updatePositions() {
    const simMs = simTimeAt(clock);
    // The Julian date, once for every satellite (satellite.propagate works it out again for
    // each one, from the calendar fields of a Date)
    const jd = satellite.jday(new Date(simMs));
    for (const groupObj of satelliteMap.values()) {
        if (!groupObj.displayed) {
            continue;
        }
        if (groupObj.snapshot !== undefined) {
            writeSnapshot(groupObj, jd, simMs);
        } else {
            writeMatrices(groupObj, jd);
        }
    }
}

// The satellite's position and velocity (km and km/s, TEME) at the Julian date jd, as SGP4
// gives them, or null if it has none: it has decayed, or its elements can't be propagated or
// describe an orbit no satellite has. One that has none is left out of the updates after this.
function propagateAt(groupObj, i, jd) {
    const satrec = groupObj.satrecs[i];
    let state = null;
    try {
        state = satellite.sgp4(satrec, (jd - satrec.jdsatepoch) * MINUTES_PER_DAY);
    } catch {
        // (SGP4 reports its errors in satrec.error, but one bad satellite mustn't stop the rest)
    }
    // SGP4 gives no position as false, or as an array of falses; and a velocity above velMax
    // is no satellite's (written so that a NaN velocity fails too)
    const p = state?.position, v = state?.velocity;
    if (p && v && v.x * v.x + v.y * v.y + v.z * v.z <= velMax * velMax) {
        return state;
    }
    console.log(`Satellite with NORAD ID ${satrec.satnum} has unknown position!`);
    groupObj.satrecs[i] = undefined;
    return null;
}

// The globe's layout: each satellite's instance matrix, which places its model and turns it to
// face along its orbit, scaled up the further out it is
function writeMatrices(groupObj, jd) {
    const m = groupObj.matrix;
    for (let i = 0; i < groupObj.count; i++) {
        // (zeroed when it was found to have no position)
        if (groupObj.satrecs[i] === undefined) {
            continue;
        }
        const o = i * 16;
        const state = propagateAt(groupObj, i, jd);
        if (state === null) {
            m[o] = m[o + 1] = m[o + 2] = 0;
            m[o + 4] = m[o + 5] = m[o + 6] = 0;
            m[o + 8] = m[o + 9] = m[o + 10] = 0;
            m[o + 12] = m[o + 13] = m[o + 14] = 0;
            continue;
        }
        const p = state.position, v = state.velocity;
        // the model's heading: the velocity reversed, in the scene's axes, as a unit vector
        const speed = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
        const hx = -v.x / speed, hy = -v.z / speed, hz = v.y / speed;
        // a level axis square to it, and the axis square to both
        const level = Math.sqrt(hz * hz + hx * hx);
        const sx = -hz / level, sz = hx / level;
        const ux = -sz * hy, uy = sz * hx - sx * hz, uz = sx * hy;
        const x = p.x * scaleFactor, y = p.z * scaleFactor, z = -p.y * scaleFactor;
        const scale = Math.min(maxScale, defaultScale * Math.sqrt(x * x + y * y + z * z) / scaleRadius);
        m[o] = sx * scale;
        m[o + 1] = 0;
        m[o + 2] = sz * scale;
        m[o + 4] = ux * scale;
        m[o + 5] = uy * scale;
        m[o + 6] = uz * scale;
        m[o + 8] = hx * scale;
        m[o + 9] = hy * scale;
        m[o + 10] = hz * scale;
        m[o + 12] = x;
        m[o + 13] = y;
        m[o + 14] = z;
    }
}

// The sky view's layout: each satellite's position and velocity in the scene, written into the
// worker's slot of the snapshots, which is then handed to the page with the time it is for
function writeSnapshot(groupObj, jd, simMs) {
    const snapshot = groupObj.snapshot;
    const a = snapshot.array;
    const base = snapshot.offset(0);
    const count = Math.min(groupObj.count, snapshot.count);
    for (let i = 0; i < count; i++) {
        const o = base + i * SNAPSHOT_STRIDE;
        const state = groupObj.satrecs[i] === undefined ? null : propagateAt(groupObj, i, jd);
        if (state === null) {
            // (every time: the slots take turns)
            a[o] = a[o + 1] = a[o + 2] = a[o + 3] = a[o + 4] = a[o + 5] = 0;
            continue;
        }
        const p = state.position, v = state.velocity;
        a[o] = p.x * scaleFactor;
        a[o + 1] = p.z * scaleFactor;
        a[o + 2] = -p.y * scaleFactor;
        a[o + 3] = v.x * scaleFactor;
        a[o + 4] = v.z * scaleFactor;
        a[o + 5] = -v.y * scaleFactor;
    }
    snapshot.publish(simMs);
}

function workerDisplayGroup(data) {
    const groupObj = satelliteMap.get(data.url);
    if (!groupObj.displayed) {
        groupObj.displayed = true;
        // its positions are from when it was hidden
        updateNow();
    }
}

function workerHideGroup(data) {
    satelliteMap.get(data.url).displayed = false;
}

function getPosVel(data) {
    const posVel = {
        group: data.group,
        iid: data.iid,
        position: [0, 0, 0],
        velocity: [0, 0, 0]
    };
    try {
        const satrec = satelliteMap.get(data.group).satrecs[data.iid];
        const t = new Date(simTimeAt(clock));
        const deltaPosVel = satellite.propagate(satrec, t);
        const posEci = [
            deltaPosVel.position.x * scaleFactor,
            deltaPosVel.position.z * scaleFactor,
            -deltaPosVel.position.y * scaleFactor
        ];
        const velEci = [
            -deltaPosVel.velocity.x / velScale,
            -deltaPosVel.velocity.z / velScale,
            deltaPosVel.velocity.y / velScale
        ];
        posVel.position = posEci;
        posVel.velocity = velEci;
    } catch (error) {
        console.error(`Attempting to get satellite position and velocity failed: ${error}!`);
    }
    postMessage({
        type: 'posVel',
        payload: posVel
    });
}
