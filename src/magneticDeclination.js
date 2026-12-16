/* magneticDeclination.js - how far a compass needle points from true north, for the phone's
 * compass that turns the sky view (deviceLook.js). A phone's compass finds magnetic north, which
 * is some way round from the true north the sky is laid out by: 11.5 degrees east of it at JPL,
 * 13 in Sydney, and more toward the magnetic poles. Uncorrected, the whole sky would be turned
 * by that much.
 *
 * The declination is worked out from the World Magnetic Model (WMM2025), from NOAA's National
 * Centers for Environmental Information and the British Geological Survey: the main field as a
 * sum of spherical harmonics up to degree 12, and how it changes each year, good from 2025 to
 * 2030 to within half a degree or so away from the magnetic poles. The coefficients below are
 * WMM2025.COF as published (https://www.ncei.noaa.gov/products/world-magnetic-model), and the
 * arithmetic is that of the model's technical report: the place is taken from geodetic to
 * geocentric coordinates, the field's north and east components summed there, and the north
 * one turned back to the geodetic horizon.
 */

const DEG = Math.PI / 180;

const EPOCH = 2025.0;
const DEGREE = 12;
// the model's reference radius, and the WGS84 ellipsoid (km)
const REFERENCE_RADIUS = 6371.2;
const SEMI_MAJOR_AXIS = 6378.137;
const FLATTENING = 1 / 298.257223563;
const ECCENTRICITY_SQUARED = FLATTENING * (2 - FLATTENING);

