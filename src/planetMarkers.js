/* planetMarkers.js - the five naked-eye planets on the sky view (skyview.js)
 *
 * Mercury, Venus, Mars, Jupiter and Saturn are drawn the way they look to the eye: as points of
 * light, like bright stars (shaders/skyview/planet*.glsl). Each one is drawn at its true size in
 * the sky, its disk worked out from its diameter and distance, which is far under a pixel unless
 * the view is zoomed in a long way (Jupiter is about 45 arcseconds across, 1/40 of the Moon), so
 * at most zooms a planet is a point about as wide as the brightest stars, brighter the brighter
 * its magnitude. Zoomed in to a few degrees, Jupiter and Venus show as small disks.
 *
 * Their positions come from planets.js, in the J2000 frame of the star map, and are turned into
 * the scene with the same rotation as the stars (celestialToScene in observer.js), so they sit
 * among the stars they are seen against. Each one is named with a label (skyLabels.js).
 *
 * The sky hides a planet that is too faint for it: each one fades out as its magnitude nears
 * the faintest the eye can see in the sky as it is (limitingMagnitude in skyDome.js), so Venus
 * shows in the day sky near sunset, Jupiter soon after, and Mercury only in twilight's last
 * light. A planet behind the Moon is hidden too. A planet below the horizon is drawn anyway and
 * the ground, drawn last, covers it.
 */
import * as THREE from 'three';
import { getPlanetPositions, PLANETS } from './planets.js';
import planetVertexShader from './shaders/skyview/planetVertex.glsl';
import planetFragmentShader from './shaders/skyview/planetFragment.glsl';

// Distance from the camera to draw the planets at: inside the far plane (1000), and farther
// than any satellite, so the satellites (drawn after them) go in front
const PLANET_DISTANCE = 900;

// The planets move against the stars by at most about two degrees a day (Mercury), well under
// an arcsecond in half a second, so working them out every half second of simulated time is
// plenty. A jump in time (or running backward) is caught at once, since any change of half a
// second or more recomputes them.
const RECOMPUTE_MS = 500;

// Each planet's equatorial diameter, km (IAU 2015 values; Saturn without its rings)
const DIAMETER_KM = {
    Mercury: 4879,
    Venus: 12104,
    Mars: 6792,
    Jupiter: 142984,
    Saturn: 120536
};
const KM_PER_AU = 149597870.7;

// A point of light is never drawn narrower than this, in drawing-buffer pixels (the radius of
// its core): a planet's disk is far under a pixel at most zooms, but on screen the light still
// covers a pixel or two, as a star's does
const MIN_RADIUS_PX = 0.7;

// How bright a planet's point is drawn for its magnitude, before fading: 2.5 times brighter
// per magnitude, 1 (full white on screen) at magnitude 0, up to 4 for the brightest, so that
// Venus and Jupiter burn out a little wider than Saturn or Mars. Past 1 the core saturates and
// only the soft edge around it gets brighter, the way a bright star looks bigger to the eye.
function pointBrightness(magnitude) {
    return THREE.MathUtils.clamp(Math.pow(10, -0.4 * magnitude), 0.25, 4);
}

// How much of a planet shows with the eye able to see down to limitingMagnitude: all of it
// when it is a magnitude brighter than that, none at the limit, smoothly in between
export function planetVisibility(magnitude, limitingMagnitude) {
    const t = THREE.MathUtils.clamp(limitingMagnitude - magnitude, 0, 1);
    return t * t * (3 - 2 * t);
}

// Below this visibility a planet's label is hidden: the point is all but gone
const MIN_LABELLED_VISIBILITY = 0.05;

const _color = new THREE.Color();

