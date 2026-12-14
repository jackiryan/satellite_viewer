/* skySatellitePointer.js - pointing at satellites in the sky view, which does for it what
 * hoverIntentHandler.js and selectionTracker.js do for the satellites page:
 *
 *   - A mouse or pen resting on a satellite shows a tooltip with its name, as on the satellites
 *     page. Touches can't hover.
 *   - Tapping or clicking a satellite selects it, or deselects it if it's selected, through
 *     SatelliteGroupMap's selection, so the Satellites menu and the search bar keep up. Tapping
 *     empty sky changes nothing, as on the satellites page.
 *   - The selected satellite the label follows (SatelliteGroupMap.followed) has a label next to
 *     it, with its name, while it is above the horizon and on screen.
 *   - A satellite picked in the search bar or in the Satellites menu (a window 'selectSatellite'
 *     event, see satelliteSearch.js and buttonGroup.js) is selected, and the view turns to it.
 *     If it is below the horizon, a short notice says when it rises instead.
 *
 * The horizon is the observer's (observer.js): with the terrain around them worked out, a
 * satellite counts as up once it has cleared the skyline, not at altitude 0.
 *
 * Unlike on the satellites page, hovering over another satellite doesn't take the label away
 * from the followed one: here they are two separate boxes, and both can show.
 */
import * as THREE from 'three';
import { placeTooltip } from './hoverIntentHandler.js';
import { showGroup } from './buttonGroup.js';

// How far from the pointer a satellite can be picked (CSS pixels); a fingertip covers more
const MOUSE_PICK_RADIUS = 14;
const TOUCH_PICK_RADIUS = 24;

// While the mouse rests, look for the satellite under it again this often (ms), as the
// satellites move past it
const HOVER_INTERVAL = 100;

// How long the notice that a satellite is below the horizon stays up (ms)
const NOTICE_DURATION = 10000;

// When a satellite rises, in the browser's time zone, for the notice: "at 14:32", or with the
// date, "Dec 12 at 03:10", if it isn't on the same day as now (the simulation time)
export function formatRiseTime(rise, now) {
    const time = rise.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    if (rise.toDateString() === now.toDateString()) {
        return `at ${time}`;
    }
    const day = rise.toLocaleDateString([], { month: 'short', day: 'numeric' });
    return `${day} at ${time}`;
}

// A tooltip with a name, in the style of the satellites page's (hoverIntentHandler.js)
function createTooltip(className) {
    const element = document.createElement('div');
    element.className = `tooltip selection-label ${className}`;
    element.setAttribute('aria-hidden', 'true');
    element.style.display = 'none';
    const name = document.createElement('span');
    element.append(name);
    document.querySelector('main').appendChild(element);
    return { element, name };
}

// Show the tooltip with this name next to (x, y), touching the DOM only where it changed
function showTooltip(tooltip, name, x, y) {
    if (tooltip.name.textContent !== name) {
        tooltip.name.textContent = name;
    }
    tooltip.element.style.display = 'block';
    placeTooltip(tooltip.element, x, y);
}

function hideTooltip(tooltip) {
    tooltip.element.style.display = 'none';
}

