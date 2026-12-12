/* locationPicker.js - the Location menu on the sky view page, which drops down from the
 * "Location" button in the header (see the "Location menu" section of main.css), beside the
 * Satellites menu and working the same way. It picks the place on Earth that the sky is seen
 * from, in any of four ways: clicking or dragging on a world map, typing the coordinates, asking
 * the device where it is, or one of a few places to jump to.
 *
 * The map also shows where it is day and where it is night at the page's time: the night side
 * is shaded, through twilight, and a small sun marks where the Sun is overhead.
 *
 * Whenever the user picks a place, the menu shows it, remembers it for the next visit, puts it
 * in the page's address (?lat=&lon=, so the view can be shared) and tells the page.
 */
import { formatLocation } from './observer.js';

// Where the place picked last is remembered between visits
const STORAGE_KEY = 'skyview-location';

// Where to start when there is nothing better to go on: JPL, in Pasadena
const DEFAULT_LOCATION = { latitude: 34.2013, longitude: -118.1714 };

// How close (in degrees) the location has to be to one of the places in the menu for that
// place's button to show as on
const PLACE_TOLERANCE = 0.001;

// How far the arrow keys move the marker on the map, in degrees (with Shift, the larger step)
const KEY_STEP = 1;
const KEY_STEP_LARGE = 10;

// The day/night shading is drawn this many pixels across (and half as many down), then
// stretched over the map; the line between day and night is soft anyway, so this is plenty
const SHADE_WIDTH = 360;
// While the menu is open, the shading is redrawn this often (ms) to follow the page's clock
const SHADE_INTERVAL = 1000;
// How dark the night side is at its darkest (the shading's opacity), and the Sun's altitude
// (degrees) where the shading begins (the Sun on the horizon) and is full (the end of
// nautical twilight)
const NIGHT_OPACITY = 0.62;
const TWILIGHT_START = 0.5;
const TWILIGHT_END = -12;

const DEG = Math.PI / 180;

// Where the Sun is overhead at a time: { latitude, longitude } in degrees. The Astronomical
// Almanac's low-precision formulas, good to about 0.01 degrees, which is far finer than the map.
export function subsolarPoint(date) {
    const n = date.getTime() / 86400000 + 2440587.5 - 2451545.0; // days since J2000.0
    const meanLongitude = 280.460 + 0.9856474 * n;
    const meanAnomaly = (357.528 + 0.9856003 * n) * DEG;
    const eclipticLongitude = (meanLongitude + 1.915 * Math.sin(meanAnomaly) +
        0.020 * Math.sin(2 * meanAnomaly)) * DEG;
    const obliquity = (23.439 - 0.0000004 * n) * DEG;
    const declination = Math.asin(Math.sin(obliquity) * Math.sin(eclipticLongitude));
    const rightAscension = Math.atan2(Math.cos(obliquity) * Math.sin(eclipticLongitude),
        Math.cos(eclipticLongitude));
    // Greenwich mean sidereal time, degrees
    const gmst = 280.46061837 + 360.98564736629 * n;
    return {
        latitude: declination / DEG,
        longitude: wrapLongitude(((rightAscension / DEG - gmst) % 360 + 360) % 360)
    };
}

// Rounds to 4 decimal places (about 11 m on the ground), which is as precise as the coordinate
// inputs and the address go. Also turns -0 into 0, so it doesn't show as "-0".
function round4(value) {
    return Math.round(value * 1e4) / 1e4 + 0;
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

// Brings a longitude into -180..180, so that going east past the date line comes back in from
// the west
function wrapLongitude(longitude) {
    if (longitude >= -180 && longitude <= 180) {
        return longitude;
    }
    return ((longitude + 180) % 360 + 360) % 360 - 180;
}

function isValidLocation(latitude, longitude) {
    return Number.isFinite(latitude) && Number.isFinite(longitude) &&
        Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180;
}

// A number from the page's address or from storage. An empty or missing value is not a number
// (Number('') would be 0, which is a real place).
function parseCoordinate(value) {
    if (typeof value === 'number') {
        return value;
    }
    if (typeof value !== 'string' || value.trim() === '') {
        return NaN;
    }
    return Number(value);
}

// Where to start: the ?lat=&lon= of the page's address if both are valid numbers in range,
// else the last place saved in localStorage (key 'skyview-location', JSON {latitude, longitude}),
// else JPL in Pasadena. Never throws (localStorage may be unavailable).
export function initialLocation() {
    try {
        const params = new URLSearchParams(window.location.search);
        const latitude = parseCoordinate(params.get('lat'));
        const longitude = parseCoordinate(params.get('lon'));
        if (isValidLocation(latitude, longitude)) {
            return { latitude, longitude };
        }
    } catch {
        // no usable address; try the saved place
    }

    try {
        const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY));
        const latitude = parseCoordinate(saved?.latitude);
        const longitude = parseCoordinate(saved?.longitude);
        if (isValidLocation(latitude, longitude)) {
            return { latitude, longitude };
        }
    } catch {
        // storage is blocked (private browsing, some embedded views) or holds something else
    }

    return { ...DEFAULT_LOCATION };
}

