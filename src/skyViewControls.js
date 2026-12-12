/* skyViewControls.js - look around the sky from the ground (skyview.js)
 *
 * The camera stands at the observer (observer.js) and turns the way a person does: around the
 * zenith to face a compass direction (azimuth) and up or down from the horizon (altitude),
 * never tilting the horizon. That is why the view is kept as azimuth and altitude rather than
 * as a free rotation, as the star map's controls (skyControls.js) do: the horizon stays level
 * however the sky is dragged, and the page can say where the view is pointing.
 *
 * The observer turns with the Earth, so the camera's orientation in the scene is rebuilt from
 * observer.frame every frame:
 *     camera.quaternion = observer.frame * Ry(-azimuth) * Rx(altitude)
 * observer.frame looks north with the zenith up; Rx tips the view up by the altitude, and Ry
 * then turns it east (clockwise seen from above) by the azimuth.
 *
 * Near the zenith, azimuth and altitude meet the usual trouble of a mount like this (gimbal
 * lock): straight up, every azimuth is the same direction, so holding a point there under the
 * pointer would spin the view round at any speed, or flip it round by half a turn as the point
 * crosses the top. So a drag holds the point under the pointer only where that works smoothly.
 * Near the top, or where the point can't be held without tipping past the zenith, the view turns
 * by the pointer's movement instead: up and down tip it, and across turns it about the zenith at
 * a rate that stays within bounds, the way the satellites page's orbit controls turn about the
 * pole. The drag then picks the sky up again under the pointer, so it never jumps.
 *
 * Input:
 *   drag (mouse, pen, one finger)  grabs the sky: the point under the pointer stays under it
 *                                  (see above for near the zenith), then coasts for a moment
 *                                  after release
 *   pinch                          zooms (and pans with the fingers' midpoint)
 *   wheel                          zooms smoothly, about the point under the cursor
 *   arrow keys, + and -            pan and zoom while the canvas has the focus
 *   tap or click                   dispatched as a 'tap' event, for picking things in the sky
 *
 * Events: 'start' and 'end' around a drag or pinch, 'change' when the azimuth, altitude or
 * field of view changed (dispatched from update()), and 'tap' with { clientX, clientY,
 * pointerType }.
 */
import * as THREE from 'three';

const DEG = Math.PI / 180;

export const MIN_ALTITUDE = -5;  // a little below the horizon, to see where things set
export const MAX_ALTITUDE = 90;  // straight up; past it the view would turn upside down
export const MIN_FOV = 5;        // degrees, vertical: about what binoculars show
export const MAX_FOV = 110;      // wider than this a rectilinear view stretches badly at the edges

// Vertical field of view to start with. A phone held upright is about half as wide as it is
// tall, so at 70 degrees it would show only ~36 degrees across; 80 shows ~42 without stretching
// the edges much. Wider screens get 70, which shows ~110 degrees across a 16:9 window.
const DEFAULT_FOV = 70;
const DEFAULT_FOV_PORTRAIT = 80;
const PORTRAIT_ASPECT = 0.8;     // width / height below which the screen counts as upright

// A press that moves less than this (CSS pixels) and lifts within TAP_MAX_MS is a tap. Fingers
// wobble more than a mouse does.
const TAP_SLOP_MOUSE = 5;
const TAP_SLOP_TOUCH = 8;
const TAP_MAX_MS = 500;

// Coasting after a drag: the speed falls by e every INERTIA_SECONDS, so it has mostly stopped
// within a third of a second, and it doesn't coast at all if the pointer had come to rest
// before it was let go.
const INERTIA_SECONDS = 0.12;
const VELOCITY_WINDOW_MS = 80;   // the drag's speed is measured over its last 80 ms
const MAX_REST_MS = 50;          // held still this long before release: no coasting
// coasting stops below this many view heights per second, and starts no faster than this
const MIN_INERTIA_SPEED = 0.02;
const MAX_INERTIA_SPEED = 3;

// The wheel: each pixel of scrolling narrows or widens the view by this fraction, and the view
// eases toward the new width with this time constant
const WHEEL_ZOOM_PER_PIXEL = 0.0015;
const ZOOM_EASE_SECONDS = 0.08;

