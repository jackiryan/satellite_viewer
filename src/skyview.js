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
 *   -2    stars and Milky Way (skybox.js)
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
 */
import * as THREE from 'three';
import Stats from 'three/addons/libs/stats.module.js';
import { populateButtonGroup, setButtonState } from './buttonGroup.js';
import { initSatelliteSearch } from './satelliteSearch.js';
import { initSky } from './skybox.js';
import { renderPixelRatio } from './earth.js';
import { Moon } from './moon.js';
import { getMoonEphemeris } from './moonephemeris.js';
import { SimClock } from './simClock.js';
import { Observer, celestialToScene, temeToScene, compassPoint } from './observer.js';
import { SkyDome, limitingMagnitude } from './skyDome.js';
import { Sun } from './sun.js';
import { SkyViewControls } from './skyViewControls.js';
import { SkyLabels } from './skyLabels.js';
import { PlanetMarkers } from './planetMarkers.js';
import { SkySatelliteMap } from './skySatellites.js';
import { SkySatellitePointer } from './skySatellitePointer.js';
import { LocationPicker, initialLocation } from './locationPicker.js';
import { TerrainHorizonLoader } from './terrainHorizonLoader.js';
import { horizonExtremes } from './terrainHorizon.js';
import { readViewParams } from './viewLink.js';
import { ViewSwitch } from './viewSwitch.js';
// The star sphere's own vertex shader looks up the stars in model space, so the sphere can be
// turned to the observer's sky (the satellites page's shader looks them up in world space)
import starsVertexShader from './shaders/skybox/skyVertex.glsl';

let camera, controls, scene, renderer, stats;
let skybox, skyDome, moon, moonOccluder, sun, planets, labels;
let groupMap, satellitePointer, locationPicker;
let terrainLoader;

// What the globe handed over in the address, if the page was opened from there: its time and
// speed, if it wasn't showing the real time (viewLink.js). The place is read by initialLocation.
const viewParams = readViewParams();

const now = viewParams.time ?? new Date();
// The simulation time, shared with the satellite workers (see viewer.js)
const clock = new SimClock(now);
if (viewParams.speed !== null) {
    clock.setSpeed(viewParams.speed);
}

const location0 = initialLocation();
const observer = new Observer(location0.latitude, location0.longitude);

const mainElement = document.querySelector('main');
const clockElement = document.getElementById('clock-time');
const readoutElement = document.getElementById('view-readout');
const terrainElement = document.getElementById('location-terrain');
let previousClockValue = '';
let previousReadout = '';

const secondsPerHour = 3600;
const interactiveLayer = 1;

