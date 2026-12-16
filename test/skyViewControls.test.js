import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { Observer } from '../src/observer.js';
import { easeInOutCubic } from '../src/motion.js';
import { levelOrientation, viewDirection, rollBy } from '../src/skyViewRotation.js';
import {
    SkyViewControls, MIN_ALTITUDE, LEVEL_FULL_BELOW, LEVEL_NONE_ABOVE, LEVEL_GRIP, LEVEL_MAX_RATE, LEVEL_PAUSE
} from '../src/skyViewControls.js';

const DEG = Math.PI / 180;

// The controls ask the browser two things: whether the viewer wants less motion, and the time
let lessMotion = false;
globalThis.window = { matchMedia: () => ({ matches: lessMotion }) };
const clock = { ms: 1000 };
mock.method(performance, 'now', () => clock.ms);

// A stream of numbers from 0 to 1 that is the same every run
function random(seed) {
    let s = seed >>> 0;
    return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
}

const between = (from, to) => ((to - from) % 360 + 540) % 360 - 180;

// The angle (degrees) between two orientations, and between two directions, to more places
// than three.js's angleTo(), whose arc cosine can't tell a small angle from none
function turned(a, b) {
    const q = a.clone().invert().multiply(b);
    return 2 * Math.atan2(Math.hypot(q.x, q.y, q.z), Math.abs(q.w)) / DEG;
}

function apart(u, v) {
    return Math.atan2(u.clone().cross(v).length(), u.dot(v)) / DEG;
}

// The controls on a stand-in for the canvas, `width` by `height` CSS pixels, with the pointer,
// the wheel, the keys and the frames worked by hand
function view({ width = 1440, height = 850 } = {}) {
    const listeners = {};
    const element = {
        style: {},
        addEventListener: (type, listener) => { listeners[type] = listener; },
        removeEventListener: () => {},
        getBoundingClientRect: () => ({ left: 0, top: 0, width, height }),
        setPointerCapture: () => {},
        hasPointerCapture: () => false,
        releasePointerCapture: () => {}
    };
    const camera = new THREE.PerspectiveCamera(70, width / height, 0.0005, 1000);
    const observer = new Observer(34.2, -118.17);
    observer.update(new Date('2026-12-15T04:00:00Z'));
    const controls = new SkyViewControls(camera, element, observer);
    const events = [];
    for (const type of ['start', 'end', 'tap']) {
        controls.addEventListener(type, (event) => events.push(event));
    }
    const pointer = (type) => (x, y, pointerId = 1, pointerType = 'mouse') => listeners[type](
        { type, pointerId, pointerType, button: 0, clientX: x, clientY: y });
    const sky = {
        controls, camera, observer, events, width, height,
        down: pointer('pointerdown'),
        move: pointer('pointermove'),
        up: pointer('pointerup'),
        wheel: (x, y, deltaY) => listeners.wheel({ clientX: x, clientY: y, deltaY, deltaMode: 0, preventDefault: () => {} }),
        keyDown: (key) => listeners.keydown({ key, preventDefault: () => {} }),
        keyUp: (key) => listeners.keyup({ key }),
        // one frame, or several, a sixtieth of a second each
        frame(count = 1, dt = 1 / 60) {
            for (let i = 0; i < count; i++) {
                clock.ms += dt * 1000;
                controls.update(dt);
            }
        },
        // put the view in an orientation that setView can't: rolled
        orient(azimuth, altitude, roll) {
            controls.orientation.copy(rollBy(levelOrientation(azimuth, altitude), roll * DEG));
            controls.applyOrientation();
        },
        // the direction (observer's local frame) under a point of the canvas
        under: (x, y) => controls.localDirectionUnder(x, y, new THREE.Vector3()),
        // where a direction (observer's local frame) shows on the canvas, in CSS pixels
        screen(local) {
            const v = local.clone().applyQuaternion(controls.orientation.clone().invert());
            const tanHalf = Math.tan(controls.fov * DEG / 2);
            return {
                x: (v.x / -v.z / (tanHalf * camera.aspect) + 1) / 2 * width,
                y: (1 - v.y / -v.z / tanHalf) / 2 * height
            };
        },
        // how far (CSS pixels) a direction shows from a point of the canvas
        off(local, x, y) {
            const at = sky.screen(local);
            return Math.hypot(at.x - x, at.y - y);
        },
        // the angle (degrees) of sky between two points of the canvas
        span(x1, y1, x2, y2) {
            return apart(controls.cameraRay(x1, y1, new THREE.Vector3()), controls.cameraRay(x2, y2, new THREE.Vector3()));
        }
    };
    return sky;
}

// Drag from one point of the canvas along a path of others, a frame after each move (as in a
// browser) unless `frames` is 0. Returns the worst there was of: how far the view turned in a
// step for each degree the pointer moved over the sky, how far it turned in one step (degrees),
// and how far the grabbed point of the sky was from the pointer (CSS pixels).
function drag(sky, path, { frames = 1, release = true } = {}) {
    const { controls } = sky;
    const worst = { ratio: 0, step: 0, off: 0 };
    let [x, y] = path[0];
    sky.down(x, y);
    let previous = controls.orientation.clone();
    for (const [toX, toY] of path.slice(1)) {
        const moved = sky.span(x, y, toX, toY);
        const held = controls.grab !== null;
        sky.move(toX, toY);
        sky.frame(frames);
        [x, y] = [toX, toY];
        assert.ok(Number.isFinite(controls.azimuth + controls.altitude + controls.roll));
        if (held) {
            const step = turned(previous, controls.orientation);
            worst.step = Math.max(worst.step, step);
            if (moved > 1e-9) worst.ratio = Math.max(worst.ratio, step / moved);
            worst.off = Math.max(worst.off, sky.off(controls.grab.local, x, y));
        }
        previous = controls.orientation.clone();
    }
    if (release) sky.up(x, y);
    return worst;
}

// Points along a straight line on the canvas, `step` pixels apart
function line(x1, y1, x2, y2, step = 5) {
    const count = Math.max(1, Math.round(Math.hypot(x2 - x1, y2 - y1) / step));
    return Array.from({ length: count + 1 }, (_, i) => [x1 + (x2 - x1) * i / count, y1 + (y2 - y1) * i / count]);
}

/* The view as it was kept before, an azimuth and an altitude with the horizon always level, and
 * how a drag was worked out for it (the controls' holdUnder then): the altitude that shows the
 * held direction as high on the screen as the pointer is, of the two that do the one nearer the
 * current view, and the azimuth that lines it up sideways. Used here as the measure of what a
 * drag low in the sky should still do.
 */
