/* skyLabels.js - names on the sky of the sky view (skyview.js), and the alt-az grid
 *
 * Labels are HTML, in the #sky-labels layer over the canvas, so they stay crisp and use the
 * site's font:
 *   - the compass points (N, NE, E, ...) along the horizon, so the viewer always knows which way
 *     they face;
 *   - the planets and the Moon, set by the page and by planetMarkers.js with setLabel().
 * Each label is one element, made once and kept; update() only moves it, with a transform,
 * and shows or hides it, writing to the DOM only what changed, and never reads the layout
 * (the layer's size is read in onResize()).
 *
 * The grid is the observer's own coordinate grid: circles of equal altitude every 15 degrees
 * and lines of equal azimuth every 30 degrees, drawn on a sphere around the camera, turned with
 * the observer's local frame (which turns with the Earth). The ground, drawn after it, covers
 * its lower half.
 */
import * as THREE from 'three';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';

const DEG = Math.PI / 180;

// The compass points shown on the horizon; the first four are drawn more prominently
const COMPASS = [
    ['N', 0], ['E', 90], ['S', 180], ['W', 270],
    ['NE', 45], ['SE', 135], ['SW', 225], ['NW', 315]
];
// Compass labels stand on the horizon at their azimuth, lifted a few pixels by the CSS
// (.sky-label-compass) so the haze along the horizon doesn't swallow them. A fixed gap in
// pixels, rather than a fixed altitude, keeps them just above the horizon at any zoom: 1.5
// degrees is ~17 px at the default view but ~240 px zoomed in to 5 degrees.
const COMPASS_ALTITUDE = 0;

// Body labels sit this far (CSS pixels) to the right of and below the body, clear of its glow
const LABEL_OFFSET_X = 9;
const LABEL_OFFSET_Y = 5;
// ...and are hidden once the body is this far below the observer's horizon (degrees, near
// enough: it is added as a sine), behind the ground
const MIN_LABEL_ALTITUDE = -0.5;
const SIN_MIN_LABEL_ALTITUDE = Math.sin(MIN_LABEL_ALTITUDE * DEG);
// How far (CSS pixels) past the edge of the layer a label's anchor may be and still show: its
// text reaches back into view
const EDGE_MARGIN = 24;

// The grid: a sphere around the camera, inside the far plane, like the star map's overlays
const GRID_RADIUS = 100;
const GRID_ALTITUDE_STEP = 15;   // degrees between circles of equal altitude
const GRID_AZIMUTH_STEP = 30;    // degrees between lines of equal azimuth
const GRID_SEGMENT_DEGREES = 2;  // the circles are drawn in pieces this long (in azimuth)
const GRID_COLOR = 0xdfe8ff;     // cool white
const GRID_OPACITY = 0.16;
const GRID_WIDTH = 1;            // CSS pixels
const HORIZON_OPACITY = 0.32;
const HORIZON_WIDTH = 1.5;
// After everything in the sky (lines start at 3), before the ground (100), which covers the
// grid below the horizon
const GRID_RENDER_ORDER = 50;

const _view = new THREE.Vector3();
const _screen = new THREE.Vector2();
// Unit vector in the observer's local frame (x east, y up, z south) for an azimuth and
// altitude (degrees)
function localDirection(azimuthDeg, altitudeDeg, target) {
    const az = azimuthDeg * DEG;
    const alt = altitudeDeg * DEG;
    const horizontal = Math.cos(alt);
    return target.set(horizontal * Math.sin(az), Math.sin(alt), -horizontal * Math.cos(az));
}

// Segment end points of the alt-az grid on a sphere of this radius, in the observer's local
// frame, as { lines, horizon }: flat arrays of [x0, y0, z0, x1, y1, z1, ...]
export function buildGridPositions(radius = GRID_RADIUS) {
    const lines = [];
    const horizon = [];
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const push = (array) => {
        array.push(a.x * radius, a.y * radius, a.z * radius, b.x * radius, b.y * radius, b.z * radius);
    };

    // Circles of equal altitude, from the horizon up (the zenith is a point, not a circle).
    // Below the horizon the ground covers the sky, so nothing is drawn there.
    for (let altitude = 0; altitude < 90; altitude += GRID_ALTITUDE_STEP) {
        const target = altitude === 0 ? horizon : lines;
        for (let azimuth = 0; azimuth < 360; azimuth += GRID_SEGMENT_DEGREES) {
            localDirection(azimuth, altitude, a);
            localDirection(azimuth + GRID_SEGMENT_DEGREES, altitude, b);
            push(target);
        }
    }

    // Lines of equal azimuth, from the horizon up. They all meet at the zenith, so only the
    // four compass points' lines go all the way; the rest stop at the last circle, which keeps
    // the zenith from turning into a knot of lines.
    const lastCircle = 90 - GRID_ALTITUDE_STEP;
    for (let azimuth = 0; azimuth < 360; azimuth += GRID_AZIMUTH_STEP) {
        const top = azimuth % 90 === 0 ? 90 : lastCircle;
        // these are arcs of great circles through the camera, which project to straight lines
        // whatever their segments, but short segments keep the line clear of the near plane
        for (let altitude = 0; altitude < top; altitude += GRID_ALTITUDE_STEP / 3) {
            localDirection(azimuth, altitude, a);
            localDirection(azimuth, Math.min(altitude + GRID_ALTITUDE_STEP / 3, top), b);
            push(lines);
        }
    }
    return { lines, horizon };
}

