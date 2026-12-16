/* skyViewControls.js - look around the sky from the ground (skyview.js)
 *
 * The camera stands at the observer (observer.js) and turns as the sky is dragged. Its
 * orientation is kept as a rotation (a quaternion) in the observer's local frame, x east, y up,
 * z south, and the observer turns with the Earth, so the camera's orientation in the scene is
 * rebuilt every frame:
 *     camera.quaternion = observer.frame * orientation
 * Where the view is pointing (its azimuth and altitude, for the page's readout) and how far it
 * is turned from level (its roll) are worked out from the orientation, not kept: kept as two
 * angles with the horizon always level, the view could not be taken past the zenith, and near it
 * a small movement of the pointer swung it right round (gimbal lock). The arithmetic is in
 * skyViewRotation.js.
 *
 * Dragging grabs the sky: the view turns by the smallest rotation that keeps the point of the
 * sky that was grabbed under the pointer, wherever on the sky that is, straight through the
 * zenith and out the other side included. The same holds the sky between two fingers as they
 * pinch, and the point under the cursor as the wheel zooms.
 *
 * Turning freely like that tips the horizon, which looks wrong wherever there is a horizon to
 * see, so the view is levelled: the roll is taken out, as hard as the view is low. Below
 * LEVEL_FULL_BELOW it is taken out completely: a drag there turns the view about the zenith and
 * tips it up and down, the horizon stays level, and the grabbed point stays under the pointer,
 * exactly as if the view were kept as an azimuth and an altitude. From there up the pull fades,
 * and above LEVEL_NONE_ABOVE there is none: the view turns freely about the zenith, where no
 * horizon is in sight to look tilted. There are two ways the roll is taken out:
 *   - While the sky is held, by turning the view about the held point, which keeps it under the
 *     pointer. As the pointer moves, the view may turn up to LEVEL_GRIP times as far as the
 *     pointer went, which is more than staying level takes, except with a point held close to
 *     the zenith or far out to the side of a wide view. There, a level view can barely show the
 *     point where it is held, or can't at all, and staying level about it would swing the view
 *     right round, so the levelling lets go of the point (see grip() below), and one of the two
 *     gives way. Low in the sky it is the hold: the view stays level, turning about its middle
 *     instead, and the point slips from under the pointer, as it did when the view could not
 *     roll at all. Higher up, where the pull is fading, it is the horizon: the point stays
 *     under the pointer and the view rolls. Either way the view never spins.
 *     A view that has been pulled over the top, which is upside down, is left upside down for
 *     as long as it is held: turning it about the held point would swing it half way round the
 *     pointer (see uprightness() below). And a view left rolled under a pointer that has
 *     stopped moving is levelled about the held point, where it can be, at the pace below.
 *   - Otherwise, by turning the view about its own middle, so that what is in the middle stays
 *     there: after a drag is let go, while coasting, and after lookAt(), over a moment
 *     (LEVEL_SECONDS, LEVEL_MAX_RATE), or at once for someone who has asked for less motion.
 * So a view dragged over the top comes down the far side upside down, following the pointer,
 * and rights itself by turning round on the spot once it is let go, as fast as it is low:
 * within a second or two where the levelling pulls fully, more gently higher up, and not at all
 * near the zenith. It waits a moment before it starts to (LEVEL_PAUSE), so that a second stroke
 * of the finger straight after the first carries the sky on the same way.
 *
 * The middle of the view can't go lower than MIN_ALTITUDE: a drag, a coast or a key that would
 * take it there tips the view no further, and a drag picks the sky up again where it is.
 *
 * Input:
 *   drag (mouse, pen, one finger)  grabs the sky: the point under the pointer stays under it,
 *                                  then the view coasts for a moment after release
 *   pinch                          zooms (and pans with the fingers' midpoint)
 *   wheel                          zooms smoothly, about the point under the cursor
 *   arrow keys, + and -            pan and zoom while the canvas has the focus: left and right
 *                                  turn the view about the zenith, up and down tip it toward
 *                                  the zenith and away from it. Up stops at the zenith (it
 *                                  doesn't carry on over, as a drag does).
 *   tap or click                   dispatched as a 'tap' event, for picking things in the sky
 *
 * On a phone the view can follow the phone instead (followDevice, with deviceLook.js): it is
 * then turned as the phone is held, rolled with it, and as low as it points, and none of the
 * above turns it, except that a drag turns the sky about the zenith only, to line it up with
 * the real one where the phone's compass is off (or the phone has none). That stays until
 * followDevice is called again. Pinching and the wheel still zoom, and taps still pick. Turning
 * the view to something (lookAt, setView) stops following the phone, with a 'deviceend' event.
 *
 * Events: 'start' and 'end' around a drag or pinch, 'tap' with { clientX, clientY,
 * pointerType }, and 'deviceend'.
 */
import * as THREE from 'three';
import { easeInOutCubic, prefersReducedMotion } from './motion.js';
import {
    levelOrientation, viewAngles, viewDirection, holdUnder, levelSpin, spinAbout, rollBy,
    levelWeight, levellingStep, raiseTo, levelAxis
} from './skyViewRotation.js';

