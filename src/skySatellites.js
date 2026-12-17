/* skySatellites.js - the satellites of the sky view, seen from the ground
 *
 * SkySatelliteMap is the satellites page's SatelliteGroupMap (satelliteGroupMap.js), drawn for a
 * camera that stands at the observer (observer.js) and looks up. The groups, their workers, the
 * selection and the search all work as they do there. What changes is how they are drawn:
 *
 *   - Each group is a THREE.Points cloud instead of an InstancedMesh of satellite models, which
 *     would be far too small to see from hundreds of km away. The points read their positions
 *     and velocities straight from the snapshots that the workers write in shared memory
 *     (satelliteSnapshot.js), so nothing is copied on the main thread, and the GPU is only sent
 *     a group's positions when its worker has a new snapshot of them. The shaders
 *     (shaders/skyview/satellitePoints*.glsl) carry each satellite forward from its snapshot to
 *     the time of the frame, size each point by its distance, dim the ones in the Earth's
 *     shadow and drop the ones below the horizon. Everything here that asks where a satellite
 *     is carries it forward the same way, to the time of the frame on the screen.
 *
 * The horizon, here and throughout, is the observer's (observer.js): the skyline of the land
 * around them once that has been worked out (terrainHorizon.js), and the level horizon until
 * then. What is drawn, what can be picked, where the pass tracks end and when a satellite is
 * said to rise all go by the same one.
 *   - The orbit lines of the satellites page show the orbit in space, which from the ground is a
 *     confusing loop through the Earth. In their place a selected satellite gets its pass track:
 *     its path across this observer's sky, from 20 minutes before to 20 minutes after the
 *     simulation time, dashed where it has been and solid where it is going. The paths are
 *     worked out in passTrack.js, which keeps each one as the time moves on rather than
 *     working it out again.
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
import { twoline2satrec } from 'satellite.js';
import gstime from './gstime.js';
import { SatelliteGroupMap, selectionKey, DEFAULT_GROUP_COLOR } from './satelliteGroupMap.js';
import { KM_TO_SCENE } from './frames.js';
import { PassTrackWindow, TRACK_MAX_PIECES, nextRiseTime } from './passTrack.js';
import {
    GM_SCENE, SNAPSHOT_STRIDE, SnapshotReader, carryForward, createSnapshotBuffers
} from './satelliteSnapshot.js';
import vertexShader from './shaders/skyview/satellitePointsVertex.glsl';
import fragmentShader from './shaders/skyview/satellitePointsFragment.glsl';

const Y_AXIS = new THREE.Vector3(0, 1, 0);

// The globe's radius in the scene (earth.js), for the Earth's shadow
const EARTH_RADIUS = 5;

// Dashes of the part of the track already flown (scene units, about 40 km)
const TRACK_DASH = 0.03;

/* Stands in for a group's OrbitManager (orbitManager.js). An orbit drawn around the Earth makes
 * no sense seen from the ground, where the pass tracks take its place, but SatelliteGroupMap
 * calls into the orbit manager when satellites are selected and when groups are shown and
 * hidden, and looks through its orbits every frame. (What it calls when a satellite is hovered
 * over, or sends its position and velocity, never happens here.) */
class NoOrbits {
    constructor() {
        this.orbits = new Map();
    }

    pinOrbit() {}
    unpinOrbit() {}
    showOrbits() {}
    hideOrbits() {}
}

export class SkySatelliteMap extends SatelliteGroupMap {
    // clouds: the sky's clouds (skyClouds.js), which hide the satellites behind them, or none
    constructor(scene, layer, clock, observer, clouds = null) {
        // Each group is drawn as points (initGroup), so the parent's satellite geometry is
        // never used
        super(scene, null, layer, clock);
        this.clock = clock;
        this.observer = observer;
        this.clouds = clouds;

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
            uPixelRatio: new THREE.Uniform(1),
            // for carrying the satellites forward from their snapshots
            uGravity: new THREE.Uniform(GM_SCENE)
        };

        // The simulation time (ms) of the frame on the screen, which every satellite is
        // carried forward to (update)
        this.frameTime = clock.now().getTime();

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
        // { groupUrl, satId, path, past, future }: the satellite's path across the sky and the
        // two lines it is drawn with (see createTrack)
        this.tracks = new Map();
        this.trackGroup = new THREE.Group();
        this.trackGroup.name = 'pass tracks';
        this.scene.add(this.trackGroup);
        // The selection the tracks were last matched to, and whether the observer has changed
        // since their paths were worked out
        this.trackState = { selectionVersion: -1, stale: false };

