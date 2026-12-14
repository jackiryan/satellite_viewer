/* skySatellites.js - the satellites of the sky view, seen from the ground
 *
 * SkySatelliteMap is the satellites page's SatelliteGroupMap (satelliteGroupMap.js), drawn for a
 * camera that stands at the observer (observer.js) and looks up. The groups, their workers, the
 * selection and the search all work as they do there. What changes is how they are drawn:
 *
 *   - Each group is a THREE.Points cloud instead of an InstancedMesh of satellite models, which
 *     would be far too small to see from hundreds of km away. The points read their positions
 *     straight from the shared buffer of instance matrices that the workers write
 *     (satelliteWorker.js), so nothing is copied on the main thread. The shaders
 *     (shaders/skyview/satellitePoints*.glsl) size each point by its distance, dim the ones in the
 *     Earth's shadow and drop the ones below the horizon.
 *
 * The horizon, here and throughout, is the observer's (observer.js): the skyline of the land
 * around them once that has been worked out (terrainHorizon.js), and the level horizon until
 * then. What is drawn, what can be picked, where the pass tracks end and when a satellite is
 * said to rise all go by the same one.
 *   - The orbit lines of the satellites page show the orbit in space, which from the ground is a
 *     confusing loop through the Earth. In their place a selected satellite gets its pass track:
 *     its path across this observer's sky, from 20 minutes before to 20 minutes after the
 *     simulation time, dashed where it has been and solid where it is going.
 *
 * The pass tracks, nextRise and the rise times need each satellite's orbital elements on the main
 * thread as well as in its worker. The group's entities (its TLEs) are kept for that, but satrecs
 * are only made for the satellites that are selected or asked about.
 *
 * Frames: as on the satellites page, the scene is TEME with axes (x, y, z) = TEME (x, z, -y), in
 * units of 6371 km / 5, and the Earth turns about +Y by the Greenwich sidereal time (gstime.js).
 * The pass track is worked out in the Earth-fixed frame (TEME turned back by the sidereal time
 * of each sample), where the observer stands still, and drawn turned with the Earth to the
 * current time, so it stays put over the ground as a real pass does.
 */
import * as THREE from 'three';
import { twoline2satrec, propagate } from 'satellite.js';
import gstime from './gstime.js';
import { SatelliteGroupMap } from './satelliteGroupMap.js';
import { KM_TO_SCENE } from './observer.js';
import { horizonSineAt } from './terrainHorizon.js';
import vertexShader from './shaders/skyview/satellitePointsVertex.glsl';
import fragmentShader from './shaders/skyview/satellitePointsFragment.glsl';

const DEG = Math.PI / 180;
const Y_AXIS = new THREE.Vector3(0, 1, 0);

// Same as the default material in satelliteGroupMap.js, used for groups without a baseColor
const DEFAULT_COLOR = '#c4a484';

// The globe's radius in the scene (earth.js), for the Earth's shadow
const EARTH_RADIUS = 5;
// The shadow's edge is softened over this much (scene units, about 25 km) in the shader; a
// satellite counts as sunlit past the middle of it
const SHADOW_EDGE = 0.02;

// The pass track: how far before and after the simulation time it reaches, and how often it is
// sampled (seconds). A low satellite crosses the sky in about 10 minutes and moves about 115 km
// in 15 s, which the track's straight pieces follow to within a few hundred meters.
const TRACK_BEFORE = 20 * 60;
const TRACK_AFTER = 20 * 60;
const TRACK_STEP = 15;
// The track is worked out again once the simulation time has moved this far (ms) from when it
// was last worked out. In between, only the split between where the satellite has been and
// where it is going moves.
const TRACK_REFRESH = 30 * 1000;
// Dashes of the part of the track already flown (scene units, about 40 km)
const TRACK_DASH = 0.03;

// nextRise looks ahead in steps this long (ms), then narrows the rise down to this (ms). A pass
// shorter than a step, low on the horizon, can be missed.
const RISE_STEP = 30 * 1000;
const RISE_TOLERANCE = 500;

// The pick radius of a satellite on screen, in CSS pixels (see pick)
const PICK_RADIUS = 14;

function selectionKey(groupUrl, satId) {
    return `${groupUrl}#${satId}`;
}

/* Orbits and the observer, in the Earth-fixed frame */

