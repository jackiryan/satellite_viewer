/* skyview.js - main source for the Sky View Demo
 *
 * The sky as it looks from a place on the ground, at the simulation time: the stars and the
 * Milky Way, the daylight sky, the Sun, the Moon, the planets and the satellites, with the
 * ground hiding everything below the horizon. It shares the satellites page's clock, satellite
 * groups, search and menus, but the camera stands at the observer (observer.js) and only turns
 * to look around (skyViewControls.js).
 *
 * Everything lives in the same scene frame as the satellites page (TEME axes, Earth radius 5),
 * so the Moon, the Sun and the satellites are placed exactly as they are there, and seen from
 * the observer they appear in the right part of the sky without any extra work. The star map
 * and the planets are J2000 (ICRF), so they are turned into the scene by celestialToScene.
 *
 * Drawing order (lowest renderOrder first, opaque objects before transparent ones):
 *   -2    stars and Milky Way (skybox.js), except in full daylight, which leaves nothing of them
 *   -1.5  a black disk behind the Moon, so stars don't show through it
 *   -1    the daylight sky and the Sun's disk, which fade out the stars (skyDome.js)
 *    0.5  the Moon, added to the sky so its dark side shows the sky behind it
 *    1    with the daylight hidden only, the Sun and its glare as on the satellites page (sun.js)
 *    1.5  the planets (planetMarkers.js)
 * then, in three's transparent pass, which comes after all of the above:
 *    2-3  satellites and their pass tracks, 50 the alt-az grid
 *  100    the ground, last, over everything below the horizon (skyDome.js)
 *
 * The horizon is the skyline of the land around the observer, worked out from elevation tiles
 * in a worker a moment after the observer is put somewhere (terrainHorizonLoader.js,
 * applyTerrain below), so the Sun and the satellites set behind the mountains. With it comes a
 * picture of the land below the skyline (terrainPanorama.js), which the ground is lit from.
 * Until it comes, or if it can't be had, the horizon is level and the ground a level plain.
 * For the place the page opens at it is the last thing fetched, after the stars and the
 * satellites (releaseTerrain).
 */
import * as THREE from 'three';
import { populateButtonGroup } from './buttonGroup.js';
import { initSatelliteSearch } from './satelliteSearch.js';
import { initSky } from './skybox.js';
import { Moon } from './moon.js';
import { SimClock } from './simClock.js';
import { addStats, connectGroupButtons, initMenuControls, resizeToDisplay, updateClock } from './pageControls.js';
import { Observer, celestialToScene } from './observer.js';
import { compassPoint } from './frames.js';
import { SkyDome, limitingMagnitude, starVisibility } from './skyDome.js';
import { Sun } from './sun.js';
import { SkyViewControls } from './skyViewControls.js';
import { SkyLabels } from './skyLabels.js';
import { PlanetMarkers } from './planetMarkers.js';
import { SkySatelliteMap } from './skySatellites.js';
import { satelliteUpdateRate } from './satelliteRate.js';
import { SkySatellitePointer } from './skySatellitePointer.js';
import { LocationPicker, initialLocation } from './locationPicker.js';
import { TerrainHorizonLoader } from './terrainHorizonLoader.js';
import { horizonExtremes } from './terrainHorizon.js';
import { markSkyFrame } from './perfMarks.js';
import { readViewParams } from './viewLink.js';
import { seenDirection } from './refraction.js';
import { ViewSwitch } from './viewSwitch.js';
import { isMobile } from './device.js';
import { DeviceLook } from './deviceLook.js';
import { magneticDeclination } from './magneticDeclination.js';
import { cloudsFromAddress } from './skyClouds.js';
import cloudFieldShader from './shaders/skyview/cloudField.glsl';
// The star sphere's own vertex shader looks up the stars in model space, so the sphere can be
// turned to the observer's sky (the satellites page's shader looks them up in world space)
import starsVertexShader from './shaders/skybox/skyVertex.glsl';

let camera, controls, scene, renderer, stats;
let skybox, skyDome, moon, moonOccluder, sun, planets, labels;
let groupMap, satellitePointer, locationPicker;
// the phone's sensors, which the view can follow (initDeviceLook), where there are any
let deviceLook;
let terrainLoader;
// Whether the land around the observer has been asked for yet (requestTerrain), and whether
// the stars and the satellites the page opens with have come, which it waits for
// (releaseTerrain)
let terrainRequested = false;
let starsUp = false;
let satellitesUp = false;

