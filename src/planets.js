/* planets.js - positions, brightness and phase of the five naked-eye planets (Mercury,
 * Venus, Mars, Jupiter, Saturn) as seen from the center of the Earth, for drawing them on
 * the sky view.
 *
 * Frame: directions are returned in the ICRS/J2000 equatorial frame that the star map uses
 * (x toward RA 0h, z toward the north celestial pole; see skyCoords.js), as plain [x, y, z]
 * unit vectors. They are "astrometric": corrected for light time, but not for aberration,
 * nutation or precession, which is exactly how star catalog positions are given, so the
 * planets sit correctly among the stars of the J2000 star map.
 *
 * Method: each planet, and the Earth-Moon barycenter, moves on a Keplerian ellipse whose
 * elements drift slowly and linearly with time. That gives heliocentric positions in the
 * J2000 ecliptic frame; the planet minus the Earth is the geocentric vector. The planet is
 * taken at the time its light left it (one light-time iteration), and the result is
 * rotated from the ecliptic to the equator with the J2000 obliquity.
 *
 * Sources:
 *   Orbits      E. M. Standish (JPL), "Keplerian Elements for Approximate Positions of the
 *               Major Planets", fitted to JPL DE200. https://ssd.jpl.nasa.gov/planets/approx_pos.html
 *               Table 1 (1800-2050) is used for the Earth, Mercury, Venus and Mars in
 *               1800-2050; Tables 2a and 2b (3000 BC - 3000 AD) for those bodies outside
 *               that range, and for Jupiter and Saturn at all times. Table 2a is needed
 *               for 2050-2100, and Table 2b's extra terms, which model part of the "great
 *               inequality" (the 900-year tug of war between Jupiter and Saturn), make it
 *               the better table for those two planets even inside 1800-2050.
 *               Checked against published events (transits, elongations, oppositions):
 *               Mercury and Venus within ~1 arcmin, Mars ~1-3 arcmin at close
 *               oppositions (where any error is magnified), Jupiter and Saturn a few
 *               arcminutes.
 *   Earth       The Earth-Moon barycenter stands in for the Earth. The Earth wobbles
 *               ~4700 km around it each month, which moves Venus by up to ~25 arcsec near
 *               inferior conjunction and Mars by up to ~15 arcsec at a close opposition,
 *               and the outer planets by less than 2 arcsec.
 *   Magnitudes  A. Mallama and J. L. Hilton, "Computing apparent planetary magnitudes for
 *               The Astronomical Almanac", Astronomy and Computing 25 (2018) 10-24.
 *               Saturn includes the rings (their tilt toward the Earth is computed from the
 *               IAU pole of Saturn, Archinal et al. 2018). Mars leaves out the small
 *               (~0.1 mag) corrections for which face of the planet is turned toward us.
 *   Constants   J2000 obliquity 84381.406 arcsec (IAU 2006, as in skyCoords.js); light
 *               time for 1 au = 499.004784 s (IAU 2012 au); TT - UTC as in moonephemeris.js.
 */

const DEG = Math.PI / 180;
const ARCSEC = DEG / 3600;
const TWO_PI = 2 * Math.PI;

// TT - UTC = 32.184 s + 37 leap seconds. Constant since 2017-01-01; add 1 s here if the
// IERS ever announces another leap second. (Same constant as moonephemeris.js; the elements
// are in TDB, which differs from TT by under 2 ms.)
const TT_MINUS_UTC_SECONDS = 69.184;

// Mean obliquity of the ecliptic at J2000 (IAU 2006), the angle between the ecliptic frame
// of the elements and the equatorial frame of the star map.
const OBLIQUITY_J2000 = 84381.406 * ARCSEC;
const COS_OBLIQUITY = Math.cos(OBLIQUITY_J2000);
const SIN_OBLIQUITY = Math.sin(OBLIQUITY_J2000);

// Time light takes to cross one astronomical unit, in days.
const LIGHT_TIME_DAYS_PER_AU = 499.004784 / 86400;

// Kepler's equation is solved by Newton's method until the step is below this (radians).
const KEPLER_TOLERANCE = 1e-12;
const KEPLER_MAX_ITERATIONS = 20;