// Position of the satellite at this time, in scene units, in the scene's axes turned back to a
// sidereal time of zero (the Earth-fixed frame of Observer.fixedPosition), or null if SGP4
// can't place it (it has decayed, or its elements are bad)
function earthFixedPosition(satrec, date, target) {
    let position;
    try {
        position = propagate(satrec, date)?.position;
    } catch (error) {
        return null;
    }
    if (!position || !Number.isFinite(position.x + position.y + position.z)) {
        return null;
    }
    // TEME -> Earth-fixed is a turn back about the pole by the sidereal time
    const g = gstime(date);
    const c = Math.cos(g);
    const s = Math.sin(g);
    const x = c * position.x + s * position.y;
    const y = -s * position.x + c * position.y;
    // TEME (x, y, z) -> scene (x, z, -y), as temeToScene in observer.js
    return target.set(x, position.z, -y).multiplyScalar(KM_TO_SCENE);
}

// How a point in the Earth-fixed frame is seen from the observer: its height above the
// observer's level horizon plane (scene units, the sign of its altitude), azimuth and altitude
// (degrees) and range (km); and its clearance, how far it is above the observer's horizon
// (the terrain's skyline, where known) as the sine of its altitude less the horizon's in its
// direction, which is negative where the shader drops it and the ground covers it
function lookFromObserver(observer, fixed, target = {}) {
    const dx = fixed.x - observer.fixedPosition.x;
    const dy = fixed.y - observer.fixedPosition.y;
    const dz = fixed.z - observer.fixedPosition.z;
    const up = observer.fixedUp;
    const north = observer.fixedNorth;
    const east = observer.fixedEast;
    const u = dx * up.x + dy * up.y + dz * up.z;
    const n = dx * north.x + dy * north.y + dz * north.z;
    const e = dx * east.x + dy * east.y + dz * east.z;
    target.up = u;
    target.azimuth = ((Math.atan2(e, n) / DEG) + 360) % 360;
    target.altitude = Math.atan2(u, Math.hypot(n, e)) / DEG;
    const range = Math.hypot(dx, dy, dz);
    target.rangeKm = range / KM_TO_SCENE;
    target.clearance = u / range - observer.horizonSine(n, e);
    return target;
}

// Turn a point in the Earth-fixed frame about the pole by this angle, which takes it into the
// scene at the time of that sidereal time (as Observer.applyRotation does)
function turnAboutPole(v, angle, target) {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    return target.set(c * v.x + s * v.z, v.y, -s * v.x + c * v.z);
}

// Whether a satellite at this position in the scene is out of the Earth's shadow, taken as a
// cylinder behind the Earth along the direction of the Sun (a unit vector)
export function isSunlit(position, sunDirection, earthRadius = EARTH_RADIUS) {
    const along = position.dot(sunDirection);
    if (along >= 0) {
        return true;
    }
    const offAxisSq = position.lengthSq() - along * along;
    const edge = earthRadius + SHADOW_EDGE / 2;
    return offAxisSq > edge * edge;
}

/* The satellite's path across the observer's sky, around the time date.
 *
 * Samples the satellite every `step` seconds from `before` seconds before date to `after` seconds
 * after it (date itself is always a sample). Each sample is
 *     { time (ms), position, azimuth, altitude, rangeKm }
 * with the position in the scene at date: the Earth-fixed position turned with the Earth to
 * date's sidereal time, so the whole track lies over the ground as it is at date, and the sample
 * at date is where the satellite is drawn. position is null where SGP4 failed.
 *
 * segments are the parts of the track above the horizon, each { points: [{ time, position }] },
 * cut at the horizon (the cut points are interpolated between the samples on either side, in
 * position and time: exactly for the level horizon, and to a small fraction of a second where
 * the straight piece between them meets the skyline of the terrain). A track that dips below
 * the horizon and comes back up is two segments; behind a mountain narrower than a step of the
 * track, the ground drawn over the track does the hiding.
 *
 * Only the observer's Earth-fixed position and axes, and their horizon, are used, so the
 * observer need not be updated to date.
 */
