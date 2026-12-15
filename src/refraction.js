/*
 * Astronomical refraction: how much the air lifts the Sun (or anything outside it) above
 * where it truly is, as the eye sees it. Near the horizon the light crosses the most air on
 * the slant and is bent the most, about 34' (more than the Sun's whole width) at the
 * horizon as seen (29' for something truly at it), falling to 5' at 10 degrees and nothing
 * overhead. So the Sun is still seen whole
 * when it has truly just set, and its lower edge is lifted more than its upper one, which
 * squashes the low Sun into an oval.
 *
 * Saemundsson's formula (1986) for the standard atmosphere (10 °C, 1010 hPa), from the true
 * altitude, good to about 0.1' above the horizon. Below the horizon it no longer holds (it
 * runs back down to nothing past -3 degrees), and nothing of the Sun is seen there anyway:
 * its upper edge drops out of sight at about -0.9 degrees. The lift is held at its value at
 * -1.5 degrees, and fades out between there and -3, so the twilight after it, the sky's glow
 * worked out for the Sun where it truly is, is as it was.
 *
 * Everything that is drawn where it is seen is lifted by the one function, seenDirection: the
 * Sun (skyDome.js, and sun.js with the daylight hidden) and the Moon (skyview.js), so that the
 * two keep together low in the sky, in an eclipse, and over the sea they rise out of and set
 * into. The planets, the stars and the satellites are drawn where they truly are.
 *
 * Nothing here touches the DOM or three.js, so it can be tested with `npm test`.
 */

const DEG = Math.PI / 180;
const LOWEST = -1.5;

function saemundsson(altitude) {
    return 1.02 / Math.tan((altitude + 10.3 / (altitude + 5.11)) * DEG) / 60;
}

function smoothstep(a, b, x) {
    const t = Math.min(Math.max((x - a) / (b - a), 0), 1);
    return t * t * (3 - 2 * t);
}

// How far (degrees) the air lifts something at this true altitude (degrees)
export function refraction(altitude) {
    // (the formula goes just below nothing in the last tenth of a degree to the zenith)
    return Math.max(saemundsson(Math.max(altitude, LOWEST)), 0) * smoothstep(-3, LOWEST, altitude);
}

// Its altitude as seen (degrees), for its true altitude (degrees)
export function apparentAltitude(altitude) {
    return altitude + refraction(altitude);
}

// How much the air squashes something small at this true altitude (degrees) up and down: the
// rate the seen altitude changes with the true one (1 high in the sky; about 0.8 at the horizon)
export function flattening(altitude) {
    const step = 0.05;
    return Math.min((apparentAltitude(altitude + step) - apparentAltitude(altitude - step)) / (2 * step), 1);
}

// The direction something is seen in, for the direction it truly is in: turned straight up
// toward the zenith `up` by the lift. All are unit vectors, three.js's or anything with the
// same methods; `out` may be `direction` itself. Returns the true altitude (degrees).
export function seenDirection(direction, up, out) {
    const sine = Math.min(Math.max(direction.dot(up), -1), 1);
    const altitude = Math.asin(sine) / DEG;
    const lift = refraction(altitude) * DEG;
    // (the length of its part along the level horizon: none straight up, where nothing lifts)
    const level = Math.sqrt(1 - sine * sine);
    if (lift > 0 && level > 1e-6) {
        const angle = altitude * DEG + lift;
        out.copy(direction).addScaledVector(up, -sine)
            .multiplyScalar(Math.cos(angle) / level).addScaledVector(up, Math.sin(angle));
    } else {
        out.copy(direction);
    }
    return altitude;
}