function altAzHold(state, local, ray) {
    const r = Math.hypot(ray.y, ray.z);
    const phi = Math.atan2(ray.z, ray.y);
    const c = Math.acos(THREE.MathUtils.clamp(local.y / Math.max(r, 1e-9), -1, 1));
    const current = state.altitude * DEG;
    const a1 = c - phi;
    const a2 = -c - phi;
    const near = (a) => Math.abs(Math.atan2(Math.sin(a - current), Math.cos(a - current)));
    let altitude = (near(a1) <= near(a2) ? a1 : a2) / DEG;
    altitude = ((altitude + 180) % 360 + 360) % 360 - 180;
    const clamped = THREE.MathUtils.clamp(altitude, MIN_ALTITUDE, 90);
    const a = clamped * DEG;
    const wz = ray.y * Math.sin(a) + ray.z * Math.cos(a);
    const azimuth = (Math.atan2(local.x, -local.z) - Math.atan2(ray.x, -wz)) / DEG;
    return {
        azimuth: ((azimuth % 360) + 360) % 360,
        altitude: clamped,
        exact: clamped === altitude && Math.abs(local.y) <= r + 1e-9
    };
}

test('low in the sky, a drag turns the view exactly as it did when it was an azimuth and an altitude', () => {
    const rand = random(7);
    const LOW = 55;
    let compared = 0;
    const worst = { azimuth: 0, altitude: 0, roll: 0, off: 0 };
    // a wide window, a phone upright and on its side, and the window zoomed in and out
    for (const [width, height, fov] of [[1440, 850, 60], [390, 794, 80], [844, 340, 60], [1440, 850, 40], [1440, 850, 100]]) {
        for (let n = 0; n < 150; n++) {
            const sky = view({ width, height });
            const { controls } = sky;
            controls.setView(rand() * 360, MIN_ALTITUDE + rand() * (LOW - MIN_ALTITUDE), fov);
            let x = rand() * width;
            let y = rand() * height;
            const local = sky.under(x, y);
            if (Math.asin(local.y) / DEG > LOW) continue;
            const old = { azimuth: controls.azimuth, altitude: controls.altitude };
            sky.down(x, y);
            // a wandering path, 6 to 26 pixels at a time
            let headingX = rand() * 2 - 1;
            let headingY = rand() * 2 - 1;
            for (let k = 0; k < 60; k++) {
                headingX += (rand() - 0.5) * 0.6;
                headingY += (rand() - 0.5) * 0.6;
                const length = Math.hypot(headingX, headingY) || 1;
                const step = 6 + rand() * 20;
                const toX = THREE.MathUtils.clamp(x + headingX / length * step, 1, width - 1);
                const toY = THREE.MathUtils.clamp(y + headingY / length * step, 1, height - 1);
                const moved = sky.span(x, y, toX, toY);
                const ray = controls.cameraRay(toX, toY, new THREE.Vector3());
                sky.move(toX, toY);
                [x, y] = [toX, toY];
                if (!controls.grab) continue; // not yet a drag
                const solved = altAzHold(old, local, ray);
                // As far as the old solve holds the point, stays low, and turns the view no
                // more than 3 times as far as the pointer moved, with the point no closer than
                // that to where a level view can't show it (the purchase, see levelSpin).
                // Further than that, in the top corners of a wide view with its middle high,
                // the old controls let the sky slip, and the new ones let the horizon lag.
                const swing = turned(levelOrientation(old.azimuth, old.altitude), levelOrientation(solved.azimuth, solved.altitude));
                const facing = new THREE.Vector3(Math.sin(solved.azimuth * DEG), 0, -Math.cos(solved.azimuth * DEG));
                if (!solved.exact || solved.altitude > LOW || swing > 3 * moved || Math.abs(local.dot(facing)) < 1 / 3) break;
                old.azimuth = solved.azimuth;
                old.altitude = solved.altitude;
                compared++;
                worst.azimuth = Math.max(worst.azimuth, Math.abs(between(solved.azimuth, controls.azimuth)));
                worst.altitude = Math.max(worst.altitude, Math.abs(solved.altitude - controls.altitude));
                worst.roll = Math.max(worst.roll, Math.abs(controls.roll));
                worst.off = Math.max(worst.off, sky.off(local, x, y));
            }
            sky.up(x, y);
        }
    }
    assert.ok(compared > 20000, `${compared} steps compared`);
    assert.ok(worst.azimuth < 1e-9 && worst.altitude < 1e-9 && worst.roll < 1e-9, JSON.stringify(worst));
    assert.ok(worst.off < 1e-9, `${worst.off} px`);
});

test('where no level view can keep the point under the pointer: low, the horizon stays level; high, the point stays', () => {
    // A wide window zoomed right out, 30 degrees up: a point 50 degrees up, near the top of the
    // screen, is dragged along to the top right corner, where a level view that low shows
    // nothing so high
    let sky = view();
    let { controls } = sky;
    controls.setView(120, 30, 100);
    let held = sky.under(400, 120);
    assert.ok(Math.abs(Math.asin(held.y) / DEG - 51) < 1);
    let worstRoll = 0;
    sky.down(400, 120);
    for (const [x, y] of line(400, 120, 1430, 200).slice(1)) {
        sky.move(x, y);
        sky.frame();
        worstRoll = Math.max(worstRoll, Math.abs(controls.roll));
        assert.ok(controls.altitude < LEVEL_FULL_BELOW);
    }
    // level all the way, and the point let slip
    assert.ok(worstRoll < 0.01 && Math.abs(controls.roll) < 1e-9, `rolled ${worstRoll}`);
    assert.ok(sky.off(held, 1430, 200) > 100, `${sky.off(held, 1430, 200)} px`);
    // the drag carries on with what is under the pointer now
    held = controls.grab.local.clone();
    sky.move(1300, 300);
    assert.ok(sky.off(held, 1300, 300) < 1e-9 && Math.abs(controls.roll) < 1e-9);
    sky.up(1300, 300);

    // 75 degrees up, a long stroke to a corner: the point stays under the pointer, and the view
    // rolls, and stays rolled in the hand as it comes down the sky
    sky = view();
    controls = sky.controls;
    controls.setView(120, 75, 100);
    const worst = drag(sky, line(760, 380, 1400, 820), { release: false });
    assert.ok(worst.off < 1e-9 && worst.ratio < 1.5, JSON.stringify(worst));
    assert.ok(Math.abs(controls.roll) > 90 && controls.altitude < 40);
    // until it is let go
    sky.up(1400, 820);
    controls.velocity.set(0, 0, 0);
    sky.frame(120);
    assert.ok(Math.abs(controls.roll) < 0.1);
});

