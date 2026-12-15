/* viewer.js - main source for Satellite Demo */
import * as THREE from 'three';
import gstime from './gstime.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { populateButtonGroup, showGroup } from './buttonGroup.js';
import { initSatelliteSearch } from './satelliteSearch.js';
import { SelectionTracker } from './selectionTracker.js';
import { loadGltfGeometry } from './gltfGeometry.js';
import { SatelliteGroupMap } from './satelliteGroupMap.js';
import { initSky } from './skybox.js';
import { Earth } from './earth.js';
import { initMoon } from './moon.js';
import { Sun } from './sun.js';
import { SimClock } from './simClock.js';
import { addStats, connectGroupButtons, initMenuControls, resizeToDisplay, updateClock } from './pageControls.js';
import { HoverIntentHandler } from './hoverIntentHandler.js';
import { markFrame } from './perfMarks.js';
import { readViewParams, writeAddress, saveLocation } from './viewLink.js';
import { ViewSwitch } from './viewSwitch.js';
import { GroundMarker } from './groundMarker.js';

let camera, controls, scene, renderer, stats;
let earth, moon, sun, skybox, groupMap, selectionTracker;
let hoverHandler, groundMarker, viewSwitch;

// What the sky view handed over in the address, if the page was opened from there: the place
// the sky was seen from, and its time and speed if it wasn't showing the real time (viewLink.js)
const viewParams = readViewParams();

// Determine the initial rotation of the Earth based on the current sidereal time
const now = viewParams.time ?? new Date(); // Get current time, unless another was handed over
// Vernal Equinox 2024, the terminator will be along prime meridian
// Uncomment this line if using the debug plane to check solar vs sidereal time drift
// const now = new Date(Date.UTC(2024,2,24,3,6,0,0));

// The simulation time, shared with the satellite workers. It is computed from the wall clock,
// so it stays correct while the tab is hidden or the frame rate drops.
const clock = new SimClock(now, viewParams.speed ?? 1);

// Used for jumping days in the simulation
const secondsPerDay = 86400;

const interactiveLayer = 1;

init();
// Draw from the start: the placeholder globe and blank sky show at once, and each part of the
// scene appears as soon as it has loaded
requestAnimationFrame(animate);


function init() {
    /* Boilerplate */
    // The camera will be in a fixed intertial reference, so the Earth will rotate
    camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 1, 1000);

    const canvas = document.querySelector('#webgl-canvas');
    // Without WebGL 2 there is nothing to draw with, and without cross-origin isolation (older
    // iOS, many in-app browsers) no SharedArrayBuffer for the satellites' workers: say so, in
    // the notices that satellites.html has ready, rather than leave a blank page or a bare globe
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
    renderer.toneMapping = THREE.LinearToneMapping;
    renderer.toneMappingExposure = 1.3;

    scene = new THREE.Scene();
    scene.renderer = renderer;

    // Add ambient light
    const ambientLight = new THREE.AmbientLight(0xcccccc, 1);
    scene.add(ambientLight);

    /* Controls */
    controls = new OrbitControls(camera, renderer.domElement);
    controls.minDistance = 7;
    controls.maxDistance = 150;
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.enablePan = true;
    controls.update();

    /* Other objects that are updated during animation callback */
    // Paint the clock immediately
    updateClock(now);

    stats = addStats();

    // Initialize the Earth -- first as a blank, then fill in with textures
    // First create a temporary sphere for camera positioning
    const tempSphere = new THREE.Mesh(
        new THREE.SphereGeometry(5, 16, 16),
        new THREE.MeshBasicMaterial({ color: 0x0e1118 })
    );
    scene.add(tempSphere);
    fitCameraToObject(camera, tempSphere, 5);
    scene.remove(tempSphere);

    // Load everything at once rather than one after another; nothing waits on anything else.
    // The Earth's textures, the star field and the default satellite groups are preloaded by
    // satellites.html, so these mostly pick up downloads that are already under way.
    earth = new Earth(scene, now);
    // Clouds and sea ice load in the background and appear when ready; not awaited so they
    // never hold up the scene
    earth.loadCloudTexture();
    earth.loadSeaIceTexture();
    earth.initialize(interactiveLayer).catch((error) => {
        console.error('Failed to initialize the Earth:', error);
    });

    // The Moon stays off the interactive layer so the satellite raycaster never picks it up.
    // The camera's far plane (1000) already covers the Moon, which sits about 300 scene units out.
    initMoon(scene, now).then((m) => {
        moon = m;
    });

    initSky({ sceneObj: scene }).then((sky) => {
        skybox = sky;
    });

    // Drawn over the globe, but under the satellites and their orbit lines (sun.js)
    sun = new Sun(now);
    scene.add(sun);

    initViewSwitch();

    initSatellites();
}