// What the globe handed over in the address, if the page was opened from there: its time and
// speed, if it wasn't showing the real time, and the place to see the sky from (viewLink.js)
const viewParams = readViewParams();

const now = viewParams.time ?? new Date();
// The simulation time, shared with the satellite workers (see viewer.js)
const clock = new SimClock(now, viewParams.speed ?? 1);

const location0 = initialLocation(viewParams);
const observer = new Observer(location0.latitude, location0.longitude);

const readoutElement = document.getElementById('view-readout');
const terrainElement = document.getElementById('location-terrain');
let previousReadout = '';

const secondsPerHour = 3600;
const interactiveLayer = 1;

// The land around the observer isn't asked for until the sky is up, or this long (ms) after
// the page opens if it still isn't (see init)
const TERRAIN_HOLD = 15000;

// How long a notice about the phone's sensors stays up (ms)
const DEVICE_NOTICE_MS = 6000;

// The share of the starlight that the daylight sky lets through (starVisibility in skyDome.js)
// below which the stars aren't drawn: with the Sun more than 24 degrees up. The sky is added to
// the stars already drawn, times that share, and so small a share of even the brightest star
// is lost in the rounding of the sky's own color: drawn or not, every pixel comes out the
// same. (At ten times this share a few pixels of a frame start to differ, by one step of 255.)
const FAINTEST_STARLIGHT = 1e-8;

// Per-frame state, kept here to avoid allocating every frame
const celestialRotation = new THREE.Quaternion();
const sunDirection = new THREE.Vector3(1, 0, 0);
let sunAltitude = 0;
// the Moon as seen from the camera: a unit vector in the scene, and radians (updateSunAndMoon)
const moonInSky = { direction: new THREE.Vector3(), angularRadius: 0 };
let daylight = true;
// whether the star sphere has been in a frame yet (see animate)
let starsDrawn = false;
let lastFrameTime = performance.now();
// drawing-buffer pixels per CSS pixel (renderPixelRatio in device.js, applied by onWindowResize)
let drawingPixelRatio = 1;

init();
// The "Globe | Sky" switch in the header (viewSwitch.js), whose "Globe" half opens the globe
// over the place the sky is seen from, at this page's time
new ViewSwitch({
    otherPage: 'satellites.html',
    clock,
    getLocation: () => ({ latitude: observer.latitude, longitude: observer.longitude }),
    // coming from the globe, the sky fades in once the stars are there
    isReady: () => skybox !== undefined
});
requestAnimationFrame(animate);


