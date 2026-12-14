/* groundMarker.js - the marker on the globe (satellites.html), which is the way from there to
 * the sky view (skyview.html).
 *
 * A click or a tap on the Earth drops a pin on that spot, which stays on the ground as the globe
 * turns, with a small card beside it that shows the place and has a "View the sky from here"
 * button. The click only marks the place, and the button does the going: the globe is clicked
 * and dragged all the time, and a slip of the finger shouldn't change the page. Clicking
 * somewhere else on the Earth moves the pin; Escape, or the card's x, takes it away. A click on
 * a satellite still selects the satellite (hoverIntentHandler.js), and the end of a drag that
 * turned the globe is no click at all.
 *
 * Coming back from the sky view, the globe opens with the pin where the sky was seen from, and
 * the camera over it (arrive()).
 *
 * The place is where the click falls on the globe's map. The globe is a sphere with an
 * equirectangular map wrapped around it, so the map's (geodetic) latitude and longitude run
 * evenly across the mesh's texture coordinates, and the place is read from those at the point
 * that was clicked (placeAt()). That is the place whose coastline is drawn under the cursor,
 * however the globe is turned. Going the other way, a place that comes from the address is put
 * at its angles on the sphere, turned by the sidereal time as earth.js turns the globe (see
 * observer.js for the axes): on the sphere, not on the WGS84 ellipsoid that the sky view's
 * observer stands on, because here what matters is that the pin sits on the map.
 *
 * The pin and the card are HTML over the canvas, moved every frame like the selected
 * satellite's label (selectionTracker.js).
 */
import * as THREE from 'three';
import gstime from './gstime.js';
import { formatLocation } from './observer.js';

// A press that moves farther than this (CSS pixels) is a drag, as in hoverIntentHandler.js
const DRAG_DISTANCE = 6;

// Going to the sky view, the camera comes down over the pin to this distance from the Earth's
// center (the Earth's radius is 5, and the camera's near plane is 1 from it), in this long
const DESCENT_DISTANCE = 6.6;
const DESCENT_DURATION = 1100; // ms

// Coming back, it starts this far out and pulls back to where the page normally starts. It
// starts slowly, while the scene is still fading in (viewSwitch.js).
const RISE_DISTANCE = 9;
const RISE_DURATION = 1800; // ms

// The camera is never put right over a pole, where "north is up" has no meaning: it stays this
// many degrees of latitude away, and looks at the pin from there
const MAX_CAMERA_LATITUDE = 85;

// How far the card sits from the pin's tip, and from the edges of the scene (CSS pixels)
const CARD_OFFSET = 12;
const CARD_MARGIN = 8;

const DEG = Math.PI / 180;
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const ORIGIN = new THREE.Vector3();

// Rounds to 4 decimal places (about 11 m on the ground), as locationPicker.js does. Also turns
// -0 into 0, so it doesn't show as "-0".
function round4(value) {
    return Math.round(value * 1e4) / 1e4 + 0;
}