test('dragged up through the zenith and down the far side, the view follows the pointer all the way', () => {
    for (const frames of [0, 1]) {
        // zoomed out, one stroke down the screen takes the view from 60 degrees up, facing
        // north-north-east, over the top and well down the other side
        const sky = view();
        const { controls } = sky;
        controls.setView(20, 60, 100);
        const worst = drag(sky, line(720, 30, 720, 820), { frames, release: false });
        // it turns as far as the pointer moves, with no jump anywhere, the zenith included, and
        // the grabbed point never leaves the pointer
        assert.ok(worst.ratio < 1.001, `turned ${worst.ratio} times as far as the pointer`);
        assert.ok(worst.step < 0.9, `${worst.step} degrees in a step`);
        assert.ok(worst.off < 1e-9, `${worst.off} px`);
        // now facing the other way, lower than it started, and upside down in the hand
        assert.ok(Math.abs(between(200, controls.azimuth)) < 1e-6);
        assert.ok(controls.altitude < 35);
        assert.ok(Math.abs(Math.abs(controls.roll) - 180) < 1e-6);
        // let go, it rights itself where it is
        const middle = viewDirection(controls.orientation);
        sky.up(720, 820);
        controls.velocity.set(0, 0, 0);
        sky.frame(120);
        assert.ok(Math.abs(controls.roll) < 0.1, `roll ${controls.roll}`);
        assert.ok(apart(middle, viewDirection(controls.orientation)) < 1e-6);
    }
});

test('let go upside down, the view waits a moment before turning round, and a second stroke carries on', () => {
    const sky = view();
    const { controls } = sky;
    controls.setView(20, 70, 100);
    // over the top and down to 50 degrees on the far side, held still before it is let go
    drag(sky, line(720, 150, 720, 700), { release: false });
    sky.frame(10);
    sky.up(720, 700);
    assert.equal(controls.velocity.length(), 0);
    const over = controls.orientation.clone();
    assert.ok(Math.abs(Math.abs(controls.roll) - 180) < 1e-6 && controls.altitude < LEVEL_FULL_BELOW);

    // nothing happens for the length of the pause
    sky.frame(Math.floor(LEVEL_PAUSE * 60));
    assert.ok(controls.orientation.equals(over));
    // a stroke begun in that time finds the sky as the last one left it, and carries it on down
    const worst = drag(sky, line(720, 300, 720, 500), { release: false });
    assert.ok(worst.ratio < 1.001 && worst.off < 1e-9, JSON.stringify(worst));
    assert.ok(Math.abs(Math.abs(controls.roll) - 180) < 1e-6 && Math.abs(between(200, controls.azimuth)) < 1e-6);
    // held, it stays upside down however long
    sky.frame(120);
    assert.ok(Math.abs(Math.abs(controls.roll) - 180) < 1e-6);

    // let go for good, it starts round gently after the pause, and is level within two seconds
    sky.up(720, 500);
    const middle = viewDirection(controls.orientation);
    let seconds = 0;
    let previous = 180;
    let fastest = 0;
    while (Math.abs(controls.roll) >= 0.1) {
        sky.frame();
        seconds += 1 / 60;
        const roll = Math.abs(controls.roll);
        assert.ok(roll <= previous);
        fastest = Math.max(fastest, (previous - roll) * 60);
        if (seconds < LEVEL_PAUSE) assert.equal(roll, previous);
        // it gets up to speed over as long again as it waited
        if (seconds < 1.25 * LEVEL_PAUSE) assert.ok(previous - roll < 0.2 * LEVEL_MAX_RATE / 60, `${previous - roll} at ${seconds}`);
        previous = roll;
        assert.ok(seconds < 2, `still ${roll} degrees over`);
    }
    assert.ok(seconds > 1.5 && Math.abs(fastest - LEVEL_MAX_RATE) < 1e-6, `${seconds} s, ${fastest} degrees a second`);
    assert.ok(apart(middle, viewDirection(controls.orientation)) < 1e-6);

    // a view that is only tipped doesn't wait
    controls.setView(20, 30);
    sky.down(700, 400);
    sky.move(720, 400);
    sky.orient(controls.azimuth, 30, 40);
    sky.up(720, 400);
    controls.velocity.set(0, 0, 0);
    sky.frame();
    assert.ok(controls.roll < 40 - 0.5 * LEVEL_MAX_RATE / 60, `${controls.roll}`);
});

test('a drag that starts exactly at the zenith, or passes exactly through it, is like any other', () => {
    const sky = view();
    const { controls } = sky;
    controls.setView(300, 90);
    let worst = drag(sky, line(720, 425, 720, 700).concat(line(720, 700, 400, 300)));
    assert.ok(worst.ratio < 1.05 && worst.off < 1e-9, JSON.stringify(worst));

    // the middle of the view goes exactly through the zenith when the zenith itself is dragged
    // through the middle of the screen
    controls.setView(300, 80);
    const zenith = sky.screen(new THREE.Vector3(0, 1, 0));
    worst = drag(sky, line(zenith.x, zenith.y, 720, 425, 4).concat(line(720, 425, 720, 425 + (425 - zenith.y), 4)), { release: false });
    assert.ok(worst.ratio < 1.001 && worst.off < 1e-9, JSON.stringify(worst));
    assert.ok(Math.abs(controls.altitude - 80) < 1e-6 && Math.abs(between(120, controls.azimuth)) < 1e-6);
});

test('straight up, a drag across slides the zenith with the pointer instead of spinning the view', () => {
    for (const [width, height, touch] of [[1440, 850, false], [390, 794, true]]) {
        const sky = view({ width, height });
        const { controls } = sky;
        controls.setView(135, 90);
        const zenith = new THREE.Vector3(0, 1, 0);
        const cx = width / 2;
        const cy = height / 2;
        const across = touch ? 150 : 200;
        const worst = drag(sky, line(cx, cy, cx + across, cy, 4), { release: false });
        // the zenith went with the pointer
        const at = sky.screen(zenith);
        assert.ok(Math.abs(at.x - (cx + across)) < 1e-9 && Math.abs(at.y - cy) < 1e-9, JSON.stringify(at));
        // and the view turned as far as the pointer moved over the sky, no further
        const expected = sky.span(cx, cy, cx + across, cy);
        assert.ok(Math.abs((90 - controls.altitude) - expected) < 1e-9);
        assert.ok(worst.ratio < 1.001, `${worst.ratio}`);
    }
});

