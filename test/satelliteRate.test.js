import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_RATE, MIN_RATE, fastestOnScreen, satelliteUpdateRate, pacedInterval } from '../src/satelliteRate.js';

const DEG = Math.PI / 180;

// The views the page opens with: a desktop window, a laptop, a phone upright and on its side
// (width / height, height in CSS pixels, field of view)
const DESKTOP = { aspect: 1440 / 850, height: 850, fov: 70 };
const LAPTOP = { aspect: 1280 / 750, height: 750, fov: 70 };
const PHONE = { aspect: 390 / 794, height: 794, fov: 80 };
const PHONE_SIDEWAYS = { aspect: 844 / 340, height: 340, fov: 70 };

const rate = (speed, altitude, { fov, aspect, height }) => satelliteUpdateRate(speed, altitude, fov, aspect, height);
const fastest = (altitude, { fov, aspect, height }) => fastestOnScreen(altitude, fov, aspect, height);

test('looking straight up, the fastest satellite is the lowest, overhead, or one at the corners', () => {
    // 8 km/s seen from 300 km is 0.0267 radians a second, at the middle of the view
    const narrow = { aspect: 1, height: 1000, fov: 2 };
    const pixelsPerRadian = 1000 / (2 * Math.tan(1 * DEG));
    assert.ok(Math.abs(fastest(90, narrow) / (8 / 300 * pixelsPerRadian) - 1) < 1e-3);

    // on the horizon it is nearly 2,000 km away (1,870 km at the top of this view, a degree
    // up), and six or seven times slower
    const low = fastest(0, narrow) / pixelsPerRadian;
    assert.ok(low > 8 / 1980 && low < 8 / 1860);

    // a wide view stretches toward its corners, where a satellite that is further off and
    // slower across the sky can still be the fastest on the screen
    const wide = { aspect: 16 / 9, height: 1000, fov: 100 };
    assert.ok(fastest(90, wide) > 8 / 300 * 1000 / (2 * Math.tan(50 * DEG)));
});

test('the zenith counts when it is in view, wherever it falls between the points sampled', () => {
    const view = { aspect: 0.3, height: 1000, fov: 40 };
    const pixelsPerRadian = 1000 / (2 * Math.tan(20 * DEG));
    for (let altitude = 70.5; altitude <= 90; altitude += 0.37) {
        // the zenith is 90 - altitude degrees above the middle of the view, where the
        // projection stretches the picture by 1 + tan^2 of that
        const stretch = 1 + Math.tan((90 - altitude) * DEG) ** 2;
        assert.ok(fastest(altitude, view) >= 8 / 300 * pixelsPerRadian * stretch * (1 - 1e-9));
    }
});

test('no satellite moves more than a pixel between updates, until the rate is the full one', () => {
    for (const view of [DESKTOP, LAPTOP, PHONE, PHONE_SIDEWAYS]) {
        for (const speed of [1, 10, 30, 60, 300, 1800, 3600]) {
            for (let fov = 5; fov <= 110; fov += 2.5) {
                for (let altitude = -90; altitude <= 90; altitude += 7.5) {
                    const updates = rate(speed, altitude, { ...view, fov });
                    assert.ok(updates >= MIN_RATE && updates <= DEFAULT_RATE);
                    assert.equal(updates % 5, 0);
                    if (updates < DEFAULT_RATE) {
                        const pixels = fastest(altitude, { ...view, fov }) * speed / updates;
                        assert.ok(pixels <= 1, `${pixels} px at fov ${fov}, altitude ${altitude}, speed ${speed}`);
                    }
                }
            }
        }
    }
});

test('the views the page opens with ask for a half to a third of the full rate', () => {
    assert.equal(rate(1, 30, DESKTOP), 35);
    assert.equal(rate(1, 30, LAPTOP), 30);
    assert.equal(rate(1, 30, PHONE), 25);
    assert.equal(rate(1, 30, PHONE_SIDEWAYS), 20);
});

