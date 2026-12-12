/* observer.js - where the viewer of the sky view (skyview.js) stands, and the frames that tie
 * the ground to the sky.
 *
 * The sky view uses the same scene as the satellites page: the Earth-centered inertial frame
 * that the satellites are propagated in (TEME, see moonephemeris.js), with the scene's axes
 * (x, y, z) = TEME (x, z, -y), in units of 6371 km / 5, so that the satellite workers' positions
 * can be drawn as they are. The Earth turns under it, so the observer is a point on the ground
 * that is carried around the +Y axis (the Earth's pole) by the Greenwich sidereal time, exactly
 * as earth.js turns the globe. The camera sits at that point.
 *
 * At the observer the ground defines a local frame:
 *   up     the zenith, along the normal to the WGS84 ellipsoid (geodetic latitude), which is
 *          what a plumb line and a level horizon follow
 *   north  toward the north pole along the horizon
 *   east   north x up, toward the rising stars
 * Azimuth is measured from north through east, altitude from the horizon up, as on a compass
 * and in every almanac.
 *
 * The stars are in J2000 (ICRS) coordinates, laid out in the "star map" world of skyCoords.js:
 * world = (x_icrs, z_icrs, -y_icrs). The satellites are in TEME, which has drifted from J2000
 * by precession (about 0.36 degrees by 2026) and nutation. celestialToScene() gives the rotation
 * between the two, which is applied to everything drawn from J2000 coordinates (the stars, the
 * constellation figures and the planets), so they line up with the satellites, the Moon and the
 * Sun to well under an arcminute.
 */
import * as THREE from 'three';
import gstime from './gstime.js';
import { getIcrfToTeme } from './moonephemeris.js';

const DEG = Math.PI / 180;

// Same km -> scene unit conversion as satelliteWorker.js and moon.js (Earth's radius of 5 = 6371 km)
export const KM_TO_SCENE = 5 / 6371;

// WGS84 ellipsoid
const WGS84_A = 6378.137;               // equatorial radius, km
const WGS84_F = 1 / 298.257223563;      // flattening
const WGS84_E2 = WGS84_F * (2 - WGS84_F); // first eccentricity squared

const Y_AXIS = new THREE.Vector3(0, 1, 0);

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

// The same TEME -> scene axes as satelliteWorker.js and moon.js
export function temeToScene(v, target = new THREE.Vector3()) {
    return target.set(v[0], v[2], -v[1]);
}

// Rotation that takes a direction in the star map's world (skyCoords.js, J2000) into the scene
// (TEME) at this time. Both frames lay their axes out the same way, so this is the J2000 -> TEME
// rotation (precession and nutation) written in scene axes.
const _icrfToTeme = new THREE.Matrix4();
export function celestialToScene(date, target = new THREE.Quaternion()) {
    const m = getIcrfToTeme(date);
    // scene = P * teme, teme = M * icrs, icrs = P^-1 * world, with P: (x, y, z) -> (x, z, -y).
    // P M P^-1 is M with its rows and columns permuted the same way, and the y ones negated.
    _icrfToTeme.set(
        m[0], m[2], -m[1], 0,
        m[6], m[8], -m[7], 0,
        -m[3], -m[5], m[4], 0,
        0, 0, 0, 1
    );
    return target.setFromRotationMatrix(_icrfToTeme);
}

