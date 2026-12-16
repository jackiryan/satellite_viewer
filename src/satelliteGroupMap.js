
import * as THREE from 'three';
//import Worker from './satelliteWorker.js?worker';
import { OrbitManager } from './orbitManager';
import { MessageBroker } from './messageBroker';
import { WorkerPool } from './workerPool';
import { DEFAULT_RATE } from './satelliteRate.js';

// The color of the satellites of a group that has no baseColor
export const DEFAULT_GROUP_COLOR = '#c4a484';

// When the page comes back into view, wait at most this long (ms) for the workers' positions
// before drawing again
const RESUME_TIMEOUT = 250;

export function selectionKey(groupUrl, satId) {
    return `${groupUrl}#${satId}`;
}

export class SatelliteGroupMap {
    constructor(scene, geo, layer, clock) {
        this.scene = scene;
        this.layer = layer;

        this.map = new Map();

        // The selected satellites, in the order they were selected, as { groupUrl, satId, name }
        // by selectionKey (see "Selection" below)
        this.selected = new Map();
        // The selected satellite the tooltip follows, or null
        this.followed = null;
        // The latest call to selectSatellite, which is the one the tooltip follows
        this.latestSelect = null;
        // Callbacks waiting for a group to be displayed, by group url (see whenDisplayed)
        this.displayWaiters = new Map();
        // scratch vector for getSatelliteOrbitNormal
        this._heading = new THREE.Vector3();

        // This is a base size, the geometry will be scaled relative to the distance from Earth
        // farther objects are larger (at least up to a maxScale defined in satelliteWorker.js)
        //this.instanceGeometry = new THREE.IcosahedronGeometry(0.02);
        this.instanceGeometry = geo;

        // All objects in the Other category have this blue color
        this.instanceMaterial = new THREE.MeshBasicMaterial({ color: DEFAULT_GROUP_COLOR });

        this.workerPool = new WorkerPool();
        MessageBroker.getInstance().setWorkerPool(this.workerPool);

        // Every worker gets the clock now and on every change, not just those with groups, so
        // a group assigned to a worker later still lands at the right time
        const postClock = (anchor) => this.workerPool.broadcast({ action: 'setClock', data: anchor });
        postClock(clock.anchor);
        clock.onChange(postClock);

        // How many times a second the workers work the positions out (see setUpdateRate)
        this.updateRate = DEFAULT_RATE;

        // A hidden page draws nothing, so the workers stop until it shows again. They then
        // work the positions out for the present before anything else, which takes a few
        // milliseconds; until they have, positionsCurrent is false and the page holds its
        // frames (viewer.js, skyview.js), so that the first one drawn has every satellite
        // where it is now rather than where it was when the page was left.
        this.positionsCurrent = true;
        this.resumeTimer = null;
        this.onVisibilityChange = () => {
            clearTimeout(this.resumeTimer);
            if (document.hidden) {
                this.workerPool.pause();
                return;
            }
            const current = () => {
                clearTimeout(this.resumeTimer);
                this.positionsCurrent = true;
            };
            this.positionsCurrent = false;
            this.workerPool.resume(current);
            // a worker that is busy (loading a large group, say) doesn't hold the page up for long
            this.resumeTimer = setTimeout(current, RESUME_TIMEOUT);
        };
        document.addEventListener('visibilitychange', this.onVisibilityChange);
        if (document.hidden) {
            this.workerPool.pause();
        }
    }

    // Have the workers work the positions out this many times a second, DEFAULT_RATE at most
    // (satelliteRate.js): the sky view asks for no more than its view can show
    setUpdateRate(rate) {
        if (rate !== this.updateRate) {
            this.updateRate = rate;
            this.workerPool.broadcast({ action: 'setRate', data: { rate } });
        }
    }

    hasGroup(name) {
        return this.map.has(name);
    }

    async toggleAllGroups(isShow) {
        // isShow => should all groups be shown? If false, hide all
        const indexUrl = './groups/index.json';
        const response = await fetch(indexUrl);
        const indexDb = await response.json();
        for (const group of Object.values(indexDb)) {
            const groupUrl = group.entities;
            // this means the group has already been init'd
            if (isShow) {
                if (this.hasGroup(groupUrl)) {
                    this.displayGroup(groupUrl);
                } else {
                    this.initGroup(groupUrl, group.count, group.baseColor);
                }
            } else {
                this.hideGroup(groupUrl);
            }
        }
    }