// Remember the place for the next visit, if the browser lets us
function saveLocation(latitude, longitude) {
    try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ latitude, longitude }));
    } catch {
        // storage is blocked or full; the place just won't be remembered
    }
}

// Put the place in the page's address, keeping anything else that is there, without adding a
// step to the browser's history for every place tried
function updateAddress(latitude, longitude) {
    try {
        const url = new URL(window.location.href);
        url.searchParams.set('lat', String(round4(latitude)));
        url.searchParams.set('lon', String(round4(longitude)));
        window.history.replaceState(window.history.state, '', url);
    } catch {
        // some embedded views don't allow changing the address
    }
}

export class LocationPicker {
    // onChange(latitude, longitude) is called whenever the user picks a place; getDate() gives
    // the page's time, for the day and night shown on the map
    constructor({ latitude, longitude, onChange, getDate }) {
        this.onChange = onChange;
        this.getDate = getDate ?? (() => new Date());

        // The "Location" button and the menu it opens
        this.toggle = document.getElementById('location-toggle');
        this.label = document.getElementById('location-label');
        this.drawer = document.getElementById('location-drawer');
        this.summary = document.getElementById('location-summary');
        this.backdrop = document.getElementById('location-drawer-backdrop');
        this.closeButton = document.getElementById('location-drawer-close');

        // The ways to pick a place
        this.map = document.getElementById('location-map');
        this.marker = document.getElementById('location-marker');
        this.night = document.getElementById('location-night');
        this.sunMarker = document.getElementById('location-sun');
        this.latitudeInput = document.getElementById('latitude-input');
        this.longitudeInput = document.getElementById('longitude-input');
        this.locateButton = document.getElementById('use-my-location');
        this.status = document.getElementById('location-status');
        this.places = Array.from(this.drawer.querySelectorAll('.location-place'));

        // The place the sky is seen from
        this.latitude = DEFAULT_LOCATION.latitude;
        this.longitude = DEFAULT_LOCATION.longitude;

        this.initDrawer();
        this.initMap();
        this.initDaylight();
        this.initInputs();
        this.initLocate();
        this.initPlaces();

        // the place to start from, or JPL if that isn't a valid place
        this.setLocation(DEFAULT_LOCATION.latitude, DEFAULT_LOCATION.longitude);
        this.setLocation(latitude, longitude);
    }

    // Show a place without calling onChange (e.g. after the page sets it itself). It isn't saved
    // or put in the address either: that happens only when the user picks a place.
    setLocation(latitude, longitude) {
        latitude = parseCoordinate(latitude);
        longitude = parseCoordinate(longitude);
        if (!isValidLocation(latitude, longitude)) {
            return;
        }
        this.latitude = round4(latitude);
        this.longitude = round4(longitude);
        this.showLocation(this.latitude, this.longitude);
        this.showInputs();
    }

    isOpen() {
        return this.drawer.classList.contains('open');
    }