export function passTrack(satrec, date, observer, { before = TRACK_BEFORE, after = TRACK_AFTER, step = TRACK_STEP } = {}) {
    const t0 = date.getTime();
    const turn = gstime(date);
    const fixed = new THREE.Vector3();
    const look = {};

    const samples = [];
    const first = Math.floor(before / step);
    const last = Math.floor(after / step);
    for (let k = -first; k <= last; k++) {
        const time = t0 + k * step * 1000;
        if (earthFixedPosition(satrec, new Date(time), fixed) === null) {
            samples.push({ time, position: null, azimuth: NaN, altitude: NaN, rangeKm: NaN, up: NaN, clearance: NaN });
            continue;
        }
        lookFromObserver(observer, fixed, look);
        samples.push({
            time,
            position: turnAboutPole(fixed, turn, new THREE.Vector3()),
            azimuth: look.azimuth,
            altitude: look.altitude,
            rangeKm: look.rangeKm,
            // height above the level horizon plane, which changes linearly along a straight
            // piece of the track, so the level horizon can be cut exactly
            up: look.up,
            // above the observer's horizon where this isn't negative
            clearance: look.clearance,
            // in the Earth-fixed frame, to find where a piece meets the terrain's skyline
            fixed: fixed.clone()
        });
    }

    const segments = [];
    let current = null;
    const close = () => {
        if (current !== null && current.points.length >= 2) {
            segments.push(current);
        }
        current = null;
    };
    // the point where the piece from a to b crosses the horizon
    const crossing = (a, b) => {
        let f;
        if (observer.terrain === null) {
            f = a.up / (a.up - b.up);
        } else {
            // The skyline isn't a plane, so narrow down where the straight piece goes behind
            // it by halving: 16 times takes a 15 s piece to a quarter of a millisecond
            let from = 0;
            let to = 1;
            for (let i = 0; i < 16; i++) {
                const middle = (from + to) / 2;
                fixed.lerpVectors(a.fixed, b.fixed, middle);
                if ((lookFromObserver(observer, fixed, look).clearance >= 0) === (a.clearance >= 0)) {
                    from = middle;
                } else {
                    to = middle;
                }
            }
            f = (from + to) / 2;
        }
        return {
            time: a.time + f * (b.time - a.time),
            position: new THREE.Vector3().lerpVectors(a.position, b.position, f)
        };
    };

    let previous = null;
    for (const sample of samples) {
        if (sample.position === null) {
            close();
            previous = null;
            continue;
        }
        const point = { time: sample.time, position: sample.position };
        const above = sample.clearance >= 0;
        if (previous === null) {
            if (above) {
                current = { points: [point] };
            }
        } else if (previous.clearance >= 0) {
            if (above) {
                current.points.push(point);
            } else {
                current.points.push(crossing(previous, sample));
                close();
            }
        } else if (above) {
            current = { points: [crossing(previous, sample), point] };
        }
        previous = sample;
    }
    close();

    return { samples, segments };
}

// The next time after date that the satellite rises above the observer's horizon (over the
// terrain's skyline, where that is known), within maxHours, or null if it doesn't (or SGP4
// can't place it). If it is up at date, this is the rise after it sets. Looks ahead in
// RISE_STEP steps, then narrows the rise down by bisection.
export function nextRiseTime(satrec, date, observer, maxHours = 24) {
    const fixed = new THREE.Vector3();
    const look = {};
    // how far above the horizon it is (negative below)
    const heightAt = (time) => {
        if (earthFixedPosition(satrec, new Date(time), fixed) === null) {
            return null;
        }
        return lookFromObserver(observer, fixed, look).clearance;
    };

    const start = date.getTime();
    const end = start + maxHours * 3600 * 1000;
    let previousTime = start;
    let previousHeight = heightAt(start);
    while (previousTime < end) {
        const t = Math.min(previousTime + RISE_STEP, end);
        const height = heightAt(t);
        if (height !== null && previousHeight !== null && previousHeight < 0 && height >= 0) {
            let below = previousTime;
            let above = t;
            while (above - below > RISE_TOLERANCE) {
                const middle = (below + above) / 2;
                const h = heightAt(middle);
                if (h !== null && h >= 0) {
                    above = middle;
                } else {
                    below = middle;
                }
            }
            return new Date(Math.round(above));
        }
        previousTime = t;
        previousHeight = height;
    }
    return null;
}

/* The satellite nearest a point on the screen.
 *
 * groups: [{ groupUrl, array, count }], array being a group's instance matrices
 * viewProjection: the elements of the camera's projection matrix times its inverse world matrix
 * width, height: the canvas's size, x, y: the point on it, radius: how far from the point a
 *     satellite can be (all in CSS pixels)
 * observerPosition, observerUp: satellites below the horizon are skipped
 * terrain: with the terrain's skyline for a horizon, { north, east, sines }: the observer's
 *     north and east in the scene and the horizon's sines (Observer.horizonSines); null for
 *     the level horizon
 *
 * Returns { groupUrl, satId } or null.
 */
