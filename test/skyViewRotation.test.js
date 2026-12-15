import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
    levelOrientation, viewAngles, viewDirection, holdUnder, levelSpin, spinAbout, rollBy,
    levelWeight, levellingStep, raiseTo, levelAxis
} from '../src/skyViewRotation.js';

const DEG = Math.PI / 180;

// A stream of numbers from 0 to 1 that is the same every run
function random(seed) {
    let s = seed >>> 0;
    return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
}

// Unit vector in the local frame (x east, y up, z south) toward an azimuth and altitude
function direction(azimuth, altitude) {
    const level = Math.cos(altitude * DEG);
    return new THREE.Vector3(level * Math.sin(azimuth * DEG), Math.sin(altitude * DEG), -level * Math.cos(azimuth * DEG));
}

// The ray of the camera (its own frame) through a point of a screen whose middle is the origin,
// in units of the distance to the screen
function ray(x, y) {
    return new THREE.Vector3(x, y, -1).normalize();
}

const between = (from, to) => ((to - from) % 360 + 540) % 360 - 180;

// The angle (radians) between two orientations, and between two directions, to more places
// than three.js's angleTo(), whose arc cosine can't tell a small angle from none
function turned(a, b) {
    const q = a.clone().invert().multiply(b);
    return 2 * Math.atan2(Math.hypot(q.x, q.y, q.z), Math.abs(q.w));
}

function apart(u, v) {
    return Math.atan2(u.clone().cross(v).length(), u.dot(v));
}

test('a level orientation looks where it is told to, with no roll', () => {
    for (const [azimuth, altitude] of [[0, 0], [90, 0], [180, 30], [270, -5], [33, 71], [359.5, 89]]) {
        const q = levelOrientation(azimuth, altitude);
        assert.ok(viewDirection(q).distanceTo(direction(azimuth, altitude)) < 1e-12);
        const view = viewAngles(q);
        assert.ok(Math.abs(between(azimuth, view.azimuth)) < 1e-9, `${view.azimuth}`);
        assert.ok(Math.abs(view.altitude - altitude) < 1e-9);
        assert.ok(Math.abs(view.roll) < 1e-9);
    }
    // facing north, east is to the right and the zenith is up the screen
    const north = levelOrientation(0, 0);
    assert.ok(new THREE.Vector3(1, 0, 0).applyQuaternion(north).distanceTo(new THREE.Vector3(1, 0, 0)) < 1e-12);
    assert.ok(new THREE.Vector3(0, 1, 0).applyQuaternion(north).distanceTo(new THREE.Vector3(0, 1, 0)) < 1e-12);
});

test('the roll of a view is how far it is turned about its middle, which stays where it is', () => {
    const rand = random(1);
    for (let n = 0; n < 200; n++) {
        const azimuth = rand() * 360;
        const altitude = rand() * 170 - 85;
        const roll = rand() * 358 - 179;
        const q = rollBy(levelOrientation(azimuth, altitude), roll * DEG);
        const view = viewAngles(q);
        assert.ok(Math.abs(between(azimuth, view.azimuth)) < 1e-8);
        assert.ok(Math.abs(view.altitude - altitude) < 1e-9);
        assert.ok(Math.abs(view.roll - roll) < 1e-8, `${view.roll} for ${roll}`);
        // and taking it out again leaves the level view
        assert.ok(turned(rollBy(q, -view.roll * DEG), levelOrientation(azimuth, altitude)) < 1e-9);
    }
});

test('straight up, the angles are those of the level view that tipped up to get there', () => {
    for (const azimuth of [0, 45, 120, 300]) {
        const view = viewAngles(levelOrientation(azimuth, 90));
        assert.ok(Math.abs(view.altitude - 90) < 1e-6);
        assert.ok(Math.abs(between(azimuth, view.azimuth)) < 1e-6, `${view.azimuth} for ${azimuth}`);
        assert.equal(view.roll, 0);
    }
    // over the top by 10 degrees from the north: facing south, upside down
    const over = viewAngles(levelOrientation(0, 100));
    assert.ok(Math.abs(over.azimuth - 180) < 1e-9 && Math.abs(over.altitude - 80) < 1e-9);
    assert.ok(Math.abs(Math.abs(over.roll) - 180) < 1e-9);
});

