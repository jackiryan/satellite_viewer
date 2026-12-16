import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { phoneOrientation, cameraOrientation, DeviceLook } from '../src/deviceLook.js';
import { viewAngles } from '../src/skyViewRotation.js';

// The browser's window, as DeviceLook asks it: how the screen is turned, the sensors' events,
// and Safari's request for leave to read them
const screen = { orientation: { angle: 0 } };
const events = new EventTarget();
globalThis.window = {
    screen,
    isSecureContext: true,
    DeviceOrientationEvent: class {},
    addEventListener: (type, listener) => events.addEventListener(type, listener),
    removeEventListener: (type, listener) => events.removeEventListener(type, listener)
};
// a 'deviceorientation' event, or another type, with these angles and the rest
function send(fields, type = 'deviceorientation') {
    events.dispatchEvent(Object.assign(new Event(type), fields));
}

const between = (from, to) => ((to - from) % 360 + 540) % 360 - 180;

// Where the camera of a phone held at these angles looks, and how it is rolled (degrees)
function looking(alpha, beta, gamma, screenAngle = 0) {
    return viewAngles(cameraOrientation(phoneOrientation(alpha, beta, gamma), screenAngle));
}

function near(angles, azimuth, altitude, roll = 0, tolerance = 1e-6) {
    assert.ok(Math.abs(between(angles.azimuth, azimuth)) < tolerance
        && Math.abs(angles.altitude - altitude) < tolerance
        && Math.abs(between(angles.roll, roll)) < tolerance, JSON.stringify(angles));
}

test('the camera looks out of the back of the phone, the right way up', () => {
    // held upright, its top pointing at the zero of alpha: looking that way, at the horizon
    near(looking(0, 90, 0), 0, 0);
    // tipped back, looking up; flat on its back, looking straight down
    near(looking(0, 135, 0), 0, 45);
    assert.ok(Math.abs(looking(0, 0, 0).altitude + 90) < 1e-6);
    // alpha turns it counterclockwise, seen from above: 90 is west
    near(looking(90, 90, 0), 270, 0);
    near(looking(270, 120, 0), 90, 30);
    // turned about its line of sight, the horizon on the screen tips the other way
    const tipped = viewAngles(cameraOrientation(phoneOrientation(0, 90, 0).multiply(
        new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 10 * Math.PI / 180)), 0));
    near(tipped, 0, 0, 10);
    // held on its left side, with the page turned to suit: level, looking ahead
    near(looking(90, 0, -90, 90), 0, 0);
    // and on its right side
    near(looking(270, 0, 90, -90), 0, 0);
});

test('readings from north are turned by the magnetic declination', () => {
    const look = new DeviceLook();
    look.listening = true;
    look.setDeclination(11.5);
    assert.equal(look.orientation(), null);
    look.onOrientation({ alpha: 0, beta: 100, gamma: 0, absolute: true });
    assert.ok(look.north && look.hasCompass);
    near(viewAngles(look.orientation()), 11.5, 10);
    // the other readings that Chrome sends besides are left alone
    look.onOrientation({ alpha: 123, beta: 100, gamma: 0, absolute: false });
    near(viewAngles(look.orientation()), 11.5, 10);
    // the screen turned: the camera's roll follows it
    screen.orientation.angle = 90;
    near(viewAngles(look.orientation()), 11.5, 10, -90);
    screen.orientation.angle = 0;
});

test('Safari\'s compass headings line up its readings, from poses where they can be relied on', () => {
    const look = new DeviceLook();
    look.listening = true;
    look.setDeclination(-5);
    // no compass yet: from wherever alpha's zero is
    look.onOrientation({ alpha: 40, beta: 20, gamma: 0, absolute: false });
    assert.ok(!look.north && !look.hasCompass);
    near(viewAngles(look.orientation()), 320, -70);

    // nearly flat, its top 20 degrees up, pointing at 100 by the compass
    look.onOrientation({ alpha: 40, beta: 20, gamma: 0, absolute: false,
        webkitCompassHeading: 100, webkitCompassAccuracy: 10, timeStamp: 1000 });
    assert.ok(look.north && look.hasCompass);
    near(viewAngles(look.orientation()), 95, -70);

    // tipped up toward the sky, half way between flat and upright: a heading there could be
    // of the top or the back, and isn't taken
    look.onOrientation({ alpha: 40, beta: 135, gamma: 0, absolute: false,
        webkitCompassHeading: 280, webkitCompassAccuracy: 10, timeStamp: 1100 });
    near(viewAngles(look.orientation()), 95, 45);

    // held up at the horizon, its back facing 104 by the compass: the offset moves toward it,
    // a little at a time
    for (let i = 0; i < 300; i++) {
        look.onOrientation({ alpha: 40, beta: 90, gamma: 0, absolute: false,
            webkitCompassHeading: 104, webkitCompassAccuracy: 10, timeStamp: 1200 + 16 * i });
        if (i === 0) {
            const first = viewAngles(look.orientation()).azimuth;
            assert.ok(first > 95.5 && first < 98, `${first}`);
        }
    }
    near(viewAngles(look.orientation()), 99, 0, 0, 1e-2);

    // one that couldn't be relied on (accuracy unknown) isn't taken
    look.onOrientation({ alpha: 40, beta: 90, gamma: 0, absolute: false,
        webkitCompassHeading: 200, webkitCompassAccuracy: -1, timeStamp: 6000 });
    near(viewAngles(look.orientation()), 99, 0, 0, 1e-2);

    // stopped, it forgets it all
    look.stop();
    assert.equal(look.orientation(), null);
    assert.ok(!look.north && !look.hasCompass);
});

test('start() asks for leave where it has to, and waits for the sensors to say anything', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
        // Safari, refused
        window.DeviceOrientationEvent.requestPermission = async () => 'denied';
        assert.equal(await new DeviceLook().start(), 'denied');
        window.DeviceOrientationEvent.requestPermission = async () => { throw new Error('no tap'); };
        assert.equal(await new DeviceLook().start(), 'denied');

        // allowed, but no sensors: nothing comes, or only an event with nothing in it
        window.DeviceOrientationEvent.requestPermission = async () => 'granted';
        let look = new DeviceLook();
        let started = look.start();
        await Promise.resolve();
        send({ alpha: null, beta: null, gamma: null });
        mock.timers.tick(2000);
        assert.equal(await started, 'unavailable');
        assert.ok(!look.listening);
        delete window.DeviceOrientationEvent.requestPermission;

        // Chrome: the readings from north come a moment after the others
        look = new DeviceLook();
        started = look.start();
        send({ alpha: 10, beta: 90, gamma: 0, absolute: false });
        await Promise.resolve();
        send({ alpha: 350, beta: 90, gamma: 0, absolute: true }, 'deviceorientationabsolute');
        assert.equal(await started, 'started');
        assert.ok(look.north);
        near(viewAngles(look.orientation()), 10, 0);
        look.stop();
        // and no more readings are taken once it has stopped
        send({ alpha: 10, beta: 90, gamma: 0, absolute: true }, 'deviceorientationabsolute');
        assert.equal(look.orientation(), null);

        // a phone without a compass starts after a moment, facing wherever
        look = new DeviceLook();
        started = look.start();
        send({ alpha: 10, beta: 90, gamma: 0, absolute: false });
        await Promise.resolve();
        mock.timers.tick(600);
        assert.equal(await started, 'started');
        assert.ok(!look.north && !look.hasCompass);
        look.stop();
    } finally {
        mock.timers.reset();
    }
});