function init() {
    /* Boilerplate */
    // The camera stands at the observer. The near plane has to be close: the ISS passes about
    // 0.3 scene units overhead. The far plane takes in the Moon (about 300 units away).
    const canvas = document.querySelector('#webgl-canvas');
    const aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight);
    camera = new THREE.PerspectiveCamera(SkyViewControls.defaultFov(aspect), aspect, 0.0005, 1000);

    // Without WebGL 2 there is nothing to draw with, and without cross-origin isolation (older
    // iOS, many in-app browsers) no SharedArrayBuffer for the satellites' workers: say so, in
    // the notices that skyview.html has ready, rather than leave a blank page or an empty sky
    try {
        renderer = new THREE.WebGLRenderer({ antialias: true, canvas });
    } catch (error) {
        document.getElementById('webgl-notice')?.removeAttribute('hidden');
        throw error;
    }
    if (!window.crossOriginIsolated) {
        document.getElementById('isolation-notice')?.removeAttribute('hidden');
    }
    renderer.setClearColor(0x000000);
    // The same exposure as the satellites page, so the stars, the Moon and the Sun look the same
    // there and here. The sky and the ground adapt to the light with their own exposure
    // (skyDome.js), the way the eye does, instead of changing this one.
    renderer.toneMapping = THREE.LinearToneMapping;
    renderer.toneMappingExposure = 1.3;

    scene = new THREE.Scene();
    scene.renderer = renderer;

    onWindowResize();

    /* Controls */
    controls = new SkyViewControls(camera, renderer.domElement, observer);

    observer.update(now);
    camera.position.copy(observer.position);
    initDeviceLook();

    updateClock(now);
    stats = addStats();

    /* The sky */
    initSky({ sceneObj: scene }).then((sky) => {
        skybox = sky;
        skybox.renderOrder = -2;
        if (skybox.starMaterial) {
            skybox.starMaterial.vertexShader = starsVertexShader;
            skybox.starMaterial.needsUpdate = true;
        }
        starsUp = true;
        releaseTerrain();
    });

    skyDome = new SkyDome(renderer);
    skyDome.addTo(scene);
    // Clouds, for now only when the address asks for a sky by name (?clouds=cumulus: see
    // CLOUD_PRESETS in skyClouds.js), until they come from the weather data
    const clouds = cloudsFromAddress(window.location.search);
    if (clouds) {
        skyDome.setClouds(clouds.layers, clouds.map);
    }

    // The Moon is added to whatever is behind it, so its dark side shows the daylight sky
    // instead of a black hole in it. A black disk drawn before the sky hides the stars behind it.
    moon = new Moon(scene, now);
    moon.moonMaterial.blending = THREE.AdditiveBlending;
    moon.moonMaterial.depthTest = false;
    moon.moonMaterial.depthWrite = false;
    moon.moon.renderOrder = 0.5;
    moon.initialize();
    moonOccluder = new THREE.Mesh(
        new THREE.SphereGeometry(moon.parameters.radius, 32, 16),
        new THREE.MeshBasicMaterial({ color: 0x000000, depthTest: false, depthWrite: false })
    );
    moonOccluder.name = 'moonOccluder';
    moonOccluder.renderOrder = -1.5;
    scene.add(moonOccluder);

    // With the daylight hidden, the sky (which draws the Sun's disk in daylight) is hidden too,
    // and the Sun is drawn as on the satellites page, without the Earth: the ground hides it
    // when it has set (see updateSunAndMoon)
    sun = new Sun(now);
    sun.material.uniforms.uEarth.value.set(0, 0, 0, 0);
    sun.visible = false;
    scene.add(sun);

    labels = new SkyLabels({
        container: document.getElementById('sky-labels'),
        scene,
        camera,
        observer
    });
    labels.onResize();
    planets = new PlanetMarkers({ scene, labels });
    // hidden behind the clouds, as are the Moon and the satellites (spike 5 of the live clouds
    // plan: the clouds are drawn in the sky's shader, and what is drawn over the sky is dimmed
    // by the share of its light the clouds let through)
    skyDome.clouds.hide(planets.material);
    skyDome.clouds.hideMoon(moon.moonMaterial, cloudFieldShader);

    // The land around the observer, for their horizon: asked for once the sky is up (below),
    // and each time they move
    terrainLoader = new TerrainHorizonLoader(applyTerrain);

    locationPicker = new LocationPicker({
        latitude: observer.latitude,
        longitude: observer.longitude,
        onChange: (latitude, longitude) => {
            // moving leaves the old place's terrain behind: the horizon is level again until
            // the new place's has been worked out, or at once if it has been before
            observer.setLocation(latitude, longitude);
            if (terrainElement) terrainElement.textContent = '';
            requestTerrain();
            groupMap?.setObserverChanged();
            updateReadout();
            updateDeclination();
        },
        // the map's day and night follow the page's clock
        getDate: () => clock.now()
    });

    initSatellites();

    if (navigator.connection?.saveData) {
        // no terrain will be asked for: say so from the start
        requestTerrain();
    } else {
        // in case the sky is a long time coming (see releaseTerrain)
        setTimeout(() => releaseTerrain(true), TERRAIN_HOLD);
    }
}

/* On phones and tablets, the button that has the view follow the phone (deviceLook.js), so
 * that it shows the sky the phone is held up to. It is shown where the browser has the
 * sensors' events; whether the phone has the sensors only shows once it is tapped, and a short
 * notice says so if it hasn't, or if the user didn't give leave to read them. Turning the view
 * to a satellite stops following the phone (the controls' 'deviceend').
 */