const DEG = Math.PI / 180;

/* Levelling: how the view is brought back to a level horizon (see above). These set how it
 * feels, and are meant to be tuned by hand.
 *
 * LEVEL_FULL_BELOW   With the middle of the view below this altitude (degrees) the view is kept
 *                    level, as it would be if it could not roll at all. Lower it, and more of
 *                    the upper sky turns freely under the finger, with a horizon that may be in
 *                    sight tipping as it does (the horizon is on a phone's screen with the
 *                    middle of the view up to about 40 degrees, and on a wide window's to about
 *                    35; zoomed right out, to 55). Raise it, and the view stays level closer to
 *                    the zenith, and a point grabbed high up swings it round faster: holding a
 *                    point at this altitude level turns the view 1 / cos(altitude) times as far
 *                    as the pointer moves across, which is 2 at 60 degrees and 3 at 70. (From
 *                    here to half way up to LEVEL_NONE_ABOVE is also where a held point stops
 *                    giving way to a level horizon, and the horizon starts to give way to it.)
 * LEVEL_NONE_ABOVE   With the middle of the view above this altitude (degrees) nothing levels
 *                    it. 90 less this is the size of the patch about the zenith where the sky
 *                    turns freely and stays as it is left. Raise it for a smaller patch: the
 *                    view then begins to right itself sooner after coming over the top, and
 *                    turns round faster near the zenith as it does. Between the two altitudes
 *                    the pull eases from full to none, so keep them some way apart: close
 *                    together, the levelling comes in with a jolt.
 * LEVEL_SECONDS      The time (seconds) in which a view that has been let go loses all but
 *                    1 / e (about a third) of its roll, where the pull is full; where it is
 *                    weaker, longer in proportion. Smaller is snappier, larger is lazier.
 * LEVEL_MAX_RATE     The fastest a view that has been let go turns to right itself (degrees a
 *                    second), where the pull is full. This is what sets the pace of a view that
 *                    is far over or upside down: half a turn takes 180 / LEVEL_MAX_RATE seconds
 *                    and then settles over a few LEVEL_SECONDS. Lower is calmer and slower.
 * LEVEL_PAUSE        How long (seconds) a view that is let go upside down waits before it starts
 *                    to turn round, and then how long it takes to get up to speed. (One that is
 *                    only tipped starts at once; on its side or further over, it waits.) Within
 *                    the wait, another stroke carries the sky on as the last one left it, so
 *                    the sky can be pulled over the top and on down in several strokes. Longer
 *                    gives more time between strokes, and leaves the view upside down for longer
 *                    after the last; at 0 it turns round the moment it is let go, briskly, and a
 *                    stroke that follows catches it part of the way round, where it stays for as
 *                    long as it is held.
 * LEVEL_GRIP         While the sky is held, how far the levelling may turn the view about the
 *                    held point, as a multiple of how far the pointer moved (scaled down, like
 *                    the rest, where the pull is weaker). Staying exactly level takes up to
 *                    1 / cos(altitude of the held point) of it for a point straight ahead (more
 *                    for one off to the side), so 4 keeps the horizon level with points held as
 *                    high as 75 degrees, and beyond that the levelling lets go of the point (low
 *                    in the sky the point then slips from under the pointer; higher up the
 *                    horizon tips). Larger keeps hold of points nearer the zenith, which then
 *                    swing the view round faster; smaller is steadier, and lets go sooner when a
 *                    high point is dragged across.
 */
export const LEVEL_FULL_BELOW = 60;
export const LEVEL_NONE_ABOVE = 78;
export const LEVEL_SECONDS = 0.12;
export const LEVEL_MAX_RATE = 200;
export const LEVEL_PAUSE = 0.3;
export const LEVEL_GRIP = 4;

export const MIN_ALTITUDE = -5;  // a little below the horizon, to see where things set
export const MIN_FOV = 5;        // degrees, vertical: about what binoculars show
export const MAX_FOV = 110;      // wider than this a rectilinear view stretches badly at the edges

// Vertical field of view to start with. A phone held upright is about half as wide as it is
// tall, so at 70 degrees it would show only ~36 degrees across; 80 shows ~42 without stretching
// the edges much. Wider screens get 60, which shows ~90 degrees across a 16:9 window: much of
// the sky, without stretching what is near the sides of the window too much.
const DEFAULT_FOV = 60;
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

// How long lookAt() takes to turn the view (seconds), which is also how long the view takes to
// go over to the way the phone faces when it starts following it
const LOOK_SECONDS = 0.9;

// Following the phone, the view eases toward the way it faces with this time constant
// (seconds), which smooths the sensors' tremor without lagging noticeably behind
const DEVICE_SMOOTH_SECONDS = 0.04;

const PAN_KEYS = {
    ArrowLeft: [-1, 0],
    ArrowRight: [1, 0],
    ArrowUp: [0, 1],
    ArrowDown: [0, -1]
};

const ZOOM_IN_KEYS = new Set(['+', '=', 'Add']);
const ZOOM_OUT_KEYS = new Set(['-', '_', 'Subtract']);

