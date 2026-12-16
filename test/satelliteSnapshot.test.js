import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { twoline2satrec, sgp4 } from 'satellite.js';
import { KM_TO_SCENE } from '../src/frames.js';
import {
    GM_KM, GM_SCENE, SNAPSHOT_STRIDE, SnapshotReader, SnapshotWriter, carryForward, createSnapshotBuffers
} from '../src/satelliteSnapshot.js';

// A satellite in each kind of orbit, from the groups' files of mid December 2026
const TLES = {
    // the ISS, 420 km up
    iss: ['1 25544U 98067A   26345.51765128  .00007376  00000-0  13783-3 0  9993',
        '2 25544  51.6304 142.4578 0007181 118.3226 241.8488 15.49835282599243'],
    // a Starlink coming down, 250 km up, below the lowest orbit satelliteRate.js allows for
    starlink: ['1 45060U 20006S   26345.83335647  .00757940  34182-3  64466-3 0  9994',
        '2 45060  53.0240 341.0277 0005466  71.4236 175.8194 16.12941158  6020'],
    // GOES 18, geostationary
    goes: ['1 51850U 22021A   26345.82129815  .00000114  00000-0  00000+0 0  9997',
        '2 51850   0.0688  99.0513 0000362 230.1446 270.0420  1.00274144  8377'],
    // a GPS satellite, 20,000 km up
    gps: ['1 10684U 78020A   26345.63339399 -.00000043  00000-0  00000+0 0  9998',
        '2 10684  64.4750  47.0179 0082376 219.9354 139.5219  1.98072680339954'],
    // a Molniya, from 1,000 km over the south to 40,000 km over the north
    molniya: ['1  7276U 74026A   26345.11620233 -.00000119  00000-0  00000+0 0  9990',
        '2  7276  64.3225 351.2249 6719833 261.1372  23.2768  2.45098116289352']
};

// A snapshot of one satellite, as the worker writes it (satelliteWorker.js): its position and
// velocity at `minutes` after its epoch, in scene units and axes. Also returns the state in km.
function snapshotAt(satrec, minutes) {
    const { position: p, velocity: v } = sgp4(satrec, minutes);
    const array = new Float32Array([p.x, p.z, -p.y, v.x, v.z, -v.y].map((x) => x * KM_TO_SCENE));
    return { array, p, v };
}

// Distance (km) from a position in the scene to one from SGP4 (km, TEME)
const kmFrom = (scene, p) => Math.hypot(scene.x / KM_TO_SCENE - p.x, scene.y / KM_TO_SCENE - p.z,
    -scene.z / KM_TO_SCENE - p.y);

test('the gravitational parameter is in the scene\'s units', () => {
    assert.ok(Math.abs(GM_SCENE / (GM_KM * KM_TO_SCENE ** 3) - 1) < 1e-12);
});

test('the page takes the newest finished snapshot, and never the slot being written', () => {
    const count = 5;
    const buffers = createSnapshotBuffers(count);
    const writer = new SnapshotWriter(buffers);
    const reader = new SnapshotReader(buffers);
    assert.equal(writer.count, count);
    assert.equal(reader.count, count);
    const fill = (n) => {
        for (let i = 0; i < count; i++) {
            writer.array.fill(n, writer.offset(i), writer.offset(i) + SNAPSHOT_STRIDE);
        }
        writer.publish(n * 1000);
    };
    const held = () => [...reader.array.subarray(reader.offset(0), reader.offset(count))];

    // nothing to take yet: the slot held is empty, which is no position
    assert.equal(reader.take(), false);
    assert.ok(Number.isNaN(reader.time));
    assert.ok(held().every((x) => x === 0));

    fill(1);
    assert.equal(reader.take(), true);
    assert.equal(reader.time, 1000);
    assert.ok(held().every((x) => x === 1));
    // and once taken, it isn't taken again
    assert.equal(reader.take(), false);
    assert.equal(reader.time, 1000);

    // of several finished in between, the newest
    fill(2);
    fill(3);
    fill(4);
    assert.equal(reader.take(), true);
    assert.equal(reader.time, 4000);
    assert.ok(held().every((x) => x === 4));
    // and each slot's part of the array is that slot's
    assert.ok(reader.slotArrays()[reader.slot].every((x) => x === 4));
    assert.equal(reader.slotArrays()[reader.slot].buffer, buffers.data);

    // In any order of updates and takes, the worker writes neither the slot the page holds nor
    // the newest finished one, so what the page takes is whole and its time is its own
    let n = 4;
    for (let step = 0; step < 2000; step++) {
        if ((step * 7919) % 3 !== 0) {
            assert.notEqual(writer.slot, reader.slot);
            fill(++n);
        } else if (reader.take()) {
            assert.equal(reader.time, n * 1000);
            assert.ok(held().every((x) => x === n));
        }
    }
});