function easeInOutCubic(x) {
    return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

function prefersReducedMotion() {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export class GroundMarker {
    /* renderer, camera, controls   the globe's, from viewer.js
     * earth                        the Earth (earth.js)
     * isSatelliteAt(x, y)          whether a click at that point of the window is on a satellite
     * onChange(place)              called when the pin is put down, moved or taken away, with
     *                              { latitude, longitude } or null
     * onView(place)                called when "View the sky from here" is pressed */
    constructor({ renderer, camera, controls, earth, isSatelliteAt, onChange, onView }) {
        this.canvas = renderer.domElement;
        this.camera = camera;
        this.controls = controls;
        this.earth = earth;
        this.isSatelliteAt = isSatelliteAt;
        this.onChange = onChange;
        this.onView = onView;

        // The marked place, in degrees, or null when there is no pin
        this.latitude = null;
        this.longitude = null;
        // where the pin stands, fixed to the Earth (at a sidereal time of zero), in scene units
        this.fixedPosition = new THREE.Vector3();
        // the sidereal time the globe was last drawn at
        this.siderealTime = 0;

        // Where the page starts the camera, which is where it goes back to after rise()
        this.homeDistance = camera.position.distanceTo(controls.target);
        // A camera move in progress (descend or rise), and what to go back to after a descent
        // if the page is shown again (restore)
        this.flight = null;
        this.beforeDescent = null;

        this.createElements();

        // Sizes that are only read when they can have changed, not every frame
        this.bounds = { left: 0, top: 0, right: 0, bottom: 0 };
        this.canvasRect = { left: 0, top: 0, width: 1, height: 1 };
        this.cardSize = { width: 0, height: 0 };
        this.pinHeight = 0;
        this.measured = false;
        window.addEventListener('resize', () => {
            this.measured = false;
        });

        // where the last press on the scene began, to tell clicks from drags that turn the globe
        this.pressStart = { x: 0, y: 0 };
        this.canvas.addEventListener('pointerdown', (e) => {
            this.pressStart = { x: e.clientX, y: e.clientY };
        });
        this.canvas.addEventListener('click', (e) => this.onClick(e));

        // Escape takes the pin away, unless it is closing a menu or leaving the search bar.
        // Listening on the window while the event is on its way down means this runs before
        // the menus' own Escape handlers, so an open menu is still open here.
        window.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape' || this.latitude === null) {
                return;
            }
            const inField = e.target instanceof HTMLInputElement;
            if (inField || document.querySelector('.group-drawer.open') !== null) {
                return;
            }
            this.dismiss();
        }, true);

        // taking hold of the camera ends a rise (a descent has the controls turned off)
        this.controls.addEventListener('start', () => {
            if (this.flight?.kind === 'rise') {
                this.flight = null;
            }
        });

        // Scratch objects reused every frame
        this.position = new THREE.Vector3();
        this.projected = new THREE.Vector3();
        this.direction = new THREE.Vector3();
        this.turn = new THREE.Quaternion();
        this.partialTurn = new THREE.Quaternion();
        this.pointer = new THREE.Vector2();
        this.raycaster = new THREE.Raycaster();
        this.sphere = new THREE.Sphere(ORIGIN, earth.parameters.radius);
        this.hit = new THREE.Vector3();
    }

    createElements() {
        const main = document.querySelector('main');

        // The pin, with its tip on the place. The same shape as the "Location" button's icon
        // on the sky view page.
        this.pin = document.createElement('div');
        this.pin.className = 'ground-marker';
        this.pin.hidden = true;
        this.pin.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="4.25 2 15.5 19.5" aria-hidden="true">
                <path class="pin" d="M12,21.5c0,0-6.75-6.4-6.75-11.75a6.75,6.75,0,0,1,13.5,0C18.75,15.1,12,21.5,12,21.5Z" />
                <circle class="pin-dot" cx="12" cy="9.75" r="2.5" />
            </svg>`;
        main.appendChild(this.pin);

        this.card = document.createElement('div');
        this.card.className = 'ground-card';
        this.card.hidden = true;
        this.card.setAttribute('role', 'group');
        this.card.setAttribute('aria-label', 'Place marked on the globe');
        this.card.innerHTML = `
            <div class="ground-card-header">
                <span class="ground-card-place" role="status"></span>
                <button class="search-clear ground-card-close" type="button" aria-label="Remove the marker">
                    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M4,4l8,8M12,4L4,12" />
                    </svg>
                </button>
            </div>
            <button class="menu-button ground-card-view" type="button">View the sky from here</button>`;
        main.appendChild(this.card);

        this.placeLabel = this.card.querySelector('.ground-card-place');
        this.card.querySelector('.ground-card-close').addEventListener('click', () => this.dismiss());
        this.card.querySelector('.ground-card-view').addEventListener('click', () => {
            if (this.latitude !== null) {
                this.onView?.(this.location);
            }
        });
    }

    // The marked place as { latitude, longitude }, or null when there is no pin
    get location() {
        return this.latitude === null ? null : { latitude: this.latitude, longitude: this.longitude };
    }

    /* Clicks */

    onClick(event) {
        // the end of a drag, which turned the globe, isn't a click on the ground
        if (Math.hypot(event.clientX - this.pressStart.x, event.clientY - this.pressStart.y) > DRAG_DISTANCE) {
            return;
        }
        // on the way to the sky view already
        if (this.flight?.kind === 'descent') {
            return;
        }
        // a click on a satellite selects it, and nothing else
        if (this.isSatelliteAt?.(event.clientX, event.clientY)) {
            return;
        }
        const place = this.placeAt(event.clientX, event.clientY);
        if (place === null) {
            // a click on space, beside the Earth
            return;
        }
        this.place(place.latitude, place.longitude, place.point);
        this.onChange?.(this.location);
    }

    // The place on the ground under a point of the window (clientX, clientY), as
    // { latitude, longitude, point }, in degrees and with the point of the globe that is drawn
    // there (fixed to the Earth, in scene units), or null if the Earth isn't there
    placeAt(clientX, clientY) {
        const rect = this.canvas.getBoundingClientRect();
        this.pointer.set(
            ((clientX - rect.left) / rect.width) * 2 - 1,
            -((clientY - rect.top) / rect.height) * 2 + 1
        );
        this.camera.updateMatrixWorld();
        this.raycaster.setFromCamera(this.pointer, this.camera);

        // The textured globe, once it is in the scene: where the ray meets it, the mesh says
        // which point of the map is drawn there, which is the place exactly as it is seen.
        // (The mesh is a sphere made of flat faces, and the map is stretched flat over each, so
        // this is up to 0.03 degrees from the angles of the point on a true sphere. For the
        // same reason the pin is put on the point that was hit, not worked out from the place.)
        const globe = this.earth.ready ? this.earth.earth : null;
        if (globe) {
            const hit = this.raycaster.intersectObject(globe, false)[0];
            if (hit === undefined) {
                return null;
            }
            if (hit.uv) {
                return {
                    latitude: (hit.uv.y - 0.5) * 180,
                    longitude: (hit.uv.x - 0.5) * 360,
                    // as the globe was turned when it was last drawn
                    point: globe.worldToLocal(this.hit.copy(hit.point))
                };
            }
        }

        // Before then, where the ray meets the sphere, turned back to the Earth's own frame
        this.sphere.radius = this.earth.parameters.radius;
        const point = this.raycaster.ray.intersectSphere(this.sphere, this.hit);
        if (point === null) {
            return null;
        }
        point.applyAxisAngle(Y_AXIS, -this.siderealTime);
        return {
            latitude: Math.asin(THREE.MathUtils.clamp(point.y / this.sphere.radius, -1, 1)) / DEG,
            // scene (x, y, z) = Earth-fixed (x, z, -y), with x toward the prime meridian
            longitude: Math.atan2(-point.z, point.x) / DEG,
            point
        };
    }

    /* The pin */

    // Put the pin on a place (degrees), which stands on `point` of the globe (fixed to the
    // Earth, in scene units) if that is known, as it is for a click, and is worked out from the
    // place if not. Doesn't call onChange: that is for the user's clicks.
    place(latitude, longitude, point = null) {
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
            return;
        }
        this.latitude = round4(THREE.MathUtils.clamp(latitude, -90, 90));
        this.longitude = round4(THREE.MathUtils.clamp(longitude, -180, 180));
        if (point !== null) {
            this.fixedPosition.copy(point);
        } else {
            this.setDirection(this.fixedPosition, this.latitude, this.longitude)
                .multiplyScalar(this.earth.parameters.radius);
        }

        this.placeLabel.textContent = formatLocation(this.latitude, this.longitude);
        // the card's size depends on the text
        this.measured = false;
    }

    // Take the pin away (but not from under the camera, on the way down to the sky view)
    dismiss() {
        if (this.latitude === null || this.flight?.kind === 'descent') {
            return;
        }
        const hadFocus = this.card.contains(document.activeElement);
        if (hadFocus) {
            // the card is about to go, so don't leave the keyboard's focus in it
            document.activeElement.blur();
        }
        this.latitude = null;
        this.longitude = null;
        this.flight = null;
        this.pin.hidden = true;
        this.card.hidden = true;
        this.onChange?.(null);
    }

    // Unit vector from the Earth's center toward a place, fixed to the Earth, in scene axes
    setDirection(target, latitude, longitude) {
        const lat = latitude * DEG;
        const lon = longitude * DEG;
        return target.set(
            Math.cos(lat) * Math.cos(lon),
            Math.sin(lat),
            -Math.cos(lat) * Math.sin(lon)
        );
    }

    // Unit vector from the Earth's center toward where the camera looks down on the pin from,
    // as the globe is turned now: straight above it, except near the poles
    cameraDirection(target) {
        const latitude = THREE.MathUtils.clamp(this.latitude, -MAX_CAMERA_LATITUDE, MAX_CAMERA_LATITUDE);
        return this.setDirection(target, latitude, this.longitude)
            .applyAxisAngle(Y_AXIS, this.siderealTime);
    }

    /* The camera */

    // Coming from the sky view: put the camera over the pin, as the globe is turned at this
    // time. With rising, it starts close to the ground, ready for rise() to pull it back.
    arrive(date, { rising = false } = {}) {
        if (this.latitude === null) {
            return;
        }
        this.siderealTime = gstime(date);
        const distance = rising && !prefersReducedMotion() ? RISE_DISTANCE : this.homeDistance;
        this.controls.target.copy(ORIGIN);
        this.camera.position.copy(this.cameraDirection(this.direction)).multiplyScalar(distance);
        this.camera.lookAt(ORIGIN);
        this.controls.update();
    }

    // Pull the camera back from where arrive() left it to where the page normally starts
    rise() {
        if (this.latitude === null || prefersReducedMotion()) {
            return;
        }
        const fromDistance = this.camera.position.distanceTo(this.controls.target);
        if (fromDistance >= this.homeDistance) {
            return;
        }
        this.flight = this.startFlight('rise', RISE_DURATION, this.homeDistance);
    }

    // Going to the sky view: bring the camera down over the pin. Returns how long that takes
    // (ms), which is nothing for those who have asked for less motion.
    descend() {
        if (this.latitude === null || prefersReducedMotion()) {
            return 0;
        }
        this.beforeDescent = {
            position: this.camera.position.clone(),
            target: this.controls.target.clone(),
            siderealTime: this.siderealTime
        };
        // the camera is ours until the page is left (or shown again: see restore)
        this.controls.enabled = false;
        const fromDistance = this.camera.position.distanceTo(this.controls.target);
        this.flight = this.startFlight('descent', DESCENT_DURATION, Math.min(fromDistance, DESCENT_DISTANCE));
        this.card.hidden = true;
        return DESCENT_DURATION;
    }

    // The page is being shown again after a descent (the browser's Back button, or the sky
    // view never opened): put the camera back where it was over the ground. The globe has
    // turned since, by the time `date`, and a long way if the time is running fast, so the
    // camera is turned with it, to show the part of the Earth it showed before.
    restore(date) {
        this.flight = null;
        this.controls.enabled = true;
        if (this.beforeDescent !== null) {
            this.siderealTime = gstime(date);
            const turned = this.siderealTime - this.beforeDescent.siderealTime;
            this.camera.position.copy(this.beforeDescent.position).applyAxisAngle(Y_AXIS, turned);
            this.controls.target.copy(this.beforeDescent.target).applyAxisAngle(Y_AXIS, turned);
            this.camera.lookAt(this.controls.target);
            this.controls.update();
            this.beforeDescent = null;
        }
    }

    // A camera move from where the camera is now to `toDistance` over the pin, in `duration` ms
    startFlight(kind, duration, toDistance) {
        const offset = this.camera.position.clone().sub(this.controls.target);
        return {
            kind,
            start: performance.now(),
            duration,
            fromTarget: this.controls.target.clone(),
            fromDirection: offset.clone().normalize(),
            fromDistance: offset.length(),
            toDistance
        };
    }

    // Turn the camera around the Earth's center toward the pin, which keeps moving with the
    // globe, so aim for where it is now. Also undoes any panning. As selectionTracker.js does
    // for a satellite.
    updateFlight() {
        const flight = this.flight;
        const t = Math.min(1, (performance.now() - flight.start) / flight.duration);
        const eased = easeInOutCubic(t);

        this.turn.setFromUnitVectors(flight.fromDirection, this.cameraDirection(this.direction));
        this.partialTurn.identity().slerp(this.turn, eased);

        this.controls.target.lerpVectors(flight.fromTarget, ORIGIN, eased);
        this.camera.position.copy(flight.fromDirection)
            .applyQuaternion(this.partialTurn)
            .multiplyScalar(THREE.MathUtils.lerp(flight.fromDistance, flight.toDistance, eased))
            .add(this.controls.target);
        this.camera.lookAt(this.controls.target);

        // a descent holds the camera where it ends, until the page is left
        if (t === 1 && flight.kind !== 'descent') {
            this.flight = null;
        }
    }

    /* Every frame */

    // Call every frame with the time the globe is drawn at, after controls.update()
    update(date) {
        this.siderealTime = gstime(date);
        if (this.latitude === null) {
            return;
        }
        if (this.flight !== null) {
            this.updateFlight();
        }

        if (!this.measured) {
            this.measure();
        }
        const camera = this.camera;
        const position = this.position.copy(this.fixedPosition)
            .applyAxisAngle(Y_AXIS, this.siderealTime);

        // On the far side of the globe, the pin is out of sight. It is on the near side when
        // the ground there faces the camera.
        let visible = position.dot(camera.position) > position.lengthSq();
        let x = 0;
        let y = 0;
        if (visible) {
            camera.updateMatrixWorld();
            const projected = this.projected.copy(position).project(camera);
            const rect = this.canvasRect;
            x = rect.left + (projected.x + 1) / 2 * rect.width;
            y = rect.top + (1 - projected.y) / 2 * rect.height;
            // in the part of the canvas that is in the window (the canvas runs on below it)
            visible = Math.abs(projected.z) <= 1 &&
                x >= rect.left && x <= Math.min(rect.left + rect.width, window.innerWidth) &&
                y >= rect.top && y <= Math.min(rect.top + rect.height, window.innerHeight);
        }

        this.pin.hidden = !visible;
        // on the way down to the sky view, only the pin is left
        const showCard = visible && this.flight?.kind !== 'descent';
        this.card.hidden = !showCard;
        if (!visible) {
            return;
        }
        this.pin.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
        if (showCard) {
            this.placeCard(x, y);
        }
    }

    // Read the sizes the pin and the card are laid out with
    measure() {
        const rect = this.canvas.getBoundingClientRect();
        this.canvasRect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };

        // The card keeps inside the scene, and above anything that floats over the bottom of
        // it: on phones, the search bar and the "Globe | Sky" switch
        let bottom = window.innerHeight;
        for (const element of document.querySelectorAll('.view-switch, .search-field')) {
            const top = element.getBoundingClientRect().top;
            if (top > window.innerHeight / 2) {
                bottom = Math.min(bottom, top);
            }
        }
        this.bounds = {
            left: CARD_MARGIN,
            top: rect.top + CARD_MARGIN,
            right: window.innerWidth - CARD_MARGIN,
            bottom: bottom - CARD_MARGIN
        };

        // The pin and the card have no size while they are hidden, so show them for the
        // moment it takes to read it (nothing is drawn in between)
        const pinHidden = this.pin.hidden;
        const cardHidden = this.card.hidden;
        this.pin.hidden = false;
        this.card.hidden = false;
        this.pinHeight = this.pin.firstElementChild.getBoundingClientRect().height;
        this.cardSize.width = this.card.offsetWidth;
        this.cardSize.height = this.card.offsetHeight;
        this.pin.hidden = pinHidden;
        this.card.hidden = cardHidden;
        this.measured = true;
    }

    // Put the card beside the pin's tip at (x, y): below and to the right of it, with its square
    // corner toward it like the tooltips (placeTooltip in hoverIntentHandler.js), or on
    // whichever side has room near the edges of the scene
    placeCard(x, y) {
        const { width, height } = this.cardSize;
        const bounds = this.bounds;
        const isLeft = x + CARD_OFFSET + width > bounds.right;
        const isAbove = y + CARD_OFFSET + height > bounds.bottom;

        let left = isLeft ? x - CARD_OFFSET - width : x + CARD_OFFSET;
        // on a narrow screen there may be room on neither side: then it goes under the pin's
        // tip (or over its head), centered on it as far as the screen allows
        const fits = left >= bounds.left;
        if (!fits) {
            left = x - width / 2;
        }
        left = THREE.MathUtils.clamp(left, bounds.left, Math.max(bounds.left, bounds.right - width));

        let top;
        if (isAbove) {
            // clear of the pin's head if the card had to slide over it
            top = y - height - (fits ? CARD_OFFSET : this.pinHeight + CARD_OFFSET / 2);
        } else {
            top = y + CARD_OFFSET;
        }
        top = THREE.MathUtils.clamp(top, bounds.top, Math.max(bounds.top, bounds.bottom - height));

        // which corner points at the pin
        const corner = !fits ? 'none' : `${isAbove ? 'bottom' : 'top'}-${isLeft ? 'right' : 'left'}`;
        if (this.card.dataset.corner !== corner) {
            this.card.dataset.corner = corner;
        }
        this.card.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
    }
}