    anyGroupDisplayed() {
        for (const group of this.map.values()) {
            if (group.displayed) {
                return true;
            }
        }
        return false;
    }

    groupDisplayed(name) {
        if (this.hasGroup(name)) {
            return this.map.get(name).displayed;
        } else {
            return false;
        }
    }

    async onInitGroup(groupUrl) {
        // this fetch should be cached by the time this function is called the first time
        // see buttonGroup.js:populateButtonGroup, maybe buttonGroup should send the count
        // and color info in the event?
        const indexUrl = './groups/index.json';
        const response = await fetch(indexUrl);
        const indexDb = await response.json();
        let groupObj;
        for (const group of Object.values(indexDb)) {
            if (group.entities === groupUrl) {
                groupObj = group;
            }
        }
        if (groupObj === undefined) {
            console.error('Unable to find group:', groupUrl);
            return;
        }
        // count MUST exist, and if it doesn't, we have a problem
        const count = groupObj.count;
        // baseColor may or may not exist for this object
        const baseColor = groupObj.baseColor;
        this.initGroup(groupUrl, count, baseColor);
    }

    /* The inner part of onInitGroup that just handles instantiating the mesh
       and passing a message to the worker. This allows us to avoid additional
       cache hits to index.json when doing toggleAllGroups */
    async initGroup(groupUrl, count, baseColor) {
        let material = this.instanceMaterial;
        if (baseColor !== undefined) {
            material = new THREE.MeshBasicMaterial({ color: baseColor });
        }

        let geo = this.instanceGeometry;
        if (groupUrl === '/groups/debris.json') {
            geo = new THREE.IcosahedronGeometry(1);
        }
        const groupMesh = new THREE.InstancedMesh(
            geo,
            material,
            count
        );
        const sharedTransformBuffer = new SharedArrayBuffer(count * 16 * 4);
        groupMesh.instanceMatrix = new THREE.InstancedBufferAttribute(
            new Float32Array(sharedTransformBuffer), 16
        );
        groupMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        const dummy = new THREE.Object3D();
        // Placeholder transforms until the worker writes the real ones. Hover and click picking
        // (HoverIntentHandler.pick) reads the instance positions directly, so it does not
        // depend on the mesh's bounding sphere, which goes stale as the satellites move.
        for (let i = 0; i < count; i++) {
            dummy.position.set(
                0.0,
                0.0,
                0.0
            );
            dummy.scale.set(0.1, 0.1, 0.1);
            dummy.updateMatrix();
            groupMesh.setMatrixAt(i, dummy.matrix);
        }
        groupMesh.name = groupUrl;
        groupMesh.computeBoundingSphere();
        groupMesh.layers.enable(this.layer);
        // after the sun (sun.js), which is drawn over the globe, so satellites show on top of it
        groupMesh.renderOrder = 2;
        // frustum culling should be enabled by default for instanced meshes
        groupMesh.frustumCulled = false;

        const groupDb = await this.fetchEntities(groupUrl);

        // displayed is false because the mesh will be shown later after
        // the transform matrices are initialized by the webworker
        this.map.set(groupUrl, {
            displayed: false,
            names: Object.keys(groupDb.entities),
            mesh: groupMesh,
            orbitManager: new OrbitManager(groupUrl, this.scene)
        });

        // Register callback for this group
        this.workerPool.registerCallback(groupUrl, (event) => {
            if (event.type === 'eventLoopStarted') {
                this.displayGroup(event.payload);
            } else {
                const posVel = event.payload;
                const selectedGroup = this.map.get(posVel.group);
                selectedGroup.orbitManager.updateOrbit(posVel.iid, posVel.position, posVel.velocity);
            }
        });

        this.workerPool.postMessage(groupUrl, {
            action: 'init',
            data: {
                url: groupUrl,
                groupData: this.JSONtoArrayBuffer(groupDb),
                buffer: sharedTransformBuffer
            }
        }, count);
    }

