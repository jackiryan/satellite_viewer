import test from 'node:test';
import assert from 'node:assert/strict';
import { refraction, apparentAltitude, flattening } from '../src/refraction.js';

const MINUTE = 1 / 60;

test('the air lifts the Sun about half a degree at the horizon', () => {
    // 29' for something truly at the horizon, which puts it 34' up once seen at the horizon
    assert.ok(Math.abs(refraction(0) - 29 * MINUTE) < 0.5 * MINUTE, `${refraction(0) * 60}'`);
    const atSeenHorizon = -34 * MINUTE;
    assert.ok(Math.abs(apparentAltitude(atSeenHorizon)) < 1.5 * MINUTE);
});

test('the lift matches the standard tables higher up and is gone overhead', () => {
    assert.ok(Math.abs(refraction(10) - 5.3 * MINUTE) < 0.3 * MINUTE, `${refraction(10) * 60}'`);
    assert.ok(Math.abs(refraction(45) - 1.0 * MINUTE) < 0.1 * MINUTE, `${refraction(45) * 60}'`);
    assert.ok(refraction(89) < 0.05 * MINUTE);
    assert.equal(refraction(90), 0);
});

test('the lift only grows toward the horizon, and the seen altitude keeps its order', () => {
    let previousLift = Infinity;
    let previousSeen = -Infinity;
    for (let h = -6; h <= 90; h += 0.05) {
        const lift = refraction(h);
        assert.ok(lift >= 0);
        if (h >= -1.5) {
            assert.ok(lift <= previousLift + 1e-12, `at ${h}`);
            previousLift = lift;
        }
        const seen = apparentAltitude(h);
        assert.ok(seen > previousSeen, `at ${h}`);
        previousSeen = seen;
    }
});

test('the whole Sun is still seen when it has truly set, and is gone by -1 degree', () => {
    const radius = 16 * MINUTE;
    assert.ok(apparentAltitude(0) - radius * flattening(0) > 0);
    assert.ok(apparentAltitude(-1) + radius < 0);
});

test('nothing is lifted deep in twilight, so the night sky is as it was', () => {
    assert.equal(refraction(-3), 0);
    assert.equal(refraction(-4), 0);
    assert.equal(refraction(-18), 0);
});

test('the low Sun is squashed into an oval, and is round higher up', () => {
    assert.ok(Math.abs(flattening(0) - 0.85) < 0.02, `${flattening(0)}`);
    assert.ok(flattening(0) < flattening(1));
    assert.ok(flattening(1) < flattening(5));
    assert.ok(flattening(20) > 0.995);
    for (let h = -6; h <= 90; h += 0.5) {
        assert.ok(flattening(h) > 0 && flattening(h) <= 1, `at ${h}`);
    }
});