test('a held direction shows along the ray, by the smallest turn that puts it there', () => {
    const rand = random(2);
    for (let n = 0; n < 500; n++) {
        const base = rollBy(levelOrientation(rand() * 360, rand() * 180 - 90), (rand() * 360 - 180) * DEG);
        const from = ray(rand() * 2 - 1, rand() * 2 - 1);
        const to = ray(rand() * 2 - 1, rand() * 2 - 1);
        // hold what is under one point of the screen, and move the pointer to another
        const local = from.clone().applyQuaternion(base);
        const q = holdUnder(base, to, local);
        assert.ok(to.clone().applyQuaternion(q).distanceTo(local) < 1e-12);
        // it turned exactly as far as the pointer moved over the sky
        assert.ok(Math.abs(turned(q, base) - apart(from, to)) < 1e-12);
    }
});

test('holding a direction, the view depends on where the pointer is and not on the way it came', () => {
    const rand = random(3);
    const base = rollBy(levelOrientation(70, 88), 20 * DEG);
    const start = ray(0.2, -0.1);
    const local = start.clone().applyQuaternion(base);
    const first = holdUnder(base, ray(-0.3, 0.4), local);
    // wander, each step worked out from the same base, and come back to the same two points
    for (let n = 0; n < 100; n++) {
        holdUnder(base, ray(rand() * 2 - 1, rand() * 2 - 1), local);
    }
    assert.ok(turned(holdUnder(base, ray(-0.3, 0.4), local), first) < 1e-12);
    assert.ok(turned(holdUnder(base, start, local), base) < 1e-12);
});

test('levelling about a held direction takes the roll out and leaves the direction where it was', () => {
    const rand = random(4);
    let levelled = 0;
    for (let n = 0; n < 2000; n++) {
        const q = rollBy(levelOrientation(rand() * 360, rand() * 60 - 5), (rand() * 120 - 60) * DEG);
        const held = ray(rand() * 1.6 - 0.8, rand() * 1.4 - 0.7);
        const local = held.clone().applyQuaternion(q);
        const { spin, purchase } = levelSpin(q, local);
        if (Number.isNaN(spin)) {
            assert.equal(purchase, 0);
            continue;
        }
        levelled++;
        const level = spinAbout(q.clone(), local, spin);
        assert.ok(held.clone().applyQuaternion(level).distanceTo(local) < 1e-12);
        const view = viewAngles(level);
        assert.ok(Math.abs(view.roll) < 1e-6, `roll ${view.roll}`);
        // the purchase is what the direction has of the level way the view faces: one over how
        // many times as far as the pointer the view turns to stay level
        const facing = direction(view.azimuth, 0);
        assert.ok(Math.abs(purchase - Math.abs(local.dot(facing))) < 1e-6, `${purchase}`);
    }
    assert.ok(levelled > 1500, `${levelled}`);
});

test('a level view needs no turn, and of two level views the nearer is chosen', () => {
    const q = levelOrientation(40, 35);
    const local = ray(0.3, 0.2).applyQuaternion(q);
    assert.ok(Math.abs(levelSpin(q, local).spin) < 1e-12);
    // a little off level: back the way it came, not round to the other level view
    for (const tilt of [-5, 5]) {
        const { spin } = levelSpin(spinAbout(q.clone(), local, tilt * DEG), local);
        assert.ok(Math.abs(spin + tilt * DEG) < 1e-9, `${spin / DEG} for ${tilt}`);
    }
    // a point on the horizon straight ahead has all the purchase there is, one 60 degrees up
    // half of it, and one near the zenith next to none
    for (const [altitude, expected] of [[0, 1], [60, 0.5], [89, Math.cos(89 * DEG)]]) {
        const view = levelOrientation(40, 50);
        const { purchase } = levelSpin(view, direction(40, altitude));
        assert.ok(Math.abs(purchase - expected) < 1e-9, `${purchase} at ${altitude}`);
    }
});