    async fetchEntities(entitiesUrl) {
        try {
            const response = await fetch(entitiesUrl);
            if (!response.ok) {
                throw new Error(`Network response was not ok: ${response.statusText}`);
            }
            const groupDb = await response.json();
            if (groupDb && groupDb.entities) {
                return groupDb;
            } else {
                throw new Error('Failed to add group: groupDb is undefined or does not contain entities');
            }
        } catch (error) {
            console.error('Failed to fetch entity names:', error);
            return undefined;
        }
    }

    JSONtoArrayBuffer(jsonObject) {
        const dataString = JSON.stringify(jsonObject);
        const len = dataString.length;
        const arr = new Uint8Array(len);
        let i = -1;
        while (++i < len) {
            arr[i] = dataString.charCodeAt(i);
        }
        return arr.buffer;
    }

    displayGroup(groupUrl) {
        if (!this.groupDisplayed(groupUrl)) {
            this.workerPool.postMessage(groupUrl, {
                action: 'display',
                data: { url: groupUrl }
            });
            const groupObj = this.map.get(groupUrl);
            groupObj.displayed = true;
            // (the sky view's groups are points, which send the GPU their own positions,
            // skySatellites.js)
            if (groupObj.mesh.isInstancedMesh) {
                groupObj.mesh.instanceMatrix.needsUpdate = true;
                groupObj.mesh.computeBoundingSphere();
            }
            this.scene.add(groupObj.mesh);
            groupObj.orbitManager.showOrbits();

            this.displayWaiters.get(groupUrl)?.forEach((resolve) => resolve());
            this.displayWaiters.delete(groupUrl);
        }
    }

