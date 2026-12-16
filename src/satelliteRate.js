/* satelliteRate.js - how often the satellites' positions are worked out.
 *
 * The workers (satelliteWorker.js) propagate every displayed satellite again and again, at a
 * rate the page sets (SatelliteGroupMap.setUpdateRate): DEFAULT_RATE times a second unless it
 * says otherwise, which is as often as most screens draw, and what the globe keeps to. For
 * Starlink, 11,000 satellites, each update is some 3 ms of a fast core and several times that
 * on a phone, which is far more than the sky view needs.
 *
 * The sky view doesn't draw a satellite where the last update put it: it carries it forward
 * from there to the time of the frame, along its velocity and curving under gravity
 * (satelliteSnapshot.js). What that step leaves out grows as the cube of how far it goes: for a
 * satellite on a circular orbit that turns at w radians a second, it is w^2 v t^3 / 6 after t
 * seconds at the speed v. So the sky view asks for no more updates than keep that from showing:
 *
 *     No satellite is drawn more than ERROR_PIXELS (CSS pixels) from where it is.
 *
 * How far that error shows on the screen depends, as does how fast the satellite moves across
 * it, on how close it passes and where in the view it is. Nothing in a low orbit goes faster
 * than FASTEST relative to the ground, and from a distance d that is at most FASTEST / d radians
 * a second across the sky. The closest satellites are those straight overhead, LOWEST_ORBIT up;
 * one seen lower in the sky is further away (nearestRange). On the screen a radian at the middle
 * of the view is height / (2 tan(fov / 2)) pixels, and toward the edges the flat projection
 * stretches that by up to 1 + tan^2 of the angle from the middle. fastestOnScreen() takes the
 * largest product of the two over the view: the fastest a satellite can cross the screen, in
 * pixels a second. Times w^2 t^3 / 6, with w for the lowest orbit, which turns fastest, that is
 * the most a satellite carried t seconds can be off, which reaches ERROR_PIXELS after
 *     t = cbrt(6 ERROR_PIXELS / (fastest w^2))
 * seconds of simulation time (snapshotSpan), and the rate is the clock's speed over that, kept
 * between MIN_RATE and DEFAULT_RATE. For the views the page opens with, on a phone or a laptop,
 * a snapshot lasts 40 to 55 seconds, so up to 30 times the real speed the rate is MIN_RATE,
 * once a second; at 5 min/s it is 6 to 8 updates a second, and at 1 hr/s the full 60.
 *
 * (The few satellites lower than LOWEST_ORBIT, which are days from burning up, can be drawn a
 * little further off for the seconds they are overhead: one 200 km up, 0.8 pixels.)
 *
 * The workers also pace themselves, whatever rate is asked for (pacedInterval): an update
 * never takes more than about a third of the time between one update and the next, so a
 * device too slow for the rate gets fewer updates instead of a core that never rests.
 */
import { GM_KM } from './satelliteSnapshot.js';

const DEG = Math.PI / 180;

// Updates a second when the page hasn't asked for another rate, and the most it can ask for
export const DEFAULT_RATE = 60;
// The fewest: once a second, which is all the views the page opens with need at the real
// speed. The workers take no fewer (satelliteWorker.js).
export const MIN_RATE = 1;
// Rates are rounded up to a power of 2^(1 / RATE_STEPS): 1, 1.19, 1.41, 1.68, 2, 2.38 and so
// on, so that zooming changes the rate a few times rather than every frame
const RATE_STEPS = 4;

// How far off a satellite may be drawn, at most (CSS pixels)
const ERROR_PIXELS = 0.5;
// The lowest orbit that lasts (km): Starlink's parking orbits are about this high
const LOWEST_ORBIT = 300;
// The most a satellite in a low orbit moves relative to a place on the ground (km/s): 7.7 in
// its orbit, against the 0.5 of the turning Earth for one going the other way
const FASTEST = 8;
const EARTH_RADIUS = 6371; // km
// How fast the lowest orbit turns, squared (radians^2 / s^2)
const LOWEST_TURN2 = GM_KM / (EARTH_RADIUS + LOWEST_ORBIT) ** 3;

// An update may take this share of the time from one update to the next, and no more
const PACE_SHARE = 1 / 3;

// The view is sampled at (2 * GRID + 1) squared points
const GRID = 2;

// Distance (km) to a satellite LOWEST_ORBIT up that is seen at the altitude with this sine: the
// nearest that anything in that direction can be
function nearestRange(sinAltitude) {
    const s = Math.max(sinAltitude, 0);
    const orbit = EARTH_RADIUS + LOWEST_ORBIT;
    return Math.sqrt(orbit * orbit - EARTH_RADIUS * EARTH_RADIUS * (1 - s * s)) - EARTH_RADIUS * s;
}