export class Observer {
    constructor(latitude = 34.2, longitude = -118.17, height = 0) {
        // geodetic latitude and longitude (degrees, north and east positive), height (km)
        this.latitude = latitude;
        this.longitude = longitude;
        this.height = height;

        // Earth-fixed position (scene units) and local axes, at a sidereal time of zero
        this.fixedPosition = new THREE.Vector3();
        this.fixedUp = new THREE.Vector3();
        this.fixedNorth = new THREE.Vector3();
        this.fixedEast = new THREE.Vector3();

        // The same, turned with the Earth to the time of the last update()
        this.position = new THREE.Vector3();
        this.up = new THREE.Vector3();
        this.north = new THREE.Vector3();
        this.east = new THREE.Vector3();
        this.siderealTime = 0;
        // the Earth's turn about +Y at that time
        this.rotation = new THREE.Quaternion();
        // the local frame's orientation in the scene: x east, y up, z south (so -z is north),
        // the way three.js cameras look down -z with +y up
        this.frame = new THREE.Quaternion();
        this._basis = new THREE.Matrix4();
        this._south = new THREE.Vector3();

        this.setLocation(latitude, longitude, height);
    }

    setLocation(latitude, longitude, height = this.height) {
        this.latitude = THREE.MathUtils.clamp(latitude, -90, 90);
        // keep the longitude within (-180, 180]
        this.longitude = ((longitude + 180) % 360 + 360) % 360 - 180;
        if (this.longitude === -180) this.longitude = 180;
        this.height = height;

        temeToScene(geodeticToEcef(this.latitude, this.longitude, this.height), this.fixedPosition)
            .multiplyScalar(KM_TO_SCENE);

        const lat = this.latitude * DEG;
        const lon = this.longitude * DEG;
        // the ellipsoid's normal, and the directions along the horizon, in TEME axes
        const up = [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];
        const north = [-Math.sin(lat) * Math.cos(lon), -Math.sin(lat) * Math.sin(lon), Math.cos(lat)];
        const east = [-Math.sin(lon), Math.cos(lon), 0];
        temeToScene(up, this.fixedUp);
        temeToScene(north, this.fixedNorth);
        temeToScene(east, this.fixedEast);

        this.applyRotation();
    }

    // Turn the observer with the Earth to this time
    update(date) {
        this.siderealTime = gstime(date);
        this.applyRotation();
    }

    applyRotation() {
        this.rotation.setFromAxisAngle(Y_AXIS, this.siderealTime);
        this.position.copy(this.fixedPosition).applyQuaternion(this.rotation);
        this.up.copy(this.fixedUp).applyQuaternion(this.rotation);
        this.north.copy(this.fixedNorth).applyQuaternion(this.rotation);
        this.east.copy(this.fixedEast).applyQuaternion(this.rotation);
        this._south.copy(this.north).negate();
        this._basis.makeBasis(this.east, this.up, this._south);
        this.frame.setFromRotationMatrix(this._basis);
    }

    // Unit vector in the scene toward an azimuth and altitude (degrees)
    directionAt(azimuthDeg, altitudeDeg, target = new THREE.Vector3()) {
        const az = azimuthDeg * DEG;
        const alt = altitudeDeg * DEG;
        const horizontal = Math.cos(alt);
        return target.copy(this.north).multiplyScalar(horizontal * Math.cos(az))
            .addScaledVector(this.east, horizontal * Math.sin(az))
            .addScaledVector(this.up, Math.sin(alt));
    }

    // Azimuth and altitude (degrees) of a direction in the scene, as { azimuth, altitude }.
    // The direction need not be a unit vector.
    altAz(direction, target = { azimuth: 0, altitude: 0 }) {
        const n = direction.dot(this.north);
        const e = direction.dot(this.east);
        const u = direction.dot(this.up);
        target.azimuth = ((Math.atan2(e, n) / DEG) + 360) % 360;
        target.altitude = Math.atan2(u, Math.hypot(n, e)) / DEG;
        return target;
    }

    // Altitude (degrees) of something at a position in the scene, seen from the observer
    altitudeOf(position) {
        const dx = position.x - this.position.x;
        const dy = position.y - this.position.y;
        const dz = position.z - this.position.z;
        const u = dx * this.up.x + dy * this.up.y + dz * this.up.z;
        return Math.asin(THREE.MathUtils.clamp(u / Math.hypot(dx, dy, dz), -1, 1)) / DEG;
    }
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