// n, m, g (nT), h (nT), and their rates of change (nT a year)
const COEFFICIENTS = [
    [1, 0, -29351.8, 0.0, 12.0, 0.0],
    [1, 1, -1410.8, 4545.4, 9.7, -21.5],
    [2, 0, -2556.6, 0.0, -11.6, 0.0],
    [2, 1, 2951.1, -3133.6, -5.2, -27.7],
    [2, 2, 1649.3, -815.1, -8.0, -12.1],
    [3, 0, 1361.0, 0.0, -1.3, 0.0],
    [3, 1, -2404.1, -56.6, -4.2, 4.0],
    [3, 2, 1243.8, 237.5, 0.4, -0.3],
    [3, 3, 453.6, -549.5, -15.6, -4.1],
    [4, 0, 895.0, 0.0, -1.6, 0.0],
    [4, 1, 799.5, 278.6, -2.4, -1.1],
    [4, 2, 55.7, -133.9, -6.0, 4.1],
    [4, 3, -281.1, 212.0, 5.6, 1.6],
    [4, 4, 12.1, -375.6, -7.0, -4.4],
    [5, 0, -233.2, 0.0, 0.6, 0.0],
    [5, 1, 368.9, 45.4, 1.4, -0.5],
    [5, 2, 187.2, 220.2, 0.0, 2.2],
    [5, 3, -138.7, -122.9, 0.6, 0.4],
    [5, 4, -142.0, 43.0, 2.2, 1.7],
    [5, 5, 20.9, 106.1, 0.9, 1.9],
    [6, 0, 64.4, 0.0, -0.2, 0.0],
    [6, 1, 63.8, -18.4, -0.4, 0.3],
    [6, 2, 76.9, 16.8, 0.9, -1.6],
    [6, 3, -115.7, 48.8, 1.2, -0.4],
    [6, 4, -40.9, -59.8, -0.9, 0.9],
    [6, 5, 14.9, 10.9, 0.3, 0.7],
    [6, 6, -60.7, 72.7, 0.9, 0.9],
    [7, 0, 79.5, 0.0, -0.0, 0.0],
    [7, 1, -77.0, -48.9, -0.1, 0.6],
    [7, 2, -8.8, -14.4, -0.1, 0.5],
    [7, 3, 59.3, -1.0, 0.5, -0.8],
    [7, 4, 15.8, 23.4, -0.1, 0.0],
    [7, 5, 2.5, -7.4, -0.8, -1.0],
    [7, 6, -11.1, -25.1, -0.8, 0.6],
    [7, 7, 14.2, -2.3, 0.8, -0.2],
    [8, 0, 23.2, 0.0, -0.1, 0.0],
    [8, 1, 10.8, 7.1, 0.2, -0.2],
    [8, 2, -17.5, -12.6, 0.0, 0.5],
    [8, 3, 2.0, 11.4, 0.5, -0.4],
    [8, 4, -21.7, -9.7, -0.1, 0.4],
    [8, 5, 16.9, 12.7, 0.3, -0.5],
    [8, 6, 15.0, 0.7, 0.2, -0.6],
    [8, 7, -16.8, -5.2, -0.0, 0.3],
    [8, 8, 0.9, 3.9, 0.2, 0.2],
    [9, 0, 4.6, 0.0, -0.0, 0.0],
    [9, 1, 7.8, -24.8, -0.1, -0.3],
    [9, 2, 3.0, 12.2, 0.1, 0.3],
    [9, 3, -0.2, 8.3, 0.3, -0.3],
    [9, 4, -2.5, -3.3, -0.3, 0.3],
    [9, 5, -13.1, -5.2, 0.0, 0.2],
    [9, 6, 2.4, 7.2, 0.3, -0.1],
    [9, 7, 8.6, -0.6, -0.1, -0.2],
    [9, 8, -8.7, 0.8, 0.1, 0.4],
    [9, 9, -12.9, 10.0, -0.1, 0.1],
    [10, 0, -1.3, 0.0, 0.1, 0.0],
    [10, 1, -6.4, 3.3, 0.0, 0.0],
    [10, 2, 0.2, 0.0, 0.1, -0.0],
    [10, 3, 2.0, 2.4, 0.1, -0.2],
    [10, 4, -1.0, 5.3, -0.0, 0.1],
    [10, 5, -0.6, -9.1, -0.3, -0.1],
    [10, 6, -0.9, 0.4, 0.0, 0.1],
    [10, 7, 1.5, -4.2, -0.1, 0.0],
    [10, 8, 0.9, -3.8, -0.1, -0.1],
    [10, 9, -2.7, 0.9, -0.0, 0.2],
    [10, 10, -3.9, -9.1, -0.0, -0.0],
    [11, 0, 2.9, 0.0, 0.0, 0.0],
    [11, 1, -1.5, 0.0, -0.0, -0.0],
    [11, 2, -2.5, 2.9, 0.0, 0.1],
    [11, 3, 2.4, -0.6, 0.0, -0.0],
    [11, 4, -0.6, 0.2, 0.0, 0.1],
    [11, 5, -0.1, 0.5, -0.1, -0.0],
    [11, 6, -0.6, -0.3, 0.0, -0.0],
    [11, 7, -0.1, -1.2, -0.0, 0.1],
    [11, 8, 1.1, -1.7, -0.1, -0.0],
    [11, 9, -1.0, -2.9, -0.1, 0.0],
    [11, 10, -0.2, -1.8, -0.1, 0.0],
    [11, 11, 2.6, -2.3, -0.1, 0.0],
    [12, 0, -2.0, 0.0, 0.0, 0.0],
    [12, 1, -0.2, -1.3, 0.0, -0.0],
    [12, 2, 0.3, 0.7, -0.0, 0.0],
    [12, 3, 1.2, 1.0, -0.0, -0.1],
    [12, 4, -1.3, -1.4, -0.0, 0.1],
    [12, 5, 0.6, -0.0, -0.0, -0.0],
    [12, 6, 0.6, 0.6, 0.1, -0.0],
    [12, 7, 0.5, -0.1, -0.0, -0.0],
    [12, 8, -0.1, 0.8, 0.0, 0.0],
    [12, 9, -0.4, 0.1, 0.0, -0.0],
    [12, 10, -0.2, -1.0, -0.1, -0.0],
    [12, 11, -1.3, 0.1, -0.0, 0.0],
    [12, 12, -0.7, 0.2, -0.1, -0.1],
];

// The coefficients by degree and order, as flat arrays indexed n * (n + 1) / 2 + m
const index = (n, m) => n * (n + 1) / 2 + m;
const SIZE = index(DEGREE, DEGREE) + 1;
const G = new Float64Array(SIZE);
const H = new Float64Array(SIZE);
const G_RATE = new Float64Array(SIZE);
const H_RATE = new Float64Array(SIZE);
for (const [n, m, g, h, gRate, hRate] of COEFFICIENTS) {
    const i = index(n, m);
    G[i] = g;
    H[i] = h;
    G_RATE[i] = gRate;
    H_RATE[i] = hRate;
}

