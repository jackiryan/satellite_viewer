/* deviceLook.js - look around the sky view by holding up the phone (skyview.js): the view turns
 * as the phone does, so that what is on the screen is the sky behind it. skyViewControls.js
 * follows the orientation given here (followDevice); this works out what it is from the
 * phone's sensors.
 *
 * The browser gives the phone's orientation as three angles (a 'deviceorientation' event):
 *   alpha   about the vertical, counterclockwise seen from above: 360 less the compass
 *           direction the phone's top points, or its back once it is tipped past upright
 *   beta    about the phone's own x axis (across the screen): 0 flat on its back, 90 upright
 *   gamma   about its own y axis (up the screen), -90 to 90
 * taken in that order (Z, then X', then Y''), in a frame of east, north and up. Turned into the
 * observer's local frame (x east, y up, z south) that is Ry(alpha) Rx(beta) Rz(-gamma), and then
 * the camera, which looks out of the back of the phone, is the phone's frame turned a quarter
 * of a turn about its x axis, and turned about its line of sight as far as the screen has been
 * turned the other way (a phone on its side shows the page on its side, the right way up).
 * (The same arithmetic as three.js's old DeviceOrientationControls.)
 *
 * Which way north is depends on the browser:
 *   - Chrome on Android gives the angles from north in 'deviceorientationabsolute' events (and
 *     from wherever the phone faced when the page started listening in 'deviceorientation'
 *     ones, which are left alone once the others have come)
 *   - Safari on iOS gives them from wherever the phone faced, and the compass heading besides
 *     (webkitCompassHeading): the direction its top points as it lies flat, or its back as it
 *     is held up. How far the one is round from the other is kept (headingOffset), updated
 *     from each heading that can be relied on (see takeHeading), and added to alpha.
 * Both compasses find magnetic north, which is turned to true north by the magnetic
 * declination where the observer stands (magneticDeclination.js, setDeclination). A phone
 * without a compass gives only where it faces from where it started: `north` is false, and the
 * view is lined up by hand (skyViewControls.js).
 *
 * Safari asks the user for leave to read the sensors, which it only does when the page asks
 * from within a tap: start() must be called from the button's click handler.
 */
import * as THREE from 'three';

const DEG = Math.PI / 180;

// How long (ms) to wait for the sensors' first reading before deciding there aren't any, and
// then for one from north, from a phone that may give both
const FIRST_READING_MS = 2000;
const NORTH_READING_MS = 600;

// Safari's compass heading wanders by a few degrees from reading to reading: the offset from it
// follows it with this time constant (seconds), after the first
const HEADING_SECONDS = 0.6;

// The headings that are relied on (takeHeading): with the phone's top no more than this far
// (degrees) above or below the horizon, the heading is the direction it points; with it more
// than this far, the direction its back points. In between, it could be either.
const TOP_FLAT_WITHIN = 35;
const BACK_UPRIGHT_PAST = 55;
// and a direction pointing more nearly up or down than this (sine of its altitude) has too
// little of a compass direction to be compared
const MOST_STEEPNESS = 0.85;

const X_AXIS = new THREE.Vector3(1, 0, 0);
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const Z_AXIS = new THREE.Vector3(0, 0, 1);
// the camera looks out of the back of the phone, which lies flat looking down: a quarter of a
// turn about its x axis stands it up
const QUARTER_TURN = new THREE.Quaternion().setFromAxisAngle(X_AXIS, -Math.PI / 2);

const _euler = new THREE.Euler();
const _screen = new THREE.Quaternion();
const _north = new THREE.Quaternion();
const _facing = new THREE.Vector3();

// Degrees in (-180, 180]
function wrapSigned(angle) {
    return angle - 360 * Math.ceil((angle - 180) / 360);
}

// The compass direction (degrees from north through east) of a direction in the local frame
function azimuthOf(direction) {
    return Math.atan2(direction.x, -direction.z) / DEG;
}