/* Orbital elements. Each set gives the value at J2000 and the rate per Julian century of
 *   a      semi-major axis (au)
 *   e      eccentricity
 *   I      inclination to the J2000 ecliptic (deg)
 *   L      mean longitude (deg)
 *   peri   longitude of perihelion (deg)
 *   node   longitude of the ascending node (deg)
 * and, for Jupiter and Saturn in Table 2b, the extra terms b, c, s, f (deg) added to the
 * mean anomaly as b T^2 + c cos(f T) + s sin(f T).
 *
 * recent:   JPL Table 1, fitted over 1800-2050. Used for the Earth and the inner planets
 *           in those years: it puts Mars about 4 arcmin closer to the truth at close
 *           oppositions than Table 2a does.
 * longTerm: JPL Tables 2a and 2b, fitted over 3000 BC - 3000 AD. Used outside 1800-2050,
 *           and always for Jupiter and Saturn, whose Table 2b terms make them several
 *           arcminutes better than Table 1 (which has no such terms) even inside its range.
 * Switching tables in 2050 moves the inner planets by up to about an arcminute.
 */
const RECENT_START_CENTURIES = -2;   // 1800-01-01
const RECENT_END_CENTURIES = 0.5;    // 2050-01-01

const EARTH_MOON_BARYCENTER = {
    recent: {
        a: [1.00000261, 0.00000562], e: [0.01671123, -0.00004392],
        I: [-0.00001531, -0.01294668], L: [100.46457166, 35999.37244981],
        peri: [102.93768193, 0.32327364], node: [0.0, 0.0]
    },
    longTerm: {
        a: [1.00000018, -0.00000003], e: [0.01673163, -0.00003661],
        I: [-0.00054346, -0.01337178], L: [100.46691572, 35999.37306329],
        peri: [102.93005885, 0.31795260], node: [-5.11260389, -0.24123856]
    }
};

// In the order of PLANETS.
const ORBITS = [
    { // Mercury
        recent: {
            a: [0.38709927, 0.00000037], e: [0.20563593, 0.00001906],
            I: [7.00497902, -0.00594749], L: [252.25032350, 149472.67411175],
            peri: [77.45779628, 0.16047689], node: [48.33076593, -0.12534081]
        },
        longTerm: {
            a: [0.38709843, 0.00000000], e: [0.20563661, 0.00002123],
            I: [7.00559432, -0.00590158], L: [252.25166724, 149472.67486623],
            peri: [77.45771895, 0.15940013], node: [48.33961819, -0.12214182]
        }
    },
    { // Venus
        recent: {
            a: [0.72333566, 0.00000390], e: [0.00677672, -0.00004107],
            I: [3.39467605, -0.00078890], L: [181.97909950, 58517.81538729],
            peri: [131.60246718, 0.00268329], node: [76.67984255, -0.27769418]
        },
        longTerm: {
            a: [0.72332102, -0.00000026], e: [0.00676399, -0.00005107],
            I: [3.39777545, 0.00043494], L: [181.97970850, 58517.81560260],
            peri: [131.76755713, 0.05679648], node: [76.67261496, -0.27274174]
        }
    },
    { // Mars
        recent: {
            a: [1.52371034, 0.00001847], e: [0.09339410, 0.00007882],
            I: [1.84969142, -0.00813131], L: [-4.55343205, 19140.30268499],
            peri: [-23.94362959, 0.44441088], node: [49.55953891, -0.29257343]
        },
        longTerm: {
            a: [1.52371243, 0.00000097], e: [0.09336511, 0.00009149],
            I: [1.85181869, -0.00724757], L: [-4.56813164, 19140.29934243],
            peri: [-23.91744784, 0.45223625], node: [49.71320984, -0.26852431]
        }
    },
    { // Jupiter
        recent: null,
        longTerm: {
            a: [5.20248019, -0.00002864], e: [0.04853590, 0.00018026],
            I: [1.29861416, -0.00322699], L: [34.33479152, 3034.90371757],
            peri: [14.27495244, 0.18199196], node: [100.29282654, 0.13024619],
            b: -0.00012452, c: 0.06064060, s: -0.35635438, f: 38.35125000
        }
    },
    { // Saturn
        recent: null,
        longTerm: {
            a: [9.54149883, -0.00003065], e: [0.05550825, -0.00032044],
            I: [2.49424102, 0.00451969], L: [50.07571329, 1222.11494724],
            peri: [92.86136063, 0.54179478], node: [113.63998702, -0.25015002],
            b: 0.00025899, c: -0.13434469, s: 0.87320147, f: 38.35125000
        }
    }
];

// North pole of Saturn (and of its rings) in ICRS, from the IAU WGCCRE report
// (Archinal et al. 2018): RA 40.589 deg, Dec 83.537 deg. Its slow drift is ignored.
const SATURN_POLE = (() => {
    const ra = 40.589 * DEG, dec = 83.537 * DEG;
    return [Math.cos(dec) * Math.cos(ra), Math.cos(dec) * Math.sin(ra), Math.sin(dec)];
})();