test('some views can\'t be levelled about the point they hold', () => {
    // Tipped 20 degrees past the zenith from the north, holding a point 15 degrees down the
    // screen from the middle: higher in the sky than the middle of any view that is the right
    // way up could show it there
    const q = levelOrientation(0, 110);
    const local = ray(0, -Math.tan(15 * DEG)).applyQuaternion(q);
    assert.ok(Number.isNaN(levelSpin(q, local).spin));
    // the same held at the middle of the view can: half a turn about it
    const middle = viewDirection(q);
    assert.ok(Math.abs(Math.abs(levelSpin(q, middle).spin) - Math.PI) < 1e-9);
    // turning about the zenith itself changes nothing
    assert.ok(Number.isNaN(levelSpin(rollBy(levelOrientation(0, 60), 0.3), new THREE.Vector3(0, 1, 0)).spin));
    // and a point 80 degrees up can't be shown 30 degrees to one side of the middle of a level
    // view, wherever the view looks
    const side = rollBy(levelOrientation(0, 60), 0.2);
    const high = direction(77, 80);
    const at = high.clone().applyQuaternion(side.clone().invert());
    const turned = holdUnder(side, ray(Math.tan(30 * DEG), at.y / -at.z), high);
    assert.ok(Number.isNaN(levelSpin(turned, high).spin));
});

test('the levelling pulls fully low down, not at all near the zenith, and eases between', () => {
    assert.equal(levelWeight(-5, 60, 78), 1);
    assert.equal(levelWeight(60, 60, 78), 1);
    assert.equal(levelWeight(78, 60, 78), 0);
    assert.equal(levelWeight(90, 60, 78), 0);
    assert.ok(Math.abs(levelWeight(69, 60, 78) - 0.5) < 1e-12);
    // it only falls with altitude, with no step in it or in its slope, the ends included
    let previous = 1;
    let previousSlope = 0;
    const step = 0.01;
    for (let altitude = 59; altitude <= 79; altitude += step) {
        const weight = levelWeight(altitude, 60, 78);
        const slope = (weight - previous) / step;
        assert.ok(weight <= previous);
        assert.ok(Math.abs(weight - previous) < 0.002);
        assert.ok(Math.abs(slope - previousSlope) < 0.001, `slope steps at ${altitude}`);
        previous = weight;
        previousSlope = slope;
    }
});

test('a moment of levelling takes out a share of the roll, never all of it and never too fast', () => {
    const seconds = 0.2;
    const maxRate = 240;
    // a small roll falls by e in `seconds` where the pull is full
    assert.ok(Math.abs(levellingStep(10, 1, seconds, seconds, maxRate) - 10 * (1 - 1 / Math.E)) < 1e-12);
    // and in twice as long where the pull is half
    assert.ok(Math.abs(levellingStep(10, 0.5, 2 * seconds, seconds, maxRate) - 10 * (1 - 1 / Math.E)) < 1e-12);
    // a large one turns at the fastest rate
    assert.ok(Math.abs(levellingStep(180, 1, 0.01, seconds, maxRate) - 2.4) < 1e-12);
    assert.ok(Math.abs(levellingStep(-180, 0.25, 0.01, seconds, maxRate) - 0.6) < 1e-12);
    // nothing without pull or time, and never past level
    assert.equal(levellingStep(50, 0, 1, seconds, maxRate), 0);
    assert.equal(levellingStep(50, 1, 0, seconds, maxRate), 0);
    for (const roll of [0.001, 1, 30, 179]) {
        for (const dt of [0.001, 0.016, 0.1, 5]) {
            const step = levellingStep(roll, 1, dt, seconds, maxRate);
            assert.ok(step > 0 && step <= roll);
        }
    }
});

test('a view below the lowest it may go is tipped up to it, facing the same way', () => {
    const q = rollBy(levelOrientation(123, -20), 0);
    assert.equal(raiseTo(q, -5), true);
    const view = viewAngles(q);
    assert.ok(Math.abs(view.altitude + 5) < 1e-9 && Math.abs(view.azimuth - 123) < 1e-9 && Math.abs(view.roll) < 1e-9);
    assert.equal(raiseTo(q, -5.000001), false);
    assert.equal(raiseTo(levelOrientation(10, 0), -5), false);
    // the level axis across a view is to its right, and the camera's own for a level view
    const level = levelOrientation(200, 40);
    assert.ok(levelAxis(level).distanceTo(new THREE.Vector3(1, 0, 0).applyQuaternion(level)) < 1e-12);
    assert.ok(Math.abs(levelAxis(rollBy(level.clone(), 1)).y) < 1e-12);
});