/* The way to the sky view and back (viewSwitch.js, groundMarker.js): a click on the Earth marks
 * a place, and the marker's card, or the "Sky" half of the switch, opens the sky view from it.
 * Coming back from the sky view, the globe opens over the place the sky was seen from, marked. */
function initViewSwitch() {
    groundMarker = new GroundMarker({
        renderer,
        camera,
        controls,
        earth,
        // the satellites load later, and until then there are none to click on
        isSatelliteAt: (x, y) => hoverHandler !== undefined && hoverHandler.pickAt(x, y) !== null,
        // the marked place goes in the address, so the page can be reloaded or shared with it
        onChange: (place) => writeAddress({
            latitude: place?.latitude ?? null,
            longitude: place?.longitude ?? null
        }),
        onView: viewSkyFrom
    });

    viewSwitch = new ViewSwitch({
        otherPage: 'skyview.html',
        clock,
        getLocation: () => groundMarker.location,
        // with a place marked, the switch does what the marker's card does; without one, the
        // sky view opens where it was last
        onActivate: () => {
            if (groundMarker.location !== null) {
                viewSkyFrom(groundMarker.location);
            } else {
                viewSwitch.go(null);
            }
        },
        isReady: () => earth.ready,
        // rising from the ground, as the scene fades in
        onReveal: () => groundMarker.rise(),
        onRestore: () => groundMarker.restore(clock.now())
    });

    if (viewParams.latitude !== null) {
        groundMarker.place(viewParams.latitude, viewParams.longitude);
        groundMarker.arrive(now, { rising: viewSwitch.arriving });
    }
}

// Go to the sky view as seen from a place on the globe: the camera comes down to the marker
// while the scene fades out
function viewSkyFrom(place) {
    // the sky view remembers the place as if it had been picked there
    saveLocation(place.latitude, place.longitude);
    viewSwitch.go(place, { after: groundMarker.descend() });
}

async function initSatellites() {
    // satellite data is stored in this data structure, position state is handled in a separate webworker
    let satGeo;
    try {
        satGeo = await loadGltfGeometry('./shootingstar3.gltf', 'ShootingStar');
    } catch (error) {
        console.error(`Failed to load satellite model: ${error}`);
        satGeo = new THREE.IcosahedronGeometry(1);
    }
    groupMap = new SatelliteGroupMap(scene, satGeo, interactiveLayer, clock);

    // Show and hide groups as the Satellites menu asks
    connectGroupButtons(groupMap);

    // Set the space stations (ISS & CSS) and the OneWeb constellation to show
    // on page load. Why OneWeb? Because it looks cool, I guess!
    const defaultGroups = new Set(["Space Stations", "OneWeb"]);
    await populateButtonGroup(defaultGroups).then(() => {
        initSettingsMenu();

        // the mouse hover behavior doesn't work well on mobile, but is ok on tablets,
        // at least when a touchpad peripheral is used, so I will leave this behavior in
        // unconditionally
        hoverHandler = new HoverIntentHandler(renderer, scene, camera, groupMap);

        selectionTracker = new SelectionTracker(renderer, scene, camera, controls, groupMap);
        window.addEventListener('selectSatellite', onSatelliteSelected, false);
        window.addEventListener('deselectSatellite', onSatelliteDeselected, false);
        initSatelliteSearch();
    });
}