// The keyboard: arrows turn the view by half its height per second, + and - zoom by e per
// second (about 2.7 times every second)
const KEY_PAN_RATE = 0.5;
const KEY_ZOOM_RATE = 1;

const PAN_KEYS = {
    ArrowLeft: [-1, 0],
    ArrowRight: [1, 0],
    ArrowUp: [0, 1],
    ArrowDown: [0, -1]
};
// Near the zenith (see the top of this file): a held point higher than this (degrees) is turned
// by the pointer's movement rather than held, and a degree of the pointer's sideways movement
// turns the azimuth by at most 1 / cos of it, about 5.8 degrees, much as the satellites page's
// orbit controls turn about the pole
const GRAB_MAX_ALTITUDE = 80;
// A held point that would turn the view more than this many times as far as the pointer moved
// (plus a little slack, in degrees) is too close to the zenith to hold smoothly
const GRAB_MAX_RATIO = 3;
const GRAB_SLACK = 0.5;

const ZOOM_IN_KEYS = new Set(['+', '=', 'Add']);
const ZOOM_OUT_KEYS = new Set(['-', '_', 'Subtract']);

const _ray = new THREE.Vector3();
const _local = new THREE.Vector3();
const _azimuthTurn = new THREE.Quaternion();
const _altitudeTurn = new THREE.Quaternion();
const _inverseFrame = new THREE.Quaternion();
const X_AXIS = new THREE.Vector3(1, 0, 0);
const Y_AXIS = new THREE.Vector3(0, 1, 0);