export class SkySatellitePointer {
    constructor({ renderer, camera, groupMap, controls, observer, clock }) {
        this.renderer = renderer;
        this.domElement = renderer.domElement;
        this.camera = camera;
        this.groupMap = groupMap;
        this.controls = controls;
        this.observer = observer;
        this.clock = clock;

        this.tooltip = createTooltip('sky-satellite-tooltip');
        this.label = createTooltip('sky-satellite-label');

        // "ISS (ZARYA) is below the horizon · rises at 14:32"
        this.notice = document.createElement('div');
        this.notice.className = 'tooltip sky-satellite-notice';
        this.notice.setAttribute('role', 'status');
        // shown and hidden with display, as .tooltip sets display: block over the hidden attribute
        this.notice.style.display = 'none';
        document.querySelector('main').appendChild(this.notice);
        // the satellite the notice is about, as { groupUrl, satId }, or null
        this.noticeFor = null;
        this.noticeTimer = null;

        // Where a hovering mouse or pen is (client coordinates), or null
        this.pointer = null;
        this.pointerMoved = false;
        this.lastPick = 0;
        // The satellite under it, as { groupUrl, satId, name }, or null
        this.hovered = null;
        // The kind of pointer that last pressed the canvas, for the pick radius of a tap whose
        // event doesn't say
        this.pressType = 'mouse';
        // The latest satellite picked in the search bar or the Satellites menu, so one picked
        // while an earlier one's group loads wins
        this.selectRequest = null;

        // Scratch objects
        this.position = new THREE.Vector3();
        this.projected = new THREE.Vector3();
        this.direction = new THREE.Vector3();

        this.listeners = [
            [this.domElement, 'pointermove', (event) => {
                if (event.pointerType === 'touch') return;
                this.pointer = { x: event.clientX, y: event.clientY };
                this.pointerMoved = true;
            }],
            [this.domElement, 'pointerleave', (event) => {
                if (event.pointerType === 'touch') return;
                this.pointer = null;
                this.hovered = null;
                hideTooltip(this.tooltip);
            }],
            [this.domElement, 'pointerdown', (event) => {
                this.pressType = event.pointerType;
            }],
            [window, 'selectSatellite', (event) => this.onSelectSatellite(event)],
            [window, 'deselectSatellite', (event) => {
                const { groupUrl, satId } = event.detail;
                this.groupMap.deselectSatellite(groupUrl, satId);
            }],
            [window, 'selectionChanged', () => {
                // the satellite the notice is about was deselected
                const about = this.noticeFor;
                if (about !== null && !this.groupMap.isSelected(about.groupUrl, about.satId)) {
                    this.hideNotice();
                }
            }]
        ];
        for (const [target, type, listener] of this.listeners) {
            target.addEventListener(type, listener);
        }

        this.onTap = this.onTap.bind(this);
        this.onDragStart = this.onDragStart.bind(this);
        this.controls.addEventListener('tap', this.onTap);
        this.controls.addEventListener('start', this.onDragStart);
    }

    // Whether the pointer is over a satellite, so anything else that shows tooltips
    // can leave it the tooltip
    isHovering() {
        return this.hovered !== null;
    }

    // A tap or click that didn't drag: select the satellite under it, or deselect it
    onTap(event) {
        const pointerType = event.pointerType ?? this.pressType;
        const radius = pointerType === 'touch' ? TOUCH_PICK_RADIUS : MOUSE_PICK_RADIUS;
        const picked = this.groupMap.pick(event.clientX, event.clientY, this.camera, this.domElement, radius);
        if (picked === null) {
            return;
        }
        this.selectRequest = null;
        this.hideNotice();
        this.groupMap.toggleSelection(picked.groupUrl, picked.satId);
        // look again, so a newly selected satellite's label takes the place of the tooltip
        this.pointerMoved = true;
    }

    // Dragging the sky around hides the tooltip until the pointer rests again
    onDragStart() {
        this.hovered = null;
        hideTooltip(this.tooltip);
    }

    // A satellite picked in the search bar or the Satellites menu: select it, or have the label
    // follow it again, and turn the view to it, or say when it rises if it's below the horizon
    async onSelectSatellite(event) {
        const { groupUrl, satId } = event.detail;
        const request = {};
        this.selectRequest = request;
        this.hideNotice();
        // A satellite is only in the sky while its group is shown, so turn the group on.
        // Selecting waits for the group to load, if it hasn't been shown before.
        showGroup(groupUrl);
        const followed = await this.groupMap.selectSatellite(groupUrl, satId);
        if (!followed || this.selectRequest !== request) {
            return;
        }

        const name = this.groupMap.map.get(groupUrl).names[satId];
        const look = this.groupMap.lookAngles(groupUrl, satId);
        if (look === null) {
            this.showNotice(groupUrl, satId, `${name} has no known position`);
            return;
        }
        if (look.aboveHorizon) {
            this.controls.lookAt(this.observer.directionAt(look.azimuth, look.altitude, this.direction));
            return;
        }
        const now = this.clock.now();
        const rise = this.groupMap.nextRise(groupUrl, satId, now);
        const when = rise === null ? 'does not rise in the next 24 hours' : `rises ${formatRiseTime(rise, now)}`;
        // above the level horizon, but behind the land around the observer
        const where = look.altitude >= 0 ? 'is behind the terrain' : 'is below the horizon';
        this.showNotice(groupUrl, satId, `${name} ${where} · ${when}`);
    }

