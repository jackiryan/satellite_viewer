/* sun.js
 * The sun's disk and the glare around it, drawn on a quad facing the camera from the sun's
 * direction (shaders/sun). The glare happens in the eye rather than in the sky, so the quad is
 * drawn over the globe and the Moon, and the rays cross the Earth's limb when the sun is behind
 * it. Nothing hides the quad, so the shader hides the disk itself wherever the Earth or the Moon
 * is in front of it, and puts out the glare as they cover the sun. The satellites and their orbit
 * lines are drawn after it, so they show on top.
 */
import * as THREE from 'three';
import getSunPointingAngle from './sunangle.js';
import sunVertexShader from './shaders/sun/sunVertex.glsl';
import sunFragmentShader from './shaders/sun/sunFragment.glsl';

// Radius of the globe (earth.js), which is centered on the origin
const EARTH_RADIUS = 5;

export class Sun extends THREE.Mesh {
    constructor(initialDate) {
        const material = new THREE.ShaderMaterial({
            name: 'SunShader',
            uniforms: {
                uSunDirection: new THREE.Uniform(new THREE.Vector3()),
                // center and radius of the Earth and the Moon (no Moon until setMoon())
                uEarth: new THREE.Uniform(new THREE.Vector4(0, 0, 0, EARTH_RADIUS)),
                uMoon: new THREE.Uniform(new THREE.Vector4(0, 0, 0, 0))
            },
            vertexShader: sunVertexShader,
            fragmentShader: sunFragmentShader,
            // the light adds to whatever is behind it (three blends this way outside the
            // transparent pass too), and the globe and the Moon don't hide it
            blending: THREE.AdditiveBlending,
            depthTest: false,
            depthWrite: false,
            side: THREE.DoubleSide
        });

        super(new THREE.PlaneGeometry(2, 2), material);

        this.name = 'sun';
        // the vertex shader puts the quad in place, so its geometry says nothing about where it is
        this.frustumCulled = false;
        // Drawn with the opaque objects, after the sky, the globe and the Moon (renderOrder 0) and
        // before the satellites (2, satelliteGroupMap.js). The orbit lines and the atmosphere's
        // glow come after all of them, in the transparent pass.
        this.renderOrder = 1;

        this.update(initialDate || new Date());
    }

    // Point the sun for the scene time
    update(currentDate) {
        this.material.uniforms.uSunDirection.value.copy(getSunPointingAngle(currentDate));
    }

    // The Moon, which can pass in front of the sun: its center and radius in scene units
    setMoon(position, radius) {
        this.material.uniforms.uMoon.value.set(position.x, position.y, position.z, radius);
    }
}