test('circling the zenith and crossing it back and forth, the view comes back to where it started', () => {
    const sky = view();
    const { controls } = sky;
    controls.setView(40, 90);
    sky.down(770, 425);
    sky.move(776, 425);
    const start = controls.orientation.clone();
    const circle = [];
    for (let k = 0; k <= 3 * 90; k++) {
        circle.push([720 + 56 * Math.cos(k * 4 * DEG), 425 + 56 * Math.sin(k * 4 * DEG)]);
    }
    let previous = start.clone();
    let lowest = 90;
    const follow = ([x, y], [fromX, fromY]) => {
        sky.move(x, y);
        sky.frame();
        // no flip, no jump: a step never turns the view much further than the pointer moved
        assert.ok(turned(previous, controls.orientation) < 1.01 * sky.span(fromX, fromY, x, y) + 1e-9);
        assert.ok(sky.off(controls.grab.local, x, y) < 1e-9);
        previous = controls.orientation.clone();
        lowest = Math.min(lowest, controls.altitude);
    };
    circle.slice(1).forEach((point, i) => follow(point, circle[i]));
    assert.ok(turned(start, controls.orientation) < 1e-9, `${turned(start, controls.orientation)} degrees out after circling`);

    const across = line(776, 425, 664, 425, 8);
    for (let n = 0; n < 10; n++) {
        across.slice(1).forEach((point, i) => follow(point, across[i]));
        across.slice(0, -1).reverse().forEach((point, i) => follow(point, across[across.length - 1 - i]));
    }
    assert.ok(turned(start, controls.orientation) < 1e-9, `${turned(start, controls.orientation)} degrees out after crossing`);
    // all of it where nothing levels the view
    assert.ok(lowest > LEVEL_NONE_ABOVE, `${lowest}`);
});

test('let go, a rolled view levels about its middle within a couple of seconds', () => {
    const rand = random(3);
    let longest = 0;
    for (let n = 0; n < 300; n++) {
        const sky = view();
        const { controls } = sky;
        // any roll, upside down included, with the middle of the view anywhere below the fade
        sky.orient(rand() * 360, MIN_ALTITUDE + rand() * (LEVEL_FULL_BELOW - MIN_ALTITUDE), n === 0 ? 180 : rand() * 360 - 180);
        const middle = viewDirection(controls.orientation);
        let roll = Math.abs(controls.roll);
        let seconds = 0;
        while (Math.abs(controls.roll) >= 0.1) {
            sky.frame();
            seconds += 1 / 60;
            // steadily, never back the other way, and the middle of the view stays where it is
            assert.ok(Math.abs(controls.roll) < roll, `roll ${controls.roll} after ${roll}`);
            assert.ok(apart(middle, viewDirection(controls.orientation)) < 1e-6);
            roll = Math.abs(controls.roll);
            assert.ok(seconds < 2);
        }
        longest = Math.max(longest, seconds);
        // and then all the way, and stays there
        sky.frame(90);
        assert.ok(Math.abs(controls.roll) < 1e-9);
        const level = controls.orientation.clone();
        sky.frame(10);
        assert.ok(controls.orientation.equals(level));
    }
    assert.ok(longest > 1 && longest < 2, `${longest} s`);
});

test('near the zenith a rolled view is left as it is, and the levelling fades in smoothly below', () => {
    const sky = view();
    const { controls } = sky;
    for (const altitude of [LEVEL_NONE_ABOVE + 0.001, 80, 85, 89.9]) {
        sky.orient(10, altitude, 100);
        const before = controls.orientation.clone();
        sky.frame(600);
        assert.ok(controls.orientation.equals(before));
    }
    // how fast (degrees a second) a view rolled by 30 degrees starts to level, by its altitude
    const rate = (altitude) => {
        sky.orient(10, altitude, 30);
        sky.frame(1, 1 / 240);
        return (30 - controls.roll) * 240;
    };
    const full = rate(0);
    assert.ok(full > 100);
    assert.ok(Math.abs(rate(LEVEL_FULL_BELOW) - full) < 1e-6);
    assert.ok(Math.abs(rate(LEVEL_NONE_ABOVE)) < 1e-6);
    let previous = full;
    for (let altitude = LEVEL_FULL_BELOW - 1; altitude <= LEVEL_NONE_ABOVE + 1; altitude += 0.05) {
        const now = rate(altitude);
        // slower the higher, and no step anywhere, the two ends of the fade included
        assert.ok(now <= previous + 1e-6);
        assert.ok(previous - now < 0.005 * full, `a step of ${previous - now} at ${altitude}`);
        previous = now;
    }
});

test('for someone who has asked for less motion, the view is level at once when it is let go', () => {
    lessMotion = true;
    try {
        const sky = view();
        const { controls } = sky;
        controls.setView(20, 60, 100);
        drag(sky, line(720, 30, 720, 820, 10), { release: false });
        // upside down in the hand, as for anyone
        assert.ok(Math.abs(Math.abs(controls.roll) - 180) < 1e-6);
        const middle = viewDirection(controls.orientation);
        sky.up(720, 820);
        controls.velocity.set(0, 0, 0);
        sky.frame();
        assert.ok(Math.abs(controls.roll) < 1e-9);
        assert.ok(apart(middle, viewDirection(controls.orientation)) < 1e-6);
    } finally {
        lessMotion = false;
    }
});