// Scratch space: the Schmidt semi-normalized associated Legendre functions and their slopes
const P = new Float64Array(SIZE);
const DP = new Float64Array(SIZE);

// The year as a decimal, 2025.5 at the middle of 2025
export function decimalYear(date) {
    const year = date.getUTCFullYear();
    const start = Date.UTC(year, 0, 1);
    return year + (date.getTime() - start) / (Date.UTC(year + 1, 0, 1) - start);
}

/* The magnetic declination (degrees, east of true north positive) at a geodetic latitude and
 * longitude (degrees), a height above the ellipsoid (km) and a time (a Date): the true azimuth
 * a compass needle points to there. At the geographic poles, where there is no north to be
 * east of, it is the angle the model gives as the pole is neared along the meridian of the
 * longitude.
 */
export function magneticDeclination(latitude, longitude, date, height = 0) {
    const t = decimalYear(date) - EPOCH;

    // geodetic to geocentric: the distance from the Earth's center and the geocentric latitude
    const phi = latitude * DEG;
    const sinPhi = Math.sin(phi);
    const primeVertical = SEMI_MAJOR_AXIS / Math.sqrt(1 - ECCENTRICITY_SQUARED * sinPhi * sinPhi);
    const p = (primeVertical + height) * Math.cos(phi);
    const z = (primeVertical * (1 - ECCENTRICITY_SQUARED) + height) * sinPhi;
    const r = Math.hypot(p, z);
    const geocentric = Math.asin(z / r);
    const x = Math.sin(geocentric);
    // kept off zero, where the east component's division by it fails
    const c = Math.max(Math.cos(geocentric), 1e-9);

    // The Legendre functions of sin(geocentric latitude) and their slopes with that latitude,
    // up the diagonal and then up each order
    P[0] = 1;
    DP[0] = 0;
    for (let n = 1; n <= DEGREE; n++) {
        const k = n === 1 ? 1 : Math.sqrt((2 * n - 1) / (2 * n));
        const previous = index(n - 1, n - 1);
        P[index(n, n)] = k * c * P[previous];
        DP[index(n, n)] = k * (c * DP[previous] - x * P[previous]);
    }
    for (let m = 0; m < DEGREE; m++) {
        for (let n = m + 1; n <= DEGREE; n++) {
            const one = index(n - 1, m);
            const two = n - 2 >= m ? index(n - 2, m) : -1;
            const back = two < 0 ? 0 : Math.sqrt((n - 1) * (n - 1) - m * m);
            const scale = 1 / Math.sqrt(n * n - m * m);
            P[index(n, m)] = ((2 * n - 1) * x * P[one] - (two < 0 ? 0 : back * P[two])) * scale;
            DP[index(n, m)] = ((2 * n - 1) * (c * P[one] + x * DP[one]) - (two < 0 ? 0 : back * DP[two])) * scale;
        }
    }

    // the field's north and east components (nT) in the geocentric frame, and its downward one,
    // which the north one is turned back to the geodetic horizon with
    const lambda = longitude * DEG;
    let north = 0;
    let east = 0;
    let down = 0;
    const ratio = REFERENCE_RADIUS / r;
    let scale = ratio * ratio;
    for (let n = 1; n <= DEGREE; n++) {
        scale *= ratio;
        for (let m = 0; m <= n; m++) {
            const i = index(n, m);
            const g = G[i] + t * G_RATE[i];
            const h = H[i] + t * H_RATE[i];
            const cosine = Math.cos(m * lambda);
            const sine = Math.sin(m * lambda);
            const along = g * cosine + h * sine;
            north -= scale * along * DP[i];
            east += scale * m * (g * sine - h * cosine) * P[i];
            down -= scale * (n + 1) * along * P[i];
        }
    }
    east /= c;
    const tilt = geocentric - phi;
    const geodeticNorth = north * Math.cos(tilt) - down * Math.sin(tilt);
    return Math.atan2(east, geodeticNorth) / DEG;
}