    // Resolves once the group's satellites are in the scene, which can take a while for a
    // group that was never shown: its entities have to be downloaded and sent to a worker
    whenDisplayed(groupUrl) {
        if (this.groupDisplayed(groupUrl)) {
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            const waiting = this.displayWaiters.get(groupUrl) ?? [];
            waiting.push(resolve);
            this.displayWaiters.set(groupUrl, waiting);
        });
    }

    hideGroup(groupUrl) {
        if (this.groupDisplayed(groupUrl)) {
            this.workerPool.postMessage(groupUrl, {
                action: 'hide',
                data: { url: groupUrl }
            });
            const groupObj = this.map.get(groupUrl);
            groupObj.displayed = false;
            this.scene.remove(groupObj.mesh);
            groupObj.orbitManager.hideOrbits();
        }
    }

    update() {
        for (const group of this.map.values()) {
            if (group.displayed) {
                group.mesh.instanceMatrix.needsUpdate = true;

                // Update the nearest displayed segment in all currently displayed orbits
                // this code should be in the OrbitManager, but I'm not sure how to do that cleanly
                const orbits = group.orbitManager.orbits;
                // (most groups have no orbits showing, and the sky view's never do)
                if (orbits.size === 0) {
                    continue;
                }
                // the satellite's position is the last column of its instance matrix
                const matrices = group.mesh.instanceMatrix.array;
                for (const satId of orbits.keys()) {
                    if (group.orbitManager.satDisplayed(satId)) {
                        const o = satId * 16;
                        group.orbitManager.updateOrbitIndex(satId, [matrices[o + 12], matrices[o + 13], matrices[o + 14]]);
                    } else {
                        continue;
                    }

                }
            }
        }
    }

    addOrbit(etGroup, etIid) {
        // etGroup/etIid = event group / event instance id, used to diambiguate the arguments
        const group = this.map.get(etGroup);
        if (group.orbitManager.currentHover !== etIid) {
            group.orbitManager.updateHover(etIid);
        }
        const options = { color: group.mesh.material.color };
        group.orbitManager.showOrbit(etIid, options);
    }

    /* Selection
     *
     * Satellites are selected by clicking them, or from the search bar. A selected satellite's
     * orbit is pinned, and the Satellites menu lists it. The tooltip follows the satellite
     * selected last (see selectionTracker.js), until another one is selected or hovered over.
     * Every change to the list is announced with a 'selectionChanged' event, which carries it.
     */

    // Select a satellite, or have the tooltip follow it again if it's selected already. The
    // group has to be displayed (or about to be) for the satellite to be in the scene, so this
    // waits for it. Returns whether the tooltip follows the satellite: it doesn't if another
    // was selected while the group loaded.
    async selectSatellite(groupUrl, satId) {
        const request = {};
        this.latestSelect = request;
        // Only wait if there's something to wait for, so that clicking a satellite has
        // selected it by the time this returns
        if (!this.groupDisplayed(groupUrl)) {
            await this.whenDisplayed(groupUrl);
        }
        const key = selectionKey(groupUrl, satId);
        if (!this.selected.has(key)) {
            const group = this.map.get(groupUrl);
            group.orbitManager.pinOrbit(satId, { color: group.mesh.material.color });
            this.selected.set(key, { groupUrl, satId, name: group.names[satId] });
            this.announceSelection();
        }
        if (this.latestSelect !== request) {
            return false;
        }
        this.followed = this.selected.get(key);
        return true;
    }

    deselectSatellite(groupUrl, satId) {
        const key = selectionKey(groupUrl, satId);
        const selection = this.selected.get(key);
        if (selection === undefined) {
            return;
        }
        this.selected.delete(key);
        if (this.followed === selection) {
            this.followed = null;
        }
        this.map.get(groupUrl).orbitManager.unpinOrbit(satId);
        this.announceSelection();
    }

    // Clicking a satellite selects it, or deselects it if it's selected
    toggleSelection(groupUrl, satId) {
        if (this.isSelected(groupUrl, satId)) {
            this.deselectSatellite(groupUrl, satId);
        } else {
            this.selectSatellite(groupUrl, satId);
        }
    }

    isSelected(groupUrl, satId) {
        return this.selected.has(selectionKey(groupUrl, satId));
    }

    isFollowed(groupUrl, satId) {
        return this.followed?.groupUrl === groupUrl && this.followed.satId === satId;
    }

    // The tooltip stops following the selected satellite, as when another one is hovered over
    unfollow() {
        this.followed = null;
    }

    announceSelection() {
        window.dispatchEvent(new CustomEvent('selectionChanged', { detail: [...this.selected.values()] }));
    }

    // Copies the satellite's position in the scene into target and returns it, or returns
    // null if its group isn't displayed or the worker has no valid position for it
    getSatellitePosition(groupUrl, satId, target) {
        const group = this.map.get(groupUrl);
        if (group === undefined || !group.displayed) {
            return null;
        }
        const a = group.mesh.instanceMatrix.array;
        const o = satId * 16;
        const x = a[o + 12], y = a[o + 13], z = a[o + 14];
        // the worker zeroes the matrix of a satellite with no valid position
        if ((x === 0 && y === 0 && z === 0) || !Number.isFinite(x + y + z)) {
            return null;
        }
        return target.set(x, y, z);
    }

    // Copies a normal of the plane the satellite orbits in into target and returns it (its sign
    // is arbitrary), or returns null as getSatellitePosition does
    getSatelliteOrbitNormal(groupUrl, satId, target) {
        if (this.getSatellitePosition(groupUrl, satId, target) === null) {
            return null;
        }
        const a = this.map.get(groupUrl).mesh.instanceMatrix.array;
        const o = satId * 16;
        // the third column of the matrix is along the velocity (times the scale)
        target.cross(this._heading.set(a[o + 8], a[o + 9], a[o + 10]));
        return target.lengthSq() > 0 ? target.normalize() : null;
    }

    async onMouseOff() {
        for (const group of this.map.values()) {
            await group.orbitManager.updateHover(null);
        }
    }

    getSatellitePosVel(etGroup, etIid) {
        // etGroup/etIid = event group / event instance id, used to diambiguate the arguments
        // coming from the event with the keys in the message data object
        // We use this convoluted method of getting the position/velocity of a satellite because
        // we don't want to desync timing, satellite transformations are all calculated in
        // one class (and in the worker)
        this.workerPool.postMessage(etGroup, {
            action: 'getPosVel',
            data: {
                group: etGroup,
                iid: etIid
            }
        });
    }


}