test('the middle of the view goes no lower than a little below the horizon', () => {
    const lowest = (sky, act) => {
        let low = 90;
        act(() => { low = Math.min(low, sky.controls.altitude); });
        return low;
    };
    const floor = MIN_ALTITUDE - 1e-9;

    // dragged: the sky is pulled up and across, far past where the view stops
    let sky = view();
    sky.controls.setView(100, 2);
    sky.down(700, 600);
    let low = lowest(sky, (note) => {
        for (let y = 600; y >= 100; y -= 10) {
            sky.move(700 + (600 - y) * 0.3, y);
            sky.frame();
            note();
        }
    });
    assert.ok(low >= floor && Math.abs(sky.controls.altitude - MIN_ALTITUDE) < 1e-9, `${low}`);
    // it went on turning in azimuth, level, while it was stopped there
    assert.ok(Math.abs(between(100, sky.controls.azimuth)) > 5 && Math.abs(sky.controls.roll) < 1e-9);
    // and the drag carries on from there: pulled back down, the view comes up at once
    const held = sky.controls.grab.local.clone();
    sky.move(850, 110);
    assert.ok(sky.controls.altitude > MIN_ALTITUDE + 0.5 && sky.off(held, 850, 110) < 1e-9);
    sky.up(850, 110);

    // coasting: a flick up and across
    sky = view();
    sky.controls.setView(100, 2);
    sky.down(700, 600);
    for (let y = 560; y >= 400; y -= 40) {
        clock.ms += 16;
        sky.move(700 + (600 - y) * 0.5, y);
    }
    sky.up(780, 400);
    assert.ok(sky.controls.velocity.length() > 0);
    const azimuth = sky.controls.azimuth;
    low = lowest(sky, (note) => {
        for (let i = 0; i < 90; i++) {
            sky.frame();
            note();
        }
    });
    assert.ok(low >= floor, `${low}`);
    // it reached the floor, and went on round in azimuth there
    assert.ok(low < MIN_ALTITUDE + 1e-6 && Math.abs(between(azimuth, sky.controls.azimuth)) > 3);
    assert.equal(sky.controls.velocity.length(), 0);

    // the keys
    sky.keyDown('ArrowDown');
    low = lowest(sky, (note) => {
        for (let i = 0; i < 200; i++) {
            sky.frame();
            note();
        }
    });
    sky.keyUp('ArrowDown');
    assert.ok(low >= floor && Math.abs(sky.controls.altitude - MIN_ALTITUDE) < 1e-9);

    // the wheel: zooming out about a point at the top of the view would tip the view down
    sky.controls.setView(100, MIN_ALTITUDE, 40);
    sky.wheel(720, 20, 400);
    low = lowest(sky, (note) => {
        for (let i = 0; i < 60; i++) {
            sky.frame();
            note();
        }
    });
    assert.ok(sky.controls.fov > 60);
    assert.ok(low >= floor && Math.abs(sky.controls.roll) < 1e-9, `${low}`);

    // and setView
    sky.controls.setView(100, -40);
    assert.ok(Math.abs(sky.controls.altitude - MIN_ALTITUDE) < 1e-9);
});

test('the arrow keys turn the view about the zenith and tip it up as far as the zenith', () => {
    const sky = view();
    const { controls } = sky;
    // (a 70-degree view, which the steps below are worked out for)
    controls.setView(100, 30, 70);
    sky.keyDown('ArrowRight');
    sky.frame(60);
    sky.keyUp('ArrowRight');
    // half the view's height a second across the sky: more azimuth the higher up it is
    assert.ok(Math.abs(between(100, controls.azimuth) - 35 / Math.cos(30 * DEG)) < 1e-6, `${controls.azimuth}`);
    assert.ok(Math.abs(controls.altitude - 30) < 1e-9 && Math.abs(controls.roll) < 1e-9);
    sky.keyDown('ArrowLeft');
    sky.frame(60);
    sky.keyUp('ArrowLeft');
    assert.ok(Math.abs(between(100, controls.azimuth)) < 1e-6);

    sky.keyDown('ArrowUp');
    sky.frame(30);
    assert.ok(Math.abs(controls.altitude - 47.5) < 1e-6 && Math.abs(between(100, controls.azimuth)) < 1e-6);
    // held down, up stops at the zenith, still facing the same way
    sky.frame(600);
    sky.keyUp('ArrowUp');
    assert.ok(Math.abs(controls.altitude - 90) < 1e-6 && Math.abs(between(100, controls.azimuth)) < 1e-6);
    assert.equal(controls.roll, 0);
    // left and right there turn the view about the zenith, which stays in the middle
    sky.keyDown('ArrowRight');
    sky.frame(30);
    sky.keyUp('ArrowRight');
    assert.ok(Math.abs(controls.altitude - 90) < 1e-6 && Math.abs(between(100, controls.azimuth) - 70) < 1e-6);
    // and down comes back the way the view now faces
    sky.keyDown('ArrowDown');
    sky.frame(60);
    sky.keyUp('ArrowDown');
    assert.ok(Math.abs(controls.altitude - 55) < 1e-6 && Math.abs(between(170, controls.azimuth)) < 1e-6);
    assert.ok(Math.abs(controls.roll) < 1e-9);

    // in a view left rolled near the zenith, up is still toward the zenith
    sky.orient(20, 82, 70);
    sky.keyDown('ArrowUp');
    sky.frame(6);
    sky.keyUp('ArrowUp');
    assert.ok(Math.abs(controls.altitude - 85.5) < 1e-6 && Math.abs(between(20, controls.azimuth)) < 1e-6);
    assert.ok(Math.abs(controls.roll - 70) < 1e-6);

    // + and - zoom
    controls.setView(100, 30, 70);
    sky.keyDown('+');
    sky.frame(60);
    sky.keyUp('+');
    sky.frame(60);
    assert.ok(Math.abs(controls.fov - 70 / Math.E) < 0.01, `${controls.fov}`);
});

test('a flick across the sky coasts on round the zenith, level; one over the zenith carries on over', () => {
    let sky = view();
    let { controls } = sky;
    controls.setView(200, 35);
    sky.down(900, 400);
    for (let x = 870; x >= 720; x -= 30) {
        clock.ms += 16;
        sky.move(x, 400);
    }
    sky.up(720, 400);
    // (dragged across above the middle of the screen, the view was also tipping down a little)
    const altitude = controls.altitude;
    let azimuth = controls.azimuth;
    let speed = Infinity;
    for (let i = 0; i < 60; i++) {
        sky.frame();
        const gone = between(azimuth, controls.azimuth);
        // on round the same way, slowing, and level
        assert.ok(gone >= 0 && gone <= speed);
        assert.ok(Math.abs(controls.roll) < 1e-9);
        azimuth = controls.azimuth;
        speed = gone;
    }
    assert.equal(speed, 0);
    assert.ok(between(200, controls.azimuth) > 20 + 8);
    assert.ok(altitude - controls.altitude > 0 && altitude - controls.altitude < 3);

    // held still before letting go: no coasting
    sky.down(900, 400);
    sky.move(800, 400);
    clock.ms += 200;
    sky.up(800, 400);
    assert.equal(controls.velocity.length(), 0);

    // near the zenith, a flick that pulls the sky down
    sky = view();
    controls = sky.controls;
    controls.setView(0, 84);
    sky.down(720, 300);
    for (let y = 340; y <= 500; y += 40) {
        clock.ms += 16;
        sky.move(720, y);
    }
    sky.up(720, 500);
    let previous = controls.orientation.clone();
    let widest = 0;
    for (let i = 0; i < 60; i++) {
        sky.frame();
        widest = Math.max(widest, turned(previous, controls.orientation));
        previous = controls.orientation.clone();
    }
    // steadily (no faster than three view heights a second, and the levelling's own pace
    // besides, once it has come down to where that pulls) over the top: facing south now
    assert.ok(widest < (3 * 70 + LEVEL_MAX_RATE) / 60 + 1e-9, `${widest} degrees in a frame`);
    assert.ok(Math.abs(between(180, controls.azimuth)) < 1e-6 && controls.altitude < 70);
    // and the right way up again within a couple of seconds
    sky.frame(60);
    assert.ok(Math.abs(controls.roll) < 0.1 && Math.abs(between(180, controls.azimuth)) < 1e-6);
});