export class SkyLabels {
    constructor({ container, scene, camera, observer }) {
        this.container = container;
        this.scene = scene;
        this.camera = camera;
        this.observer = observer;

        this.visible = true;
        this.width = 0;   // the layer's size in CSS pixels, from onResize()
        this.height = 0;

        // The camera's rotation, inverted, and its projection, refreshed every update()
        this.viewRotation = new THREE.Matrix4();

        // Compass points: their elements and their directions in the observer's frame
        this.compass = COMPASS.map(([text, azimuth], i) => {
            const className = i < 4 ? 'sky-label-compass sky-label-cardinal' : 'sky-label-compass';
            const label = this.createLabel(text, className);
            label.local = localDirection(azimuth, COMPASS_ALTITUDE, new THREE.Vector3());
            label.direction = new THREE.Vector3();
            return label;
        });

        // Labels set by the page: id -> label. Removed labels are kept for reuse.
        this.labels = new Map();
        this.pool = [];

        this.grid = this.createGrid();
        scene.add(this.grid);

        this.onResize();
    }

    createLabel(text, className) {
        const element = document.createElement('div');
        element.className = `sky-label ${className}`.trim();
        element.textContent = text;
        element.style.visibility = 'hidden';
        this.container.appendChild(element);
        return {
            element,
            text,
            className,
            // what the element shows now, so the DOM is written only when it changes
            shown: false,
            transform: ''
        };
    }

    createGrid() {
        const { lines, horizon } = buildGridPositions();
        const make = (positions, opacity, width) => {
            const geometry = new LineSegmentsGeometry();
            geometry.setPositions(positions);
            const material = new LineMaterial({
                color: GRID_COLOR,
                linewidth: width,
                transparent: true,
                opacity,
                depthTest: false,
                depthWrite: false
            });
            const line = new LineSegments2(geometry, material);
            line.renderOrder = GRID_RENDER_ORDER;
            // the group follows the camera, so the grid is always in view
            line.frustumCulled = false;
            line.cssWidth = width;
            return line;
        };
        const group = new THREE.Group();
        group.name = 'alt-az grid';
        this.gridLines = make(lines, GRID_OPACITY, GRID_WIDTH);
        this.horizonLine = make(horizon, HORIZON_OPACITY, HORIZON_WIDTH);
        group.add(this.gridLines, this.horizonLine);
        group.visible = false;
        return group;
    }

    // ---- The page's labels ----------------------------------------------------------------

    // Show text by a body in the sky. direction: a unit vector in the scene (it is copied), or
    // null to hide the label while keeping it for later. className is added to 'sky-label'.
    setLabel(id, text, direction, className = '') {
        let label = this.labels.get(id);
        if (!label) {
            // a removed label's element if there is one (its text and class are set below)
            label = this.pool.pop();
            if (!label) {
                label = this.createLabel(text, className);
                label.direction = new THREE.Vector3();
            }
            this.labels.set(id, label);
        }
        if (label.text !== text) {
            label.text = text;
            label.element.textContent = text;
        }
        if (label.className !== className) {
            label.className = className;
            label.element.className = `sky-label ${className}`.trim();
        }
        if (direction) {
            label.direction.copy(direction);
            label.hasDirection = true;
        } else {
            label.hasDirection = false;
        }
    }

    removeLabel(id) {
        const label = this.labels.get(id);
        if (!label) return;
        this.labels.delete(id);
        this.show(label, false);
        this.pool.push(label);
    }

    // ---- Visibility -----------------------------------------------------------------------