function initDeviceLook() {
    const button = document.getElementById('device-look');
    if (!button || !isMobile || !DeviceLook.supported()) return;
    deviceLook = new DeviceLook();

    // a notice like the one that a satellite is below the horizon (skySatellitePointer.js)
    const notice = document.createElement('div');
    notice.className = 'tooltip sky-satellite-notice';
    notice.setAttribute('role', 'status');
    notice.style.display = 'none';
    document.querySelector('main').appendChild(notice);
    let noticeTimer = null;
    const say = (text) => {
        clearTimeout(noticeTimer);
        notice.textContent = text;
        notice.style.display = text ? 'block' : 'none';
        if (text) noticeTimer = setTimeout(() => say(''), DEVICE_NOTICE_MS);
    };

    const press = (on) => button.setAttribute('aria-pressed', String(on));
    // a start is under way: Safari may be asking the user, and the sensors' first reading is
    // waited for. Tapped again meanwhile, it is called off.
    let starting = false;
    const stop = () => {
        starting = false;
        deviceLook.stop();
        press(false);
    };

    button.addEventListener('click', async () => {
        if (starting || controls.followingDevice) {
            controls.stopFollowingDevice();
            stop();
            return;
        }
        starting = true;
        press(true);
        say('');
        // (the first thing done, as Safari only asks for leave from within the tap)
        const status = await deviceLook.start();
        if (!starting) return;
        starting = false;
        if (status !== 'started') {
            stop();
            say(status === 'denied' ? 'The browser didn\'t allow the motion sensors'
                : 'This device doesn\'t say which way it is facing');
            return;
        }
        updateDeclination();
        controls.followDevice(deviceLook);
        if (!deviceLook.hasCompass) say('No compass here: drag the sky sideways to line it up');
    });
    controls.addEventListener('deviceend', stop);
    button.hidden = false;
}

// A phone's compass finds magnetic north: how far that is from true north where the observer
// stands, now (the sky view is mostly looked at where one is)
function updateDeclination() {
    deviceLook?.setDeclination(magneticDeclination(observer.latitude, observer.longitude, new Date(), observer.height));
}

// The land where the page opens is some thirty tiles, 2 to 3 MB, and nothing waits on it: the
// horizon is level until it comes. So it is not asked for until the stars and the satellites
// that the page opens with are in the sky (this is called as each arrives), rather than share
// a slow connection with them, and then at a low priority; or `anyway`, when they have been
// too long coming. If the observer has moved in the meantime, their terrain has been asked for.
function releaseTerrain(anyway = false) {
    if (!terrainRequested && (anyway || (starsUp && satellitesUp))) {
        requestTerrain(true, true);
    }
}

// Ask for the land around the observer, which applyTerrain is given when it has been worked
// out (at once, for a place it has been worked out for before). `now` and `background` are as
// TerrainHorizonLoader.request takes them. Nothing is asked for in a browser that has been
// told to use less data: the horizon stays level, and the Location menu says why.
function requestTerrain(now = false, background = false) {
    terrainRequested = true;
    if (navigator.connection?.saveData) {
        if (terrainElement) terrainElement.textContent = 'Level horizon · terrain not loaded, to save data';
        return;
    }
    applyTerrain(terrainLoader.request(observer.latitude, observer.longitude, now, background));
}

// Stand the observer on the land around them, with its skyline for a horizon: terrain is what
// terrainHorizon.js worked out for a place, or null for none (yet). One that comes for a place
// the observer has since left is dropped.
function applyTerrain(terrain) {
    if (terrain === null || terrain.latitude !== observer.latitude || terrain.longitude !== observer.longitude) {
        return;
    }
    observer.setTerrain(terrain);
    groupMap?.setObserverChanged();
    if (terrainElement) terrainElement.textContent = describeTerrain(terrain);
}

// What the Location menu says about the terrain: "Ground at 337 m · skyline up to 14° (N)"
function describeTerrain(terrain) {
    const { min, max } = horizonExtremes(terrain.sines);
    const ground = `Ground at ${Math.round(terrain.height).toLocaleString('en-US')} m`;
    if (max.altitude >= 0.5) {
        return `${ground} · skyline up to ${Math.round(max.altitude)}° (${compassPoint(max.azimuth)})`;
    }
    // from a height with nothing higher around, the horizon is below level all round
    if (min.altitude <= -0.5) {
        return `${ground} · horizon dips ${(-min.altitude).toFixed(1)}°`;
    }
    return `${ground} · level horizon`;
}

