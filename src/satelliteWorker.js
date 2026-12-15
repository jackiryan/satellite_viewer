
import * as satellite from 'satellite.js';
import { simTimeAt } from './simClock.js';
import { DEFAULT_RATE, pacedInterval } from './satelliteRate.js';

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
            rate = Math.min(Math.max(data.rate, 1), DEFAULT_RATE);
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

function workerInitGroup(data) {
    const { url, groupData, buffer } = data;
    // This is not the full instance Matrix, but merely a view to the
    // instanceMatrix.array's buffer
    const dataString = new TextDecoder().decode(groupData);
    const groupDb = JSON.parse(dataString);
    const instanceMatrix = new Float32Array(buffer);
    //const groupDb = await fetchEntities(url);
    const groupAttribs = Object.values(groupDb.entities);

    //const names = Object.keys(groupDb.entities);
    const satRecs = groupAttribs.map((attribs) => initSatrec(attribs));
    // If any satellites are unable to be instantiated, they will cause the
    // instance matrix to be too large. Because of the strange random positioning code
    // on the main thread, we will want to fill the excess area of the matrix with 0s.
    for (let i = satRecs.length * 16; i < instanceMatrix.length; i++) {
        instanceMatrix[i] = 0.0;
    }
    satelliteMap.set(url, {
        displayed: true,
        count: satRecs.length,
        satrecs: satRecs,
        matrix: instanceMatrix
    });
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
    const t = new Date(simTimeAt(clock));
    for (const groupObj of satelliteMap.values()) {
        if (groupObj.displayed) {
            for (let i = 0; i < groupObj.count; i++) {
                const instanceNdx = i * 16;
                if (groupObj.satrecs[i] === undefined) {
                    continue;
                }

                try {
                    const deltaPosVel = satellite.propagate(groupObj.satrecs[i], t);
                    const deltaPosEci = deltaPosVel.position;
                    const deltaVelEci = deltaPosVel.velocity;
                    // a decayed satellite (satrec.error 6) comes back as { position: false, velocity: false },
                    // which does not throw below and would fill the matrix with NaNs
                    if (!deltaPosEci || !deltaVelEci) {
                        throw new Error(`SGP4 propagation failed with error ${groupObj.satrecs[i].error}!`);
                    }
                    const velocity = [-deltaVelEci.x, -deltaVelEci.z, deltaVelEci.y];
                    const velMag = mag(velocity);

                    // check that velocity is physically possible for an earth-orbiting satellite,
                    // written so that a NaN velocity also fails the check
                    if (!(velMag <= velMax)) {
                        // won't actually go to console.error, but it's still nice to include a message
                        throw new Error('Velocity magnitude exceeds limits!');
                    }

                    const velDir = [velocity[0] / velMag, velocity[1] / velMag, velocity[2] / velMag];
                    const xVelMag = Math.sqrt(velDir[2] * velDir[2] + velDir[0] * velDir[0]);
                    const xVelDir = [-velDir[2] / xVelMag, 0.0, velDir[0] / xVelMag];
                    const yVelDir = [-xVelDir[2] * velDir[1], xVelDir[2] * velDir[0] - xVelDir[0] * velDir[2], xVelDir[0] * velDir[1]];
                    const newX = deltaPosEci.x * scaleFactor;
                    const newY = deltaPosEci.z * scaleFactor;
                    const newZ = -deltaPosEci.y * scaleFactor;
                    const newScale = Math.min(maxScale, defaultScale * mag([newX, newY, newZ]) / scaleRadius);
                    groupObj.matrix[instanceNdx + 0] = xVelDir[0] * newScale;
                    groupObj.matrix[instanceNdx + 1] = xVelDir[1];
                    groupObj.matrix[instanceNdx + 2] = xVelDir[2] * newScale;
                    groupObj.matrix[instanceNdx + 4] = yVelDir[0] * newScale;
                    groupObj.matrix[instanceNdx + 5] = yVelDir[1] * newScale;
                    groupObj.matrix[instanceNdx + 6] = yVelDir[2] * newScale;
                    groupObj.matrix[instanceNdx + 8] = velDir[0] * newScale;
                    groupObj.matrix[instanceNdx + 9] = velDir[1] * newScale;
                    groupObj.matrix[instanceNdx + 10] = velDir[2] * newScale;
                    groupObj.matrix[instanceNdx + 12] = newX;
                    groupObj.matrix[instanceNdx + 13] = newY;
                    groupObj.matrix[instanceNdx + 14] = newZ;
                } catch (error) {
                    if (groupObj.satrecs[i] !== undefined) {
                        console.log(`Satellite with NORAD ID ${groupObj.satrecs[i].satnum} has unknown position!`);
                        groupObj.satrecs[i] = undefined;
                    }
                    groupObj.matrix[instanceNdx + 0] = 0.0;
                    groupObj.matrix[instanceNdx + 1] = 0.0;
                    groupObj.matrix[instanceNdx + 2] = 0.0;
                    groupObj.matrix[instanceNdx + 4] = 0.0;
                    groupObj.matrix[instanceNdx + 5] = 0.0;
                    groupObj.matrix[instanceNdx + 6] = 0.0;
                    groupObj.matrix[instanceNdx + 8] = 0.0;
                    groupObj.matrix[instanceNdx + 9] = 0.0;
                    groupObj.matrix[instanceNdx + 10] = 0.0;
                    groupObj.matrix[instanceNdx + 12] = 0.0;
                    groupObj.matrix[instanceNdx + 13] = 0.0;
                    groupObj.matrix[instanceNdx + 14] = 0.0;
                }
            }
        }
    }
}

function mag(v) {
    return Math.sqrt(
        v[0] * v[0] +
        v[1] * v[1] +
        v[2] * v[2]
    );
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