// Roll (radians) too small to be worth taking out, and the roll at which a view that is being
// levelled is made exactly level
const LEVEL = 1e-9;
const NEARLY_LEVEL = 1e-5;

const _ray = new THREE.Vector3();
const _direction = new THREE.Vector3();
const _onward = new THREE.Vector3();
const _axis = new THREE.Vector3();
const _turn = new THREE.Quaternion();
const _deviceView = new THREE.Quaternion();
const _angles = { azimuth: 0, altitude: 0, roll: 0 };
const _level = { spin: NaN, purchase: 0 };
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const FORWARD = new THREE.Vector3(0, 0, -1);

// Azimuth in [0, 360)
function wrapAzimuth(azimuth) {
    return ((azimuth % 360) + 360) % 360;
}

// The signed turn (degrees, -180..180) from one azimuth to another, the short way round
function azimuthDelta(from, to) {
    return ((to - from) % 360 + 540) % 360 - 180;
}

// Unit vector in the observer's local frame (x east, y up, z south) toward an azimuth and
// altitude (degrees)
function localDirection(azimuth, altitude, target) {
    const level = Math.cos(altitude * DEG);
    return target.set(level * Math.sin(azimuth * DEG), Math.sin(altitude * DEG), -level * Math.cos(azimuth * DEG));
}

// How hard the levelling pulls on a view whose middle is at an altitude (degrees), 0 to 1
function levelPull(altitude) {
    return levelWeight(altitude, LEVEL_FULL_BELOW, LEVEL_NONE_ABOVE);
}

// How far lookAt() treats a view whose middle is at an altitude (degrees) as a level one, to be
// turned round in azimuth and kept level, from 1 (wholly) to 0 (not at all: it is near the
// zenith, and is taken straight to where it is going, as it is). It goes on higher than the
// levelling's own pull: a view turned to a satellite 75 degrees up should arrive level, as one
// would by turning round and looking up; it is the last few degrees to the zenith where turning
// round becomes spinning on the spot. Wholly up to LEVEL_NONE_ABOVE, not at all from half way
// from there to the zenith.
function levelTurn(altitude) {
    return levelWeight(altitude, LEVEL_NONE_ABOVE, (LEVEL_NONE_ABOVE + 90) / 2);
}

// How far a view with this much roll (radians) is the right way up: 1 when level, falling to 0
// on its side, and 0 upside down. The levelling that keeps pace with the pointer, or with the
// view's own movement, pulls this much less: a view that is the right way up is kept level, and
// one that has been pulled over the top is left upside down in the hand, rather than swung half
// way round the pointer to right it, and once let go is turned round at the levelling's own
// pace, however fast it is coasting.
function uprightness(roll) {
    return Math.max(0, Math.cos(roll));
}

// How much of its grip the levelling has on a held view, from 0 to 1, by the purchase that
// turning about the held point has on the roll (see levelSpin in skyViewRotation.js): all of it
// where staying level takes no more than LEVEL_GRIP times the pointer's movement, less beyond,
// and none where it could take 2.5 times that, so that a point held where a level view can
// barely show it doesn't swing the view right round (see follow() for what happens instead).
function grip(purchase) {
    return THREE.MathUtils.smoothstep(purchase * LEVEL_GRIP, 0.4, 1);
}

