/* planetMarkers.js - the five naked-eye planets on the sky view (skyview.js)
 *
 * Mercury, Venus, Mars, Jupiter and Saturn are drawn as points of light with a soft glow
 * (shaders/skyview/planet*.glsl), sized and brightened by their magnitude, and named with a
 * label (skyLabels.js). Their positions come from planets.js, in the J2000 frame of the star
 * map, and are turned into the scene with the same rotation as the stars (celestialToScene in
 * observer.js), so they sit among the stars they are seen against.
 *
 * The sky hides a planet that is too faint for it: each one fades out as its magnitude nears
 * the faintest the eye can see in the sky as it is (limitingMagnitude in skyDome.js), so Venus
 * shows in the day sky near sunset, Jupiter soon after, and Mercury only in twilight's last
 * light. A planet below the horizon is drawn anyway and the ground, drawn last, covers it.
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

// The sprite's size (CSS pixels, core and glow together) for a magnitude: 2.2 px bigger per
// magnitude brighter, from ~20 px for Venus at its brightest (-4.6) to 6 px for the faintest.
// Mars at a distant conjunction is about +1.8; Mercury can be fainter still, but by then it is
// lost in the twilight.
function spriteSize(magnitude) {
    return THREE.MathUtils.clamp(10 - 2.2 * magnitude, 6, 20);
}

// How bright the sprite is drawn, before fading: brighter planets look a little hotter, but
// mostly they look bigger (the core saturates on screen anyway)
function spriteBrightness(magnitude) {
    return THREE.MathUtils.clamp(1 - 0.08 * magnitude, 0.8, 1.35);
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

        this.material = new THREE.ShaderMaterial({
            name: 'PlanetShader',
            uniforms: {
                pixelRatio: new THREE.Uniform(1)
            },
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
        // after the sky dome (-1), the Moon and the Sun (0-1), before the satellites (2)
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
            visibility: 0
        }));
        this.computedAt = NaN;
    }

    // Call every frame, after the camera has been placed.
    //   date               the simulation time
    //   camera             the sky view's camera, at the observer
    //   celestialQuat      celestialToScene(date) from observer.js
    //   limitingMagnitude  faintest magnitude the eye can see now (skyDome.js)
    //   pixelRatio         the renderer's pixel ratio (CSS pixels to drawing-buffer pixels)
    update(date, camera, celestialQuat, limitingMagnitude, pixelRatio) {
        if (!this.visible) return;

        const time = date.getTime();
        if (!(Math.abs(time - this.computedAt) < RECOMPUTE_MS)) {
            this.computedAt = time;
            const results = getPlanetPositions(date);
            results.forEach(({ direction: [x, y, z], magnitude }, i) => {
                const planet = this.planets[i];
                // J2000 -> the star map's world: (x, z, -y)
                planet.world.set(x, z, -y);
                planet.magnitude = magnitude;
            });
        }

        this.material.uniforms.pixelRatio.value = pixelRatio;
        this.planets.forEach((planet, i) => {
            planet.direction.copy(planet.world).applyQuaternion(celestialQuat);
            this.positions[i * 3] = camera.position.x + planet.direction.x * PLANET_DISTANCE;
            this.positions[i * 3 + 1] = camera.position.y + planet.direction.y * PLANET_DISTANCE;
            this.positions[i * 3 + 2] = camera.position.z + planet.direction.z * PLANET_DISTANCE;

            planet.visibility = planetVisibility(planet.magnitude, limitingMagnitude);
            this.sizes[i] = spriteSize(planet.magnitude);
            this.brightness[i] = spriteBrightness(planet.magnitude) * planet.visibility;

            this.labels?.setLabel(planet.labelId, planet.name,
                planet.visibility >= MIN_LABELLED_VISIBILITY ? planet.direction : null, 'sky-label-planet');
        });
        this.geometry.attributes.position.needsUpdate = true;
        this.geometry.attributes.size.needsUpdate = true;
        this.geometry.attributes.brightness.needsUpdate = true;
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