test('lookAt turns round in azimuth low in the sky, as it did, and arrives level', () => {
    const sky = view();
    const { controls, observer } = sky;
    for (const [fromAzimuth, fromAltitude, toAzimuth, toAltitude] of [[100, 30, 250, 10], [350, 5, 20, 55], [10, 40, 200, 40], [0, 0, 180, 0]]) {
        controls.setView(fromAzimuth, fromAltitude);
        controls.lookAt(observer.directionAt(toAzimuth, toAltitude));
        const turn = between(fromAzimuth, toAzimuth);
        let elapsed = 0;
        for (let i = 0; i < 60; i++) {
            sky.frame();
            elapsed += 1 / 60;
            const eased = easeInOutCubic(Math.min(1, elapsed / 0.9));
            // the azimuth the short way round and the altitude, eased together, with no roll
            assert.ok(Math.abs(between(fromAzimuth + turn * eased, controls.azimuth)) < 1e-7);
            assert.ok(Math.abs(controls.altitude - THREE.MathUtils.lerp(fromAltitude, toAltitude, eased)) < 1e-7);
            assert.ok(Math.abs(controls.roll) < 1e-7);
        }
        assert.equal(controls.animation, null);
        assert.ok(Math.abs(between(toAzimuth, controls.azimuth)) < 1e-9 && Math.abs(controls.altitude - toAltitude) < 1e-9);
    }
    // below the lowest the view goes: as near as it gets
    controls.lookAt(observer.directionAt(90, -30));
    sky.frame(60);
    assert.ok(Math.abs(controls.altitude - MIN_ALTITUDE) < 1e-9 && Math.abs(between(90, controls.azimuth)) < 1e-9);
});

test('lookAt goes straight to a target near the zenith, or from near it, without spinning round', () => {
    const sky = view();
    const { controls, observer } = sky;
    // how far the view turned altogether on its way, and how far the target was
    const flight = (toAzimuth, toAltitude) => {
        const from = viewDirection(controls.orientation);
        controls.lookAt(observer.directionAt(toAzimuth, toAltitude));
        let total = 0;
        let previous = controls.orientation.clone();
        for (let i = 0; i < 60; i++) {
            sky.frame();
            total += turned(previous, controls.orientation);
            previous = controls.orientation.clone();
        }
        const to = new THREE.Vector3(0, 0, -1).applyQuaternion(levelOrientation(toAzimuth, toAltitude));
        assert.ok(apart(viewDirection(controls.orientation), to) < 1e-6);
        return { total, direct: apart(from, to) };
    };

    // from low in the north-north-east to almost overhead, a little the other side of the top
    controls.setView(20, 30);
    let flown = flight(200, 89);
    assert.ok(flown.total < 1.02 * flown.direct, `${flown.total} for ${flown.direct}`);
    // (round in azimuth it would have been three times as far)
    assert.ok(flown.direct < 62);

    // to the zenith itself: straight up, and it stays as it arrives
    controls.setView(310, 40);
    flown = flight(0, 90);
    assert.ok(Math.abs(flown.total - 50) < 0.5, `${flown.total}`);
    const arrived = controls.orientation.clone();
    sky.frame(120);
    assert.ok(controls.orientation.equals(arrived));

    // between two points near the zenith on opposite sides of it
    sky.orient(10, 86, 40);
    flown = flight(190, 85);
    assert.ok(Math.abs(flown.direct - 9) < 1e-6 && flown.total < 1.02 * flown.direct, `${flown.total}`);
    assert.ok(Math.abs(Math.abs(controls.roll) - 140) < 1, `${controls.roll}`);

    // from the zenith, rolled, down to something low: straight there, and level on arrival
    sky.orient(10, 88, 120);
    flown = flight(250, 20);
    assert.ok(flown.direct < 73);
    assert.ok(Math.abs(controls.roll) < 1e-9, `roll ${controls.roll}`);
    assert.ok(Math.abs(between(250, controls.azimuth)) < 1e-6 && Math.abs(controls.altitude - 20) < 1e-6);

    // to a satellite high up, where the levelling is fading or has faded: level all the way
    // there, round in azimuth as lower down
    for (const altitude of [65, 70, 74, 78]) {
        controls.setView(40, 25);
        controls.lookAt(observer.directionAt(170, altitude));
        let elapsed = 0;
        for (let i = 0; i < 60; i++) {
            sky.frame();
            elapsed += 1 / 60;
            const eased = easeInOutCubic(Math.min(1, elapsed / 0.9));
            assert.ok(Math.abs(controls.roll) < 1e-6, `roll ${controls.roll} on the way to ${altitude}`);
            assert.ok(Math.abs(between(40 + 130 * eased, controls.azimuth)) < 1e-6);
            assert.ok(Math.abs(controls.altitude - THREE.MathUtils.lerp(25, altitude, eased)) < 1e-6);
        }
    }
    // a little higher it is all but level on arrival, and by the zenith it comes as it comes
    controls.setView(40, 25);
    flown = flight(170, 81);
    assert.ok(Math.abs(controls.roll) < 5, `roll ${controls.roll} at 81`);
    controls.setView(40, 25);
    flown = flight(170, 86);
    assert.ok(flown.total < 1.02 * flown.direct, `${flown.total} for ${flown.direct}`);
});