export class SkyViewControls extends THREE.EventDispatcher {
    constructor(camera, domElement, observer) {
        super();
        this.camera = camera;
        this.domElement = domElement;
        this.observer = observer;

        // The view: the camera's orientation in the observer's local frame (see the top of
        // this file). It starts out looking toward the equator, where the stars and most
        // satellites cross the sky, a third of the way up. The page usually sets its own view
        // with setView().
        this.orientation = levelOrientation(observer.latitude >= 0 ? 180 : 0, 30);
        // where that points and how far it is rolled, in degrees: read through azimuth,
        // altitude, roll and viewAltAz, and worked out again whenever the orientation changes
        // (applyOrientation)
        this.view = { azimuth: 0, altitude: 0, roll: 0 };
        this.fov = SkyViewControls.defaultFov(camera.aspect);
        this.targetFov = this.fov;     // the wheel and keys ease fov toward this
        this.screenFov = this.fov;     // the default for the screen's shape (see update())

        this.isDragging = false;       // a drag or pinch is under way ('start' was dispatched)

        this.pointers = new Map();     // pointerId -> { x, y } (client pixels), while pressed
        this.press = null;             // the press that may become a tap or a drag
        this.grab = null;              // the dragging pointer and the sky it holds (see hold())
        this.pinch = null;             // the pinch's starting finger spread and view width
        this.zoomAnchor = null;        // the point the wheel zooms about
        // coasting: the rate the view is turning at, about an axis in the local frame (radians
        // per second, along the axis)
        this.velocity = new THREE.Vector3();
        this.samples = [];             // recent { time, orientation } of the drag
        this.animation = null;         // set by lookAt()
        // Following the phone (followDevice): what gives its orientation, or null; the turn
        // (radians about the zenith) that lines it up with the sky; whether the phone had found
        // north when that was set; and the move over to it, as { elapsed, from }, or null
        this.device = null;
        this.deviceTurn = 0;
        this.deviceNorth = null;
        this.deviceEntry = null;
        this.keys = new Set();         // keys held down
        this.rested = Infinity;        // seconds since a pointer was last down (see updateLevel)
        // the canvas's client rect, read when a press starts or the wheel turns (not every
        // frame, which would force a layout)
        this.rect = null;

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

    // Look at once toward an azimuth and altitude (degrees), with the horizon level, and
    // optionally set the field of view. Stops any animation and coasting.
    setView(azimuth, altitude, fov) {
        this.stopFollowingDevice();
        this.animation = null;
        this.stopMotion();
        levelOrientation(wrapAzimuth(azimuth), THREE.MathUtils.clamp(altitude, MIN_ALTITUDE, 90), this.orientation);
        if (fov !== undefined) {
            this.fov = this.targetFov = THREE.MathUtils.clamp(fov, MIN_FOV, MAX_FOV);
            this.zoomAnchor = null;
        }
        this.applyOrientation();
    }

    /* Turn smoothly to look along a direction in the scene (a unit vector). The field of view
     * is left as it is. Any drag cancels it.
     *
     * The view turns as a person does, round in azimuth the short way while it tips up or down,
     * and stays level. To or from near the zenith, where going round in azimuth would spin the
     * view about on the way, the middle of the view goes straight there instead, along the great
     * circle. Between the two (see levelTurn() above) the path is a mixture of them. The view is
     * carried along the path without being twisted, and whatever roll each step adds is taken
     * out (updateLevel), which keeps a level view level on its way round. Whatever roll it has
     * besides (it set out rolled, from near the zenith) is taken out as it goes, so that it
     * arrives level, unless it is going near the zenith: there it arrives as it comes.
     */
    lookAt(direction) {
        this.stopFollowingDevice();
        const { azimuth, altitude } = this.observer.altAz(direction);
        const toAltitude = THREE.MathUtils.clamp(altitude, MIN_ALTITUDE, 90);
        const to = localDirection(azimuth, toAltitude, new THREE.Vector3());
        this.stopMotion();
        if (prefersReducedMotion()) {
            this.animation = null;
            holdUnder(this.orientation, FORWARD, to, this.orientation);
            this.updateLevel(0, 0);
            this.applyOrientation();
            return;
        }
        const view = viewAngles(this.orientation, _angles);
        const from = viewDirection(this.orientation, new THREE.Vector3());
        const angle = from.angleTo(to);
        // how much of the path is the great circle: all of it if either end is near the zenith.
        // (From one side of the horizon to the other the great circle could go any way round,
        // and both ends are low: it isn't used.)
        const direct = angle > Math.PI - 0.01 ? 0 : 1 - Math.min(levelTurn(view.altitude), levelTurn(toAltitude));
        this.animation = {
            elapsed: 0,
            levelled: 0,
            from,
            to,
            angle,
            direct,
            level: levelTurn(toAltitude),
            fromAzimuth: view.azimuth,
            turnAzimuth: azimuthDelta(view.azimuth, azimuth),
            fromAltitude: view.altitude,
            toAltitude
        };
    }

    // Where the view is pointing, for the page's readout ("Looking NE · 42° up"): the azimuth
    // and altitude of its middle (degrees), however it is rolled
    get viewAltAz() {
        return { azimuth: this.view.azimuth, altitude: this.view.altitude, fov: this.fov };
    }

    // The compass direction (degrees from north through east) and the altitude (degrees, never
    // more than 90) of the middle of the view, and how far the view is turned about its middle
    // from level (degrees, -180 to 180; 0 wherever the levelling has finished). Set the view
    // with setView().
    get azimuth() {
        return this.view.azimuth;
    }

    get altitude() {
        return this.view.altitude;
    }

    get roll() {
        return this.view.roll;
    }

    // ---- Following the phone --------------------------------------------------------------

    /* Turn the view as the phone is held (see the top of this file). `source` gives the camera's
     * orientation in the observer's local frame, from its orientation(target), which gives null
     * until it has one, and says with `north` whether that is from true north. The view goes
     * over to it smoothly from where it is. A phone that hasn't found north is taken to face the
     * way the view does to start with.
     */
    followDevice(source) {
        this.animation = null;
        this.stopMotion();
        this.keys.clear();
        this.device = source;
        this.deviceTurn = 0;
        this.deviceNorth = null;
        this.deviceEntry = prefersReducedMotion() ? null : { elapsed: 0, from: this.orientation.clone() };
    }

    // Stop following the phone, if the view was, and say so with a 'deviceend' event. The view
    // stays where it is, and is levelled from there as if it had been let go.
    stopFollowingDevice() {
        if (!this.device) return;
        this.device = null;
        this.deviceEntry = null;
        this.rested = 0;
        this.dispatchEvent({ type: 'deviceend' });
    }

    get followingDevice() {
        return this.device !== null;
    }

    // Turn the view toward the way the phone faces
    updateDevice(dt) {
        const target = this.device.orientation(_deviceView);
        if (target === null) return;
        const north = this.device.north;
        if (north !== this.deviceNorth) {
            // Lined up with north as the phone's compass has it, or without one (or before it
            // has found north) with the view as it was. A change from one to the other later
            // is a jump, which the view goes over to smoothly.
            this.deviceTurn = north ? 0
                : (viewAngles(target, _angles).azimuth - this.view.azimuth) * DEG;
            if (this.deviceNorth !== null && !prefersReducedMotion()) {
                this.deviceEntry = { elapsed: 0, from: this.orientation.clone() };
            }
            this.deviceNorth = north;
        }
        target.premultiply(_turn.setFromAxisAngle(Y_AXIS, this.deviceTurn));

        const entry = this.deviceEntry;
        if (entry) {
            entry.elapsed += dt;
            const t = Math.min(1, entry.elapsed / LOOK_SECONDS);
            this.orientation.copy(entry.from).slerp(target, easeInOutCubic(t));
            if (t === 1) this.deviceEntry = null;
        } else {
            this.orientation.slerp(target, 1 - Math.exp(-dt / DEVICE_SMOOTH_SECONDS));
        }
    }

    /* A drag while following the phone: turn the sky about the zenith so that the compass
     * direction of the point held is under the pointer, and keep that turn, to line the view up
     * with the real sky. Its height is the phone's to say. A point held near the zenith, or
     * moved to near it, has hardly any compass direction to go by, and doesn't turn it.
     */
    turnDevice(hold, clientX, clientY) {
        const under = this.localDirectionUnder(clientX, clientY, _direction);
        const held = hold.local;
        if (Math.hypot(under.x, under.z) < 0.05 || Math.hypot(held.x, held.z) < 0.05) return;
        // the turn about the zenith from the one to the other
        const angle = Math.atan2(under.z * held.x - under.x * held.z, under.x * held.x + under.z * held.z);
        spinAbout(this.orientation, Y_AXIS, angle);
        this.deviceTurn += angle;
        this.deviceEntry = null;
        hold.x = clientX;
        hold.y = clientY;
    }

    // ---- Per frame ------------------------------------------------------------------------

    // Call once per frame, after observer.update() and before anything reads the camera.
    update(deltaSeconds) {
        const dt = Math.min(Math.max(deltaSeconds, 0), 0.1); // a stalled frame doesn't fling the view

        // A phone turned on its side, or back upright, is a screen of the other shape: go to
        // the field of view that suits it, unless the user has zoomed to one of their own
        const screenFov = SkyViewControls.defaultFov(this.camera.aspect);
        if (screenFov !== this.screenFov) {
            if (this.fov === this.screenFov && this.targetFov === this.screenFov) {
                this.fov = this.targetFov = screenFov;
            }
            this.screenFov = screenFov;
        }

        this.rested = this.pointers.size > 0 ? 0 : this.rested + dt;

        if (this.device) {
            // the phone turns the view, as it is held; the keys only zoom
            this.updateDevice(dt);
            this.updateKeys(dt);
            this.updateZoom(dt);
            this.applyOrientation();
            return;
        }

        // how far (radians) the view turns of its own accord in this frame, and how far it was
        // rolled before it did
        const rolled = Math.abs(viewAngles(this.orientation, _angles).roll) * DEG;
        // (lookAt() keeps a view level on its way higher up than the levelling otherwise would)
        const turning = this.animation ? this.animation.level : 0;
        const moved = this.updateAnimation(dt) + this.updateKeys(dt) + this.updateInertia(dt);
        if (raiseTo(this.orientation, MIN_ALTITUDE)) {
            this.stopSinking();
        }
        this.updateLevel(dt, moved, rolled, turning);
        this.updateZoom(dt);
        this.applyOrientation();
    }

    // lookAt()'s turn: move the middle of the view to where it should be by now along its
    // path. Returns how far it moved (radians).
    updateAnimation(dt) {
        const a = this.animation;
        if (!a) return 0;
        a.elapsed += dt;
        const t = Math.min(1, a.elapsed / LOOK_SECONDS);
        const eased = easeInOutCubic(t);
        if (t === 1) {
            _onward.copy(a.to);
            this.animation = null;
        } else {
            // round in azimuth and up in altitude
            localDirection(a.fromAzimuth + a.turnAzimuth * eased,
                THREE.MathUtils.lerp(a.fromAltitude, a.toAltitude, eased), _onward);
            if (a.direct > 0 && a.angle > 1e-6) {
                // and straight there along the great circle
                const sine = Math.sin(a.angle);
                _direction.copy(a.from).multiplyScalar(Math.sin((1 - eased) * a.angle) / sine)
                    .addScaledVector(a.to, Math.sin(eased * a.angle) / sine);
                _onward.lerp(_direction, a.direct).normalize();
            }
        }
        const moved = viewDirection(this.orientation, _direction).angleTo(_onward);
        holdUnder(this.orientation, FORWARD, _onward, this.orientation);
        // Of the roll it has, take out the share that this step is of the time still to go (all
        // of it, with the last step), or less where it is going somewhere the levelling pulls
        // less. The shares start and end small, so the view turns about its middle gently.
        const levelled = THREE.MathUtils.smoothstep(t, 0, 1);
        const share = a.level * (levelled - a.levelled) / (1 - a.levelled);
        a.levelled = levelled;
        if (share > 0) {
            rollBy(this.orientation, -viewAngles(this.orientation, _angles).roll * DEG * Math.min(share, 1));
        }
        return moved;
    }

    // The arrow keys pan by a share of the view's height per second; + and - zoom. Returns how
    // far the view turned (radians).
    updateKeys(dt) {
        if (this.keys.size === 0) return 0;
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
        if (this.device) x = y = 0;
        const step = KEY_PAN_RATE * this.fov * dt * DEG;
        if (x !== 0) {
            // Left and right turn the view about the zenith, east for right. A degree of that
            // is shorter on the sky the higher up it is.
            const altitude = viewAngles(this.orientation, _angles).altitude;
            spinAbout(this.orientation, Y_AXIS, -x * step / Math.max(Math.cos(altitude * DEG), 0.25));
        }
        if (y !== 0) {
            // Up and down tip it toward the zenith and away from it, about the level axis
            // across the view, which leaves it facing the same way and as level as it was.
            // Up stops at the zenith; down from there is down the screen.
            const altitude = viewAngles(this.orientation, _angles).altitude;
            spinAbout(this.orientation, levelAxis(this.orientation, _axis),
                Math.min(y * step, (90 - altitude) * DEG));
        }
        if (zoom !== 0) {
            this.zoomAnchor = null;
            this.targetFov = THREE.MathUtils.clamp(this.targetFov * Math.exp(zoom * KEY_ZOOM_RATE * dt),
                MIN_FOV, MAX_FOV);
        }
        return (Math.abs(x) + Math.abs(y)) * step;
    }

    // Coasting: carry on turning at the rate the drag left off at, which falls away. Returns
    // how far the view turned (radians).
    updateInertia(dt) {
        const v = this.velocity;
        const rate = v.length();
        if (rate === 0) return 0;
        spinAbout(this.orientation, _axis.copy(v).divideScalar(rate), rate * dt);

        v.multiplyScalar(Math.exp(-dt / INERTIA_SECONDS));
        if (this.viewSpeed(v) < MIN_INERTIA_SPEED * this.fov) {
            v.set(0, 0, 0);
        }
        return rate * dt;
    }

    // The view has been stopped at its lowest: coasting carries it no lower
    stopSinking() {
        const v = this.velocity;
        if (v.lengthSq() === 0) return;
        // turning about the level axis across the view tips it up, or (backwards) down
        const tipping = v.dot(levelAxis(this.orientation, _axis));
        if (tipping < 0) v.addScaledVector(_axis, -tipping);
    }

    /* Level the view: take out some of its roll, as hard as the view is low (see the top of
     * this file). `moved` is how far (radians) the view turned of its own accord in this frame,
     * coasting, to the keys or to lookAt(), and `rolled` how much roll it had before it did.
     *
     * With nothing held, the view turns about its own middle, which stays where it is. Whatever
     * roll its own movement has just added is taken out at once (up to LEVEL_GRIP times as far
     * as it moved), which keeps a view that started level exactly level as it coasts or is
     * turned by lookAt() (`turning` is how far lookAt() has that done above where the levelling
     * pulls, see levelTurn(); it takes care of the rest of the roll itself, at its own pace, so
     * that is left to it). The roll it had already is taken out a moment's worth at a time
     * (levellingStep), which is what rights a view that was left rolled, at its own pace. A view
     * that is the right way up starts on that at once. One that is on its side or upside down
     * waits LEVEL_PAUSE after the pointer was last down, and comes up to speed over as long
     * again: a press in that time, or while it is turning round, holds it as it is. For someone
     * who has asked for less motion it is level at once.
     *
     * With the sky held (a drag or a pinch), the view turns about the held point instead, toward
     * the nearest level view that keeps it under the pointer (levelSpin), if there is one;
     * follow() does the same as the pointer moves.
     */
    updateLevel(dt, moved, rolled = 0, turning = 0) {
        const view = viewAngles(this.orientation, _angles);
        const pull = levelPull(view.altitude);
        const kept = Math.max(pull, Math.min(turning, levelTurn(view.altitude)));
        if (kept === 0) return;

        const roll = view.roll * DEG;
        const size = Math.abs(roll);
        const hold = this.grab ?? this.pinch;
        if (hold) {
            const { spin, purchase } = levelSpin(this.orientation, hold.local, _level);
            if (!(Math.abs(spin) > LEVEL) || prefersReducedMotion()) return;
            // no faster about the held point than it would turn about its middle if let go
            const turn = Math.sign(spin) * Math.min(Math.abs(spin), levellingStep(size,
                pull * uprightness(roll) * grip(purchase), dt, LEVEL_SECONDS, LEVEL_MAX_RATE * DEG));
            spinAbout(this.orientation, hold.local, turn);
            spinAbout(hold.base, hold.local, turn);
            if (raiseTo(this.orientation, MIN_ALTITUDE)) {
                this.takeHoldAgain(hold, this.cameraRay(hold.x, hold.y, _ray));
            }
            return;
        }

        if (size <= LEVEL) return;
        const upright = uprightness(roll);
        const ready = upright + (1 - upright) * THREE.MathUtils.smoothstep(this.rested, LEVEL_PAUSE, 2 * LEVEL_PAUSE);
        const step = prefersReducedMotion() ? size
            : Math.min(Math.max(size - rolled, 0), kept * upright * LEVEL_GRIP * moved)
                + levellingStep(size, pull * ready * (1 - turning), dt, LEVEL_SECONDS, LEVEL_MAX_RATE * DEG);
        if (size - step < NEARLY_LEVEL) {
            levelOrientation(view.azimuth, view.altitude, this.orientation);
        } else {
            rollBy(this.orientation, -Math.sign(roll) * step);
        }
    }

    // The wheel and the keys set targetFov; the view eases toward it, keeping the point under
    // the cursor (for the wheel) where it is
    updateZoom(dt) {
        if (this.fov === this.targetFov) return;
        const t = 1 - Math.exp(-dt / ZOOM_EASE_SECONDS);
        // ease in the logarithm, so zooming in and out feel the same
        let fov = Math.exp(THREE.MathUtils.lerp(Math.log(this.fov), Math.log(this.targetFov), t));
        if (Math.abs(fov / this.targetFov - 1) < 1e-3) fov = this.targetFov;
        this.setFov(fov);
        if (this.zoomAnchor && !this.grab) {
            const anchor = this.zoomAnchor;
            // from where the view is now (the keys may have turned it since the last frame)
            anchor.base.copy(this.orientation);
            this.follow(anchor, anchor.x, anchor.y);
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

    // camera.quaternion = observer.frame * orientation
    applyOrientation() {
        this.applyFov();
        viewAngles(this.orientation, this.view);
        this.camera.quaternion.copy(this.observer.frame).multiply(this.orientation);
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
        return this.cameraRay(clientX, clientY, target).applyQuaternion(this.orientation);
    }

    // Take hold of the sky under a point of the canvas: { local, x, y, base }, the direction
    // held (observer's local frame), where the pointer is, and the orientation that the view's
    // turns are worked out from while it is held (see holdUnder in skyViewRotation.js)
    hold(clientX, clientY) {
        return {
            local: this.localDirectionUnder(clientX, clientY, new THREE.Vector3()),
            x: clientX,
            y: clientY,
            base: this.orientation.clone()
        };
    }

    /* Keep a held point of the sky (see hold()) under the pointer, which has moved to a point of
     * the canvas, or under which the sky has moved because the field of view changed (a pinch,
     * the wheel).
     *
     * The view turns by the smallest rotation that puts the point there, and then about the
     * point, which keeps it there, toward level: as far as it takes where the levelling pulls
     * fully, but no further than LEVEL_GRIP times as far as the pointer moved (see the top of
     * this file). If that would take the middle of the view below MIN_ALTITUDE it stops there,
     * and the sky is picked up again where it is, so that the drag carries on from there.
     *
     * Where turning about the point has little or no purchase on the roll (a point high in the
     * sky is held, or ends up as the wheel zooms out, further to the side than a level view can
     * show it), then low in the sky, where the view is otherwise kept level, whatever roll
     * keeping the point there has added is taken out about the middle of the view instead, as
     * far as it would have been about the point, and the point slips from under the pointer
     * rather than the horizon tipping. That fades out by half way up to LEVEL_NONE_ABOVE: higher
     * than that the point is always kept where it is.
     */
    follow(hold, clientX, clientY) {
        const orientation = this.orientation;
        const rolled = Math.abs(viewAngles(orientation, _angles).roll) * DEG;
        const ray = this.cameraRay(clientX, clientY, _ray);
        // how far the held point is from the pointer: how far the pointer moved over the sky
        const moved = _direction.copy(ray).applyQuaternion(orientation).angleTo(hold.local);
        holdUnder(hold.base, ray, hold.local, orientation);

        const { spin, purchase } = levelSpin(orientation, hold.local, _level);
        const held = grip(purchase);
        if (Math.abs(spin) > LEVEL) {
            const view = viewAngles(orientation, _angles);
            const limit = LEVEL_GRIP * held * levelPull(view.altitude) * uprightness(view.roll * DEG) * moved;
            const turn = THREE.MathUtils.clamp(spin, -limit, limit);
            spinAbout(orientation, hold.local, turn);
            // the base is turned with it, so the next position is worked out from the same turn
            spinAbout(hold.base, hold.local, turn);
        }
        if (held < 1) {
            const view = viewAngles(orientation, _angles);
            const roll = view.roll * DEG;
            const low = levelWeight(view.altitude, LEVEL_FULL_BELOW, (LEVEL_FULL_BELOW + LEVEL_NONE_ABOVE) / 2);
            const step = Math.min(Math.abs(roll) - rolled, LEVEL_GRIP * (1 - held) * low * uprightness(roll) * moved);
            if (step > LEVEL) {
                rollBy(orientation, -Math.sign(roll) * step);
                this.takeHoldAgain(hold, ray);
            }
        }

        hold.x = clientX;
        hold.y = clientY;
        if (raiseTo(orientation, MIN_ALTITUDE)) {
            this.takeHoldAgain(hold, ray);
        }
    }

    // Hold what is now under the pointer (along a ray of the camera) instead, after the view
    // was kept from following the point that was held
    takeHoldAgain(hold, ray) {
        hold.local.copy(ray).applyQuaternion(this.orientation);
        hold.base.copy(this.orientation);
    }

    // ---- Pointer input --------------------------------------------------------------------

    onPointerDown(event) {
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
            this.grab = this.hold(press.x, press.y);
            this.grab.pointerId = event.pointerId;
            this.samples.length = 0;
        }
        if (this.grab && this.grab.pointerId === event.pointerId && this.device) {
            this.turnDevice(this.grab, event.clientX, event.clientY);
            this.applyOrientation();
        } else if (this.grab && this.grab.pointerId === event.pointerId) {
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
                this.grab = this.hold(remaining.x, remaining.y);
                this.grab.pointerId = id;
                this.samples.length = 0;
                return;
            }
        } else if (this.grab && this.grab.pointerId === event.pointerId && event.type === 'pointerup'
            && !this.device) {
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

    // Stop coasting and zooming (but not an animation, or the levelling)
    stopMotion() {
        this.velocity.set(0, 0, 0);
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
        this.pinch = this.hold(x, y);
        this.pinch.spread = spread;
        this.pinch.tanHalfFov = Math.tan(this.fov * DEG / 2);
    }

    // The sky between the fingers stretches with them: the tangent of the half field of view
    // (which is what sets the scale on screen) shrinks as they spread, and the point between
    // them stays between them
    movePinch() {
        const pinch = this.pinch;
        const { spread, x, y } = this.fingers();
        const tanHalf = pinch.tanHalfFov * pinch.spread / spread;
        this.setFov(2 * Math.atan(tanHalf) / DEG);
        this.targetFov = this.fov;
        // (following the phone, the sky turns with the phone, not the fingers)
        if (!this.device) this.follow(pinch, x, y);
        this.applyOrientation();
    }

    recordSample() {
        const now = performance.now();
        this.samples.push({ time: now, orientation: this.orientation.clone() });
        while (this.samples.length > 2 && now - this.samples[0].time > VELOCITY_WINDOW_MS) {
            this.samples.shift();
        }
    }

    // How fast the view was turning over the last moment of the drag, and about what axis, to
    // coast on at. Low down, where a drag across turns the view about the zenith, so does the
    // coasting; near the zenith it carries straight on, over the top if that is the way.
    startInertia() {
        const samples = this.samples;
        const now = performance.now();
        if (samples.length < 2 || now - samples[samples.length - 1].time > MAX_REST_MS) return;
        const first = samples[0];
        const last = samples[samples.length - 1];
        const seconds = (last.time - first.time) / 1000;
        if (seconds <= 0) return;
        // the turn from the first to the last, in the local frame: last * first^-1
        _turn.copy(first.orientation).invert().premultiply(last.orientation);
        if (_turn.w < 0) _turn.set(-_turn.x, -_turn.y, -_turn.z, -_turn.w);
        const sine = Math.hypot(_turn.x, _turn.y, _turn.z);
        if (sine < 1e-12) return;
        const rate = 2 * Math.atan2(sine, _turn.w) / seconds;
        const v = this.velocity.set(_turn.x, _turn.y, _turn.z).multiplyScalar(rate / sine);
        const speed = this.viewSpeed(v);
        const max = MAX_INERTIA_SPEED * this.fov;
        if (speed > max) {
            v.multiplyScalar(max / speed);
        }
        if (Math.min(speed, max) < MIN_INERTIA_SPEED * this.fov) {
            v.set(0, 0, 0);
        }
    }

    // How fast (degrees of sky per second) the middle of the view moves when the view turns at
    // a rate (radians per second about an axis in the local frame): near the zenith a fast turn
    // about it takes the middle of the view a short way on the sky
    viewSpeed(velocity) {
        return _direction.copy(FORWARD).applyQuaternion(this.orientation).cross(velocity).length() / DEG;
    }

    // ---- Wheel and keyboard ---------------------------------------------------------------

    onWheel(event) {
        event.preventDefault();
        // pixels, whatever unit the device scrolls in
        const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
        const delta = THREE.MathUtils.clamp(event.deltaY * scale, -400, 400);
        this.animation = null;
        this.velocity.set(0, 0, 0);
        this.targetFov = THREE.MathUtils.clamp(this.targetFov * Math.exp(delta * WHEEL_ZOOM_PER_PIXEL),
            MIN_FOV, MAX_FOV);
        // zoom about the point under the cursor, as it is when the wheel turns (following the
        // phone, about the middle of the view, which is where the phone points)
        this.rect = this.domElement.getBoundingClientRect();
        this.zoomAnchor = this.device ? null : this.hold(event.clientX, event.clientY);
    }

    onKeyDown(event) {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        const key = event.key;
        if (!(key in PAN_KEYS) && !ZOOM_IN_KEYS.has(key) && !ZOOM_OUT_KEYS.has(key)) return;
        event.preventDefault();
        this.animation = null;
        this.velocity.set(0, 0, 0);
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
