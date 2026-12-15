/* viewLink.js - what the globe (satellites.html, viewer.js) and the sky view (skyview.html,
 * skyview.js) hand to each other in the page's address, so that going from one to the other
 * keeps the place and the moment:
 *
 *   lat, lon   a place on the ground, in degrees (north and east positive), to 4 decimal places.
 *              On the sky view it is where the sky is seen from (initialLocation in
 *              locationPicker.js reads it); on the globe it is where the marker stands
 *              (groundMarker.js).
 *   t          the simulation time in UTC, as 2026-12-14T03:15:00Z (the seconds can be left
 *              out). Only there when the clock isn't showing the real time.
 *   speed      the simulation speed, in simulated seconds per second, when it isn't 1: one of
 *              the speeds in the settings menu.
 *
 * Anything missing or invalid is ignored, and the page starts as it would without it.
 *
 * The time is a hand-over, not part of the page's address for good: the page that receives it
 * takes it out of the address once it is read (ViewSwitch does, viewSwitch.js), so that
 * reloading goes back to the real time as it always has, and an address copied later doesn't
 * carry a moment that has long passed. A page writes its own time into its address only as it
 * is left for the other view, which is what brings it back as it was with the browser's Back
 * button.
 *
 * One more thing passes between the pages, in localStorage rather than the address: the place
 * the sky view was last seen from (saveLocation), which is where it opens when its address
 * names no place.
 */
import { SPEEDS } from './simClock.js';

// Where the sky view remembers the place picked last between visits (localStorage, as JSON
// { latitude, longitude }; see saveLocation and loadLocation)
const LOCATION_STORAGE_KEY = 'skyview-location';

// The clock counts as showing the real time when it is running at 1 sec/s and is no farther
// than this from the wall clock (ms)
const REAL_TIME_TOLERANCE = 1000;

// Times outside these years are ignored: the ephemerides and the satellites' orbits mean
// nothing that far from the present
const MIN_TIME = Date.UTC(1900, 0, 1);
const MAX_TIME = Date.UTC(2100, 0, 1);

const TIME_FORMAT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;

// The parameters this module owns; anything else in the address is left alone
const OWN_PARAMETERS = ['lat', 'lon', 't', 'speed'];

// Rounds to 4 decimal places (about 11 m on the ground), which is as precise as the address, the
// Location menu's coordinate inputs (locationPicker.js) and the globe's marker (groundMarker.js)
// go. Also turns -0 into 0, so it doesn't show as "-0".
export function round4(value) {
    return Math.round(value * 1e4) / 1e4 + 0;
}

export function isValidLocation(latitude, longitude) {
    return Number.isFinite(latitude) && Number.isFinite(longitude) &&
        Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180;
}

// A number from the address, from storage or typed into a field. An empty or missing value is
// not a number (Number('') would be 0, which is a real place).
export function parseCoordinate(value) {
    if (typeof value === 'number') {
        return value;
    }
    if (typeof value !== 'string' || value.trim() === '') {
        return NaN;
    }
    return Number(value);
}

function parseTime(value) {
    if (typeof value !== 'string' || !TIME_FORMAT.test(value)) {
        return null;
    }
    const ms = Date.parse(value);
    if (!Number.isFinite(ms) || ms < MIN_TIME || ms > MAX_TIME) {
        return null;
    }
    return new Date(ms);
}

function parseSpeed(value) {
    if (typeof value !== 'string' || !/^\d+$/.test(value)) {
        return null;
    }
    const speed = Number(value);
    return SPEEDS.has(speed) ? speed : null;
}

// 2026-12-14T03:15:00Z, to the second
function formatTime(date) {
    return `${date.toISOString().slice(0, 19)}Z`;
}

/* What the address hands over: { latitude, longitude, time, speed }, each null if it isn't
 * there or isn't valid (the latitude and the longitude are both there or both null).
 *   time   a Date to start the simulation at, instead of the present
 *   speed  the simulation speed to start with, instead of 1
 * Never throws. */