// Per-frame state, kept here to avoid allocating every frame
const celestialRotation = new THREE.Quaternion();
const sunDirection = new THREE.Vector3(1, 0, 0);
const moonDirection = new THREE.Vector3();
let sunAltitude = 0;
const _moonFromCamera = new THREE.Vector3();
const moonInSky = { direction: new THREE.Vector3(), angularRadius: 0 };
let daylight = true;
let lastFrameTime = performance.now();
// drawing-buffer pixels per CSS pixel (renderPixelRatio, applied by onWindowResize)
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
    camera = new THREE.PerspectiveCamera(70, canvas.clientWidth / Math.max(1, canvas.clientHeight), 0.0005, 1000);

    renderer = new THREE.WebGLRenderer({ antialias: true, canvas });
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

    updateClock(now);
    addStats();

    /* The sky */
    initSky({ sceneObj: scene }).then((sky) => {
        skybox = sky;
        skybox.renderOrder = -2;
        if (skybox.starMaterial) {
            skybox.starMaterial.vertexShader = starsVertexShader;
            skybox.starMaterial.needsUpdate = true;
        }
    });

    skyDome = new SkyDome();
    skyDome.addTo(scene);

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

    // The land around the observer, for their horizon: asked for now, and each time they move
    terrainLoader = new TerrainHorizonLoader(applyTerrain);
    terrainLoader.request(observer.latitude, observer.longitude, true);

    locationPicker = new LocationPicker({
        latitude: observer.latitude,
        longitude: observer.longitude,
        onChange: (latitude, longitude) => {
            // moving leaves the old place's terrain behind: the horizon is level again until
            // the new place's has been worked out, or at once if it has been before
            observer.setLocation(latitude, longitude);
            if (terrainElement) terrainElement.textContent = '';
            applyTerrain(terrainLoader.request(observer.latitude, observer.longitude));
            groupMap?.setObserverChanged();
            updateReadout();
        },
        // the map's day and night follow the page's clock
        getDate: () => clock.now()
    });

    initSatellites();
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
    groupMap = new SkySatelliteMap(scene, interactiveLayer, clock, observer);
    groupMap.setPixelRatio(drawingPixelRatio);

    window.addEventListener('displayGroup', onGroupDisplayed, false);
    window.addEventListener('hideGroup', onGroupHidden, false);

    // The space stations, and Starlink, whose trains of satellites are a common sight from the
    // ground just after dusk
    const defaultGroups = new Set(['Space Stations', 'Starlink']);
    await populateButtonGroup(defaultGroups).then(() => {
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
}

function addStats() {
    stats = new Stats();
    stats.domElement.style.position = 'absolute';
    stats.domElement.style.top = '3.5rem';
    // Stats defaults to z-index 10000, which would float it above the drawers
    stats.domElement.style.zIndex = '1';
    mainElement.appendChild(stats.domElement);
}

function initSettingsMenu() {
    // Same menu as the satellites page (viewer.js), with the sky view's own toggles
    const settingsMenu = document.querySelector('.settings-menu');
    const toggleButton = document.querySelector('.menu-toggle');
    const menuToggle = document.getElementById('arrowicon-down');
    const timeInput = document.getElementById('time-input');

    function closeMenu() {
        settingsMenu.classList.add('hidden');
        menuToggle.classList.remove('on');
    }

    toggleButton.addEventListener('click', () => {
        settingsMenu.classList.toggle('hidden');
        menuToggle.classList.toggle('on');
        if (!settingsMenu.classList.contains('hidden')) {
            timeInput.value = toLocalInputValue(clock.now());
        }
    });

    // On narrow screens the drawers cover this menu, so close it when either opens
    window.addEventListener('groupDrawerOpened', closeMenu);
    window.addEventListener('locationDrawerOpened', closeMenu);

    const speedStates = new Map([
        [1, '1 sec/s'],
        [10, '10 sec/s'],
        [30, '30 sec/s'],
        [60, '1 min/s'],
        [300, '5 min/s'],
        [1800, '30 min/s'],
        [3600, '1 hr/s']
    ]);

    const plusButton = document.getElementById('plus');
    const minusButton = document.getElementById('minus');
    const speedIndicator = document.getElementById('speed-indicator');
    const realTimeButton = document.getElementById('real-time');
    const realTimeIndicator = document.getElementById('real-time-indicator');
    const projectedIndicator = document.getElementById('projected-indicator');

    const hourBackButton = document.getElementById('hour-back');
    const hourForwardButton = document.getElementById('hour-forward');

    const starsButton = document.getElementById('stars');
    const daylightButton = document.getElementById('daylight');
    const labelsButton = document.getElementById('labels');
    const gridButton = document.getElementById('grid');
    const showAllButton = document.getElementById('show-all');
    const hideAllButton = document.getElementById('hide-all');

    function setRealTime(isRealTime) {
        if (isRealTime) {
            clock.setRealTime();
            realTimeIndicator.classList.add('on');
            projectedIndicator.classList.remove('on');
            realTimeButton.classList.add('off');
            realTimeButton.disabled = true;
        } else {
            realTimeIndicator.classList.remove('on');
            projectedIndicator.classList.add('on');
            realTimeButton.classList.remove('off');
            realTimeButton.disabled = false;
        }
        timeInput.value = toLocalInputValue(clock.now());
    }

    function updateSpeed(currentIndex) {
        speedIndicator.innerHTML = speedStates.get(clock.speed);

        if (currentIndex >= speedStates.size - 1) {
            plusButton.disabled = true;
            plusButton.classList.add('off');
        } else {
            plusButton.disabled = false;
            plusButton.classList.remove('off');
        }
        if (currentIndex <= 0) {
            minusButton.disabled = true;
            minusButton.classList.add('off');
        } else {
            minusButton.disabled = false;
            minusButton.classList.remove('off');
            setRealTime(false);
        }
    }

    plusButton.addEventListener('click', () => {
        const keys = Array.from(speedStates.keys());
        const currentIndex = keys.indexOf(clock.speed);
        if (currentIndex < keys.length - 1) {
            clock.setSpeed(keys[currentIndex + 1]);
            updateSpeed(currentIndex + 1);
        }
    });

    minusButton.addEventListener('click', () => {
        const keys = Array.from(speedStates.keys());
        const currentIndex = keys.indexOf(clock.speed);
        if (currentIndex > 0) {
            clock.setSpeed(keys[currentIndex - 1]);
            updateSpeed(currentIndex - 1);
        }
    });

    realTimeButton.addEventListener('click', () => {
        setRealTime(true);
        updateSpeed(0);
    });

    // An hour is a more useful step than a day from the ground: a day later the sky looks
    // almost the same, an hour later the stars have turned 15 degrees
    function jumpTime(hours) {
        clock.shift(hours * secondsPerHour * 1000);
        setRealTime(false);
    }

    hourBackButton.addEventListener('click', () => jumpTime(-1));
    hourForwardButton.addEventListener('click', () => jumpTime(1));

    // Go to a time typed or picked in the browser's time zone, keeping the current speed
    timeInput.addEventListener('change', () => {
        const target = fromLocalInputValue(timeInput.value);
        if (target === null) return;
        clock.shift(target.getTime() - clock.now().getTime());
        setRealTime(false);
    });

    starsButton.addEventListener('click', () => {
        if (skybox !== undefined) {
            skybox.toggleStars();
            const starry = skybox.isStarry();
            starsButton.innerHTML = starry ? 'Hide Stars' : 'Show Stars';
        }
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

    showAllButton.addEventListener('click', async () => {
        await groupMap.toggleAllGroups(true);
        const groupButtons = document.querySelector('.button-flex').children;
        for (const button of groupButtons) {
            setButtonState(button, true);
        }
    });

    hideAllButton.addEventListener('click', async () => {
        await groupMap.toggleAllGroups(false);
        const groupButtons = document.querySelector('.button-flex').children;
        for (const button of groupButtons) {
            setButtonState(button, false);
        }
    });

    // Opened from the globe at its time (viewLink.js): show the speed that was handed over,
    // and that the time isn't the real one
    if (viewParams.time !== null || viewParams.speed !== null) {
        updateSpeed(Array.from(speedStates.keys()).indexOf(clock.speed));
        setRealTime(false);
    }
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

/* Button group event handlers (Show/Hide Satellites) */
function onGroupDisplayed(event) {
    const groupUrl = event.detail;
    if (groupMap.hasGroup(groupUrl)) {
        groupMap.displayGroup(groupUrl);
    } else {
        groupMap.onInitGroup(groupUrl);
    }
}

function onGroupHidden(event) {
    groupMap.hideGroup(event.detail);
}

function onWindowResize() {
    const canvas = renderer.domElement;
    const pixelRatio = renderPixelRatio();
    const width = Math.floor(canvas.clientWidth * pixelRatio);
    const height = Math.floor(canvas.clientHeight * pixelRatio);
    const needsResize = canvas.width !== width || canvas.height !== height;
    if (needsResize) {
        renderer.setSize(width, height, false);
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        drawingPixelRatio = width / Math.max(1, canvas.clientWidth);
        labels?.onResize();
        groupMap?.setPixelRatio(drawingPixelRatio);
    }
}

// The Sun and the Moon for this time: where they are in the scene and the sky
function updateSunAndMoon(date) {
    const { sunPosition } = getMoonEphemeris(date);
    temeToScene(sunPosition, sunDirection).normalize();
    // The Sun is far enough away to be in the same direction from everywhere on Earth
    sunAltitude = observer.altAz(sunDirection).altitude;

    sun.material.uniforms.uSunDirection.value.copy(sunDirection);
    // the ground covers the Sun's disk once it has set, but not the glare around it
    sun.visible = !daylight && sunAltitude > -1;

    moon.update(date);
    // so the Sun's disk goes out behind the Moon in a solar eclipse
    skyDome.setMoon(moon.moon.position, moon.parameters.radius);
    sun.setMoon(moon.moon.position, moon.parameters.radius);
    moonOccluder.position.copy(moon.moon.position);
    moonDirection.copy(moon.moon.position).sub(camera.position).normalize();
    labels.setLabel('moon', 'Moon', moonDirection, 'sky-label-planet');
}

function animate() {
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
    skyDome.update(camera, observer, sunDirection, sunAltitude, renderer.toneMappingExposure);

    if (groupMap !== undefined) {
        groupMap.setSunDirection(sunDirection);
        groupMap.update(date);
    }

    // drawing-buffer pixels per radian at the middle of the view, for the planets' true sizes
    const pixelsPerRadian = renderer.domElement.height /
        (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
    _moonFromCamera.subVectors(moon.moon.position, camera.position);
    const moonDistance = _moonFromCamera.length();
    moonInSky.angularRadius = Math.asin(Math.min(1, moon.parameters.radius / moonDistance));
    moonInSky.direction.copy(_moonFromCamera).divideScalar(moonDistance);
    planets.update(date, camera, celestialRotation,
        limitingMagnitude(daylight ? sunAltitude : -90), pixelsPerRadian, moonInSky);
    labels.update();
    satellitePointer?.update();
    updateReadout();
    stats.update();

    renderer.render(scene, camera);
    requestAnimationFrame(animate);
}

function updateClock(date) {
    const utcDate = date.toUTCString().split(' ').slice(1, 4).join(' ');
    const utcTime = date.toISOString().split('T')[1].split('.')[0];
    const newClockValue = `${utcDate} ${utcTime} Z`;

    if (newClockValue !== previousClockValue) {
        clockElement.textContent = newClockValue;
        previousClockValue = newClockValue;
    }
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