    // Show or hide all the text labels (the grid has its own switch). The labels set their own
    // visibility, which would show through a hidden parent, so the layer is taken out instead.
    setVisible(visible) {
        this.visible = visible;
        this.container.style.display = visible ? '' : 'none';
    }

    setGridVisible(visible) {
        this.grid.visible = visible;
    }

    get gridVisible() {
        return this.grid.visible;
    }

    // Call when the window (and so the label layer) changes size
    onResize() {
        this.width = this.container.clientWidth;
        this.height = this.container.clientHeight;
    }

    // ---- Per frame ------------------------------------------------------------------------

    // Call every frame after the camera has been oriented and placed (controls.update() and
    // camera.position), and before rendering.
    update() {
        const camera = this.camera;
        const observer = this.observer;

        if (this.grid.visible) {
            this.grid.position.copy(camera.position);
            this.grid.quaternion.copy(observer.frame);
            this.updateGridWidths();
        }
        if (!this.visible) return;

        // only the camera's rotation matters for things at infinity
        camera.updateMatrixWorld();
        this.viewRotation.extractRotation(camera.matrixWorldInverse);

        for (const label of this.compass) {
            label.direction.copy(label.local).applyQuaternion(observer.frame);
            this.place(label, label.direction, true);
        }
        const up = observer.up;
        for (const label of this.labels.values()) {
            // the horizon in the body's direction: the terrain's skyline, where known, else level
            const horizon = label.hasDirection
                ? observer.horizonSine(label.direction.dot(observer.north), label.direction.dot(observer.east)) : 0;
            if (!label.hasDirection || label.direction.dot(up) < horizon + SIN_MIN_LABEL_ALTITUDE) {
                this.show(label, false);
                continue;
            }
            this.place(label, label.direction, false);
        }
    }

    // Screen position (CSS pixels in the label layer) of a direction in the scene, or null
    // when it is behind the camera
    project(direction, target) {
        _view.copy(direction).applyMatrix4(this.viewRotation);
        // in front of the camera means -z; this also keeps away from the singularity at z = 0
        if (_view.z > -1e-3) return null;
        const e = this.camera.projectionMatrix.elements;
        const w = -_view.z;
        const ndcX = (e[0] * _view.x + e[8] * _view.z) / w;
        const ndcY = (e[5] * _view.y + e[9] * _view.z) / w;
        return target.set((ndcX + 1) / 2 * this.width, (1 - ndcY) / 2 * this.height);
    }

    place(label, direction, compass) {
        const screen = this.project(direction, _screen);
        if (screen === null || screen.x < -EDGE_MARGIN || screen.x > this.width + EDGE_MARGIN
            || screen.y < -EDGE_MARGIN || screen.y > this.height + EDGE_MARGIN) {
            this.show(label, false);
            return;
        }
        // Compass points: centered on their azimuth, standing on the horizon. Bodies: just
        // below and to the right. Rounded to a tenth of a pixel so a still view writes nothing.
        const x = Math.round((screen.x + (compass ? 0 : LABEL_OFFSET_X)) * 10) / 10;
        const y = Math.round((screen.y + (compass ? 0 : LABEL_OFFSET_Y)) * 10) / 10;
        const transform = compass
            ? `translate3d(${x}px, ${y}px, 0) translate(-50%, -100%)`
            : `translate3d(${x}px, ${y}px, 0)`;
        if (transform !== label.transform) {
            label.transform = transform;
            label.element.style.transform = transform;
        }
        this.show(label, true);
    }

    show(label, shown) {
        if (label.shown === shown) return;
        label.shown = shown;
        // visibility, unlike display, doesn't change the layout
        label.element.style.visibility = shown ? 'visible' : 'hidden';
    }

    // LineMaterial widths are in drawing-buffer pixels. LineSegments2 sets the material's
    // resolution to the drawing buffer's size as it renders, so its ratio to the layer's size
    // turns CSS pixels into drawing-buffer pixels (a frame late after a resize).
    updateGridWidths() {
        for (const line of [this.gridLines, this.horizonLine]) {
            const resolution = line.material.resolution;
            const ratio = resolution.y > 1 && this.height > 0
                ? resolution.y / this.height
                : (globalThis.devicePixelRatio || 1);
            line.material.linewidth = line.cssWidth * ratio;
        }
    }

    dispose() {
        this.scene.remove(this.grid);
        for (const line of [this.gridLines, this.horizonLine]) {
            line.geometry.dispose();
            line.material.dispose();
        }
        for (const label of [...this.compass, ...this.labels.values(), ...this.pool]) {
            label.element.remove();
        }
        this.labels.clear();
        this.pool.length = 0;
    }
}