test('zoomed in, or with the clock sped up, the rate is the full one', () => {
    for (const view of [DESKTOP, LAPTOP, PHONE]) {
        // binoculars on a satellite high in the sky
        assert.equal(rate(1, 60, { ...view, fov: 5 }), DEFAULT_RATE);
        assert.equal(rate(1, 60, { ...view, fov: 10 }), DEFAULT_RATE);
        // the slowest speed past the real one
        assert.equal(rate(10, 30, view), DEFAULT_RATE);
        assert.equal(rate(3600, 30, view), DEFAULT_RATE);
        // and it never falls as the view narrows or the clock speeds up
        let previous = 0;
        for (let fov = 110; fov >= 5; fov -= 1) {
            const updates = rate(1, 90, { ...view, fov });
            assert.ok(updates >= previous);
            previous = updates;
        }
    }
    // a view with no size yet (the canvas before its first layout) is not a reason to slow down
    assert.equal(satelliteUpdateRate(1, 30, 70, NaN, 0), DEFAULT_RATE);
    assert.equal(satelliteUpdateRate(1, 30, 70, 1.5, 0), MIN_RATE);
});

test('a view rolled onto its side is the level view of the screen turned on its side', () => {
    // a tall, narrow view, as in the test of the zenith above
    const view = { aspect: 0.3, height: 1000, fov: 40 };
    // the same picture seen with the screen turned a quarter turn: as wide as that one is tall
    const tanX = Math.tan(20 * DEG) * 0.3;
    const turned = { aspect: 1 / 0.3, height: 300, fov: 2 * Math.atan(tanX) / DEG };
    for (let altitude = -5; altitude <= 90; altitude += 2.5) {
        const level = fastest(altitude, view);
        for (const roll of [90, -90]) {
            const rolled = fastestOnScreen(altitude, turned.fov, turned.aspect, turned.height, roll);
            assert.ok(Math.abs(rolled / level - 1) < 1e-9, `${rolled} for ${level} at ${altitude}`);
        }
        // upside down is as fast as the right way up
        assert.ok(Math.abs(fastestOnScreen(altitude, view.fov, view.aspect, view.height, 180) / level - 1) < 1e-9);
    }
    // so the zenith counts in a view on its side when it is off to the side of the screen: here
    // it is 15 degrees from the middle, past the top of the level view and not of the other
    const pixelsPerRadian = 300 / (2 * tanX);
    const overhead = 8 / 300 * pixelsPerRadian * (1 + Math.tan(15 * DEG) ** 2);
    assert.ok(fastestOnScreen(75, turned.fov, turned.aspect, turned.height, 90) >= overhead * (1 - 1e-9));
    assert.ok(fastestOnScreen(75, turned.fov, turned.aspect, turned.height, 0) < overhead);
    // and the rate follows the roll
    assert.equal(satelliteUpdateRate(1, 75, turned.fov, turned.aspect, turned.height, 90),
        satelliteUpdateRate(1, 75, view.fov, view.aspect, view.height));
    assert.equal(satelliteUpdateRate(1, 75, view.fov, view.aspect, view.height, 0),
        satelliteUpdateRate(1, 75, view.fov, view.aspect, view.height));
});

test('a worker leaves two thirds of its time free, however slow the device', () => {
    // fast enough: the interval the page asked for
    assert.equal(pacedInterval(60, 0), 1000 / 60);
    assert.equal(pacedInterval(60, 4), 1000 / 60);
    assert.equal(pacedInterval(20, 10), 50);
    // too slow for the rate: three times as long as an update takes
    assert.equal(pacedInterval(60, 10), 30);
    assert.equal(pacedInterval(20, 30), 90);
    for (const updates of [15, 20, 35, 60]) {
        for (const cost of [0.5, 3, 8, 20, 75, 400]) {
            const interval = pacedInterval(updates, cost);
            assert.ok(interval >= 1000 / updates);
            assert.ok(cost / interval <= 1 / 3 + 1e-12);
        }
    }
});
