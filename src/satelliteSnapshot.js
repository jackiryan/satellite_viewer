/* satelliteSnapshot.js - how the satellite workers hand the sky view its satellites' positions,
 * and how the sky view carries them forward to the time of each frame.
 *
 * A worker (satelliteWorker.js) works out every satellite of a group for one moment of the
 * simulation time, which takes it a few milliseconds for the larger groups, and does it again
 * some number of times a second (satelliteRate.js). The page draws its frames at times of its
 * own, in between. Drawn where the last update put it, each satellite would be where it was a
 * moment ago, and a different moment in each frame, while the observer, and the camera with
 * them, are where they are now. Sped up, that shows: at an hour a second the observer is carried
 * 15 degrees a second round the Earth's axis, and a geostationary satellite, which hangs still
 * over the ground, would shake back and forth by a few pixels as the frames and the updates fall
 * in and out of step.
 *
 * So with each satellite's position a worker hands over its velocity, and the time it worked
 * them out for, and the page carries each satellite forward from there to the time of the frame:
 * along its velocity, curving toward the Earth's center under gravity (carryForward). Over the
 * time between updates that is all but exact. The step's error grows as the cube of the time:
 * carried a minute, a geostationary satellite is a few metres from where SGP4 puts it, and one
 * in the lowest orbit some 400 m (satelliteRate.js keeps the updates close enough together that
 * this never shows). The vertex shader that draws the satellites (satellitePointsVertex.glsl)
 * takes the same step as carryForward here, which answers the CPU's own questions: where the
 * selected satellite's label goes, which satellite is under the pointer.
 *
 * The handover is a triple buffer in shared memory, which neither side ever waits on. There are
 * three slots, each a whole snapshot of the group: one the worker is writing, one the page is
 * drawing, and one in between, which holds the newest finished snapshot until the page takes it.
 * The worker finishes a slot by swapping it for the one in between, and the page takes a new
 * snapshot by swapping its own slot for that one, each an atomic exchange of the slot index in
 * between. Neither ever touches a slot the other is using: the page never draws half of one
 * update and half of the next, and the time a slot carries is the time of everything in it.
 *
 * Layout: `data` is SLOTS slots of `count` satellites, SNAPSHOT_STRIDE floats each: the
 * position (scene units) and the velocity (scene units per second of simulation time), in the
 * scene's axes, all zero for a satellite with no position. `control` holds the index of the slot
 * in between, with FRESH set until the page takes it, then each slot's simulation time (ms).
 */

// Floats per satellite: x, y, z, then vx, vy, vz
export const SNAPSHOT_STRIDE = 6;
const SLOTS = 3;
// Set with the index of the slot in between while the page hasn't taken it
const FRESH = 4;
const SLOT_MASK = 3;

// The Earth's gravitational parameter as SGP4 has it (WGS 72, km^3/s^2), and in scene units
// (an Earth radius of 5 is 6371 km, as in frames.js and satelliteWorker.js)
export const GM_KM = 398600.8;
export const GM_SCENE = GM_KM * (5 / 6371) ** 3;

// The shared memory for the snapshots of a group of `count` satellites, as { data, control }
export function createSnapshotBuffers(count) {
    // the slot in between (4 bytes), padding to 8, and the slots' times (8 bytes each)
    const control = new SharedArrayBuffer(8 + 8 * SLOTS);
    // The worker writes slot 0 first, slot 1 is in between, and the page holds slot 2, which
    // stays empty (all zero, which is no position) until the page takes its first snapshot
    Atomics.store(new Int32Array(control, 0, 1), 0, 1);
    return { data: new SharedArrayBuffer(SLOTS * count * SNAPSHOT_STRIDE * 4), control };
}

// A view of the buffers from either side
class SnapshotEnd {
    constructor({ data, control }, slot) {
        this.array = new Float32Array(data);
        this.count = this.array.length / (SLOTS * SNAPSHOT_STRIDE);
        this.flag = new Int32Array(control, 0, 1);
        this.times = new Float64Array(control, 8, SLOTS);
        this.slot = slot;
    }

    // The satellite's offset in the array, in this side's slot
    offset(i) {
        return (this.slot * this.count + i) * SNAPSHOT_STRIDE;
    }
}

// The worker's side: it writes its slot's satellites (from offset(0) on), then publishes it
export class SnapshotWriter extends SnapshotEnd {
    constructor(buffers) {
        super(buffers, 0);
    }

    // The slot is complete, for the simulation time simMs: put it in between, and take the
    // slot that was there to write next (a snapshot the page skipped, if it didn't take it)
    publish(simMs) {
        this.times[this.slot] = simMs;
        this.slot = Atomics.exchange(this.flag, 0, this.slot | FRESH) & SLOT_MASK;
    }
}

// The page's side: it reads its slot, which take() trades for the newest one
export class SnapshotReader extends SnapshotEnd {
    constructor(buffers) {
        super(buffers, 2);
        // the simulation time (ms) of the snapshot held: NaN until one is taken
        this.time = NaN;
    }

    // Take the newest snapshot if the worker has finished one since the last was taken, and
    // return whether it had
    take() {
        if ((Atomics.load(this.flag, 0) & FRESH) === 0) {
            return false;
        }
        this.slot = Atomics.exchange(this.flag, 0, this.slot) & SLOT_MASK;
        this.time = this.times[this.slot];
        return true;
    }

    // Each slot's part of the array, for a buffer of its own on the GPU
    slotArrays() {
        const length = this.count * SNAPSHOT_STRIDE;
        return Array.from({ length: SLOTS }, (_, slot) => this.array.subarray(slot * length, (slot + 1) * length));
    }
}

/* Where a satellite is `dt` seconds of simulation time after its snapshot, from its position p
 * and velocity v at offset o of `array`: along the velocity, and curving toward the Earth's
 * center under gravity (the first three terms of its Taylor series),
 *     p + v t - GM p t^2 / (2 |p|^3)
 * written into target ({ x, y, z }, a THREE.Vector3 say), which is returned. Returns null for
 * a satellite with no position. satellitePointsVertex.glsl does the same.
 *
 * A snapshot can be far older than the time between updates for a frame or two: one taken
 * before the clock was set to another time, or before the group was hidden and shown again,
 * until the worker's next update comes. A satellite is carried no more than a radian round its
 * orbit (|t| at most |p| / |v|), where the step is still roughly right, rather than flung off
 * along a parabola.
 */
export function carryForward(array, o, dt, target) {
    const x = array[o], y = array[o + 1], z = array[o + 2];
    const r2 = x * x + y * y + z * z;
    // (written so that a NaN position counts as none too)
    if (!(r2 > 0)) {
        return null;
    }
    const vx = array[o + 3], vy = array[o + 4], vz = array[o + 5];
    const r = Math.sqrt(r2);
    const limit = r / Math.sqrt(vx * vx + vy * vy + vz * vz);
    const t = dt > limit ? limit : dt < -limit ? -limit : dt;
    const fall = -0.5 * GM_SCENE * t * t / (r2 * r);
    target.x = x + vx * t + fall * x;
    target.y = y + vy * t + fall * y;
    target.z = z + vz * t + fall * z;
    return target;
}