// Display colors: roughly what each planet looks like to the eye or in a small telescope,
// muted so that none of them looks like a UI highlight.
export const PLANETS = [
    { name: 'Mercury', color: '#b9ae9e' },  // grey-tan
    { name: 'Venus', color: '#fff3df' },    // warm near-white
    { name: 'Mars', color: '#e57a4e' },     // warm orange-red
    { name: 'Jupiter', color: '#f0e3c8' },  // cream
    { name: 'Saturn', color: '#e6d29c' }    // pale gold
];

/* --------------------------------------------------------------------------- time */

// Julian centuries of Terrestrial Time since J2000.0 (2000-01-01 12:00 TT).
function centuriesSinceJ2000(date) {
    const days = (date.getTime() / 1000 + TT_MINUS_UTC_SECONDS) / 86400 + 2440587.5 - 2451545.0;
    return days / 36525;
}

/* ------------------------------------------------------------------------ orbits */

// Angle reduced to the range -pi..pi.
function wrapAngle(a) {
    return a - TWO_PI * Math.floor((a + Math.PI) / TWO_PI);
}

// Eccentric anomaly E for mean anomaly M (radians): solves M = E - e sin E by Newton's
// method, starting from E = M + e sin M as the JPL document suggests.
function solveKepler(M, e) {
    let E = M + e * Math.sin(M);
    for (let i = 0; i < KEPLER_MAX_ITERATIONS; i++) {
        const step = (M - (E - e * Math.sin(E))) / (1 - e * Math.cos(E));
        E += step;
        if (Math.abs(step) < KEPLER_TOLERANCE) {
            break;
        }
    }
    return E;
}

// The element set to use for a body at time T (see the comment on the tables).
function elementsAt(body, T) {
    if (body.recent && T >= RECENT_START_CENTURIES && T < RECENT_END_CENTURIES) {
        return body.recent;
    }
    return body.longTerm;
}

// Heliocentric position (au) in the J2000 ecliptic frame of a body, T Julian centuries
// (TT) after J2000. Written into out[0..2], which is returned.
function heliocentricPosition(body, T, out) {
    const orbit = elementsAt(body, T);
    const a = orbit.a[0] + orbit.a[1] * T;
    const e = orbit.e[0] + orbit.e[1] * T;
    const I = (orbit.I[0] + orbit.I[1] * T) * DEG;
    const L = orbit.L[0] + orbit.L[1] * T;
    const peri = orbit.peri[0] + orbit.peri[1] * T;
    const node = (orbit.node[0] + orbit.node[1] * T) * DEG;

    // Mean anomaly, with Table 2b's extra terms for Jupiter and Saturn.
    let M = L - peri;
    if (orbit.f !== undefined) {
        const fT = orbit.f * T * DEG;
        M += orbit.b * T * T + orbit.c * Math.cos(fT) + orbit.s * Math.sin(fT);
    }
    const E = solveKepler(wrapAngle(M * DEG), e);

    // Position in the plane of the orbit, x toward perihelion.
    const xOrbit = a * (Math.cos(E) - e);
    const yOrbit = a * Math.sqrt(1 - e * e) * Math.sin(E);

    // Turn by the argument of perihelion, tilt by the inclination, turn by the node.
    const w = peri * DEG - node;
    const cosW = Math.cos(w), sinW = Math.sin(w);
    const cosN = Math.cos(node), sinN = Math.sin(node);
    const cosI = Math.cos(I), sinI = Math.sin(I);
    out[0] = (cosW * cosN - sinW * sinN * cosI) * xOrbit + (-sinW * cosN - cosW * sinN * cosI) * yOrbit;
    out[1] = (cosW * sinN + sinW * cosN * cosI) * xOrbit + (-sinW * sinN + cosW * cosN * cosI) * yOrbit;
    out[2] = sinW * sinI * xOrbit + cosW * sinI * yOrbit;
    return out;
}

/* -------------------------------------------------------------------- magnitudes
 * Each function gives the magnitude the planet would have 1 au from both the Sun and the
 * observer, at phase angle alpha (degrees): the Sun-planet-Earth angle. The apparent
 * magnitude adds 5 log10(r * delta) for the real distances.
 */

function mercuryMagnitude(alpha) {
    return -0.613 + alpha * (6.3280e-02 + alpha * (-1.6336e-03 + alpha * (3.3644e-05
        + alpha * (-3.4265e-07 + alpha * (1.6893e-09 + alpha * -3.0334e-12)))));
}

function venusMagnitude(alpha) {
    if (alpha <= 163.7) {
        return -4.384 + alpha * (-1.044e-03 + alpha * (3.687e-04 + alpha * (-2.814e-06
            + alpha * 8.938e-09)));
    }
    // Close to inferior conjunction, sunlight scattered forward by the cloud tops.
    return 236.05828 + alpha * (-2.81914 + alpha * 8.39034e-03);
}