/* The phone's orientation in the observer's local frame (x east, y up, z south), from the
 * angles of a 'deviceorientation' event (degrees): the rotation from the phone's own axes
 * (x right, y up the screen, z out of the screen) to that frame, whatever way the screen is
 * turned, with alpha taken from wherever its zero is.
 */
export function phoneOrientation(alpha, beta, gamma, target = new THREE.Quaternion()) {
    _euler.set(beta * DEG, alpha * DEG, -gamma * DEG, 'YXZ');
    return target.setFromEuler(_euler).multiply(QUARTER_TURN);
}

/* The camera's orientation (camera.quaternion in the local frame: x right, y up, looking down
 * -z) for a phone held in that orientation, with its screen turned by `screenAngle` degrees
 * from its natural way up (screen.orientation.angle: 90 with the phone turned on its left side)
 */
export function cameraOrientation(phone, screenAngle, target = new THREE.Quaternion()) {
    _screen.setFromAxisAngle(Z_AXIS, -screenAngle * DEG);
    return target.copy(phone).multiply(_screen);
}

// How far the screen is turned from its natural way up (degrees), as the browser has it
function screenAngle() {
    const angle = window.screen?.orientation?.angle ?? window.orientation ?? 0;
    return Number.isFinite(angle) ? angle : 0;
}

export class DeviceLook {
    // Whether the browser has the events at all (whether the phone has the sensors only shows
    // once start() has listened for them)
    static supported() {
        return typeof window !== 'undefined' && window.isSecureContext === true
            && typeof window.DeviceOrientationEvent !== 'undefined';
    }

    constructor() {
        // the phone's orientation as of the last reading (phoneOrientation), with alpha from
        // wherever the browser has it, or null before the first
        this.phone = null;
        this.absolute = false;          // the readings' alpha is from (magnetic) north
        this.compass = false;           // a compass heading has come (Safari)
        this.headingOffset = NaN;       // degrees from the readings' alpha zero to magnetic north
        this.headingTime = 0;           // the event time (ms) of the last heading taken
        this.declination = 0;           // degrees of true north to magnetic north, east positive
        this.listening = false;
        this.onReading = null;          // start() waits on this
        this.onOrientation = this.onOrientation.bind(this);
    }

    // Whether the orientation is from true north. Without, it is from wherever the phone faced
    // when the page started listening (or, while Safari's compass hasn't given a heading that
    // can be relied on, from there until it does).
    get north() {
        return this.absolute || !Number.isNaN(this.headingOffset);
    }

    // Whether the phone has a compass, even if it hasn't found north yet
    get hasCompass() {
        return this.absolute || this.compass;
    }

    // The magnetic declination where the observer stands (degrees, east positive)
    setDeclination(declination) {
        this.declination = declination;
    }

    /* Start listening. Gives 'started', 'denied' (the user, or the browser, didn't give leave)
     * or 'unavailable' (no readings came: a phone without the sensors, or a computer). Call it
     * from a tap's handler: Safari's request for leave has to be the first thing it does.
     */
    async start() {
        const Event = window.DeviceOrientationEvent;
        if (typeof Event?.requestPermission === 'function') {
            let state = 'denied';
            try {
                state = await Event.requestPermission();
            } catch {
                // not from a tap, or refused outright
            }
            if (state !== 'granted') return 'denied';
        }
        if (!this.listening) {
            this.listening = true;
            window.addEventListener('deviceorientationabsolute', this.onOrientation);
            window.addEventListener('deviceorientation', this.onOrientation);
        }
        if (this.phone === null && !(await this.nextReading(FIRST_READING_MS))) {
            this.stop();
            return 'unavailable';
        }
        // a phone that gives readings from north may give the others first
        if (!this.absolute) await this.nextReading(NORTH_READING_MS, () => this.north);
        return 'started';
    }