export function readViewParams(search = window.location.search) {
    const result = { latitude: null, longitude: null, time: null, speed: null };
    let params;
    try {
        params = new URLSearchParams(search);
    } catch {
        return result;
    }
    const latitude = parseCoordinate(params.get('lat'));
    const longitude = parseCoordinate(params.get('lon'));
    if (isValidLocation(latitude, longitude)) {
        result.latitude = latitude;
        result.longitude = longitude;
    }
    result.time = parseTime(params.get('t'));
    result.speed = parseSpeed(params.get('speed'));
    return result;
}

// Remember a place as the sky view's own for the next visit, if the browser lets us: one picked
// in its Location menu (locationPicker.js), or marked on the globe to see the sky from
// (viewer.js). This is what the sky view opens at when its address has no place.
export function saveLocation(latitude, longitude) {
    try {
        window.localStorage.setItem(LOCATION_STORAGE_KEY, JSON.stringify({ latitude, longitude }));
    } catch {
        // storage is blocked or full; the place just won't be remembered
    }
}

// The place remembered by saveLocation, as { latitude, longitude }, or null if there is none
export function loadLocation() {
    try {
        const saved = JSON.parse(window.localStorage.getItem(LOCATION_STORAGE_KEY));
        const latitude = parseCoordinate(saved?.latitude);
        const longitude = parseCoordinate(saved?.longitude);
        if (isValidLocation(latitude, longitude)) {
            return { latitude, longitude };
        }
    } catch {
        // storage is blocked (private browsing, some embedded views) or holds something else
    }
    return null;
}

// Whether a clock (simClock.js) is showing the real time
export function isRealTime(clock) {
    return clock.speed === 1 && Math.abs(clock.now().getTime() - Date.now()) < REAL_TIME_TOLERANCE;
}

// The lat, lon, t and speed parameters for a place and a clock, as "name=value" strings.
// A place that isn't valid, or a clock that is showing the real time, adds nothing.
function viewQuery({ latitude, longitude, clock }) {
    const query = [];
    if (isValidLocation(latitude, longitude)) {
        query.push(`lat=${round4(latitude)}`, `lon=${round4(longitude)}`);
    }
    if (clock && !isRealTime(clock)) {
        query.push(`t=${formatTime(clock.now())}`);
        if (clock.speed !== 1) {
            query.push(`speed=${clock.speed}`);
        }
    }
    return query;
}

/* The address of the other view's page ('skyview.html' or 'satellites.html', which sits beside
 * this page wherever the site is served from) for a place and at a clock's time. Without a
 * place, the sky view opens where it was last (or at its default place) and the globe opens
 * without a marker; with a clock that is showing the real time, so does the other page. */
export function viewUrl(page, { latitude, longitude, clock } = {}) {
    const url = new URL(page, window.location.href);
    // written by hand: URLSearchParams would escape the colons in the time
    url.search = viewQuery({ latitude, longitude, clock }).join('&');
    url.hash = '';
    return url.href;
}

/* Rewrite this page's own address, without adding a step to the browser's history.
 *   latitude, longitude   a place to put in it; null takes the place out; left undefined, the
 *                         place stays as it is
 *   clock                 a clock whose time (and speed) to put in, if it isn't showing the
 *                         real time; without one, the time is taken out
 * Anything else in the address is kept. */
export function writeAddress({ latitude, longitude, clock } = {}) {
    try {
        const url = new URL(window.location.href);
        const kept = [];
        for (const [name, value] of url.searchParams) {
            const isPlace = name === 'lat' || name === 'lon';
            if (!OWN_PARAMETERS.includes(name) || (isPlace && latitude === undefined)) {
                kept.push(`${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
            }
        }
        const search = kept.concat(viewQuery({ latitude, longitude, clock })).join('&');
        if (search === url.search.replace(/^\?/, '')) {
            return;
        }
        url.search = search;
        window.history.replaceState(window.history.state, '', url);
    } catch {
        // some embedded views don't allow changing the address
    }
}