async function initSatellites() {
    groupMap = new SkySatelliteMap(scene, interactiveLayer, clock, observer, skyDome.clouds);
    groupMap.setPixelRatio(drawingPixelRatio);

    // Show and hide groups as the Satellites menu asks
    connectGroupButtons(groupMap);

    // the groups that the menu asks for as it is filled in: those the page opens with
    const opening = [];
    const noteGroup = (event) => opening.push(groupMap.whenDisplayed(event.detail));
    window.addEventListener('displayGroup', noteGroup);

    // The space stations, and Starlink, whose trains of satellites are a common sight from the
    // ground just after dusk
    const defaultGroups = new Set(['Space Stations', 'Starlink']);
    await populateButtonGroup(defaultGroups).then(() => {
        window.removeEventListener('displayGroup', noteGroup);
        initSettingsMenu();
        // Handles hover and taps on satellites, and the selectSatellite and deselectSatellite
        // events from the search bar and the Satellites menu
        satellitePointer = new SkySatellitePointer({
            renderer,
            camera,
            groupMap,
            controls,
            observer,
            clock
        });
        initSatelliteSearch();
    });

    await Promise.all(opening);
    satellitesUp = true;
    releaseTerrain();
}

function initSettingsMenu() {
    const timeInput = document.getElementById('time-input');

    // Same menu as the satellites page (viewer.js), with the sky view's own time controls and
    // toggles. The time input follows the clock whenever the menu opens or the time is set.
    const menu = initMenuControls({
        clock,
        groupMap,
        getSkybox: () => skybox,
        viewParams,
        onTimeChange: () => {
            timeInput.value = toLocalInputValue(clock.now());
        }
    });

    const hourBackButton = document.getElementById('hour-back');
    const hourForwardButton = document.getElementById('hour-forward');

    const daylightButton = document.getElementById('daylight');
    const labelsButton = document.getElementById('labels');
    const gridButton = document.getElementById('grid');

    // An hour is a more useful step than a day from the ground: a day later the sky looks
    // almost the same, an hour later the stars have turned 15 degrees
    hourBackButton.addEventListener('click', () => menu.shiftTime(-secondsPerHour * 1000));
    hourForwardButton.addEventListener('click', () => menu.shiftTime(secondsPerHour * 1000));

    // Go to a time typed or picked in the browser's time zone, keeping the current speed
    timeInput.addEventListener('change', () => {
        const target = fromLocalInputValue(timeInput.value);
        if (target === null) return;
        menu.shiftTime(target.getTime() - clock.now().getTime());
    });

    daylightButton.addEventListener('click', () => {
        daylight = !daylight;
        skyDome.setDaylight(daylight);
        daylightButton.innerHTML = daylight ? 'Hide Daylight' : 'Show Daylight';
    });

    let labelsVisible = true;
    labelsButton.addEventListener('click', () => {
        labelsVisible = !labelsVisible;
        labels.setVisible(labelsVisible);
        labelsButton.innerHTML = labelsVisible ? 'Hide Labels' : 'Show Labels';
    });

    gridButton.addEventListener('click', () => {
        labels.setGridVisible(!labels.gridVisible);
        gridButton.innerHTML = labels.gridVisible ? 'Hide Grid' : 'Show Grid';
    });
}

