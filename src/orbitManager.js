import { MessageBroker } from './messageBroker';
import { OrbitTrack } from './orbittrack';

export class OrbitManager {
    constructor(group, scene) {
        this.group = group;
        this.scene = scene;

        this.orbits = new Map(); // Store active orbits by satellite name
        this.currentHover = null; // Track currently hovered satellite
        this.displayed = false;
        this.updateOrbit
    }

    showOrbit(satId, options = {}) {
        if (!this.orbits.has(satId)) {
            // If the orbit has never been shown before, initialize it
            const orbit = new OrbitTrack(options);
            this.orbits.set(satId, orbit);
            this.scene.add(orbit.showOrbit());
            this.updateHover(satId);
        } else if (!this.orbits.get(satId).displayed) {
            // Otherwise, add the orbit to the scene and play its animation
            const orbit = this.orbits.get(satId);
            this.scene.add(orbit.showOrbit());
            // update the currently hovered satellite
            this.updateHover(satId);
        }
    }

    async hideOrbit(satId, animate = false) {
        if (this.orbits.has(satId)) {
            const orbit = this.orbits.get(satId);
            if (orbit.isAnimating !== 1) {
                const obj3D = await orbit.hideOrbit(animate);
                // it may have been shown again while it animated out
                if (!orbit.displayed) {
                    this.scene.remove(obj3D);
                }
            }
        }
    }

    updateOrbit(satId, position, velocity) {
        /*
        Since orbits are approximate elliptical solutions to the complex
        true orbits of the satellites (from the TLE), they must be periodically
        refreshed to avoid diverging from the satellite model's position. This
        function is called by the satelliteGroupMap when handling the getPosVel
        message from the web worker, and causes the orbitTrack to recompute its
        position. If the orbit is being displayed for the first time, it
        must be added to the scene. This convoluted behavior is a result of my
        decision to broker all TLE calculations through the web worker, necessitating
        an asynchronous message passing interface between initialization of the orbit
        track and its display.
        */
        if (this.orbits.has(satId)) {
            const orbit = this.orbits.get(satId);
            orbit.updateOrbit(position, velocity);
        }
    }

    updateOrbitIndex(satId, position) {
        /*
        Lightweight function that gets called on frame updates to change
        the line segment index along the elliptical orbit that is currently
        in line with the satellite. If the accumulated error between the true
        satellite position and the orbit track is too much, we need to recompute
        the elliptical track by requesting a new position and velocity from
        the web worker, which will call updateOrbit thereafter.
        */
        const orbit = this.orbits.get(satId);
        const needsUpdate = orbit.updateIndex(position);

        // needsUpdate flips to true when distance squared error goes
        // above a distance-scaled epsilon value
        if (needsUpdate) {
            MessageBroker.getInstance().getPosVel(this.group, satId);
        }
    }

    // Show an orbit and pin it, so it stays up when the pointer moves off its satellite.
    // The pinned orbits are those of the selected satellites (see SatelliteGroupMap).
    pinOrbit(satId, options = {}) {
        if (!this.orbits.has(satId)) {
            this.orbits.set(satId, new OrbitTrack(options));
        }
        const orbit = this.orbits.get(satId);
        orbit.persist = true;
        if (!orbit.displayed) {
            this.scene.add(orbit.showOrbit());
        }
    }

    // Unpin an orbit, which hides it unless the pointer is over its satellite
    unpinOrbit(satId) {
        const orbit = this.orbits.get(satId);
        if (orbit === undefined) {
            return;
        }
        orbit.persist = false;
        if (this.currentHover !== satId) {
            this.hideOrbit(satId, true);
        }
    }

    hideOrbits() {
        // dispose of currently hovered orbit, hide all others
        this.displayed = false;
        this.updateHover(null);
        for (const orbitId of this.orbits.keys()) {
            this.hideOrbit(orbitId);
        }
    }

    showOrbits() {
        this.displayed = true;
        for (const orbit of this.orbits.values()) {
            if (orbit.persist) {
                this.scene.add(orbit.showOrbit());
            }
        }
    }

    async updateHover(satId) {
        // Remove previous hover orbit if exists and different and not clicked on (persist)
        if (this.currentHover !== null && this.currentHover !== satId && this.orbits.get(this.currentHover).persist === false) {
            await this.hideOrbit(this.currentHover, true);
        }

        // Update current hover
        this.currentHover = satId;
    }

    satDisplayed(satId) {
        return this.orbits.get(satId).displayed;
    }
}
