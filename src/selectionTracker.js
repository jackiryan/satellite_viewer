import * as THREE from 'three';
import { placeTooltip } from './hoverIntentHandler.js';

// How long the camera takes to turn toward a newly selected satellite
const FLIGHT_DURATION = 1500; // ms

// The camera ends up at least this many times farther from the Earth's center than the
// satellite, so satellites in high orbits (GPS, geostationary) end up in front of it
const MIN_CAMERA_RATIO = 1.6;

// The camera looks at the satellite from up to this far above its orbital plane. Looking from
// straight above the satellite would see its orbit edge on, as a line.
const MAX_VIEW_TILT = THREE.MathUtils.degToRad(35);

// ...but tilts no farther than leaves the satellite this fraction of the way from the middle
// of the screen to its nearest edge
const MAX_OFF_CENTER = 0.5;

// Used if the scene has no mesh named 'earth' (see earth.js)
const DEFAULT_EARTH_RADIUS = 5;

const ORIGIN = new THREE.Vector3();

function easeInOutCubic(x) {
    return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

/* Keeps the tooltip next to the selected satellite it follows (SatelliteGroupMap.followed), and
 * turns the camera to face that satellite when it's picked in the search bar or the Satellites
 * menu. */
export class SelectionTracker {
    constructor(renderer, scene, camera, controls, groupMap) {
        this.renderer = renderer;
        this.scene = scene;
        this.camera = camera;
        this.controls = controls;
        this.groupMap = groupMap;

        this.label = document.createElement('div');
        this.label.className = 'tooltip selection-label';
        this.label.style.display = 'none';
        document.querySelector('main').appendChild(this.label);
        // the satellite whose name is in the label
        this.labelled = null;

        // set by flyTo while the camera is turning
        this.flight = null;
        // taking hold of the camera ends the flight
        this.controls.addEventListener('start', () => {
            this.flight = null;
        });

        // Scratch objects reused every frame
        this.position = new THREE.Vector3();
        this.projected = new THREE.Vector3();
        this.screen = new THREE.Vector2();
        this.direction = new THREE.Vector3();
        this.normal = new THREE.Vector3();
        this.right = new THREE.Vector3();
        this.turn = new THREE.Quaternion();
        this.partialTurn = new THREE.Quaternion();
        this.ray = new THREE.Ray();
        this.earthSphere = new THREE.Sphere(ORIGIN, DEFAULT_EARTH_RADIUS);
        this.hit = new THREE.Vector3();
    }

    // Turn the camera, around the Earth's center, to look down on the followed satellite.
    // Also undoes any panning, which would leave the Earth off center.
    flyTo() {
        const offset = this.camera.position.clone().sub(this.controls.target);
        this.flight = {
            start: performance.now(),
            fromTarget: this.controls.target.clone(),
            fromDirection: offset.clone().normalize(),
            fromDistance: offset.length(),
            instant: window.matchMedia('(prefers-reduced-motion: reduce)').matches
        };
    }

    // Call every frame, after controls.update()
    update() {
        const followed = this.groupMap.followed;
        const position = followed === null ? null :
            this.groupMap.getSatellitePosition(followed.groupUrl, followed.satId, this.position);

        if (this.flight !== null) {
            this.updateFlight(followed, position);
        }

        if (position === null || !this.onScreen(position)) {
            this.label.style.display = 'none';
            return;
        }
        if (this.labelled !== followed) {
            this.label.textContent = followed.name;
            this.labelled = followed;
        }
        this.label.style.display = 'block';
        placeTooltip(this.label, this.screen.x, this.screen.y);
    }

    updateFlight(followed, position) {
        if (position === null) {
            // the satellite was deselected or hovered away from, or its group hidden
            this.flight = null;
            return;
        }
        const flight = this.flight;
        const controls = this.controls;
        const t = flight.instant ? 1 : Math.min(1, (performance.now() - flight.start) / FLIGHT_DURATION);
        const eased = easeInOutCubic(t);

        // The satellite keeps moving, so aim for where it is now
        const toDistance = THREE.MathUtils.clamp(
            Math.max(flight.fromDistance, position.length() * MIN_CAMERA_RATIO),
            controls.minDistance,
            controls.maxDistance
        );
        this.direction.copy(position).normalize();
        const normal = this.groupMap.getSatelliteOrbitNormal(followed.groupUrl, followed.satId, this.normal);
        if (normal !== null) {
            // tilt toward whichever side of the orbit the camera started on, to turn it less
            flight.side ??= Math.sign(normal.dot(flight.fromDirection)) || 1;
            const tilt = this.viewTilt(this.direction, position.length(), normal, toDistance);
            this.direction.multiplyScalar(Math.cos(tilt)).addScaledVector(normal, flight.side * Math.sin(tilt));
        }
        this.turn.setFromUnitVectors(flight.fromDirection, this.direction);
        this.partialTurn.identity().slerp(this.turn, eased);

        controls.target.lerpVectors(flight.fromTarget, ORIGIN, eased);
        this.camera.position.copy(flight.fromDirection)
            .applyQuaternion(this.partialTurn)
            .multiplyScalar(THREE.MathUtils.lerp(flight.fromDistance, toDistance, eased))
            .add(controls.target);
        this.camera.lookAt(controls.target);

        if (t === 1) {
            this.flight = null;
        }
    }

    // How far above the orbital plane to look from (see MAX_VIEW_TILT and MAX_OFF_CENTER), for
    // a satellite in satDirection, at satDistance from the Earth's center, that orbits around
    // normal, with the camera at cameraDistance
    viewTilt(satDirection, satDistance, normal, cameraDistance) {
        const camera = this.camera;
        const tanHalfHeight = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
        const tanHalfWidth = tanHalfHeight * camera.aspect;
        // Tilting moves the satellite on screen along its orbit normal. The camera keeps north
        // up, so this is how much of that is across the screen, which on phones has less room.
        const across = normal.dot(this.right.crossVectors(camera.up, satDirection).normalize());
        const offCenter = Math.atan(MAX_OFF_CENTER / Math.sqrt(
            (across * across) / (tanHalfWidth * tanHalfWidth) +
            (1 - across * across) / (tanHalfHeight * tanHalfHeight)
        ));
        // In the triangle of the Earth's center, the camera and the satellite, the tilt is the
        // angle at the center and offCenter the angle at the camera, so by the law of sines
        // sin(tilt + offCenter) = cameraDistance * sin(offCenter) / satDistance
        const tilt = Math.asin(Math.min(1, cameraDistance * Math.sin(offCenter) / satDistance)) - offCenter;
        return THREE.MathUtils.clamp(tilt, 0, MAX_VIEW_TILT);
    }

    // Whether the satellite at position is in the window and not hidden behind the Earth.
    // If it is, leaves its position on screen, in CSS pixels, in this.screen.
    onScreen(position) {
        const camera = this.camera;
        camera.updateMatrixWorld();
        const projected = this.projected.copy(position).project(camera);
        // behind the camera, or past the near or far plane
        if (Math.abs(projected.z) > 1) {
            return false;
        }
        const rect = this.renderer.domElement.getBoundingClientRect();
        const x = rect.left + (projected.x + 1) / 2 * rect.width;
        const y = rect.top + (1 - projected.y) / 2 * rect.height;
        if (x < 0 || x > window.innerWidth || y < 0 || y > window.innerHeight) {
            return false;
        }

        // is the Earth in the way?
        const earth = this.scene.getObjectByName('earth');
        this.earthSphere.radius = earth?.geometry?.parameters?.radius ?? DEFAULT_EARTH_RADIUS;
        this.ray.origin.copy(camera.position);
        this.ray.direction.subVectors(position, camera.position);
        const distance = this.ray.direction.length();
        this.ray.direction.divideScalar(distance);
        const hit = this.ray.intersectSphere(this.earthSphere, this.hit);
        if (hit !== null && hit.distanceTo(camera.position) < distance) {
            return false;
        }

        this.screen.set(x, y);
        return true;
    }
}