    stop() {
        if (this.listening) {
            window.removeEventListener('deviceorientationabsolute', this.onOrientation);
            window.removeEventListener('deviceorientation', this.onOrientation);
        }
        this.listening = false;
        this.phone = null;
        this.absolute = false;
        this.compass = false;
        this.headingOffset = NaN;
        this.onReading?.();
    }

    // Resolves true at the next reading after which `done` is true, or false after `ms`
    nextReading(ms, done = () => true) {
        return new Promise((resolve) => {
            const timer = setTimeout(() => finish(false), ms);
            const finish = (result) => {
                clearTimeout(timer);
                this.onReading = null;
                resolve(result);
            };
            this.onReading = () => {
                if (!this.listening) finish(false);
                else if (done()) finish(true);
            };
        });
    }

    onOrientation(event) {
        const { alpha, beta, gamma } = event;
        // (a computer without the sensors may send one event with nothing in it)
        if (alpha === null || beta === null || gamma === null) return;
        const absolute = event.absolute === true;
        if (this.absolute && !absolute) return;
        if (absolute && !this.absolute) {
            this.absolute = true;
            this.headingOffset = NaN;
        }
        this.phone = phoneOrientation(alpha, beta, gamma, this.phone ?? new THREE.Quaternion());
        const heading = event.webkitCompassHeading;
        if (!absolute && typeof heading === 'number' && heading >= 0 && event.webkitCompassAccuracy >= 0) {
            this.compass = true;
            this.takeHeading(heading, event.timeStamp);
        }
        this.onReading?.();
    }

    /* Safari's compass heading: magnetic north to the direction the phone faces, measured the
     * way its compass does: where its top points while it lies flatter than upright, and where
     * its back points while it is held up. Only headings from a phone held clearly one way or
     * the other are taken, where the two can't be confused, and only where the direction it
     * faces has a compass direction to compare (not while it points nearly straight up or
     * down): the offset is kept from the last one meanwhile, which the phone's gyroscope keeps
     * good for minutes.
     */
    takeHeading(heading, time) {
        const top = _facing.copy(Y_AXIS).applyQuaternion(this.phone);
        const rise = Math.asin(THREE.MathUtils.clamp(top.y, -1, 1)) / DEG;
        if (Math.abs(rise) > BACK_UPRIGHT_PAST) {
            _facing.set(0, 0, -1).applyQuaternion(this.phone);
        } else if (Math.abs(rise) > TOP_FLAT_WITHIN) {
            return;
        }
        if (Math.abs(_facing.y) > MOST_STEEPNESS) return;

        const offset = wrapSigned(heading - azimuthOf(_facing));
        if (Number.isNaN(this.headingOffset)) {
            this.headingOffset = offset;
        } else {
            const dt = THREE.MathUtils.clamp((time - this.headingTime) / 1000, 0, 0.5);
            const share = 1 - Math.exp(-dt / HEADING_SECONDS);
            this.headingOffset = wrapSigned(this.headingOffset + share * wrapSigned(offset - this.headingOffset));
        }
        this.headingTime = time;
    }

    /* The camera's orientation in the observer's local frame for the way the phone is held
     * now, from true north where that is known (see `north`), or null before the first
     * reading.
     */
    orientation(target = new THREE.Quaternion()) {
        if (this.phone === null) return null;
        // a direction whose compass direction from the readings' zero is h is h + offset from
        // magnetic north, and that plus the declination from true north: the turn about the
        // zenith that takes the one to the other is clockwise, seen from above
        let turn = 0;
        if (this.absolute) turn = this.declination;
        else if (!Number.isNaN(this.headingOffset)) turn = this.headingOffset + this.declination;
        _north.setFromAxisAngle(Y_AXIS, -turn * DEG);
        return cameraOrientation(this.phone, screenAngle(), target).premultiply(_north);
    }

    dispose() {
        this.stop();
    }
}