export function pickNearest(groups, viewProjection, width, height, x, y, radius, observerPosition, observerUp, terrain = null) {
    const m = viewProjection;
    const ox = observerPosition.x, oy = observerPosition.y, oz = observerPosition.z;
    const ux = observerUp.x, uy = observerUp.y, uz = observerUp.z;
    let best = null;
    let bestDistSq = radius * radius;
    for (const { groupUrl, array: a, count } of groups) {
        for (let i = 0; i < count; i++) {
            const o = i * 16;
            const px = a[o + 12], py = a[o + 13], pz = a[o + 14];
            // the worker zeroes the matrix of a satellite with no valid position; written so
            // that a NaN position is skipped too
            if (!(px * px + py * py + pz * pz > 0)) continue;
            // below the level horizon (where the shader drops it, and the ground covers it).
            // Against the terrain's skyline, which takes more working out, only the few
            // satellites that turn out to be near the point are checked, below.
            const dx = px - ox, dy = py - oy, dz = pz - oz;
            const up = dx * ux + dy * uy + dz * uz;
            if (terrain === null && up < 0) continue;

            // project to the screen; w is the distance in front of the camera
            const w = m[3] * px + m[7] * py + m[11] * pz + m[15];
            if (w <= 0) continue;
            const sx = ((m[0] * px + m[4] * py + m[8] * pz + m[12]) / w + 1) / 2 * width;
            const sy = (1 - (m[1] * px + m[5] * py + m[9] * pz + m[13]) / w) / 2 * height;
            const distSq = (sx - x) * (sx - x) + (sy - y) * (sy - y);
            if (distSq <= bestDistSq) {
                if (terrain !== null) {
                    // behind the terrain, as the shader has it (satellitePointsVertex.glsl)
                    const north = dx * terrain.north.x + dy * terrain.north.y + dz * terrain.north.z;
                    const east = dx * terrain.east.x + dy * terrain.east.y + dz * terrain.east.z;
                    if (up < horizonSineAt(terrain.sines, Math.atan2(east, north)) * Math.hypot(dx, dy, dz)) continue;
                }
                best = { groupUrl, satId: i };
                bestDistSq = distSq;
            }
        }
    }
    return best;
}

/* Stands in for a group's OrbitManager (orbitManager.js). An orbit drawn around the Earth makes
 * no sense seen from the ground, where the pass tracks take its place, but SatelliteGroupMap
 * calls into the orbit manager when satellites are selected, hovered over, shown and hidden. */
class NoOrbits {
    constructor() {
        this.orbits = new Map();
        this.currentHover = null;
        this.displayed = false;
    }

    showOrbit() {}
    hideOrbit() {}
    updateOrbit() {}
    updateOrbitIndex() {}
    pinOrbit() {}
    unpinOrbit() {}

    hideOrbits() {
        this.displayed = false;
    }

    showOrbits() {
        this.displayed = true;
    }

    async updateHover(satId) {
        this.currentHover = satId;
    }

    satDisplayed() {
        return false;
    }
}