test('lookAt for someone who has asked for less motion is there at once', () => {
    lessMotion = true;
    try {
        const sky = view();
        const { controls, observer } = sky;
        controls.setView(100, 30);
        controls.lookAt(observer.directionAt(250, 45));
        assert.ok(Math.abs(between(250, controls.azimuth)) < 1e-9 && Math.abs(controls.altitude - 45) < 1e-9);
        assert.ok(Math.abs(controls.roll) < 1e-9);
        assert.equal(controls.animation, null);
    } finally {
        lessMotion = false;
    }
});

test('a press that hardly moves is a tap, and one that moves is a drag', () => {
    const sky = view({ width: 390, height: 794 });
    const { controls, events } = sky;
    const before = controls.orientation.clone();
    // a finger wobbles 6 pixels: a tap, and the view doesn't move
    sky.down(200, 400, 1, 'touch');
    sky.move(204, 404.4, 1, 'touch');
    sky.up(204, 404.4, 1, 'touch');
    assert.deepEqual(events.map((event) => event.type), ['tap']);
    assert.equal(events[0].clientX, 204);
    assert.equal(events[0].pointerType, 'touch');
    assert.ok(controls.orientation.equals(before));

    // 14 pixels: a drag, from where the press began
    events.length = 0;
    const held = sky.under(200, 400);
    sky.down(200, 400, 1, 'touch');
    sky.move(210, 410, 1, 'touch');
    assert.equal(controls.isDragging, true);
    assert.ok(sky.off(held, 210, 410) < 1e-9);
    sky.up(210, 410, 1, 'touch');
    assert.deepEqual(events.map((event) => event.type), ['start', 'end']);

    // a mouse is steadier: 6 pixels is a drag
    events.length = 0;
    sky.down(200, 400);
    sky.move(204, 404.4);
    sky.up(204, 404.4);
    assert.deepEqual(events.map((event) => event.type), ['start', 'end']);

    // a press held too long is no tap
    events.length = 0;
    sky.down(200, 400);
    clock.ms += 600;
    sky.up(200, 400);
    assert.deepEqual(events, []);
});

test('a pinch zooms about the point between the fingers, and one finger can carry on dragging', () => {
    const sky = view({ width: 390, height: 794 });
    const { controls, events } = sky;
    controls.setView(150, 35);
    sky.down(150, 400, 1, 'touch');
    sky.down(250, 400, 2, 'touch');
    const between2 = sky.under(200, 400);
    const tanHalf = Math.tan(controls.fov * DEG / 2);
    // spread to twice as far apart, moving off to one side
    for (let i = 1; i <= 10; i++) {
        sky.move(150 - 5 * i + 3 * i, 400 + 2 * i, 1, 'touch');
        sky.move(250 + 5 * i + 3 * i, 400 + 2 * i, 2, 'touch');
        sky.frame();
    }
    assert.ok(Math.abs(Math.tan(controls.fov * DEG / 2) - tanHalf / 2) < 1e-9);
    assert.ok(sky.off(between2, 230, 420) < 1e-9);
    assert.ok(Math.abs(controls.roll) < 1e-9);

    // lift one finger: the other holds the sky where it is, and drags it
    sky.up(130, 420, 1, 'touch');
    assert.equal(controls.isDragging, true);
    const under = sky.under(330, 420);
    sky.move(300, 470, 2, 'touch');
    sky.frame();
    assert.ok(sky.off(under, 300, 470) < 1e-9);
    sky.up(300, 470, 2, 'touch');
    assert.deepEqual(events.map((event) => event.type), ['start', 'end']);
});

test('the wheel zooms about the point under the cursor, near the horizon and near the zenith', () => {
    const sky = view();
    const { controls } = sky;
    // the worst there was while the wheel's zoom went on: how far the point that was under the
    // cursor came to be from it (CSS pixels), and the roll (degrees)
    const zoom = (altitude, deltaY, x = 300, y = 200) => {
        controls.setView(60, altitude, 70);
        const under = sky.under(x, y);
        sky.wheel(x, y, deltaY);
        const worst = { off: 0, roll: 0 };
        let previous = controls.orientation.clone();
        let frames = 0;
        while (controls.zoomAnchor !== null) {
            const span = sky.span(x, y, 720, 425);
            sky.frame();
            // the view turns no further than the point moved on the screen, but for staying level
            const step = turned(previous, controls.orientation);
            const moved = Math.abs(sky.span(x, y, 720, 425) - span);
            assert.ok(step <= (1 + LEVEL_GRIP) * moved + LEVEL_MAX_RATE / 60, `${step} for ${moved} at ${altitude}`);
            previous = controls.orientation.clone();
            worst.off = Math.max(worst.off, sky.off(under, x, y));
            worst.roll = Math.max(worst.roll, Math.abs(controls.roll));
            assert.ok(++frames < 60);
        }
        assert.ok(Math.abs(controls.fov - 70 * Math.exp(deltaY * 0.0015)) < 1e-6);
        return worst;
    };

    // zooming in, the point stays under the cursor wherever it is in the sky
    for (const altitude of [15, 50, 70, 88]) {
        const worst = zoom(altitude, -300);
        assert.ok(worst.off < 1e-9, `${worst.off} px off at ${altitude}`);
        if (altitude <= 50) assert.ok(worst.roll < 1e-9);
    }
    // and zooming out, where a level view can go on showing it there
    let worst = zoom(15, 300);
    assert.ok(worst.off < 1e-9 && worst.roll < 1e-9, JSON.stringify(worst));
    worst = zoom(40, 300, 720, 600);
    assert.ok(worst.off < 1e-9 && worst.roll < 1e-9, JSON.stringify(worst));
    // Zooming out about a point high in the sky and well to one side, no level view can: low
    // down the horizon stays level and the point slips, as it always did,
    worst = zoom(50, 300);
    assert.ok(worst.roll < 1e-9 && worst.off > 50, JSON.stringify(worst));
    // and near the zenith the point stays put and the view turns freely
    worst = zoom(89, 150);
    assert.ok(worst.off < 1e-9 && controls.altitude > 69, JSON.stringify(worst));
});

test('the field of view follows the shape of the screen until the user has zoomed', () => {
    const sky = view({ width: 390, height: 794 });
    const { controls, camera } = sky;
    assert.equal(controls.fov, 80);
    camera.aspect = 844 / 340;
    sky.frame();
    assert.equal(controls.fov, 60);
    camera.aspect = 390 / 794;
    sky.frame();
    assert.equal(controls.fov, 80);
    // zoomed by hand, it is left alone
    sky.wheel(200, 400, -100);
    sky.frame(120);
    const zoomed = controls.fov;
    assert.ok(zoomed < 80);
    camera.aspect = 844 / 340;
    sky.frame();
    assert.equal(controls.fov, zoomed);
});