function initSettingsMenu() {
    // The parts of the menu that the sky view has too: the speed, "Real-Time", the stars, and
    // "Show All" and "Hide All"
    const menu = initMenuControls({ clock, groupMap, getSkybox: () => skybox, viewParams });

    const dayBackButton = document.getElementById('day-back');
    const dayForwardButton = document.getElementById('day-forward');

    const sunButton = document.getElementById('sun');
    const cloudsButton = document.getElementById('clouds');
    const seaIceButton = document.getElementById('sea-ice');

    // Jump the simulation by a full day
    dayBackButton.addEventListener('click', () => menu.shiftTime(-secondsPerDay * 1000));
    dayForwardButton.addEventListener('click', () => menu.shiftTime(secondsPerDay * 1000));

    sunButton.addEventListener('click', () => {
        sun.visible = !sun.visible;
        sunButton.innerHTML = sun.visible ? 'Hide Sun' : 'Show Sun';
    });

    cloudsButton.addEventListener('click', () => {
        if (earth !== undefined) {
            const visible = earth.toggleClouds();
            cloudsButton.innerHTML = visible ? 'Hide Clouds' : 'Show Clouds';
        }
    });

    seaIceButton.addEventListener('click', () => {
        if (earth !== undefined) {
            const visible = earth.toggleSeaIce();
            seaIceButton.innerHTML = visible ? 'Hide Sea Ice' : 'Show Sea Ice';
        }
    });
}

function initSunPointingHelper() {
    // Create the sun pointing helper, if needed
    const length = 7;
    const color = 0x00ffff;
    sunHelper = new THREE.ArrowHelper(
        getSunPointingAngle(now),
        new THREE.Vector3(0, 0, 0),
        length,
        color
    );
    scene.add(sunHelper);
}

/* Selected satellite event handlers (Search bar, Satellites menu) */

// A satellite picked in the search bar, or in the Satellites menu's list of selected
// satellites: select it, or have the tooltip follow it again, and turn the camera to it
async function onSatelliteSelected(event) {
    const { groupUrl, satId } = event.detail;
    // A satellite is only in the scene while its group is shown, so turn the group on.
    // Selecting waits for the group to load, if it hasn't been shown before.
    showGroup(groupUrl);
    if (await groupMap.selectSatellite(groupUrl, satId)) {
        selectionTracker.flyTo();
    }
}

function onSatelliteDeselected(event) {
    const { groupUrl, satId } = event.detail;
    groupMap.deselectSatellite(groupUrl, satId);
}

function fitCameraToObject(camera, object, offset) {

    offset = offset || 1.25;

    const boundingBox = new THREE.Box3();

    // get bounding box of object - this will be used to setup controls and camera
    boundingBox.setFromObject(object);

    const dummy = new THREE.Vector3();
    const size = boundingBox.getSize(dummy);

    // get the max side of the bounding box (fits to width OR height as needed )
    const maxDim = Math.max(size.x, size.y, size.z);
    let cameraZ = Math.abs(maxDim / 4 * Math.tan(camera.fov * 2));
    cameraZ *= offset;


    camera.position.z = cameraZ;

    // DO NOT set camera.far in this context! The draw distance should stay fixed. Compare to the
    // version of this function in landing.js
    camera.updateProjectionMatrix();
}

function animate() {
    // Back in view after being hidden, the satellites are still where they were when the page
    // was left, until the workers have caught up a few milliseconds later: the frame already
    // on the screen stays until then (SatelliteGroupMap.positionsCurrent)
    if (groupMap !== undefined && !groupMap.positionsCurrent) {
        requestAnimationFrame(animate);
        return;
    }

    const deltaNow = clock.now();

    resizeToDisplay(renderer, camera);

    updateClock(deltaNow);

    if (earth !== undefined) {
        earth.update(deltaNow);
        // load larger textures if the camera has zoomed in (or the screen is high-DPI)
        earth.updateDetail(camera);
    }

    if (moon !== undefined) {
        moon.update(deltaNow);
    }

    if (groupMap !== undefined) {
        groupMap.update();
    }

    sun.update(deltaNow);
    if (moon !== undefined) {
        sun.setMoon(moon.moon.position, moon.parameters.radius);
    }

    controls.update();
    // after the controls, like the label below: the marker follows the ground, and moves the
    // camera itself on the way to and from the sky view
    groundMarker.update(deltaNow);
    // after the controls, so the label follows the camera without lagging a frame behind
    if (selectionTracker !== undefined) {
        selectionTracker.update();
    }
    stats.update();

    renderer.render(scene, camera);
    markFrame({
        earthTextured: earth?.ready === true,
        starsVisible: skybox?.isStarry() === true,
        satellitesVisible: groupMap?.anyGroupDisplayed() === true,
        cloudsVisible: earth?.earthMaterial?.uniforms.showClouds.value === true
    });
    requestAnimationFrame(animate);
}