export class SkySatelliteMap extends SatelliteGroupMap {
    constructor(scene, layer, clock, observer) {
        // Each group is drawn as points (initGroup), so the parent's satellite geometry is
        // never used
        super(scene, null, layer, clock);
        this.clock = clock;
        this.observer = observer;

        // Shared by every group's material and the selection rings', so each is set once a
        // frame (the sky dome's materials share theirs the same way, skyDome.js)
        this.uniforms = {
            uObserverPosition: new THREE.Uniform(new THREE.Vector3()),
            uObserverUp: new THREE.Uniform(new THREE.Vector3(0, 1, 0)),
            // the observer's horizon, by azimuth, which north and east give (terrainHorizon.glsl)
            uObserverNorth: new THREE.Uniform(new THREE.Vector3(0, 0, -1)),
            uObserverEast: new THREE.Uniform(new THREE.Vector3(1, 0, 0)),
            uHorizon: new THREE.Uniform(observer.horizonTexture),
            uSunDirection: new THREE.Uniform(new THREE.Vector3(1, 0, 0)),
            uEarthRadius: new THREE.Uniform(EARTH_RADIUS),
            uKmPerUnit: new THREE.Uniform(1 / KM_TO_SCENE),
            uPixelRatio: new THREE.Uniform(1)
        };

        // Bumped by every change to the selection (announceSelection), so the pass tracks
        // know to follow it
        this.selectionVersion = 0;
        // satrecs on the main thread, by selectionKey, for the selected satellites and those
        // asked about in nextRise (null for one whose elements SGP4 can't read)
        this.satrecs = new Map();

        // A ring around each selected satellite
        this.ringCapacity = 0;
        this.ringMaterial = new THREE.ShaderMaterial({
            name: 'SkySatelliteRings',
            uniforms: {
                ...this.uniforms,
                uColor: new THREE.Uniform(new THREE.Color(1, 1, 1))
            },
            defines: { SELECTION_RING: '' },
            vertexShader,
            fragmentShader,
            transparent: true,
            depthTest: false,
            depthWrite: false
        });
        this.rings = new THREE.Points(this.createRingGeometry(8), this.ringMaterial);
        this.rings.name = 'selected satellites';
        this.rings.renderOrder = 2;
        this.rings.frustumCulled = false;
        this.rings.visible = false;
        this.scene.add(this.rings);

        // The pass tracks of the selected satellites, by selectionKey, as
        // { groupUrl, satId, segments, past, future } (see computeTracks)
        this.tracks = new Map();
        this.trackGroup = new THREE.Group();
        this.trackGroup.name = 'pass tracks';
        this.scene.add(this.trackGroup);
        // When and for what the tracks were last worked out
        this.trackState = { selectionVersion: -1, time: NaN, sidereal: 0, location: '', stale: true };

        // Scratch objects
        this.position = new THREE.Vector3();
        this.lookDirection = new THREE.Vector3();
        this.altAz = { azimuth: 0, altitude: 0 };
        this.viewProjection = new THREE.Matrix4();
        this.splitPoint = new THREE.Vector3();
    }

    /* Groups */

    // As SatelliteGroupMap.initGroup, but the group is a THREE.Points cloud whose positions are
    // the workers' instance matrices themselves: an interleaved buffer over the shared array,
    // 16 floats to a satellite, with the position at elements 12-14.
    async initGroup(groupUrl, count, baseColor) {
        const color = new THREE.Color(baseColor ?? DEFAULT_COLOR);

        const sharedTransformBuffer = new SharedArrayBuffer(count * 16 * 4);
        const matrices = new THREE.InterleavedBuffer(new Float32Array(sharedTransformBuffer), 16);
        matrices.setUsage(THREE.DynamicDrawUsage);
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.InterleavedBufferAttribute(matrices, 3, 12));

        const material = new THREE.ShaderMaterial({
            name: 'SkySatellitePoints',
            uniforms: {
                ...this.uniforms,
                uColor: new THREE.Uniform(color)
            },
            vertexShader,
            fragmentShader,
            // the soft edges blend over the sky; the ground (renderOrder 100) is drawn over them
            transparent: true,
            depthTest: false,
            depthWrite: false
        });

        const points = new THREE.Points(geometry, material);
        points.name = groupUrl;
        // The parent class, and anything written for the satellites page, read a group's
        // satellites from mesh.instanceMatrix.array and mesh.count, as on an InstancedMesh.
        // These are the same buffer and count; setting needsUpdate on the buffer uploads it.
        points.instanceMatrix = matrices;
        points.count = count;
        points.layers.enable(this.layer);
        // after the Moon and the Sun, before the pass tracks (renderOrder 3) and the ground
        points.renderOrder = 2;
        // the satellites move, and are all around the observer
        points.frustumCulled = false;

        const groupDb = await this.fetchEntities(groupUrl);
        if (groupDb === undefined) {
            geometry.dispose();
            material.dispose();
            return;
        }

        // displayed is false until the worker has written the first positions
        this.map.set(groupUrl, {
            displayed: false,
            names: Object.keys(groupDb.entities),
            mesh: points,
            orbitManager: new NoOrbits(),
            color,
            // each satellite's { noradId, tleLine1, tleLine2 }, in the same order as in the
            // worker, for the satrecs made on the main thread (getSatrec)
            entities: Object.values(groupDb.entities)
        });

        this.workerPool.registerCallback(groupUrl, (event) => {
            if (event.type === 'eventLoopStarted') {
                this.displayGroup(event.payload);
            }
            // the orbit updates of the satellites page (posVel) aren't asked for here
        });