/* The most a satellite can move on the screen, in CSS pixels per second of the simulation's
 * time, anywhere in a view of the sky:
 *   altitude   of the middle of the view (degrees)
 *   fov        the vertical field of view (degrees)
 *   aspect     the view's width over its height
 *   height     the view's height in CSS pixels
 *   roll       how far the view is turned about its middle from level (degrees): none, except
 *              near the zenith and for a moment after the sky is dragged over it
 *              (skyViewControls.js)
 * In a level view a point's altitude depends only on how far up the screen it is; in a rolled
 * one, on how far it is along the direction on the screen that points up in the sky.
 */
export function fastestOnScreen(altitude, fov, aspect, height, roll = 0) {
    const tanY = Math.tan(fov * DEG / 2);
    const tanX = tanY * aspect;
    const pixelsPerRadian = height / (2 * tanY);
    const sinCenter = Math.sin(altitude * DEG);
    const cosCenter = Math.cos(altitude * DEG);
    const sinRoll = Math.sin(roll * DEG);
    const cosRoll = Math.cos(roll * DEG);

    let fastest = 0;
    for (let j = -GRID; j <= GRID; j++) {
        for (let i = -GRID; i <= GRID; i++) {
            const x = i / GRID * tanX;
            const y = j / GRID * tanY;
            fastest = Math.max(fastest, speedAt(x * x + y * y, x * sinRoll + y * cosRoll, sinCenter, cosCenter));
        }
    }
    // and at the zenith, where the satellites are closest, if it is in view: it is
    // cos / sin of the view's altitude up the sky from the middle
    if (sinCenter > 0 && Math.abs(cosCenter * sinRoll) <= tanX * sinCenter
        && Math.abs(cosCenter * cosRoll) <= tanY * sinCenter) {
        const rise = cosCenter / sinCenter;
        fastest = Math.max(fastest, speedAt(rise * rise, rise, sinCenter, cosCenter));
    }
    return fastest * pixelsPerRadian;
}

// The fastest a satellite can go at a point of a view, in radians a second as they are at the
// middle of the view: the nearest a satellite there can be, and how far the projection
// stretches the view there. The point is `rise` up the sky from the middle of the view, and
// the square of its distance from the middle is `distance2` (both in units of the distance to
// the screen).
function speedAt(distance2, rise, sinCenter, cosCenter) {
    const stretch = 1 + distance2;
    const sinAltitude = (sinCenter + rise * cosCenter) / Math.sqrt(stretch);
    return FASTEST / nearestRange(sinAltitude) * stretch;
}

// The rate rounded up to the next of the steps (RATE_STEPS)
function roundUp(rate) {
    return 2 ** (Math.ceil(Math.log2(rate) * RATE_STEPS) / RATE_STEPS);
}

// How long (seconds of simulation time) a satellite can be carried forward from its snapshot
// before it may be drawn ERROR_PIXELS off, in a view as fastestOnScreen takes it
export function snapshotSpan(altitude, fov, aspect, height, roll = 0) {
    return Math.cbrt(6 * ERROR_PIXELS / (fastestOnScreen(altitude, fov, aspect, height, roll) * LOWEST_TURN2));
}

// Updates a second for a view (as fastestOnScreen takes it) with the clock running at `speed`
// seconds of simulation a second. The page asks every frame, and in most frames neither has
// changed, so the last answer is kept.
const last = { speed: NaN, altitude: NaN, fov: NaN, aspect: NaN, height: NaN, roll: NaN, rate: DEFAULT_RATE };
export function satelliteUpdateRate(speed, altitude, fov, aspect, height, roll = 0) {
    if (speed === last.speed && altitude === last.altitude && fov === last.fov && aspect === last.aspect
        && height === last.height && roll === last.roll) {
        return last.rate;
    }
    const needed = Math.abs(speed) / snapshotSpan(altitude, fov, aspect, height, roll);
    // (written so that a view that can't be worked out, as before the page has a size, gets
    // the full rate)
    const rate = needed < DEFAULT_RATE
        ? Math.min(DEFAULT_RATE, Math.max(MIN_RATE, roundUp(needed)))
        : DEFAULT_RATE;
    last.speed = speed;
    last.altitude = altitude;
    last.fov = fov;
    last.aspect = aspect;
    last.height = height;
    last.roll = roll;
    last.rate = rate;
    return rate;
}

// The time (ms) a worker leaves from the start of one update to the start of the next, when
// the page asks for `rate` updates a second and an update is taking `cost` ms
export function pacedInterval(rate, cost) {
    return Math.max(1000 / rate, cost / PACE_SHARE);
}