        // Scratch objects
        this.position = new THREE.Vector3();
        this.picked = new THREE.Vector3();
        this.lookDirection = new THREE.Vector3();
        this.altAz = { azimuth: 0, altitude: 0 };
        this.viewProjection = new THREE.Matrix4();
        this.trackPiece = new Float64Array(8);
    }

    /* Groups */

    // As SatelliteGroupMap.initGroup, but the group is a THREE.Points cloud whose positions and
    // velocities are the worker's snapshots themselves (satelliteSnapshot.js): a geometry for
    // each slot, an interleaved buffer over that slot of the shared array, of which the group
    // draws the one for the slot it holds (takeSnapshot).
    async initGroup(groupUrl, count, baseColor) {
        const color = new THREE.Color(baseColor ?? DEFAULT_GROUP_COLOR);

        const groupDb = await this.fetchEntities(groupUrl);
        if (groupDb === undefined) {
            return;
        }
        const entities = Object.values(groupDb.entities);
        // (the count in the index of the groups can be a little behind the group's own file)
        count = entities.length;

        const buffers = createSnapshotBuffers(count);
        const snapshot = new SnapshotReader(buffers);
        const slots = snapshot.slotArrays().map((array) => {
            const slot = new THREE.InterleavedBuffer(array, SNAPSHOT_STRIDE);
            slot.setUsage(THREE.DynamicDrawUsage);
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.InterleavedBufferAttribute(slot, 3, 0));
            geometry.setAttribute('velocity', new THREE.InterleavedBufferAttribute(slot, 3, 3));
            return geometry;
        });

        const material = new THREE.ShaderMaterial({
            name: 'SkySatellitePoints',
            uniforms: {
                ...this.uniforms,
                uColor: new THREE.Uniform(color),
                // how old the snapshot drawn is at the time of the frame (seconds of simulation
                // time, see update)
                uAge: new THREE.Uniform(0)
            },
            vertexShader,
            fragmentShader,
            // the soft edges blend over the sky; the ground (renderOrder 100) is drawn over them
            transparent: true,
            depthTest: false,
            depthWrite: false
        });
        if (this.clouds) {
            this.clouds.hide(material);
        }

        const points = new THREE.Points(slots[snapshot.slot], material);
        points.name = groupUrl;
        points.layers.enable(this.layer);
        // after the Moon and the Sun, before the pass tracks (renderOrder 3) and the ground
        points.renderOrder = 2;
        // the satellites move, and are all around the observer
        points.frustumCulled = false;

        // displayed is false until the worker has written the first positions
        this.map.set(groupUrl, {
            displayed: false,
            names: Object.keys(groupDb.entities),
            mesh: points,
            orbitManager: new NoOrbits(),
            color,
            // each satellite's { noradId, tleLine1, tleLine2 }, in the same order as in the
            // worker, for the satrecs made on the main thread (getSatrec)
            entities,
            count,
            // the page's side of the worker's snapshots of the group, and a geometry for each
            // of their slots
            snapshot,
            slots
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
                buffer: buffers.data,
                control: buffers.control
            }
        }, count);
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
    // worked out): the pass tracks' paths are worked out again. The page calls this whenever
    // it changes the observer; nothing here watches for it.
    setObserverChanged() {
        this.trackState.stale = true;
    }

    // Call every frame, after observer.update(date), with the same simulation time
    update(date = this.clock.now()) {
        this.frameTime = date.getTime();
        for (const group of this.map.values()) {
            if (group.displayed) {
                this.takeSnapshot(group);
                group.mesh.material.uniforms.uAge.value = this.snapshotAge(group);
            }
        }

        this.uniforms.uObserverPosition.value.copy(this.observer.position);
        this.uniforms.uObserverUp.value.copy(this.observer.up);
        this.uniforms.uObserverNorth.value.copy(this.observer.north);
        this.uniforms.uObserverEast.value.copy(this.observer.east);

        this.updateRings();
        this.updateTracks(date);
    }

    /* Snapshots */

    // Take the worker's newest snapshot of the group, if it has one the page hasn't taken yet.
    // The group draws it from the next frame on, which is when it goes to the GPU: a group's
    // positions are sent no more often than its worker works them out. Done each frame, and
    // before anything reads a group's positions, so that a group just shown has its first
    // positions at once.
    takeSnapshot(group) {
        const { snapshot, mesh } = group;
        if (!snapshot.take()) {
            return;
        }
        const geometry = group.slots[snapshot.slot];
        geometry.attributes.position.data.needsUpdate = true;
        mesh.geometry = geometry;
    }

    // How far (seconds of simulation time) the frame on the screen is after the group's
    // snapshot: how far its satellites are carried forward. 0 until it has one.
    snapshotAge(group) {
        const age = (this.frameTime - group.snapshot.time) / 1000;
        return Number.isFinite(age) ? age : 0;
    }

    // Where the satellite is drawn: its position in the scene, carried forward from its
    // snapshot to the time of the frame on the screen, copied into target and returned. null
    // if its group isn't displayed or it has no valid position.
    getSatellitePosition(groupUrl, satId, target) {
        const group = this.map.get(groupUrl);
        if (group === undefined || !group.displayed) {
            return null;
        }
        this.takeSnapshot(group);
        const { snapshot } = group;
        return carryForward(snapshot.array, snapshot.offset(satId), this.snapshotAge(group), target);
    }

    // A normal of the plane the satellite orbits in, its position times its velocity, copied
    // into target and returned, or null as getSatellitePosition
    getSatelliteOrbitNormal(groupUrl, satId, target) {
        const group = this.map.get(groupUrl);
        if (group === undefined || !group.displayed) {
            return null;
        }
        this.takeSnapshot(group);
        const a = group.snapshot.array;
        const o = group.snapshot.offset(satId);
        target.set(a[o + 1] * a[o + 5] - a[o + 2] * a[o + 4],
            a[o + 2] * a[o + 3] - a[o] * a[o + 5],
            a[o] * a[o + 4] - a[o + 1] * a[o + 3]);
        return target.lengthSq() > 0 ? target.normalize() : null;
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
        const state = this.trackState;
        if (state.selectionVersion !== this.selectionVersion) {
            this.matchTracks();
            state.selectionVersion = this.selectionVersion;
        }
        if (state.stale) {
            // the paths were worked out from where the observer stood, against the horizon
            // they had then
            for (const track of this.tracks.values()) {
                track.path?.reset();
            }
            state.stale = false;
        }

        // The paths are kept as they lie over the ground (in the Earth-fixed frame); turn them
        // with the Earth to where it is now
        this.trackGroup.quaternion.setFromAxisAngle(Y_AXIS, gstime(date));

        for (const track of this.tracks.values()) {
            const visible = this.groupDisplayed(track.groupUrl);
            track.past.visible = visible;
            track.future.visible = visible;
            if (visible) {
                this.drawTrack(track, now);
            }
        }
    }

    // Give every selected satellite a track, and drop those of the satellites no longer
    // selected
    matchTracks() {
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
            if (group === undefined || this.tracks.has(key)) {
                continue;
            }
            this.tracks.set(key, this.createTrack(groupUrl, satId, group.color));
        }
    }

    createTrack(groupUrl, satId, color) {
        // Room for every piece of the path as a separate pair of vertices (LineSegments), so
        // that one buffer can hold all the stretches of a track. The piece that is split at
        // the current time has a part in each line.
        const pairs = TRACK_MAX_PIECES;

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

        // The satellite's path, kept as the time moves on (passTrack.js); none for a satellite
        // whose elements SGP4 can't read
        const satrec = this.getSatrec(groupUrl, satId);
        const path = satrec === null ? null : new PassTrackWindow(satrec, this.observer);
        return { groupUrl, satId, path, past, future };
    }

    disposeTrack(track) {
        for (const line of [track.past, track.future]) {
            this.trackGroup.remove(line);
            line.geometry.dispose();
            line.material.dispose();
        }
    }

    // Fill the track's two lines for the time now (ms): the pieces of the path flown before
    // now, and those after. The piece the satellite is on is split where it is now.
    drawTrack(track, now) {
        const pastGeometry = track.past.geometry;
        const futureGeometry = track.future.geometry;
        const pastPosition = pastGeometry.attributes.position.array;
        const pastDistance = pastGeometry.attributes.lineDistance.array;
        const futurePosition = futureGeometry.attributes.position.array;
        // vertices written to each line so far
        let nPast = 0;
        let nFuture = 0;
        // along the past line, for its dashes
        let distance = 0;

        const piece = this.trackPiece;
        const count = track.path === null ? 0 : track.path.trace(now);
        for (let i = 0; i < count; i++) {
            if (!track.path.piece(i, piece)) {
                continue;
            }
            const ax = piece[0], ay = piece[1], az = piece[2], aTime = piece[3];
            let bx = piece[4], by = piece[5], bz = piece[6];
            const bTime = piece[7];
            if (bTime > now) {
                // still to come: all of the piece, or the rest of the one the satellite is on
                let sx = ax, sy = ay, sz = az;
                if (aTime < now) {
                    const f = (now - aTime) / (bTime - aTime);
                    sx += (bx - ax) * f;
                    sy += (by - ay) * f;
                    sz += (bz - az) * f;
                }
                const v = nFuture * 3;
                futurePosition[v] = sx;
                futurePosition[v + 1] = sy;
                futurePosition[v + 2] = sz;
                futurePosition[v + 3] = bx;
                futurePosition[v + 4] = by;
                futurePosition[v + 5] = bz;
                nFuture += 2;
                if (aTime >= now) {
                    continue;
                }
                bx = sx;
                by = sy;
                bz = sz;
            }
            const v = nPast * 3;
            pastPosition[v] = ax;
            pastPosition[v + 1] = ay;
            pastPosition[v + 2] = az;
            pastPosition[v + 3] = bx;
            pastPosition[v + 4] = by;
            pastPosition[v + 5] = bz;
            pastDistance[nPast] = distance;
            distance += Math.sqrt((bx - ax) * (bx - ax) + (by - ay) * (by - ay) + (bz - az) * (bz - az));
            pastDistance[nPast + 1] = distance;
            nPast += 2;
        }

        // (a line with nothing in it, as most are most of the time, is not sent to the GPU
        // again)
        if (nPast > 0 || pastGeometry.drawRange.count > 0) {
            pastGeometry.setDrawRange(0, nPast);
            pastGeometry.attributes.position.needsUpdate = true;
            pastGeometry.attributes.lineDistance.needsUpdate = true;
        }
        if (nFuture > 0 || futureGeometry.drawRange.count > 0) {
            futureGeometry.setDrawRange(0, nFuture);
            futureGeometry.attributes.position.needsUpdate = true;
        }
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
    // degrees, and whether it is above the observer's horizon (which, with terrain, isn't the
    // same as an altitude above 0). null if its group isn't shown or it has no valid position.
    lookAngles(groupUrl, satId) {
        const position = this.getSatellitePosition(groupUrl, satId, this.position);
        if (position === null) {
            return null;
        }
        const toSatellite = this.lookDirection.subVectors(position, this.observer.position);
        const { azimuth, altitude } = this.observer.altAz(toSatellite, this.altAz);
        return { azimuth, altitude, aboveHorizon: this.observer.isAboveHorizon(toSatellite) };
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
    pick(clientX, clientY, camera, domElement, radiusPx) {
        const { left, top, width, height } = domElement.getBoundingClientRect();
        const x = clientX - left;
        const y = clientY - top;
        camera.updateMatrixWorld();
        const m = this.viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements;
        const observer = this.observer;
        const toSatellite = this.lookDirection;
        const p = this.picked;

        let best = null;
        let bestDistSq = radiusPx * radiusPx;
        for (const [groupUrl, group] of this.map) {
            if (!group.displayed) continue;
            this.takeSnapshot(group);
            const a = group.snapshot.array;
            const age = this.snapshotAge(group);
            const base = group.snapshot.offset(0);
            for (let i = 0; i < group.count; i++) {
                // where it is drawn; null for a satellite with no valid position
                if (carryForward(a, base + i * SNAPSHOT_STRIDE, age, p) === null) continue;
                const px = p.x, py = p.y, pz = p.z;

                // project to the screen; w is the distance in front of the camera
                const w = m[3] * px + m[7] * py + m[11] * pz + m[15];
                if (w <= 0) continue;
                const sx = ((m[0] * px + m[4] * py + m[8] * pz + m[12]) / w + 1) / 2 * width;
                const sy = (1 - (m[1] * px + m[5] * py + m[9] * pz + m[13]) / w) / 2 * height;
                const distSq = (sx - x) * (sx - x) + (sy - y) * (sy - y);
                // Below the horizon the shader drops a satellite (satellitePointsVertex.glsl),
                // and the ground covers it. Against the terrain's skyline that takes some
                // working out, so only the few satellites near the point are checked.
                if (distSq <= bestDistSq && observer.isAboveHorizon(toSatellite.set(px, py, pz).sub(observer.position))) {
                    best = { groupUrl, satId: i, name: group.names[i] };
                    bestDistSq = distSq;
                }
            }
        }
        return best;
    }

    // Take everything out of the scene and stop the workers
    dispose() {
        for (const group of this.map.values()) {
            this.scene.remove(group.mesh);
            for (const geometry of group.slots) {
                geometry.dispose();
            }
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
        document.removeEventListener('visibilitychange', this.onVisibilityChange);
        clearTimeout(this.resumeTimer);
        this.workerPool.terminate();
    }
}