export class PlanetMarkers {
    constructor({ scene, labels }) {
        this.scene = scene;
        this.labels = labels;
        this.visible = true;

        const count = PLANETS.length;
        this.geometry = new THREE.BufferGeometry();
        this.positions = new Float32Array(count * 3);
        const colors = new Float32Array(count * 3);
        this.sizes = new Float32Array(count);
        this.brightness = new Float32Array(count);
        PLANETS.forEach((planet, i) => {
            // the colors are sRGB, as in a stylesheet; three converts them to the linear
            // working space, and the shader's colorspace_fragment converts back
            _color.set(planet.color);
            colors.set([_color.r, _color.g, _color.b], i * 3);
        });
        this.geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));
        this.geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
        this.geometry.setAttribute('size', new THREE.BufferAttribute(this.sizes, 1));
        this.geometry.setAttribute('brightness', new THREE.BufferAttribute(this.brightness, 1));

        this.radii = new Float32Array(count);
        this.geometry.setAttribute('radius', new THREE.BufferAttribute(this.radii, 1));

        this.material = new THREE.ShaderMaterial({
            name: 'PlanetShader',
            vertexShader: planetVertexShader,
            fragmentShader: planetFragmentShader,
            // the planets' light adds to the sky's, so they show on a twilight or day sky
            // without a dark fringe; three blends this way outside the transparent pass too
            blending: THREE.AdditiveBlending,
            depthTest: false,
            depthWrite: false
        });

        this.points = new THREE.Points(this.geometry, this.material);
        this.points.name = 'planets';
        // the points move with the camera every frame, so their bounding sphere would be stale
        this.points.frustumCulled = false;
        // after the sky dome and the Sun (-1) and the Moon (0.5), before the satellites (2)
        this.points.renderOrder = 1.5;
        scene.add(this.points);

        // The planets' directions in the star map's world (J2000, see skyCoords.js), their
        // magnitudes, and the time they were worked out for
        this.planets = PLANETS.map((planet) => ({
            name: planet.name,
            labelId: `planet-${planet.name}`,
            world: new THREE.Vector3(),
            direction: new THREE.Vector3(), // in the scene, this frame
            magnitude: 0,
            angularRadius: 0, // radians
            visibility: 0
        }));
        this.computedAt = NaN;
    }

    // Call every frame, after the camera has been placed.
    //   date               the simulation time
    //   camera             the sky view's camera, at the observer
    //   celestialQuat      celestialToScene(date) from observer.js
    //   limitingMagnitude  faintest magnitude the eye can see now (skyDome.js)
    //   pixelsPerRadian    drawing-buffer pixels per radian at the middle of the view
    //   moon               optional { direction, angularRadius }: the Moon as seen from the
    //                      camera (a unit vector in the scene, radians), to hide planets it covers
    update(date, camera, celestialQuat, limitingMagnitude, pixelsPerRadian, moon) {
        if (!this.visible) return;

        const time = date.getTime();
        if (!(Math.abs(time - this.computedAt) < RECOMPUTE_MS)) {
            this.computedAt = time;
            const results = getPlanetPositions(date);
            results.forEach(({ direction: [x, y, z], magnitude, distanceAu }, i) => {
                const planet = this.planets[i];
                // J2000 -> the star map's world: (x, z, -y)
                planet.world.set(x, z, -y);
                planet.magnitude = magnitude;
                planet.angularRadius = 0.5 * DIAMETER_KM[planet.name] / (distanceAu * KM_PER_AU);
            });
        }

        this.planets.forEach((planet, i) => {
            planet.direction.copy(planet.world).applyQuaternion(celestialQuat);
            this.positions[i * 3] = camera.position.x + planet.direction.x * PLANET_DISTANCE;
            this.positions[i * 3 + 1] = camera.position.y + planet.direction.y * PLANET_DISTANCE;
            this.positions[i * 3 + 2] = camera.position.z + planet.direction.z * PLANET_DISTANCE;

            planet.visibility = planetVisibility(planet.magnitude, limitingMagnitude);
            if (moon && planet.direction.angleTo(moon.direction) < moon.angularRadius) {
                planet.visibility = 0; // occulted by the Moon
            }
            const radius = Math.max(planet.angularRadius * pixelsPerRadian, MIN_RADIUS_PX);
            this.radii[i] = radius;
            // the sprite holds the disk and a soft edge two pixels wide around it
            this.sizes[i] = 2 * (radius + 2.5);
            // a disk drawn wider than the smallest point spreads the same light over more
            // pixels, so it is dimmer per pixel, but never dimmer than a plain white disk
            const brightness = pointBrightness(planet.magnitude);
            const spread = (MIN_RADIUS_PX / radius) ** 2;
            this.brightness[i] = Math.max(brightness * spread, Math.min(brightness, 1)) * planet.visibility;

            this.labels?.setLabel(planet.labelId, planet.name,
                planet.visibility >= MIN_LABELLED_VISIBILITY ? planet.direction : null, 'sky-label-planet');
        });
        this.geometry.attributes.position.needsUpdate = true;
        this.geometry.attributes.size.needsUpdate = true;
        this.geometry.attributes.brightness.needsUpdate = true;
        this.geometry.attributes.radius.needsUpdate = true;
    }

    // The planets as last drawn: name, scene direction, magnitude and visibility (0-1), e.g.
    // for picking one with a tap
    getPlanets() {
        return this.planets;
    }

    setVisible(visible) {
        this.visible = visible;
        this.points.visible = visible;
        if (!visible) {
            for (const planet of this.planets) {
                this.labels?.setLabel(planet.labelId, planet.name, null, 'sky-label-planet');
            }
        }
    }

    dispose() {
        this.scene.remove(this.points);
        this.geometry.dispose();
        this.material.dispose();
        for (const planet of this.planets) this.labels?.removeLabel(planet.labelId);
    }
}