test('taken while a worker thread writes, every snapshot is whole', async () => {
    const count = 2000;
    const updates = 3000;
    const buffers = createSnapshotBuffers(count);
    const reader = new SnapshotReader(buffers);
    // a writer that fills every satellite of each snapshot with its number, as fast as it can
    const worker = new Worker(`
        const { workerData, parentPort } = require('node:worker_threads');
        import(workerData.module).then(({ SnapshotWriter, SNAPSHOT_STRIDE }) => {
            const writer = new SnapshotWriter(workerData.buffers);
            for (let n = 1; n <= workerData.updates; n++) {
                writer.array.fill(n, writer.offset(0), writer.offset(writer.count));
                writer.publish(n);
            }
            parentPort.postMessage('done');
        });
    `, {
        eval: true,
        workerData: { module: new URL('../src/satelliteSnapshot.js', import.meta.url).href, buffers, updates }
    });
    const done = new Promise((resolve, reject) => {
        worker.on('message', resolve);
        worker.on('error', reject);
    });
    let finished = false;
    done.then(() => { finished = true; });

    let taken = 0;
    let last = 0;
    for (let spins = 1; ; spins++) {
        if (reader.take()) {
            const n = reader.time;
            assert.ok(n > last, 'snapshots come in order');
            const slot = reader.array.subarray(reader.offset(0), reader.offset(count));
            assert.ok(slot.every((x) => x === n), `snapshot ${n} is whole`);
            last = n;
            taken++;
        } else if (finished) {
            // (the worker's last snapshot was taken before its message came)
            break;
        }
        // let the worker's message through now and then
        if (spins % 256 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    await done;
    await worker.terminate();
    assert.equal(last, updates);
    assert.ok(taken > 1);
});

test('carried forward, a satellite is where SGP4 puts it, to within the cube of the time', () => {
    const target = { x: 0, y: 0, z: 0 };
    for (const [name, [line1, line2]] of Object.entries(TLES)) {
        const satrec = twoline2satrec(line1, line2);
        // The step leaves out w^2 v t^3 / 6 on a circular orbit that turns at w (as
        // satelliteRate.js has it), and up to twice that on an eccentric one. Rounding the
        // snapshot to 32-bit floats adds a few metres. And on the orbits that SGP4 takes the
        // Moon's and the Sun's pulls into account for (periods of 225 minutes or more), the
        // velocity it gives can be a metre and a half a second from its positions' rate of
        // change (at a Molniya's perigee; a few cm/s for a geostationary satellite).
        const eccentric = name === 'molniya' ? 2 : 1.1;
        const drift = ['goes', 'gps', 'molniya'].includes(name) ? 2e-3 : 1e-5; // km/s
        for (let k = 0; k < 200; k++) {
            // all round a day
            const minutes = k * 7.3;
            const { array, p, v } = snapshotAt(satrec, minutes);
            const r = Math.hypot(p.x, p.y, p.z);
            const speed = Math.hypot(v.x, v.y, v.z);
            for (const seconds of [-60, 1, 20, 45, 60, 120]) {
                const at = sgp4(satrec, minutes + seconds / 60).position;
                const off = kmFrom(carryForward(array, 0, seconds, target), at);
                const cubic = GM_KM / r ** 3 * speed * Math.abs(seconds) ** 3 / 6;
                assert.ok(off <= eccentric * cubic + 0.004 + drift * Math.abs(seconds),
                    `${name} ${seconds} s from ${minutes} min: ${off * 1000} m off, against ${cubic * 1000} m`);
            }
        }
    }
    // and in round numbers, a minute on (the worst of the day)
    const worst = (name) => {
        const satrec = twoline2satrec(...TLES[name]);
        let most = 0;
        for (let k = 0; k < 200; k++) {
            const minutes = k * 7.3;
            const carried = carryForward(snapshotAt(satrec, minutes).array, 0, 60, target);
            most = Math.max(most, kmFrom(carried, sgp4(satrec, minutes + 1).position));
        }
        return most;
    };
    assert.ok(worst('goes') < 0.01);
    assert.ok(worst('iss') < 0.4);
    assert.ok(worst('starlink') < 0.45);
});

test('a snapshot from long ago carries a satellite no more than a radian round its orbit', () => {
    const satrec = twoline2satrec(...TLES.iss);
    const { array, p, v } = snapshotAt(satrec, 0);
    const limit = Math.hypot(p.x, p.y, p.z) / Math.hypot(v.x, v.y, v.z);
    const far = carryForward(array, 0, 1e6, { x: 0, y: 0, z: 0 });
    const radian = carryForward(array, 0, limit, { x: 0, y: 0, z: 0 });
    for (const axis of ['x', 'y', 'z']) {
        assert.ok(Math.abs(far[axis] - radian[axis]) < 1e-6);
    }
    const back = carryForward(array, 0, -1e6, { x: 0, y: 0, z: 0 });
    const radianBack = carryForward(array, 0, -limit, { x: 0, y: 0, z: 0 });
    for (const axis of ['x', 'y', 'z']) {
        assert.ok(Math.abs(back[axis] - radianBack[axis]) < 1e-6);
    }
    // not carried at all, it is where the snapshot has it
    const still = carryForward(array, 0, 0, { x: 0, y: 0, z: 0 });
    assert.deepEqual([still.x, still.y, still.z], [array[0], array[1], array[2]]);
});

test('a satellite with no position has none however far it is carried', () => {
    const none = new Float32Array(SNAPSHOT_STRIDE);
    assert.equal(carryForward(none, 0, 30, { x: 0, y: 0, z: 0 }), null);
    const nan = new Float32Array([NaN, 1, 1, 0, 0, 0]);
    assert.equal(carryForward(nan, 0, 30, { x: 0, y: 0, z: 0 }), null);
});
