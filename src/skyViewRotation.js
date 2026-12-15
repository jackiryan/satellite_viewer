/* skyViewRotation.js - the arithmetic of turning the sky view (skyViewControls.js), kept apart
 * from the pointer and the page so that it can be tested on its own (test/skyViewRotation.test.js).
 *
 * The view is an orientation: a rotation, as a quaternion, from the camera's own axes (x right,
 * y up, looking down -z) to the observer's local frame (x east, y up, z south; observer.js).
 * Three angles describe it, and are worked out from it when something asks:
 *   azimuth    the compass direction of the middle of the view, from north through east
 *   altitude   of the middle of the view, from the horizon up
 *   roll       how far the view is turned about its own middle from level, counterclockwise as
 *              the viewer sees their own frame turn (so the horizon tips the other way)
 * so that
 *     orientation = Ry(-azimuth) * Rx(altitude) * Rz(roll)
 * A level view has no roll. Straight up, the azimuth and the roll run into one another (the
 * usual trouble with angles like these), which is why the orientation itself is what is kept.
 *
 * Three things are done to an orientation here:
 *   hold      turn it, by the smallest rotation there is, so that a direction in the sky shows
 *             under a point of the screen (holdUnder)
 *   level     take the roll out: by turning about the middle of the view (rollBy), which leaves
 *             the middle where it is, or by turning about a held direction (levelSpin and
 *             spinAbout), which leaves that direction under the pointer
 *   lift      tip it up to the lowest altitude the view may have (raiseTo)
 * levelWeight and levellingStep say how hard, and how fast, the levelling pulls.
 */
import { Quaternion, Vector3, MathUtils } from 'three';

const DEG = Math.PI / 180;

const X_AXIS = new Vector3(1, 0, 0);
const Y_AXIS = new Vector3(0, 1, 0);
const Z_AXIS = new Vector3(0, 0, 1);

const _turn = new Quaternion();
const _tilt = new Quaternion();
const _direction = new Vector3();
const _axis = new Vector3();
const _right = new Vector3();
const _up = new Vector3();
const _angles = { azimuth: 0, altitude: 0, roll: 0 };

// The level orientation that looks toward an azimuth and altitude (degrees):
// Ry(-azimuth) * Rx(altitude). Rx tips the view up from the horizon, and Ry then turns it east
// (clockwise seen from above).
export function levelOrientation(azimuth, altitude, target = new Quaternion()) {
    _turn.setFromAxisAngle(Y_AXIS, -azimuth * DEG);
    _tilt.setFromAxisAngle(X_AXIS, altitude * DEG);
    return target.copy(_turn).multiply(_tilt);
}

// The azimuth (0 to 360), altitude (-90 to 90) and roll (-180 to 180) of an orientation, in
// degrees. Looking straight up or down, where every azimuth is the same direction, the azimuth
// is the one a level view would have had on its way there (the compass direction at the bottom
// of the screen, looking up) and the roll is zero.
export function viewAngles(orientation, target = { azimuth: 0, altitude: 0, roll: 0 }) {
    const { x, y, z, w } = orientation;
    // the camera's axes in the local frame: the columns of the rotation's matrix
    const rightY = 2 * (x * y + w * z);
    const upX = 2 * (x * y - w * z);
    const upY = 1 - 2 * (x * x + z * z);
    const upZ = 2 * (y * z + w * x);
    // the middle of the view is along the camera's -z
    const forwardX = -2 * (x * z + w * y);
    const forwardY = 2 * (w * x - y * z);
    const forwardZ = 2 * (x * x + y * y) - 1;

    const level = Math.hypot(forwardX, forwardZ);
    target.altitude = Math.atan2(forwardY, level) / DEG;
    if (level > 1e-9) {
        target.azimuth = Math.atan2(forwardX, -forwardZ) / DEG;
        target.roll = Math.atan2(rightY, upY) / DEG;
    } else {
        // looking up, the top of the screen is behind the viewer; looking down, ahead of them
        const ahead = forwardY > 0 ? -1 : 1;
        target.azimuth = Math.atan2(ahead * upX, -ahead * upZ) / DEG;
        target.roll = 0;
    }
    target.azimuth = ((target.azimuth % 360) + 360) % 360;
    return target;
}

// The direction of the middle of the view, a unit vector in the local frame
export function viewDirection(orientation, target = new Vector3()) {
    return target.set(0, 0, -1).applyQuaternion(orientation);
}

// Turn an orientation about a direction in the local frame (a unit vector) by an angle
// (radians), in place. Anything shown in that direction stays where it is on the screen.
export function spinAbout(orientation, axis, angle) {
    _turn.setFromAxisAngle(axis, angle);
    return orientation.premultiply(_turn).normalize();
}

// Turn an orientation about the middle of the view, in place: the roll grows by the angle
// (radians), and the middle of the view stays where it is
export function rollBy(orientation, angle) {
    _turn.setFromAxisAngle(Z_AXIS, angle);
    return orientation.multiply(_turn).normalize();
}

/* The orientation that shows a direction in the sky (`local`, a unit vector in the local frame)
 * along a ray of the camera (`ray`, a unit vector in the camera's frame: under some point of the
 * screen), reached from `base` by the smallest rotation that does it: the one about the axis
 * square to where the ray points now and where it should point, which turns the view no further
 * than the two are apart and doesn't twist it about either.
 *
 * A drag works every position of the pointer out from the same base, the orientation that the
 * drag began with, rather than from the step before. The view then depends on where the pointer
 * is and not on the way it came, so a pointer that returns to where it started returns the view,
 * however it wandered in between. (Step by step, a pointer going round in a circle would leave
 * the view turned by the area of sky it had circled.)
 *
 * `target` may be `base`.
 */