        this.workerPool.postMessage(groupUrl, {
            action: 'init',
            data: {
                url: groupUrl,
                groupData: this.JSONtoArrayBuffer(groupDb),
                buffer: sharedTransformBuffer
            }
        });
    }

    // As SatelliteGroupMap.displayGroup, for a group of points: there is no bounding sphere to
    // compute (it isn't frustum culled) and no orbits to show
    displayGroup(groupUrl) {
        const groupObj = this.map.get(groupUrl);
        if (groupObj === undefined || groupObj.displayed) {
            return;
        }
        this.workerPool.postMessage(groupUrl, {
            action: 'display',
            data: { url: groupUrl }
        });
        groupObj.displayed = true;
        groupObj.mesh.instanceMatrix.needsUpdate = true;
        this.scene.add(groupObj.mesh);

        this.displayWaiters.get(groupUrl)?.forEach((resolve) => resolve());
        this.displayWaiters.delete(groupUrl);
    }

    announceSelection() {
        this.selectionVersion++;
        super.announceSelection();
    }

    /* Per frame */

    // The direction of the Sun, a unit vector in the scene, for the Earth's shadow
    setSunDirection(direction) {
        this.uniforms.uSunDirection.value.copy(direction).normalize();
    }

    // Drawing-buffer pixels per CSS pixel (canvas.width / canvas.clientWidth), for the size of
    // the points
    setPixelRatio(ratio) {
        this.uniforms.uPixelRatio.value = ratio;
    }

    // The observer has moved, or their horizon has changed (the terrain around them has been
    // worked out): work the pass tracks out again. (A change of the observer's latitude,
    // longitude or height is also noticed by itself in update.)
    setObserverChanged() {
        this.trackState.stale = true;
    }

    // Call every frame, after observer.update(date), with the same simulation time
    update(date = this.clock.now()) {
        // uploads the positions the workers wrote since the last frame
        super.update();

        this.uniforms.uObserverPosition.value.copy(this.observer.position);
        this.uniforms.uObserverUp.value.copy(this.observer.up);
        this.uniforms.uObserverNorth.value.copy(this.observer.north);
        this.uniforms.uObserverEast.value.copy(this.observer.east);

        this.updateRings();
        this.updateTracks(date);
    }

    /* Selection rings */

    createRingGeometry(capacity) {
        const geometry = new THREE.BufferGeometry();
        const position = new THREE.BufferAttribute(new Float32Array(capacity * 3), 3);
        const markerColor = new THREE.BufferAttribute(new Float32Array(capacity * 3), 3);
        position.setUsage(THREE.DynamicDrawUsage);
        markerColor.setUsage(THREE.DynamicDrawUsage);
        geometry.setAttribute('position', position);
        geometry.setAttribute('markerColor', markerColor);
        geometry.setDrawRange(0, 0);
        this.ringCapacity = capacity;
        return geometry;
    }

    updateRings() {
        let n = 0;
        for (const { groupUrl, satId } of this.selected.values()) {
            const position = this.getSatellitePosition(groupUrl, satId, this.position);
            if (position === null) {
                continue;
            }
            if (n === this.ringCapacity) {
                const old = this.rings.geometry;
                this.rings.geometry = this.createRingGeometry(this.ringCapacity * 2);
                this.rings.geometry.attributes.position.array.set(old.attributes.position.array);
                this.rings.geometry.attributes.markerColor.array.set(old.attributes.markerColor.array);
                old.dispose();
            }
            const color = this.map.get(groupUrl).color;
            this.rings.geometry.attributes.position.setXYZ(n, position.x, position.y, position.z);
            this.rings.geometry.attributes.markerColor.setXYZ(n, color.r, color.g, color.b);
            n++;
        }
        const geometry = this.rings.geometry;
        geometry.setDrawRange(0, n);
        geometry.attributes.position.needsUpdate = true;
        geometry.attributes.markerColor.needsUpdate = true;
        this.rings.visible = n > 0;
    }

    /* Pass tracks */

    updateTracks(date) {
        const now = date.getTime();
        const observer = this.observer;
        const state = this.trackState;
        const location = `${observer.latitude},${observer.longitude},${observer.height}`;
        if (state.stale || state.selectionVersion !== this.selectionVersion ||
            state.location !== location || !(Math.abs(now - state.time) <= TRACK_REFRESH)) {
            this.computeTracks(date);
            state.stale = false;
            state.selectionVersion = this.selectionVersion;
            state.location = location;
            state.time = now;
            state.sidereal = gstime(date);
        }

        // The tracks were drawn over the ground as it was when they were worked out; turn them
        // with the Earth since then
        this.trackGroup.quaternion.setFromAxisAngle(Y_AXIS, gstime(date) - state.sidereal);

        for (const track of this.tracks.values()) {
            const visible = this.groupDisplayed(track.groupUrl);
            track.past.visible = visible;
            track.future.visible = visible;
            if (visible) {
                this.splitTrack(track, now);
            }
        }
    }

    // Work out the pass track of every selected satellite, and drop those of the satellites
    // no longer selected
    computeTracks(date) {
        for (const [key, track] of this.tracks) {
            if (!this.selected.has(key)) {
                this.disposeTrack(track);
                this.tracks.delete(key);
            }
        }
        for (const key of this.satrecs.keys()) {
            if (!this.selected.has(key)) {
                this.satrecs.delete(key);
            }
        }

        for (const [key, { groupUrl, satId }] of this.selected) {
            const group = this.map.get(groupUrl);
            if (group === undefined) {
                continue;
            }
            let track = this.tracks.get(key);
            if (track === undefined) {
                track = this.createTrack(groupUrl, satId, group.color);
                this.tracks.set(key, track);
            }
            const satrec = this.getSatrec(groupUrl, satId);
            track.segments = satrec === null ? [] : passTrack(satrec, date, this.observer).segments;
        }
    }

    createTrack(groupUrl, satId, color) {
        // Room for every sample, a horizon crossing on either side of each, and the split at the
        // current time, as separate pairs of vertices (LineSegments), so that one buffer can
        // hold all of a track's segments
        const samples = Math.floor(TRACK_BEFORE / TRACK_STEP) + Math.floor(TRACK_AFTER / TRACK_STEP) + 1;
        const pairs = 2 * samples + 1;

        const pastGeometry = new THREE.BufferGeometry();
        pastGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pairs * 6), 3).setUsage(THREE.DynamicDrawUsage));
        pastGeometry.setAttribute('lineDistance', new THREE.BufferAttribute(new Float32Array(pairs * 2), 1).setUsage(THREE.DynamicDrawUsage));
        const futureGeometry = new THREE.BufferGeometry();
        futureGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pairs * 6), 3).setUsage(THREE.DynamicDrawUsage));

        // Where the satellite has been: dim and dashed
        const past = new THREE.LineSegments(pastGeometry, new THREE.LineDashedMaterial({
            color,
            dashSize: TRACK_DASH,
            gapSize: TRACK_DASH,
            transparent: true,
            opacity: 0.45,
            depthTest: false,
            depthWrite: false
        }));
        // Where it is going: solid
        const future = new THREE.LineSegments(futureGeometry, new THREE.LineBasicMaterial({
            color,
            transparent: true,
            opacity: 0.85,
            depthTest: false,
            depthWrite: false
        }));
        for (const line of [past, future]) {
            // after the satellites, before the ground (renderOrder 100), which hides the
            // part of a line that the horizon cuts across between two vertices
            line.renderOrder = 3;
            line.frustumCulled = false;
            this.trackGroup.add(line);
        }
        return { groupUrl, satId, segments: [], past, future };
    }

    disposeTrack(track) {
        for (const line of [track.past, track.future]) {
            this.trackGroup.remove(line);
            line.geometry.dispose();
            line.material.dispose();
        }
    }

    // Fill the track's two lines: the pieces flown before now, and those after. The piece the
    // satellite is on is split where it is now.
    splitTrack(track, now) {
        const pastPosition = track.past.geometry.attributes.position;
        const pastDistance = track.past.geometry.attributes.lineDistance;
        const futurePosition = track.future.geometry.attributes.position;
        const split = this.splitPoint;
        let nPast = 0;
        let nFuture = 0;
        // along the past line, for its dashes
        let distance = 0;

        const addPast = (a, b) => {
            pastPosition.setXYZ(nPast, a.x, a.y, a.z);
            pastDistance.setX(nPast++, distance);
            distance += a.distanceTo(b);
            pastPosition.setXYZ(nPast, b.x, b.y, b.z);
            pastDistance.setX(nPast++, distance);
        };
        const addFuture = (a, b) => {
            futurePosition.setXYZ(nFuture++, a.x, a.y, a.z);
            futurePosition.setXYZ(nFuture++, b.x, b.y, b.z);
        };

        for (const { points } of track.segments) {
            for (let i = 0; i + 1 < points.length; i++) {
                const a = points[i];
                const b = points[i + 1];
                if (b.time <= now) {
                    addPast(a.position, b.position);
                } else if (a.time >= now) {
                    addFuture(a.position, b.position);
                } else {
                    split.lerpVectors(a.position, b.position, (now - a.time) / (b.time - a.time));
                    addPast(a.position, split);
                    addFuture(split, b.position);
                }
            }
        }

        track.past.geometry.setDrawRange(0, nPast);
        track.future.geometry.setDrawRange(0, nFuture);
        pastPosition.needsUpdate = true;
        pastDistance.needsUpdate = true;
        futurePosition.needsUpdate = true;
    }

    /* Questions about one satellite */

    // The satellite's satrec, made from its group's TLE, or null if the group hasn't loaded or
    // SGP4 can't read its elements
    getSatrec(groupUrl, satId) {
        const key = selectionKey(groupUrl, satId);
        if (this.satrecs.has(key)) {
            return this.satrecs.get(key);
        }
        const attribs = this.map.get(groupUrl)?.entities?.[satId];
        if (attribs === undefined) {
            return null;
        }
        let satrec = null;
        try {
            satrec = twoline2satrec(attribs.tleLine1, attribs.tleLine2);
        } catch (error) {
            console.error(`Unable to read the elements of ${this.map.get(groupUrl).names[satId]}:`, error);
        }
        this.satrecs.set(key, satrec);
        return satrec;
    }

    // Where the satellite is in the observer's sky as drawn now: { azimuth, altitude } in
    // degrees, rangeKm, whether it's sunlit, and whether it is above the observer's horizon
    // (which, with terrain, isn't the same as an altitude above 0). null if its group isn't
    // shown or it has no valid position.
    lookAngles(groupUrl, satId) {
        const position = this.getSatellitePosition(groupUrl, satId, this.position);
        if (position === null) {
            return null;
        }
        const toSatellite = this.lookDirection.subVectors(position, this.observer.position);
        const { azimuth, altitude } = this.observer.altAz(toSatellite, this.altAz);
        return {
            azimuth,
            altitude,
            rangeKm: toSatellite.length() / KM_TO_SCENE,
            sunlit: isSunlit(position, this.uniforms.uSunDirection.value),
            aboveHorizon: this.observer.isAboveHorizon(toSatellite)
        };
    }

    // The next time after date (simulation time) that the satellite rises above the horizon,
    // within maxHours, or null. Its group must have loaded.
    nextRise(groupUrl, satId, date = this.clock.now(), maxHours = 24) {
        const satrec = this.getSatrec(groupUrl, satId);
        if (satrec === null) {
            return null;
        }
        return nextRiseTime(satrec, date, this.observer, maxHours);
    }

    // The satellite under a point on the screen: the nearest shown satellite above the horizon
    // within radiusPx CSS pixels of it, as { groupUrl, satId, name }, or null
    pick(clientX, clientY, camera, domElement, radiusPx = PICK_RADIUS) {
        const rect = domElement.getBoundingClientRect();
        camera.updateMatrixWorld();
        this.viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);

        const groups = [];
        for (const [groupUrl, group] of this.map) {
            if (group.displayed) {
                groups.push({ groupUrl, array: group.mesh.instanceMatrix.array, count: group.mesh.count });
            }
        }
        const observer = this.observer;
        const terrain = observer.terrain === null ? null
            : { north: observer.north, east: observer.east, sines: observer.horizonSines };
        const picked = pickNearest(groups, this.viewProjection.elements, rect.width, rect.height,
            clientX - rect.left, clientY - rect.top, radiusPx, observer.position, observer.up, terrain);
        if (picked === null) {
            return null;
        }
        return { ...picked, name: this.map.get(picked.groupUrl).names[picked.satId] };
    }

    // Take everything out of the scene and stop the workers
    dispose() {
        for (const group of this.map.values()) {
            this.scene.remove(group.mesh);
            group.mesh.geometry.dispose();
            group.mesh.material.dispose();
        }
        this.map.clear();
        for (const track of this.tracks.values()) {
            this.disposeTrack(track);
        }
        this.tracks.clear();
        this.scene.remove(this.rings, this.trackGroup);
        this.rings.geometry.dispose();
        this.ringMaterial.dispose();
        this.selected.clear();
        this.followed = null;
        this.satrecs.clear();
        this.workerPool.terminate();
    }
}