// Stands in for deviceLook.js: a phone held in a given orientation (the camera's, in the
// local frame), from north or not
function phone(orientation, north = true) {
    return {
        held: orientation.clone(),
        north,
        orientation(target) {
            return this.held === null ? null : target.copy(this.held);
        }
    };
}

test('following the phone, the view goes over to it smoothly and then turns, rolls and tips with it', () => {
    const sky = view({ width: 390, height: 794 });
    const { controls } = sky;
    const ended = [];
    controls.addEventListener('deviceend', (event) => ended.push(event));
    const source = phone(rollBy(levelOrientation(120, 30), 20 * DEG));
    source.held = null;
    controls.followDevice(source);
    assert.ok(controls.followingDevice);
    // nothing to follow until the first reading: the view stays where it is
    const before = controls.orientation.clone();
    sky.frame(10);
    assert.ok(turned(before, controls.orientation) < 1e-9);

    source.held = rollBy(levelOrientation(120, 30), 20 * DEG);
    sky.frame();
    // part of the way over after a frame, and smoothly: no step bigger than a few degrees
    let previous = controls.orientation.clone();
    let biggest = turned(before, previous);
    for (let i = 0; i < 70; i++) {
        sky.frame();
        biggest = Math.max(biggest, turned(previous, controls.orientation));
        previous = controls.orientation.clone();
    }
    assert.ok(biggest < 6, `${biggest} degrees in a frame`);
    assert.ok(turned(controls.orientation, source.held) < 1e-4);
    // the roll is the phone's: nothing levels it
    sky.frame(120);
    assert.ok(Math.abs(controls.roll - 20) < 1e-6, `${controls.roll}`);

    // held low, below where a drag could take the view, the view goes there too
    source.held = levelOrientation(200, -60);
    sky.frame(60);
    assert.ok(Math.abs(controls.altitude + 60) < 1e-3 && Math.abs(controls.azimuth - 200) < 1e-3);

    // the keys don't turn it
    sky.keyDown('ArrowLeft');
    sky.frame(30);
    sky.keyUp('ArrowLeft');
    assert.ok(turned(controls.orientation, source.held) < 1e-4);
    assert.equal(ended.length, 0);
});

test('a phone without north faces the way the view did, and a drag lines it up about the zenith', () => {
    const sky = view({ width: 390, height: 794 });
    const { controls, width, height } = sky;
    controls.setView(180, 30);
    const source = phone(levelOrientation(40, 50), false);
    controls.followDevice(source);
    sky.frame(120);
    assert.ok(Math.abs(controls.azimuth - 180) < 1e-3 && Math.abs(controls.altitude - 50) < 1e-3,
        `${controls.azimuth} ${controls.altitude}`);

    // a drag across turns the sky about the zenith: the point held keeps its compass direction
    // under the finger, the height stays the phone's, and nothing coasts on afterward
    const start = sky.under(width / 2, height / 2);
    drag(sky, line(width / 2, height / 2, width / 2 + 120, height / 2 + 40));
    const under = sky.under(width / 2 + 120, height / 2 + 40);
    assert.ok(Math.abs(between(Math.atan2(start.x, -start.z) / DEG, Math.atan2(under.x, -under.z) / DEG)) < 1e-6);
    assert.ok(Math.abs(controls.altitude - 50) < 1e-3);
    const turnedTo = controls.azimuth;
    assert.ok(Math.abs(between(180, turnedTo)) > 10);
    sky.frame(120);
    assert.ok(Math.abs(controls.azimuth - turnedTo) < 1e-6 && Math.abs(controls.altitude - 50) < 1e-3);
    // and it stays lined up as the phone turns
    source.held = levelOrientation(70, 20);
    sky.frame(120);
    assert.ok(Math.abs(between(turnedTo + 30, controls.azimuth)) < 1e-3);

    // A pinch zooms without turning the view
    const fov = controls.fov;
    const held = controls.orientation.clone();
    sky.down(150, 400, 1, 'touch');
    sky.down(250, 400, 2, 'touch');
    sky.move(100, 400, 1, 'touch');
    sky.move(300, 400, 2, 'touch');
    sky.up(100, 400, 1, 'touch');
    sky.up(300, 400, 2, 'touch');
    assert.ok(controls.fov < fov / 1.5);
    assert.ok(turned(held, controls.orientation) < 1e-9);
});

test('a phone that finds north goes over to it smoothly', () => {
    const sky = view({ width: 390, height: 794 });
    const { controls } = sky;
    controls.setView(180, 30);
    const source = phone(levelOrientation(40, 30), false);
    controls.followDevice(source);
    sky.frame(120);
    assert.ok(Math.abs(controls.azimuth - 180) < 1e-3);
    source.north = true;
    let previous = controls.orientation.clone();
    let biggest = 0;
    for (let i = 0; i < 120; i++) {
        sky.frame();
        biggest = Math.max(biggest, turned(previous, controls.orientation));
        previous = controls.orientation.clone();
    }
    // (turning 140 degrees in LOOK_SECONDS, eased, is up to three times 140 / 54 a frame)
    assert.ok(biggest < 8, `${biggest} degrees in a frame`);
    assert.ok(Math.abs(controls.azimuth - 40) < 1e-3);
});

test('turning the view to something stops following the phone, and the view is levelled', () => {
    const sky = view({ width: 390, height: 794 });
    const { controls, observer } = sky;
    const ended = [];
    controls.addEventListener('deviceend', (event) => ended.push(event));
    controls.followDevice(phone(rollBy(levelOrientation(120, 20), 25 * DEG)));
    sky.frame(120);
    assert.ok(Math.abs(controls.roll - 25) < 1e-3);
    controls.lookAt(observer.directionAt(300, 40, new THREE.Vector3()));
    assert.equal(ended.length, 1);
    assert.ok(!controls.followingDevice);
    sky.frame(120);
    assert.ok(Math.abs(controls.azimuth - 300) < 1e-3 && Math.abs(controls.altitude - 40) < 1e-3);
    assert.ok(Math.abs(controls.roll) < 1e-6);
    // stopping again says nothing more
    controls.stopFollowingDevice();
    assert.equal(ended.length, 1);
});