// <input type="datetime-local"> values are local wall-clock times like "2026-12-11T19:30"
function toLocalInputValue(date) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
        `T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fromLocalInputValue(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value);
    if (!match) return null;
    const [, y, mo, d, h, mi] = match.map(Number);
    return new Date(y, mo - 1, d, h, mi);
}

function onWindowResize() {
    if (resizeToDisplay(renderer, camera)) {
        const canvas = renderer.domElement;
        drawingPixelRatio = canvas.width / Math.max(1, canvas.clientWidth);
        labels?.onResize();
        groupMap?.setPixelRatio(drawingPixelRatio);
    }
}

// The Sun and the Moon for this time: where they are in the scene and the sky
function updateSunAndMoon(date) {
    // puts the Moon in its place, and leaves the Sun's position, which lights it, in its material
    moon.update(date);
    sunDirection.copy(moon.moonMaterial.uniforms.sunPosition.value).normalize();
    // The Sun is far enough away to be in the same direction from everywhere on Earth
    sunAltitude = observer.altAz(sunDirection).altitude;

    // The Moon as the camera sees it, for its light on the sea and the planets that go behind
    // it: lifted by the air near the horizon, as the sky lifts the Sun (refraction.js), and
    // moved there in the scene, so that the two keep together low in the sky, and in an
    // eclipse there
    moonInSky.direction.subVectors(moon.moon.position, camera.position);
    const moonDistance = moonInSky.direction.length();
    seenDirection(moonInSky.direction.divideScalar(moonDistance), observer.up, moonInSky.direction);
    moon.moon.position.copy(camera.position).addScaledVector(moonInSky.direction, moonDistance);
    moonInSky.angularRadius = Math.asin(Math.min(1, moon.parameters.radius / moonDistance));

    // (with the daylight hidden, the Sun is drawn where the sky would draw it)
    seenDirection(sunDirection, observer.up, sun.material.uniforms.uSunDirection.value);
    // the ground covers the Sun's disk once it has set, but not the glare around it
    sun.visible = !daylight && sunAltitude > -1;

    // so the Sun's disk goes out behind the Moon in a solar eclipse
    skyDome.setMoon(moon.moon.position, moon.parameters.radius);
    sun.setMoon(moon.moon.position, moon.parameters.radius);
    moonOccluder.position.copy(moon.moon.position);
}

function animate() {
    // Back in view after being hidden, the satellites are still where they were when the page
    // was left, until the workers have caught up a few milliseconds later: the frame already
    // on the screen stays until then (SatelliteGroupMap.positionsCurrent)
    if (groupMap !== undefined && !groupMap.positionsCurrent) {
        requestAnimationFrame(animate);
        return;
    }

    const date = clock.now();
    const frameTime = performance.now();
    const deltaSeconds = Math.min(0.1, (frameTime - lastFrameTime) / 1000);
    lastFrameTime = frameTime;

    onWindowResize();
    updateClock(date);

    // Stand at the observer, who turns with the Earth
    observer.update(date);
    camera.position.copy(observer.position);
    controls.update(deltaSeconds);

    // Turn the star map's frame (J2000) into the scene's for this time
    celestialToScene(date, celestialRotation);
    if (skybox !== undefined) {
        skybox.quaternion.copy(celestialRotation);
        skybox.position.copy(camera.position);
    }

    updateSunAndMoon(date);
    // (the clouds drift with the page's clock, as the weather would)
    skyDome.update(camera, observer, sunDirection, sunAltitude, renderer.toneMappingExposure, date.getTime() / 1000);
    skyDome.renderSkyTable(renderer);
    skyDome.renderClouds(renderer);
    // the sea's waves run on the wall clock, whatever the speed of the page's
    skyDome.updateSea(frameTime / 1000, observer, sunDirection, moonInSky.direction);
    if (skybox !== undefined) {
        // Not drawn at all while the daylight leaves nothing of the stars to see: except in
        // the first frame they are there for, which gets their shader and textures to the GPU
        // while the page is loading, rather than in the middle of a sunset
        skybox.visible = !daylight || starVisibility(sunAltitude) >= FAINTEST_STARLIGHT || !starsDrawn;
        starsDrawn = true;
    }

    if (groupMap !== undefined) {
        groupMap.setSunDirection(sunDirection);
        // The satellites are carried forward from the workers' last positions to the time of
        // the frame, and the workers work them out again no more often than it takes for that
        // not to show in this view at this speed: more often zoomed in or sped up
        // (satelliteRate.js). The view's height in CSS pixels is taken from the drawing
        // buffer's, which doesn't make the browser lay the page out again in the middle of a
        // frame as clientHeight would.
        groupMap.setUpdateRate(satelliteUpdateRate(clock.speed, controls.altitude, controls.fov,
            camera.aspect, renderer.domElement.height / drawingPixelRatio, controls.roll));
        groupMap.update(date);
    }

    // drawing-buffer pixels per radian at the middle of the view, for the planets' true sizes
    const pixelsPerRadian = renderer.domElement.height /
        (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
    planets.update(date, camera, celestialRotation,
        limitingMagnitude(daylight ? sunAltitude : -90), pixelsPerRadian, moonInSky);
    labels.update();
    satellitePointer?.update();
    updateReadout();
    stats.update();

    renderer.render(scene, camera);
    // (the stars count from when they have loaded, though by day none of them show)
    markSkyFrame(skybox?.isStarry() === true, groupMap?.anyGroupDisplayed() === true, observer.terrain !== null);
    requestAnimationFrame(animate);
}

// Which way the view faces, e.g. "Facing NE · 42° up"
function updateReadout() {
    if (!readoutElement || !controls) return;
    const { azimuth, altitude } = controls.viewAltAz;
    const up = Math.round(altitude);
    let text;
    if (up >= 89) {
        text = 'Facing straight up';
    } else {
        const tilt = up === 0 ? 'at the horizon' : up > 0 ? `${up}° up` : `${-up}° down`;
        text = `Facing ${compassPoint(azimuth)} · ${tilt}`;
    }
    if (text !== previousReadout) {
        readoutElement.textContent = text;
        previousReadout = text;
    }
}
