/* frames.js - the conversions between the Earth's coordinates and the scene's that need nothing
 * but arithmetic: a place's Earth-fixed position, TEME to the scene's axes, km to scene units,
 * and a place or a compass direction as text.
 *
 * They are what observer.js (the sky view's observer, with the terrain around them) is built
 * on, in a module of their own so that the globe (groundMarker.js, moon.js) can use them
 * without loading the observer and the terrain code that comes with it.
 */
import * as THREE from 'three';

const DEG = Math.PI / 180;

// Same km -> scene unit conversion as satelliteWorker.js (Earth's radius of 5 = 6371 km)
export const KM_TO_SCENE = 5 / 6371;

// WGS84 ellipsoid
const WGS84_A = 6378.137;               // equatorial radius, km
const WGS84_F = 1 / 298.257223563;      // flattening
const WGS84_E2 = WGS84_F * (2 - WGS84_F); // first eccentricity squared

// Earth-fixed position (km) of a point at geodetic latitude and longitude (degrees) and height
// above the ellipsoid (km), in TEME's axes at a sidereal time of zero: x toward the prime meridian
// on the equator, y toward 90 degrees east, z toward the north pole.
export function geodeticToEcef(latitudeDeg, longitudeDeg, heightKm = 0) {
    const lat = latitudeDeg * DEG;
    const lon = longitudeDeg * DEG;
    const sinLat = Math.sin(lat);
    const cosLat = Math.cos(lat);
    // radius of curvature in the prime vertical
    const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
    return [
        (n + heightKm) * cosLat * Math.cos(lon),
        (n + heightKm) * cosLat * Math.sin(lon),
        (n * (1 - WGS84_E2) + heightKm) * sinLat
    ];
}

// The same TEME -> scene axes as satelliteWorker.js
export function temeToScene(v, target = new THREE.Vector3()) {
    return target.set(v[0], v[2], -v[1]);
}

// Compass point for an azimuth (degrees), to the nearest of 16
const COMPASS_POINTS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
export function compassPoint(azimuthDeg) {
    return COMPASS_POINTS[Math.round(((azimuthDeg % 360) + 360) % 360 / 22.5) % 16];
}

// Latitude and longitude as text, e.g. "34.20° N, 118.17° W"
export function formatLocation(latitude, longitude, digits = 2) {
    const lat = `${Math.abs(latitude).toFixed(digits)}° ${latitude >= 0 ? 'N' : 'S'}`;
    const lon = `${Math.abs(longitude).toFixed(digits)}° ${longitude >= 0 ? 'E' : 'W'}`;
    return `${lat}, ${lon}`;
}