    showNotice(groupUrl, satId, text) {
        clearTimeout(this.noticeTimer);
        this.notice.textContent = text;
        this.notice.style.display = 'block';
        this.noticeFor = { groupUrl, satId };
        this.noticeTimer = setTimeout(() => this.hideNotice(), NOTICE_DURATION);
    }

    hideNotice() {
        clearTimeout(this.noticeTimer);
        this.noticeTimer = null;
        this.notice.style.display = 'none';
        this.noticeFor = null;
    }

    // Call every frame, after groupMap.update and after the camera has moved
    update() {
        this.camera.updateMatrixWorld();

        if (this.pointer !== null && !this.controls.isDragging) {
            const now = performance.now();
            if (this.pointerMoved || now - this.lastPick >= HOVER_INTERVAL) {
                this.pointerMoved = false;
                this.lastPick = now;
                this.hovered = this.groupMap.pick(this.pointer.x, this.pointer.y, this.camera,
                    this.domElement, MOUSE_PICK_RADIUS);
            }
        } else {
            this.hovered = null;
        }

        const labelled = this.updateLabel();

        const hovered = this.hovered;
        // the label already names the followed satellite
        if (hovered === null || (labelled && this.groupMap.isFollowed(hovered.groupUrl, hovered.satId))) {
            hideTooltip(this.tooltip);
            return;
        }
        // it has set, or its group was hidden, since it was picked
        const look = this.groupMap.lookAngles(hovered.groupUrl, hovered.satId);
        if (look === null || !look.aboveHorizon) {
            hideTooltip(this.tooltip);
            return;
        }
        showTooltip(this.tooltip, hovered.name, this.pointer.x, this.pointer.y);
    }

    // Keep the label next to the followed satellite. Returns whether it is showing.
    updateLabel() {
        const followed = this.groupMap.followed;
        const look = followed === null ? null : this.groupMap.lookAngles(followed.groupUrl, followed.satId);
        if (look === null || !look.aboveHorizon) {
            hideTooltip(this.label);
            return false;
        }
        // it has risen since the notice said when it would
        if (this.noticeFor?.groupUrl === followed.groupUrl && this.noticeFor.satId === followed.satId) {
            this.hideNotice();
        }

        const position = this.groupMap.getSatellitePosition(followed.groupUrl, followed.satId, this.position);
        const projected = this.projected.copy(position).project(this.camera);
        // behind the camera, or past the near or far plane
        if (Math.abs(projected.z) > 1) {
            hideTooltip(this.label);
            return false;
        }
        const rect = this.domElement.getBoundingClientRect();
        const x = rect.left + (projected.x + 1) / 2 * rect.width;
        const y = rect.top + (1 - projected.y) / 2 * rect.height;
        if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) {
            hideTooltip(this.label);
            return false;
        }
        showTooltip(this.label, followed.name, x, y);
        return true;
    }

    dispose() {
        for (const [target, type, listener] of this.listeners) {
            target.removeEventListener(type, listener);
        }
        this.controls.removeEventListener('tap', this.onTap);
        this.controls.removeEventListener('start', this.onDragStart);
        clearTimeout(this.noticeTimer);
        this.tooltip.element.remove();
        this.label.element.remove();
        this.notice.remove();
    }
}
