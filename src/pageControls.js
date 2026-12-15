/* pageControls.js - what the globe (satellites.html, viewer.js) and the sky view (skyview.html,
 * skyview.js) do the same way around their scenes: show the clock's time, keep the drawing
 * buffer the size of the canvas, show and hide the satellite groups as the Satellites menu
 * asks, and the parts of the settings menu that both pages have (the speed, "Real-Time", the
 * stars, "Show All" and "Hide All"). Each page adds what is its own to the menu: the globe its
 * day jumps and the Sun, the clouds and the sea ice; the sky view its hour jumps, its time
 * input, and the daylight, the labels and the grid.
 */
import Stats from 'three/addons/libs/stats.module.js';
import { setButtonState } from './buttonGroup.js';
import { renderPixelRatio } from './device.js';
import { SPEEDS } from './simClock.js';

const clockElement = document.getElementById('clock-time');
let previousClockValue = '';

// Show a time on the page's clock, as "14 Dec 2026 03:15:00 Z"
export function updateClock(date) {
    const utcDate = date.toUTCString().split(' ').slice(1, 4).join(' ');
    const utcTime = date.toISOString().split('T')[1].split('.')[0];
    const newClockValue = `${utcDate} ${utcTime} Z`;

    if (newClockValue !== previousClockValue) {
        clockElement.textContent = newClockValue;
        previousClockValue = newClockValue;
    }
}

// The frame rate meter in the corner of the scene, which the page updates every frame
export function addStats() {
    const stats = new Stats();
    stats.domElement.style.position = 'absolute';
    stats.domElement.style.top = '3.5rem';
    // Stats defaults to z-index 10000, which would float it above the drawers
    stats.domElement.style.zIndex = '1';
    document.querySelector('main').appendChild(stats.domElement);
    return stats;
}

// Keep the drawing buffer the size of the canvas on the page, at the pixel ratio the device
// gets (device.js), and the camera's aspect with it. Called every frame; returns whether the
// size changed.
export function resizeToDisplay(renderer, camera) {
    const canvas = renderer.domElement;
    const pixelRatio = renderPixelRatio();
    const width = Math.floor(canvas.clientWidth * pixelRatio);
    const height = Math.floor(canvas.clientHeight * pixelRatio);
    const needsResize = canvas.width !== width || canvas.height !== height;
    if (needsResize) {
        renderer.setSize(width, height, false);
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
    }
    return needsResize;
}

/* Button group event handlers (Show/Hide Satellites) */
export function connectGroupButtons(groupMap) {
    window.addEventListener('displayGroup', (event) => {
        const groupUrl = event.detail;

        if (groupMap.hasGroup(groupUrl)) {
            // Will post a message to the dedicated webworker to start updating
            // transform matrices for the InstancedMesh associated with this group
            groupMap.displayGroup(groupUrl);
        } else {
            // Will post a message to the dedicated webworker to initialize the group,
            // and creates a new InstancedMesh.
            groupMap.onInitGroup(groupUrl);
        }
    }, false);

    window.addEventListener('hideGroup', (event) => {
        const groupUrl = event.detail;
        groupMap.hideGroup(groupUrl);
    }, false);
}

/* The settings menu that drops down from the clock, as far as it is the same on both pages:
 * opening and closing it, the speed, "Real-Time", "Show/Hide Stars", and "Show All" and "Hide
 * All".
 *   clock           the page's SimClock
 *   groupMap        the page's SatelliteGroupMap
 *   getSkybox()     the star sphere (skybox.js), or undefined while it is loading
 *   viewParams      what the other view handed over in the address (readViewParams in
 *                   viewLink.js)
 *   onTimeChange()  optional: called when the menu opens and whenever the time or the speed
 *                   has been set, for a page that shows the time in the menu
 * Returns { shiftTime(millis) }, for the page's own ways of going to another time: it jumps
 * the simulation by that long, and shows that the time is no longer the real one.
 */
export function initMenuControls({ clock, groupMap, getSkybox, viewParams, onTimeChange }) {
    const settingsMenu = document.querySelector('.settings-menu');
    const toggleButton = document.querySelector('.menu-toggle');
    const menuToggle = document.getElementById('arrowicon-down');

    // Show or hide the menu, and keep its tab in step: the arrow on it, and what it tells a
    // screen reader (aria-expanded)
    function setMenuOpen(open) {
        settingsMenu.classList.toggle('hidden', !open);
        menuToggle.classList.toggle('on', open);
        toggleButton.setAttribute('aria-expanded', String(open));
    }

    function closeMenu() {
        setMenuOpen(false);
    }

    toggleButton.addEventListener('click', () => {
        const open = settingsMenu.classList.contains('hidden');
        setMenuOpen(open);
        if (open) {
            onTimeChange?.();
        }
    });

    // On narrow screens the drawers (the Satellites menu, and the sky view's Location menu)
    // cover this menu, so close it when either opens rather than leaving it open underneath
    window.addEventListener('groupDrawerOpened', closeMenu);
    window.addEventListener('locationDrawerOpened', closeMenu);

    const plusButton = document.getElementById('plus');
    const minusButton = document.getElementById('minus');
    const speedIndicator = document.getElementById('speed-indicator');
    const realTimeButton = document.getElementById('real-time');
    const realTimeIndicator = document.getElementById('real-time-indicator');
    const projectedIndicator = document.getElementById('projected-indicator');

    const starsButton = document.getElementById('stars');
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
        onTimeChange?.();
    }

    function updateSpeed(currentIndex) {
        const speedText = SPEEDS.get(clock.speed);
        speedIndicator.innerHTML = speedText;

        if (currentIndex >= SPEEDS.size - 1) {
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
        const keys = Array.from(SPEEDS.keys());
        const currentIndex = keys.indexOf(clock.speed);
        if (currentIndex < keys.length - 1) {
            clock.setSpeed(keys[currentIndex + 1]);
            updateSpeed(currentIndex + 1);
        }
    });

    minusButton.addEventListener('click', () => {
        const keys = Array.from(SPEEDS.keys());
        const currentIndex = keys.indexOf(clock.speed);
        if (currentIndex > 0) {
            clock.setSpeed(keys[currentIndex - 1]);
            updateSpeed(currentIndex - 1);
        }
    });

    realTimeButton.addEventListener('click', () => {
        // sets the speed back to 1 sec/s before updateSpeed reads it
        setRealTime(true);
        updateSpeed(0);
    });

    starsButton.addEventListener('click', () => {
        const skybox = getSkybox();
        if (skybox !== undefined) {
            skybox.toggleStars();
            if (skybox.isStarry()) {
                starsButton.innerHTML = 'Hide Stars';
            } else {
                starsButton.innerHTML = 'Show Stars';
            }
        }
    });

    showAllButton.addEventListener('click', async () => {
        await groupMap.toggleAllGroups(true);
        // this is the simplest way I could think of to do this, without creating
        // a spaghetti of state-transferring events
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

    // Opened from the other view at its time (viewLink.js): show the speed that was handed
    // over, and that the time isn't the real one
    if (viewParams.time !== null || viewParams.speed !== null) {
        updateSpeed(Array.from(SPEEDS.keys()).indexOf(clock.speed));
        setRealTime(false);
    }

    return {
        // The clock posts the change to the workers, which propagate the satellites, so they
        // stay in sync.
        shiftTime(millis) {
            clock.shift(millis);
            // The displayed time no longer tracks the real wall clock.
            setRealTime(false);
        }
    };
}