    setOpen(open) {
        if (open === this.isOpen()) {
            return;
        }
        this.drawer.classList.toggle('open', open);
        this.backdrop.classList.toggle('open', open);
        this.toggle.setAttribute('aria-expanded', String(open));

        if (open) {
            this.showDaylight();
            this.shadeTimer = window.setInterval(() => this.showDaylight(), SHADE_INTERVAL);
            // lets the page close the settings menu, which the menu's backdrop would cover
            window.dispatchEvent(new CustomEvent('locationDrawerOpened'));
        } else {
            window.clearInterval(this.shadeTimer);
            // a drag or a key held down on the map that never finished is dropped
            this.cancelPreview();
            if (this.drawer.contains(document.activeElement)) {
                // the menu is about to become invisible, so don't leave keyboard focus in it
                this.toggle.focus();
            }
        }
    }

    /* Picking a place */

    // The user picked a place: show it, remember it, put it in the address and tell the page
    pick(latitude, longitude) {
        latitude = round4(clamp(latitude, -90, 90));
        longitude = round4(clamp(wrapLongitude(longitude), -180, 180));
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
            return;
        }
        this.status.textContent = '';
        this.latitude = latitude;
        this.longitude = longitude;
        this.showLocation(latitude, longitude);
        this.showInputs();
        saveLocation(latitude, longitude);
        updateAddress(latitude, longitude);
        this.onChange?.(latitude, longitude);
    }

    // Show a place on the button, at the top of the menu, on the map and on the places' buttons.
    // Also used while dragging on the map, before the place is picked.
    showLocation(latitude, longitude) {
        const text = formatLocation(latitude, longitude);
        const place = this.places.find((button) => this.isAtPlace(button, latitude, longitude));
        const placeName = place?.querySelector('.group-name').textContent;

        this.label.textContent = text;
        this.label.title = placeName ? `${placeName} · ${text}` : text;
        this.toggle.setAttribute('aria-label', `Location, ${placeName ?? text}`);
        this.summary.textContent = placeName ?? formatLocation(latitude, longitude, 4);

        this.marker.style.left = `${(longitude + 180) / 360 * 100}%`;
        this.marker.style.top = `${(90 - latitude) / 180 * 100}%`;
        this.map.setAttribute('aria-label', `World map, ${text}. ` +
            'Click to choose a place, or use the arrow keys to move the marker.');

        for (const button of this.places) {
            const on = button === place;
            button.classList.toggle('on', on);
            button.classList.toggle('off', !on);
            button.setAttribute('aria-pressed', String(on));
        }
    }

    // Put the current place in the coordinate inputs
    showInputs() {
        this.latitudeInput.value = String(this.latitude);
        this.longitudeInput.value = String(this.longitude);
    }

    isAtPlace(button, latitude, longitude) {
        return Math.abs(Number(button.dataset.latitude) - latitude) <= PLACE_TOLERANCE &&
            Math.abs(Number(button.dataset.longitude) - longitude) <= PLACE_TOLERANCE;
    }

    /* The menu, which opens and closes like the Satellites menu (see buttonGroup.js) */
    initDrawer() {
        this.toggle.addEventListener('click', () => {
            // Safari doesn't focus a button when it is clicked. Focusing it here closes the
            // Satellites menu, which closes when the focus moves outside it.
            this.toggle.focus();
            this.setOpen(!this.isOpen());
        });
        this.backdrop.addEventListener('click', () => this.setOpen(false));
        this.closeButton.addEventListener('click', () => this.setOpen(false));
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                this.setOpen(false);
            }
        });
        // Close the menu when the focus leaves it, such as for the "Satellites" button or the
        // search bar beside it in the header
        document.addEventListener('focusin', (e) => {
            if (e.target !== this.toggle && !this.drawer.contains(e.target)) {
                this.setOpen(false);
            }
        });
        // and when the Satellites menu opens, which in Safari doesn't move the focus
        window.addEventListener('groupDrawerOpened', () => this.setOpen(false));
    }

    /* The map: an equirectangular world map, so the place is a straight line from the left
       (longitude) and from the top (latitude). A click or tap picks a place. A drag moves the
       marker as it goes and picks the place where it is let go, so the sky isn't worked out
       again for every step along the way. */
    initMap() {
        // The pointer that is dragging on the map, if any, and the place it is over
        this.dragPointer = null;
        this.preview = null;

        const placeAt = (e) => {
            const rect = this.map.getBoundingClientRect();
            const x = clamp((e.clientX - rect.left) / rect.width, 0, 1);
            const y = clamp((e.clientY - rect.top) / rect.height, 0, 1);
            return { latitude: round4(90 - y * 180), longitude: round4(x * 360 - 180) };
        };

        this.map.addEventListener('pointerdown', (e) => {
            // only the main button, or a touch or a pen
            if (e.button !== 0 || this.dragPointer !== null) {
                return;
            }
            e.preventDefault();
            // preventing the default also keeps the map from taking the focus, so give it here
            this.map.focus({ preventScroll: true });
            this.map.setPointerCapture(e.pointerId);
            this.dragPointer = e.pointerId;
            this.showPreview(placeAt(e));
        });
        this.map.addEventListener('pointermove', (e) => {
            if (e.pointerId === this.dragPointer) {
                this.showPreview(placeAt(e));
            }
        });
        this.map.addEventListener('pointerup', (e) => {
            if (e.pointerId === this.dragPointer) {
                this.dragPointer = null;
                this.preview = null;
                const { latitude, longitude } = placeAt(e);
                this.pick(latitude, longitude);
            }
        });
        // The browser took the pointer away (a system gesture, say): go back to the place
        // that was picked before
        this.map.addEventListener('pointercancel', (e) => {
            if (e.pointerId === this.dragPointer) {
                this.cancelPreview();
            }
        });

        // The arrow keys move the marker; the place is picked when the key is let go, so holding
        // a key down sweeps the marker across the map without working out the sky each step
        this.map.addEventListener('keydown', (e) => {
            const step = e.shiftKey ? KEY_STEP_LARGE : KEY_STEP;
            const moves = {
                ArrowUp: [step, 0],
                ArrowDown: [-step, 0],
                ArrowRight: [0, step],
                ArrowLeft: [0, -step]
            };
            const move = moves[e.key];
            if (!move || e.altKey || e.ctrlKey || e.metaKey) {
                return;
            }
            e.preventDefault();
            const from = this.preview ?? { latitude: this.latitude, longitude: this.longitude };
            this.showPreview({
                latitude: round4(clamp(from.latitude + move[0], -90, 90)),
                longitude: round4(wrapLongitude(from.longitude + move[1]))
            });
        });
        this.map.addEventListener('keyup', (e) => {
            if (e.key.startsWith('Arrow')) {
                this.commitPreview();
            }
        });
        // a key let go somewhere else after the focus moved on still counts
        this.map.addEventListener('blur', () => this.commitPreview());
    }

    /* Day and night on the map, for the page's time. The night side is shaded by how far the
       Sun is below the horizon there, from nothing with the Sun on the horizon to the darkest
       at the end of nautical twilight, so the twilight band shows as a soft edge. */
    initDaylight() {
        this.shadeTimer = undefined;
        this.night.width = SHADE_WIDTH;
        this.night.height = SHADE_WIDTH / 2;
        this.nightContext = this.night.getContext('2d');
        this.nightImage = this.nightContext?.createImageData(this.night.width, this.night.height);
        this.showDaylight();
    }

    showDaylight(date = this.getDate()) {
        if (!this.nightImage || !(date instanceof Date) || !Number.isFinite(date.getTime())) {
            return;
        }
        const sun = subsolarPoint(date);
        const { width, height, data } = this.nightImage;
        const sinDeclination = Math.sin(sun.latitude * DEG);
        const cosDeclination = Math.cos(sun.latitude * DEG);
        // the cosine of the hour angle of each column, from the Sun's longitude
        const cosHourAngle = new Float32Array(width);
        for (let x = 0; x < width; x++) {
            const longitude = (x + 0.5) / width * 360 - 180;
            cosHourAngle[x] = Math.cos((longitude - sun.longitude) * DEG);
        }
        for (let y = 0; y < height; y++) {
            const latitude = (90 - (y + 0.5) / height * 180) * DEG;
            const a = Math.sin(latitude) * sinDeclination;
            const b = Math.cos(latitude) * cosDeclination;
            for (let x = 0; x < width; x++) {
                // the Sun's altitude there, degrees
                const altitude = Math.asin(clamp(a + b * cosHourAngle[x], -1, 1)) / DEG;
                const t = clamp((TWILIGHT_START - altitude) / (TWILIGHT_START - TWILIGHT_END), 0, 1);
                const i = (y * width + x) * 4;
                // a deep night blue, like the page's own dark slate
                data[i] = 6;
                data[i + 1] = 9;
                data[i + 2] = 22;
                data[i + 3] = Math.round(255 * NIGHT_OPACITY * t * t * (3 - 2 * t));
            }
        }
        this.nightContext.putImageData(this.nightImage, 0, 0);

        this.sunMarker.style.left = `${(sun.longitude + 180) / 360 * 100}%`;
        this.sunMarker.style.top = `${(90 - sun.latitude) / 180 * 100}%`;
    }

    // Move the marker (and the label) to a place that isn't picked yet
    showPreview(place) {
        this.preview = place;
        this.showLocation(place.latitude, place.longitude);
    }

    // Pick the place the marker was moved to with the keyboard, if it was moved
    commitPreview() {
        if (this.preview && this.dragPointer === null) {
            const { latitude, longitude } = this.preview;
            this.preview = null;
            if (latitude !== this.latitude || longitude !== this.longitude) {
                this.pick(latitude, longitude);
            } else {
                this.showLocation(latitude, longitude);
            }
        }
    }

    // Forget a place that wasn't picked, and show the one that was
    cancelPreview() {
        if (this.dragPointer !== null && this.map.hasPointerCapture?.(this.dragPointer)) {
            this.map.releasePointerCapture(this.dragPointer);
        }
        this.dragPointer = null;
        if (this.preview) {
            this.preview = null;
            this.showLocation(this.latitude, this.longitude);
        }
    }

    /* The coordinates, typed in. Each is applied when it changes (Enter, or leaving the field).
       Anything that isn't a number puts back the current value; a number out of range is
       brought into range. */
    initInputs() {
        const apply = () => {
            const latitude = parseCoordinate(this.latitudeInput.value);
            const longitude = parseCoordinate(this.longitudeInput.value);
            if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
                this.showInputs();
                return;
            }
            const picked = {
                latitude: round4(clamp(latitude, -90, 90)),
                longitude: round4(clamp(longitude, -180, 180))
            };
            if (picked.latitude === this.latitude && picked.longitude === this.longitude) {
                // nothing changed, but tidy what was typed (such as extra decimal places)
                this.showInputs();
                return;
            }
            this.pick(picked.latitude, picked.longitude);
        };

        for (const input of [this.latitudeInput, this.longitudeInput]) {
            input.addEventListener('change', apply);
            // Not every browser fires change on Enter in a number field
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    apply();
                }
            });
        }
    }

    /* "Use My Location", which asks the device where it is. The browser only allows this on
       secure (https) pages, so the button is left out where it can't work. */
    initLocate() {
        if (!window.isSecureContext || !('geolocation' in navigator)) {
            this.locateButton.hidden = true;
            return;
        }

        const setLocating = (locating) => {
            this.locateButton.disabled = locating;
            this.locateButton.classList.toggle('off', locating);
            this.locateButton.textContent = locating ? 'Locating…' : 'Use My Location';
        };

        this.locateButton.addEventListener('click', () => {
            setLocating(true);
            this.status.textContent = '';
            navigator.geolocation.getCurrentPosition(
                (position) => {
                    setLocating(false);
                    this.pick(position.coords.latitude, position.coords.longitude);
                },
                (error) => {
                    setLocating(false);
                    if (error.code === error.PERMISSION_DENIED) {
                        this.status.textContent = 'Location access was blocked';
                    } else if (error.code === error.TIMEOUT) {
                        this.status.textContent = 'Finding your location took too long';
                    } else {
                        this.status.textContent = "Couldn't find your location";
                    }
                },
                {
                    enableHighAccuracy: false,
                    timeout: 10000,          // 10 s
                    maximumAge: 10 * 60000   // a place found in the last 10 minutes will do
                }
            );
        });
    }

    /* A few places to jump to */
    initPlaces() {
        for (const button of this.places) {
            const latitude = Number(button.dataset.latitude);
            const longitude = Number(button.dataset.longitude);
            // the coordinates shown on the button, in the same format as everywhere else
            button.querySelector('.group-count').textContent = formatLocation(latitude, longitude);
            button.addEventListener('click', () => this.pick(latitude, longitude));
        }
    }
}