function marsMagnitude(alpha) {
    if (alpha <= 50) {
        return -1.601 + alpha * (2.267e-02 - alpha * 1.302e-04);
    }
    return -0.367 + alpha * (-0.02573 + alpha * 3.445e-04);
}

// Seen from the Earth, Jupiter's phase angle never exceeds 12 deg, the formula's limit.
function jupiterMagnitude(alpha) {
    return -9.395 + alpha * (-3.7e-04 + alpha * 6.16e-04);
}

// Saturn with its rings; ringTilt is the angle (radians) between the ring plane and the
// line of sight. The rings brighten Saturn by up to ~0.5 mag when fully open; the fit holds
// for alpha <= 6.5 deg and tilts up to 27 deg, which covers every view from the Earth.
function saturnMagnitude(alpha, ringTilt) {
    const sinTilt = Math.sin(Math.min(Math.abs(ringTilt), 27 * DEG));
    return -8.914 - 1.825 * sinTilt + 0.026 * alpha - 0.378 * sinTilt * Math.exp(-2.25 * alpha);
}

/* ---------------------------------------------------------------------- planets */

// Scratch vectors, reused on every call to keep the per-frame cost down.
const _earth = new Float64Array(3);
const _planet = new Float64Array(3);

/**
 * Where the five naked-eye planets appear from the center of the Earth.
 *
 * @param {Date} date - UTC time, e.g. the scene time from viewer.js
 * @returns {{name: string, direction: number[], distanceAu: number, magnitude: number,
 *   phase: number}[]} one entry per planet, in the order of PLANETS:
 *   direction: geocentric unit vector [x, y, z] in J2000 equatorial (ICRS) axes, x toward
 *     RA 0h and z toward the north celestial pole, corrected for light time;
 *   distanceAu: distance from the Earth's center in au (when the light left the planet);
 *   magnitude: apparent visual magnitude (Mallama & Hilton 2018; Saturn with rings);
 *   phase: illuminated fraction of the disk, 0 (new) to 1 (full).
 */
export function getPlanetPositions(date) {
    const T = centuriesSinceJ2000(date);
    const earth = heliocentricPosition(EARTH_MOON_BARYCENTER, T, _earth);
    const results = new Array(ORBITS.length);

    for (let i = 0; i < ORBITS.length; i++) {
        const body = ORBITS[i];

        // Where the planet is now, then where it was when the light we see left it.
        // One iteration is enough: the second changes the time by well under a second.
        let p = heliocentricPosition(body, T, _planet);
        const geometricDistance = Math.hypot(p[0] - earth[0], p[1] - earth[1], p[2] - earth[2]);
        const lightTime = geometricDistance * LIGHT_TIME_DAYS_PER_AU / 36525;
        p = heliocentricPosition(body, T - lightTime, _planet);

        // Geocentric vector, J2000 ecliptic.
        const gx = p[0] - earth[0], gy = p[1] - earth[1], gz = p[2] - earth[2];
        const distance = Math.hypot(gx, gy, gz);
        const sunDistance = Math.hypot(p[0], p[1], p[2]);

        // Ecliptic -> equatorial: a rotation about the x axis (the equinox) by the obliquity.
        const direction = [
            gx / distance,
            (gy * COS_OBLIQUITY - gz * SIN_OBLIQUITY) / distance,
            (gy * SIN_OBLIQUITY + gz * COS_OBLIQUITY) / distance
        ];

        // Phase angle at the planet, between the directions to the Sun (-p) and to the
        // Earth (-g). The lit fraction of the disk follows from it.
        const cosAlpha = Math.max(-1, Math.min(1,
            (p[0] * gx + p[1] * gy + p[2] * gz) / (sunDistance * distance)));
        const alpha = Math.acos(cosAlpha) / DEG;
        const phase = (1 + cosAlpha) / 2;

        let absolute;
        switch (i) {
            case 0: absolute = mercuryMagnitude(alpha); break;
            case 1: absolute = venusMagnitude(alpha); break;
            case 2: absolute = marsMagnitude(alpha); break;
            case 3: absolute = jupiterMagnitude(alpha); break;
            default: {
                // Tilt of the rings toward the Earth: the Earth's latitude as seen from
                // Saturn, measured from its equator (the ring plane).
                const sinTilt = -(SATURN_POLE[0] * direction[0] + SATURN_POLE[1] * direction[1]
                    + SATURN_POLE[2] * direction[2]);
                absolute = saturnMagnitude(alpha, Math.asin(sinTilt));
            }
        }

        results[i] = {
            name: PLANETS[i].name,
            direction,
            distanceAu: distance,
            magnitude: absolute + 5 * Math.log10(sunDistance * distance),
            phase
        };
    }
    return results;
}