export function holdUnder(base, ray, local, target = new Quaternion()) {
    _direction.copy(ray).applyQuaternion(base);
    _turn.setFromUnitVectors(_direction, local);
    return target.copy(base).premultiply(_turn).normalize();
}

/* How to level an orientation by turning it about a direction it holds (`local`, a unit vector
 * in the local frame), which keeps the direction where it is on the screen. Gives
 * { spin, purchase }:
 *
 *   spin       how far to turn it (radians) to the nearest view that is the right way up and has
 *              no roll, or NaN if there is none. There is none where no level view shows the
 *              direction at that place on the screen at all (a point near the zenith held well
 *              to one side, say), and none where the only ones are upside down: the direction is
 *              held lower on the screen than a point that high in the sky can be shown, as after
 *              dragging the sky over the top.
 *   purchase   how much hold a turn about the direction has on the roll there, from 0 to 1: the
 *              cosine of the direction's altitude, times the cosine of how far round in azimuth
 *              it is from the way the level view faces. One over this is how many times as far
 *              as the pointer moves the view has to turn to stay level, so it is 1 for a point
 *              on the horizon straight ahead, 1/2 for one 60 degrees up, and falls to nothing as
 *              the point nears the zenith, or the edge of where a level view can show it: there
 *              the view would have to swing right round for the sake of a little roll.
 *
 * Turning by t about the direction g takes the camera's sideways axis r to
 *     r cos(t) + (g x r) sin(t) + g (g . r) (1 - cos(t))
 * and the view is level when that has no height: A cos(t) + B sin(t) + C = 0, below, which has
 * two answers, or none. The same goes for the camera's up axis, whose height says which way up
 * the view is. The purchase is the slope of that height at the answer.
 */
export function levelSpin(orientation, local, target = { spin: NaN, purchase: 0 }) {
    _right.copy(X_AXIS).applyQuaternion(orientation);
    _up.copy(Y_AXIS).applyQuaternion(orientation);
    const alongRight = local.dot(_right);
    const alongUp = local.dot(_up);
    const A = _right.y - local.y * alongRight;
    const B = local.z * _right.x - local.x * _right.z;
    const C = local.y * alongRight;
    const upA = _up.y - local.y * alongUp;
    const upB = local.z * _up.x - local.x * _up.z;
    const upC = local.y * alongUp;

    target.spin = NaN;
    target.purchase = 0;
    const swing = Math.hypot(A, B);
    // turning about the zenith changes no heights; and too high a point can't be shown level
    if (swing < 1e-12 || Math.abs(C) > swing) return target;

    const phase = Math.atan2(B, A);
    const offset = Math.acos(-C / swing);
    for (const answer of [phase + offset, phase - offset]) {
        // the short way round
        const turn = Math.atan2(Math.sin(answer), Math.cos(answer));
        const upright = upA * Math.cos(turn) + upB * Math.sin(turn) + upC > 1e-12;
        if (upright && !(Math.abs(turn) >= Math.abs(target.spin))) target.spin = turn;
    }
    if (!Number.isNaN(target.spin)) target.purchase = Math.sqrt(swing * swing - C * C);
    return target;
}

/* How hard the levelling pulls, from 0 (not at all) to 1 (fully), for a view whose middle is at
 * an altitude (degrees): fully up to `fullBelow`, not at all from `noneAbove` up, and easing
 * from the one to the other in between, without a step in it or in its slope at either end.
 */
export function levelWeight(altitude, fullBelow, noneAbove) {
    return 1 - MathUtils.smoothstep(altitude, fullBelow, noneAbove);
}

/* How far (in the units of `angle`, and no further than it) to take out an angle of roll in a
 * time dt (seconds), with the levelling pulling at `weight`: the roll falls by e every
 * `seconds` / weight, but never faster than `maxRate` * weight a second (in the units of
 * `angle`), so that a view that is far over turns back steadily rather than with a jerk.
 */
export function levellingStep(angle, weight, dt, seconds, maxRate) {
    const size = Math.abs(angle);
    return Math.min(size, size * (1 - Math.exp(-weight * dt / seconds)), weight * maxRate * dt);
}

// Tip an orientation up, in place, until the middle of the view is no lower than an altitude
// (degrees), about the level axis across the view, which changes neither the compass direction
// it faces nor its roll. Returns whether it had to.
export function raiseTo(orientation, minAltitude) {
    viewAngles(orientation, _angles);
    if (_angles.altitude >= minAltitude) return false;
    levelAxis(orientation, _axis);
    spinAbout(orientation, _axis, (minAltitude - _angles.altitude) * DEG);
    return true;
}

// The level axis across the view: a unit vector in the local frame, to the right of the way the
// view faces (for a level view, the camera's own sideways axis). Turning about it tips the view
// up. Looking straight up or down, it is the camera's sideways axis.
export function levelAxis(orientation, target = new Vector3()) {
    viewDirection(orientation, _direction);
    target.set(-_direction.z, 0, _direction.x);
    if (target.lengthSq() < 1e-18) {
        return target.copy(X_AXIS).applyQuaternion(orientation);
    }
    return target.normalize();
}