function easeInOutCubic(x) {
    return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

// Azimuth in [0, 360)
function wrapAzimuth(azimuth) {
    return ((azimuth % 360) + 360) % 360;
}

// The signed turn (degrees, -180..180) from one azimuth to another, the short way round
function azimuthDelta(from, to) {
    return ((to - from) % 360 + 540) % 360 - 180;
}

function prefersReducedMotion() {
    return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

export class SkyViewControls extends THREE.EventDispatcher {
    constructor(camera, domElement, observer) {
        super();
        this.camera = camera;
        this.domElement = domElement;
        this.observer = observer;

        // Start out looking toward the equator, where the stars and most satellites cross the
        // sky, a third of the way up. The page usually sets its own view with setView().
        this.azimuth = observer.latitude >= 0 ? 180 : 0;
        this.altitude = 30;
        this.fov = SkyViewControls.defaultFov(camera.aspect);
        this.targetFov = this.fov;     // the wheel and keys ease fov toward this

        this.enabled = true;
        this.isDragging = false;       // a drag or pinch is under way ('start' was dispatched)

        this.pointers = new Map();     // pointerId -> { x, y } (client pixels), while pressed
        this.press = null;             // the press that may become a tap or a drag
        this.grab = null;              // the dragging pointer and the sky direction it holds
        this.pinch = null;             // the pinch's starting finger spread and view width
        this.zoomAnchor = null;        // the point the wheel zooms about
        this.velocity = { azimuth: 0, altitude: 0 }; // coasting, degrees per second
        this.samples = [];             // recent { time, azimuth, altitude } of the drag
        this.animation = null;         // set by lookAt()
        this.keys = new Set();         // keys held down
        // the canvas's client rect, read when a press starts or the wheel turns (not every
        // frame, which would force a layout)
        this.rect = null;

        // what the last 'change' event reported
        this.reported = { azimuth: NaN, altitude: NaN, fov: NaN };
        this.appliedFov = NaN;         // the fov the projection matrix was made with

        this.onPointerDown = this.onPointerDown.bind(this);
        this.onPointerMove = this.onPointerMove.bind(this);
        this.onPointerUp = this.onPointerUp.bind(this);
        this.onWheel = this.onWheel.bind(this);
        this.onKeyDown = this.onKeyDown.bind(this);
        this.onKeyUp = this.onKeyUp.bind(this);
        this.onBlur = this.onBlur.bind(this);

        domElement.style.touchAction = 'none'; // no browser scrolling or zooming on the canvas
        domElement.addEventListener('pointerdown', this.onPointerDown);
        domElement.addEventListener('pointermove', this.onPointerMove);
        domElement.addEventListener('pointerup', this.onPointerUp);
        domElement.addEventListener('pointercancel', this.onPointerUp);
        domElement.addEventListener('wheel', this.onWheel, { passive: false });
        domElement.addEventListener('keydown', this.onKeyDown);
        domElement.addEventListener('keyup', this.onKeyUp);
        domElement.addEventListener('blur', this.onBlur);

        this.applyOrientation();
    }

    // The field of view the page starts with on a screen of this shape (width / height)
    static defaultFov(aspect) {
        return aspect > 0 && aspect < PORTRAIT_ASPECT ? DEFAULT_FOV_PORTRAIT : DEFAULT_FOV;
    }

    // ---- The view -------------------------------------------------------------------------

    // Look at once toward an azimuth and altitude (degrees), and optionally set the field of
    // view. Stops any animation and coasting.
    setView(azimuth, altitude, fov) {
        this.animation = null;
        this.stopMotion();
        this.azimuth = wrapAzimuth(azimuth);
        this.altitude = THREE.MathUtils.clamp(altitude, MIN_ALTITUDE, MAX_ALTITUDE);
        if (fov !== undefined) {
            this.fov = this.targetFov = THREE.MathUtils.clamp(fov, MIN_FOV, MAX_FOV);
            this.zoomAnchor = null;
        }
        this.applyOrientation();
    }

    // Turn smoothly to look along a direction in the scene (a unit vector), the short way
    // round in azimuth. The field of view is left as it is. Any drag cancels it.
    lookAt(direction, { duration = 900 } = {}) {
        const { azimuth, altitude } = this.observer.altAz(direction);
        const toAltitude = THREE.MathUtils.clamp(altitude, MIN_ALTITUDE, MAX_ALTITUDE);
        // straight up, the azimuth is undefined: keep facing the same way
        const toAzimuth = altitude > 89.99 ? this.azimuth : azimuth;
        this.stopMotion();
        if (duration <= 0 || prefersReducedMotion()) {
            this.animation = null;
            this.azimuth = wrapAzimuth(toAzimuth);
            this.altitude = toAltitude;
            this.applyOrientation();
            return;
        }
        this.animation = {
            elapsed: 0,
            duration: duration / 1000,
            fromAzimuth: this.azimuth,
            turnAzimuth: azimuthDelta(this.azimuth, toAzimuth),
            fromAltitude: this.altitude,
            toAltitude
        };
    }

    // Unit vector in the scene along the middle of the view
    getViewDirection(target = new THREE.Vector3()) {
        return this.observer.directionAt(this.azimuth, this.altitude, target);
    }

    // Where the view is pointing, for the page's readout ("Looking NE · 42° up")
    get viewAltAz() {
        return { azimuth: this.azimuth, altitude: this.altitude, fov: this.fov };
    }

    get isAnimating() {
        return this.animation !== null;
    }

    // ---- Per frame ------------------------------------------------------------------------

    // Call once per frame, after observer.update() and before anything reads the camera.
    update(deltaSeconds) {
        const dt = Math.min(Math.max(deltaSeconds, 0), 0.1); // a stalled frame doesn't fling the view

        if (this.animation) {
            const a = this.animation;
            a.elapsed += dt;
            const t = Math.min(1, a.elapsed / a.duration);
            const eased = easeInOutCubic(t);
            this.azimuth = wrapAzimuth(a.fromAzimuth + a.turnAzimuth * eased);
            this.altitude = THREE.MathUtils.lerp(a.fromAltitude, a.toAltitude, eased);
            if (t === 1) this.animation = null;
        }

        this.updateKeys(dt);
        this.updateInertia(dt);
        this.updateZoom(dt);
        this.applyOrientation();

        const r = this.reported;
        if (r.azimuth !== this.azimuth || r.altitude !== this.altitude || r.fov !== this.fov) {
            r.azimuth = this.azimuth;
            r.altitude = this.altitude;
            r.fov = this.fov;
            this.dispatchEvent({ type: 'change' });
        }
    }

    // The arrow keys pan by a share of the view's height per second; + and - zoom
    updateKeys(dt) {
        if (this.keys.size === 0) return;
        let x = 0;
        let y = 0;
        let zoom = 0;
        for (const key of this.keys) {
            if (PAN_KEYS[key]) {
                x += PAN_KEYS[key][0];
                y += PAN_KEYS[key][1];
            } else if (ZOOM_IN_KEYS.has(key)) {
                zoom -= 1;
            } else if (ZOOM_OUT_KEYS.has(key)) {
                zoom += 1;
            }
        }
        const step = KEY_PAN_RATE * this.fov * dt;
        // a degree of azimuth is shorter on the sky the higher up it is
        this.azimuth = wrapAzimuth(this.azimuth + x * step / Math.max(Math.cos(this.altitude * DEG), 0.25));
        this.altitude = THREE.MathUtils.clamp(this.altitude + y * step, MIN_ALTITUDE, MAX_ALTITUDE);
        if (zoom !== 0) {
            this.zoomAnchor = null;
            this.targetFov = THREE.MathUtils.clamp(this.targetFov * Math.exp(zoom * KEY_ZOOM_RATE * dt),
                MIN_FOV, MAX_FOV);
        }
    }

    updateInertia(dt) {
        const v = this.velocity;
        if (v.azimuth === 0 && v.altitude === 0) return;
        this.azimuth = wrapAzimuth(this.azimuth + v.azimuth * dt);
        const altitude = this.altitude + v.altitude * dt;
        this.altitude = THREE.MathUtils.clamp(altitude, MIN_ALTITUDE, MAX_ALTITUDE);
        if (altitude !== this.altitude) v.altitude = 0; // ran into the horizon or the zenith

        const decay = Math.exp(-dt / INERTIA_SECONDS);
        v.azimuth *= decay;
        v.altitude *= decay;
        if (this.angularSpeed(v.azimuth, v.altitude) < MIN_INERTIA_SPEED * this.fov) {
            v.azimuth = v.altitude = 0;
        }
    }

    // The wheel and the keys set targetFov; the view eases toward it, keeping the point under
    // the cursor (for the wheel) where it is
    updateZoom(dt) {
        if (this.fov === this.targetFov) return;
        const t = 1 - Math.exp(-dt / ZOOM_EASE_SECONDS);
        // ease in the logarithm, so zooming in and out feel the same
        let fov = Math.exp(THREE.MathUtils.lerp(Math.log(this.fov), Math.log(this.targetFov), t));
        const previousFov = this.fov;
        if (Math.abs(fov / this.targetFov - 1) < 1e-3) fov = this.targetFov;
        this.setFov(fov);
        if (this.zoomAnchor && !this.grab) {
            const anchor = this.zoomAnchor;
            const fromAzimuth = this.azimuth;
            const fromAltitude = this.altitude;
            const heldAltitude = Math.asin(THREE.MathUtils.clamp(anchor.local.y, -1, 1)) / DEG;
            const held = heldAltitude < GRAB_MAX_ALTITUDE && this.holdUnder(anchor.local, anchor.x, anchor.y);
            const turned = Math.abs(azimuthDelta(fromAzimuth, this.azimuth)) * Math.cos(heldAltitude * DEG);
            if (!held || turned > GRAB_MAX_RATIO * Math.abs(fov - previousFov) + GRAB_SLACK) {
                // near the zenith: zoom about the middle of the view instead
                this.azimuth = fromAzimuth;
                this.altitude = fromAltitude;
                this.zoomAnchor = null;
            }
        }
        if (fov === this.targetFov) this.zoomAnchor = null;
    }

    setFov(fov) {
        this.fov = THREE.MathUtils.clamp(fov, MIN_FOV, MAX_FOV);
        this.applyFov();
    }

    applyFov() {
        if (this.appliedFov === this.fov) return;
        this.appliedFov = this.fov;
        this.camera.fov = this.fov;
        this.camera.updateProjectionMatrix();
    }

    // camera.quaternion = observer.frame * Ry(-azimuth) * Rx(altitude)
    applyOrientation() {
        this.applyFov();
        _azimuthTurn.setFromAxisAngle(Y_AXIS, -this.azimuth * DEG);
        _altitudeTurn.setFromAxisAngle(X_AXIS, this.altitude * DEG);
        this.camera.quaternion.copy(this.observer.frame).multiply(_azimuthTurn).multiply(_altitudeTurn);
        this.camera.updateMatrixWorld();
    }

    // ---- Grabbing the sky -----------------------------------------------------------------

    // Ray through a point of the canvas (client pixels), in the camera's own frame (x right,
    // y up, looking down -z), for the current field of view
    cameraRay(clientX, clientY, target) {
        const rect = this.rect ?? this.domElement.getBoundingClientRect();
        const ndcX = ((clientX - rect.left) / Math.max(rect.width, 1)) * 2 - 1;
        const ndcY = 1 - ((clientY - rect.top) / Math.max(rect.height, 1)) * 2;
        const tanHalf = Math.tan(this.fov * DEG / 2);
        return target.set(ndcX * tanHalf * this.camera.aspect, ndcY * tanHalf, -1).normalize();
    }

    // Direction under a point of the canvas, in the observer's local frame (x east, y up,
    // z south), which stays put on the sky as the Earth turns the scene under it
    localDirectionUnder(clientX, clientY, target) {
        this.cameraRay(clientX, clientY, target);
        _azimuthTurn.setFromAxisAngle(Y_AXIS, -this.azimuth * DEG);
        _altitudeTurn.setFromAxisAngle(X_AXIS, this.altitude * DEG);
        return target.applyQuaternion(_altitudeTurn).applyQuaternion(_azimuthTurn);
    }

    // Set the azimuth and altitude so that a direction (observer's local frame) shows under a
    // point of the canvas. With no roll, the altitude alone decides how high the direction
    // shows, so it is solved first, and the azimuth then lines it up sideways. If the point
    // can't be reached without tipping past the zenith or below MIN_ALTITUDE, it gets as close
    // as it can. Returns false in that case, or if it couldn't line up the azimuth.
    holdUnder(local, clientX, clientY) {
        const v = this.cameraRay(clientX, clientY, _ray);
        // After tipping the camera up by a, the ray's height is
        //   vy cos(a) - vz sin(a) = r cos(a + phi), with r = |(vy, vz)| and phi = atan2(vz, vy),
        // which must equal the direction's height (the sine of its altitude).
        const r = Math.hypot(v.y, v.z);
        const phi = Math.atan2(v.z, v.y);
        const c = Math.acos(THREE.MathUtils.clamp(local.y / Math.max(r, 1e-9), -1, 1));
        // two tilts put it at that height; take the one nearer the current view
        const current = this.altitude * DEG;
        const a1 = c - phi;
        const a2 = -c - phi;
        const near = (a) => Math.abs(Math.atan2(Math.sin(a - current), Math.cos(a - current)));
        let altitude = (near(a1) <= near(a2) ? a1 : a2) / DEG;
        altitude = ((altitude + 180) % 360 + 360) % 360 - 180;
        this.altitude = THREE.MathUtils.clamp(altitude, MIN_ALTITUDE, MAX_ALTITUDE);
        let exact = this.altitude === altitude && Math.abs(local.y) <= r + 1e-9;

        // The ray's azimuth after the tilt; turning the camera by the azimuth adds to it
        const a = this.altitude * DEG;
        const wx = v.x;
        const wz = v.y * Math.sin(a) + v.z * Math.cos(a);
        const rayAzimuth = Math.atan2(wx, -wz) / DEG;
        const targetAzimuth = Math.atan2(local.x, -local.z) / DEG;
        // straight up or down, the azimuth is undefined: leave it be
        if (Math.hypot(local.x, local.z) > 1e-6 && Math.hypot(wx, wz) > 1e-6) {
            this.azimuth = wrapAzimuth(targetAzimuth - rayAzimuth);
        } else {
            exact = false;
        }
        return exact;
    }

    // Keep a point of the sky under a moving pointer (a drag, or the middle of a pinch).
    // hold: { local, x, y }, the direction held (observer's local frame) and where the pointer
    // was last. Holds the point exactly where that turns the view smoothly; near the zenith (see
    // the top of this file) turns the view by the pointer's movement and picks the sky up again
    // under the pointer. zoomed: how far (degrees) the field of view just changed, which also
    // moves the held point on screen (a pinch).
    follow(hold, clientX, clientY, zoomed = 0) {
        const fromAzimuth = this.azimuth;
        const fromAltitude = this.altitude;
        const heldAltitude = Math.asin(THREE.MathUtils.clamp(hold.local.y, -1, 1)) / DEG;

        // how far the pointer moved, in degrees on the sky
        const before = this.cameraRay(hold.x, hold.y, _ray).clone();
        const after = this.cameraRay(clientX, clientY, _ray);
        const moved = before.angleTo(after) / DEG;

        if (heldAltitude < GRAB_MAX_ALTITUDE && this.holdUnder(hold.local, clientX, clientY)) {
            const limit = GRAB_MAX_RATIO * (moved + zoomed) + GRAB_SLACK;
            const turned = Math.abs(azimuthDelta(fromAzimuth, this.azimuth)) * Math.cos(heldAltitude * DEG);
            if (turned <= limit && Math.abs(this.altitude - fromAltitude) <= limit) {
                hold.x = clientX;
                hold.y = clientY;
                return;
            }
        }

        // Turn by the pointer's movement instead
        this.azimuth = fromAzimuth;
        this.altitude = fromAltitude;
        this.turnBy(before, after);
        hold.x = clientX;
        hold.y = clientY;
        this.localDirectionUnder(clientX, clientY, hold.local);
    }

    // Turn the view by the pointer's movement from one camera ray to another (camera frame):
    // its rise tips the view down (the sky moves with the pointer), and its sideways movement
    // turns the azimuth, more so higher up, where a degree of azimuth is a shorter way on the
    // sky, but never faster than near GRAB_MAX_ALTITUDE
    turnBy(before, after) {
        const rise = (Math.atan2(after.y, Math.hypot(after.x, after.z)) -
            Math.atan2(before.y, Math.hypot(before.x, before.z))) / DEG;
        const across = (Math.atan2(after.x, -after.z) - Math.atan2(before.x, -before.z)) / DEG;
        // the height on the sky of the point under the pointer
        const pointAltitude = this.altitude + Math.atan2(after.y, Math.hypot(after.x, after.z)) / DEG;
        const stretch = 1 / Math.max(Math.cos(Math.min(Math.abs(pointAltitude), 90) * DEG),
            Math.cos(GRAB_MAX_ALTITUDE * DEG));
        this.azimuth = wrapAzimuth(this.azimuth - across * stretch);
        this.altitude = THREE.MathUtils.clamp(this.altitude - rise, MIN_ALTITUDE, MAX_ALTITUDE);
    }

    // ---- Pointer input --------------------------------------------------------------------

    onPointerDown(event) {
        if (!this.enabled) return;
        // the primary mouse button only; any pen or finger
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        if (this.pointers.size >= 2) return; // a third finger is ignored

        this.domElement.setPointerCapture?.(event.pointerId);
        this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
        this.rect = this.domElement.getBoundingClientRect();
        this.stopMotion();

        if (this.pointers.size === 1) {
            // may become a tap or a drag; the view doesn't move until it is clearly a drag,
            // so tapping on something doesn't nudge it
            this.press = {
                pointerId: event.pointerId,
                pointerType: event.pointerType,
                x: event.clientX,
                y: event.clientY,
                time: performance.now()
            };
        } else {
            // a second finger: pinch to zoom
            this.press = null;
            this.beginGesture();
            this.startPinch();
        }
    }

    onPointerMove(event) {
        const pointer = this.pointers.get(event.pointerId);
        if (!pointer) return;
        pointer.x = event.clientX;
        pointer.y = event.clientY;

        if (this.pinch) {
            this.movePinch();
            return;
        }

        const press = this.press;
        if (press && !this.grab) {
            const slop = press.pointerType === 'touch' ? TAP_SLOP_TOUCH : TAP_SLOP_MOUSE;
            if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < slop) return;
            // It's a drag. Grab the sky where the press started; the first move then catches
            // up the few pixels the pointer has gone.
            this.beginGesture();
            this.grab = {
                pointerId: event.pointerId,
                local: this.localDirectionUnder(press.x, press.y, new THREE.Vector3()),
                x: press.x,
                y: press.y
            };
            this.samples.length = 0;
        }
        if (this.grab && this.grab.pointerId === event.pointerId) {
            this.follow(this.grab, event.clientX, event.clientY);
            this.recordSample();
            this.applyOrientation();
        }
    }

    onPointerUp(event) {
        if (!this.pointers.has(event.pointerId)) return;
        this.pointers.delete(event.pointerId);
        if (this.domElement.hasPointerCapture?.(event.pointerId)) {
            this.domElement.releasePointerCapture(event.pointerId);
        }

        const press = this.press;
        if (press && press.pointerId === event.pointerId && !this.grab && event.type === 'pointerup'
            && performance.now() - press.time < TAP_MAX_MS) {
            this.press = null;
            this.dispatchEvent({
                type: 'tap',
                clientX: event.clientX,
                clientY: event.clientY,
                pointerType: event.pointerType
            });
            return;
        }

        if (this.pinch) {
            // One finger lifted from a pinch: keep dragging with the other, from where it is now
            this.pinch = null;
            const [id, remaining] = this.pointers.entries().next().value ?? [];
            if (remaining) {
                this.grab = {
                    pointerId: id,
                    local: this.localDirectionUnder(remaining.x, remaining.y, new THREE.Vector3()),
                    x: remaining.x,
                    y: remaining.y
                };
                this.samples.length = 0;
                return;
            }
        } else if (this.grab && this.grab.pointerId === event.pointerId && event.type === 'pointerup') {
            this.startInertia();
        }

        if (this.pointers.size === 0) {
            this.press = null;
            this.grab = null;
            this.endGesture();
        }
    }

    // A drag or pinch begins: stop whatever the view was doing and tell the page
    beginGesture() {
        this.animation = null;
        this.stopMotion();
        if (!this.isDragging) {
            this.isDragging = true;
            this.dispatchEvent({ type: 'start' });
        }
    }

    endGesture() {
        if (this.isDragging) {
            this.isDragging = false;
            this.dispatchEvent({ type: 'end' });
        }
    }

    // Stop coasting and zooming (but not an animation)
    stopMotion() {
        this.velocity.azimuth = this.velocity.altitude = 0;
        this.targetFov = this.fov;
        this.zoomAnchor = null;
    }

    fingers() {
        const [a, b] = this.pointers.values();
        return {
            spread: Math.max(Math.hypot(a.x - b.x, a.y - b.y), 1),
            x: (a.x + b.x) / 2,
            y: (a.y + b.y) / 2
        };
    }

    startPinch() {
        const { spread, x, y } = this.fingers();
        this.grab = null;
        this.pinch = {
            spread,
            tanHalfFov: Math.tan(this.fov * DEG / 2),
            local: this.localDirectionUnder(x, y, new THREE.Vector3()),
            x,
            y
        };
    }

    // The sky between the fingers stretches with them: the tangent of the half field of view
    // (which is what sets the scale on screen) shrinks as they spread, and the point between
    // them stays between them
    movePinch() {
        const pinch = this.pinch;
        const { spread, x, y } = this.fingers();
        const tanHalf = pinch.tanHalfFov * pinch.spread / spread;
        const previousFov = this.fov;
        this.setFov(2 * Math.atan(tanHalf) / DEG);
        this.targetFov = this.fov;
        this.follow(pinch, x, y, Math.abs(this.fov - previousFov));
        this.applyOrientation();
    }

    recordSample() {
        const now = performance.now();
        this.samples.push({ time: now, azimuth: this.azimuth, altitude: this.altitude });
        while (this.samples.length > 2 && now - this.samples[0].time > VELOCITY_WINDOW_MS) {
            this.samples.shift();
        }
    }

    // How fast the view was turning over the last moment of the drag, to coast on at
    startInertia() {
        const samples = this.samples;
        const now = performance.now();
        if (samples.length < 2 || now - samples[samples.length - 1].time > MAX_REST_MS) return;
        const first = samples[0];
        const last = samples[samples.length - 1];
        const seconds = (last.time - first.time) / 1000;
        if (seconds <= 0) return;
        let vAzimuth = azimuthDelta(first.azimuth, last.azimuth) / seconds;
        let vAltitude = (last.altitude - first.altitude) / seconds;
        const speed = this.angularSpeed(vAzimuth, vAltitude);
        const max = MAX_INERTIA_SPEED * this.fov;
        if (speed > max) {
            vAzimuth *= max / speed;
            vAltitude *= max / speed;
        }
        if (Math.min(speed, max) < MIN_INERTIA_SPEED * this.fov) return;
        this.velocity.azimuth = vAzimuth;
        this.velocity.altitude = vAltitude;
    }

    // How fast (degrees of sky per second) the middle of the view moves when turning by these
    // rates: near the zenith a lot of azimuth is a short way on the sky
    angularSpeed(vAzimuth, vAltitude) {
        return Math.hypot(vAzimuth * Math.cos(this.altitude * DEG), vAltitude);
    }

    // ---- Wheel and keyboard ---------------------------------------------------------------

    onWheel(event) {
        if (!this.enabled) return;
        event.preventDefault();
        // pixels, whatever unit the device scrolls in
        const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
        const delta = THREE.MathUtils.clamp(event.deltaY * scale, -400, 400);
        this.animation = null;
        this.velocity.azimuth = this.velocity.altitude = 0;
        this.targetFov = THREE.MathUtils.clamp(this.targetFov * Math.exp(delta * WHEEL_ZOOM_PER_PIXEL),
            MIN_FOV, MAX_FOV);
        // zoom about the point under the cursor, as it is when the wheel turns
        this.rect = this.domElement.getBoundingClientRect();
        this.zoomAnchor = {
            x: event.clientX,
            y: event.clientY,
            local: this.localDirectionUnder(event.clientX, event.clientY, new THREE.Vector3())
        };
    }

    onKeyDown(event) {
        if (!this.enabled || event.altKey || event.ctrlKey || event.metaKey) return;
        const key = event.key;
        if (!(key in PAN_KEYS) && !ZOOM_IN_KEYS.has(key) && !ZOOM_OUT_KEYS.has(key)) return;
        event.preventDefault();
        this.animation = null;
        this.velocity.azimuth = this.velocity.altitude = 0;
        this.keys.add(key);
    }

    onKeyUp(event) {
        this.keys.delete(event.key);
        // Shift changes what + and = report between pressing and releasing
        if (event.key === '=' || event.key === '+') {
            this.keys.delete('=');
            this.keys.delete('+');
        }
        if (event.key === '-' || event.key === '_') {
            this.keys.delete('-');
            this.keys.delete('_');
        }
    }

    // A key held while the canvas loses the focus never reports its release here
    onBlur() {
        this.keys.clear();
    }

    dispose() {
        const el = this.domElement;
        el.removeEventListener('pointerdown', this.onPointerDown);
        el.removeEventListener('pointermove', this.onPointerMove);
        el.removeEventListener('pointerup', this.onPointerUp);
        el.removeEventListener('pointercancel', this.onPointerUp);
        el.removeEventListener('wheel', this.onWheel);
        el.removeEventListener('keydown', this.onKeyDown);
        el.removeEventListener('keyup', this.onKeyUp);
        el.removeEventListener('blur', this.onBlur);
        for (const id of this.pointers.keys()) {
            if (el.hasPointerCapture?.(id)) el.releasePointerCapture(id);
        }
        this.pointers.clear();
        this.keys.clear();
    }
}
