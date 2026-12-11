/* skyDome.js - the sky and the ground of the sky view (skyview.js)
 *
 * Two spheres follow the camera. The sky (shaders/skyview/skyDomeFragment.glsl) is drawn just
 * after the stars, at the far plane: it adds the light of the air, worked out from the same
 * atmosphere model as the globe's on the satellites page, and lets through as much of the stars
 * behind it as the eye would see (starVisibility below). The ground
 * (shaders/skyview/groundFragment.glsl) is drawn last, over everything, so whatever is below the
 * horizon is hidden behind it.
 *
 * Exposure. The sky at noon is about a million times brighter than a dark night sky, and the eye
 * adapts to both; a screen can't show that range. So the sky adapts, as a camera's auto exposure
 * would: skyExposure() brightens the air's light as the sun goes down, so the day sky shows as a
 * mid blue and the sky keeps its color into deep twilight, and starVisibility() says how much of
 * the starlight shows through it, from none in daylight to all of it once the sky is dark. The
 * rest of the scene (the stars, the Moon, the Sun) keeps the renderer's fixed exposure, the same
 * as on the satellites page, so the Moon looks the same by day and by night instead of turning
 * into a white blob at night. Both are tied to the sun's altitude rather than measured from the
 * rendered picture, so the view doesn't pump as the camera turns toward or away from the sun.
 */
import * as THREE from 'three';
import { atmosphereShape, createAirColumnTable } from './atmosphereTable.js';
import skyDomeVertexShader from './shaders/skyview/skyDomeVertex.glsl';
import skyDomeFragmentShader from './shaders/skyview/skyDomeFragment.glsl';
import groundFragmentShader from './shaders/skyview/groundFragment.glsl';

// The globe's radius in the scene (earth.js), which the atmosphere model is scaled to
const EARTH_RADIUS = 5;

// The air, as on the satellites page (earth.js, docs/atmosphere-shader.md), but at its true
// thickness: the globe's atmosphere is stretched three times to show from space, and from the
// ground the true scale heights give the true color gradients of the sky.
const PARAMETERS = {
    atmosphereHeightScale: 1,
    sunColor: '#ffffff',
    rayleighDepth: [0.046, 0.108, 0.265],
    // More ozone than the globe's, and more of it in green: from the ground the ozone's (Chappuis
    // band) absorption of the grazing sunlight that still lights the air high up after sunset
    // is what keeps the twilight sky overhead blue rather than teal
    ozoneDepth: [0.08, 0.07, 0.003],
    mieDepth: 0.04,
    mieAlbedo: 0.9,
    mieAnisotropy: 0.76,
    // From the ground the multiple scattering adds a smaller share than along the limb
    multipleScattering: 1.0,
    skylight: 1.0,
    // dark ground, a little green (grass and trees: albedo about 0.1)
    groundAlbedo: [0.07, 0.08, 0.06],
    // the haze over the ground fades out about 2 degrees below the horizon
    hazeAngle: 0.035,
    // the glow of a dark night sky, in the sky's radiance units before exposure: at night the
    // exposure shows it as a very dark blue-grey, a little lighter than the ground
    nightSky: [0.0000015, 0.000002, 0.0000035]
};

// The sky's exposure (on top of the renderer's) for the sun at a range of altitudes (degrees),
// as [altitude, exposure]. The sky overhead darkens by about 2.5 times from a high sun to 10
// degrees, 5 times more by sunset, and then by ten times every two degrees through civil
// twilight. The exposure rises a little more slowly than that, so the day sky overhead shows as a
// mid blue, twilight looks darker as it goes on, as it does to the eye, and the exposure stops
// rising at the end of civil twilight, which leaves the night sky dark.
const EXPOSURE_CURVE = [[20, 8], [10, 14], [5, 22], [0, 45], [-3, 140], [-6, 900], [-9, 3000]];

// Exposure for the sun at this altitude (degrees), from EXPOSURE_CURVE: linear in its logarithm
// between the points, and constant beyond the ends
export function skyExposure(sunAltitude) {
    const curve = EXPOSURE_CURVE;
    if (sunAltitude >= curve[0][0]) return curve[0][1];
    for (let i = 1; i < curve.length; i++) {
        const [alt, exposure] = curve[i];
        if (sunAltitude >= alt) {
            const [prevAlt, prevExposure] = curve[i - 1];
            const t = (sunAltitude - alt) / (prevAlt - alt);
            return exposure * Math.pow(prevExposure / exposure, t);
        }
    }
    return curve[curve.length - 1][1];
}

// Fraction of the stars' light that shows with the sun at this altitude (degrees): the
// brightest stars appear a few degrees after sunset, most by the end of nautical twilight, and
// all of them by the end of astronomical twilight (-18 degrees).
export function starVisibility(sunAltitude) {
    return 1 / (1 + Math.exp((sunAltitude + 9) / 1.8));
}

// Faintest magnitude the eye can see with the sun at this altitude (degrees), for the planets,
// which are drawn one by one (planetMarkers.js): Venus shows in a clear day sky near the sun's
// setting, Jupiter soon after sunset, and the faint stars only in full darkness.
export function limitingMagnitude(sunAltitude) {
    return THREE.MathUtils.clamp(-3.5 - 0.6 * sunAltitude, -4.5, 6);
}

function createUniforms(parameters) {
    const p = parameters;
    const shape = atmosphereShape(EARTH_RADIUS, p.atmosphereHeightScale);
    const table = createAirColumnTable(EARTH_RADIUS, p.atmosphereHeightScale);
    return {
        sunDirection: new THREE.Uniform(new THREE.Vector3(0, 1, 0)),
        sunColor: new THREE.Uniform(new THREE.Color(p.sunColor)),
        earthRadius: new THREE.Uniform(EARTH_RADIUS),
        atmosphereTop: new THREE.Uniform(shape.top),
        inverseScaleHeights: new THREE.Uniform(shape.inverseScaleHeights),
        airColumnTable: new THREE.Uniform(table),
        airColumnTableSize: new THREE.Uniform(new THREE.Vector2(table.image.width, table.image.height)),
        rayleighDepth: new THREE.Uniform(new THREE.Vector3(...p.rayleighDepth)),
        ozoneDepth: new THREE.Uniform(new THREE.Vector3(...p.ozoneDepth)),
        mieDepth: new THREE.Uniform(p.mieDepth),
        mieAlbedo: new THREE.Uniform(p.mieAlbedo),
        mieAnisotropy: new THREE.Uniform(p.mieAnisotropy),
        multipleScattering: new THREE.Uniform(p.multipleScattering),
        skylight: new THREE.Uniform(p.skylight),
        observerUp: new THREE.Uniform(new THREE.Vector3(0, 1, 0)),
        skyExposure: new THREE.Uniform(1),
        nightSky: new THREE.Uniform(new THREE.Vector3(...p.nightSky))
    };
}

export class SkyDome {
    constructor() {
        this.parameters = { ...PARAMETERS };
        // The two materials share the atmosphere's uniforms, so they always agree
        this.uniforms = createUniforms(this.parameters);
        this.daylight = true;

        const geometry = new THREE.SphereGeometry(1, 64, 32);

        this.skyMaterial = new THREE.ShaderMaterial({
            name: 'SkyDomeShader',
            uniforms: {
                ...this.uniforms,
                starVisibility: new THREE.Uniform(0)
            },
            vertexShader: skyDomeVertexShader,
            fragmentShader: skyDomeFragmentShader,
            side: THREE.BackSide,
            depthTest: false,
            depthWrite: false,
            // the sky's light adds to the starlight behind it, which is dimmed by the alpha the
            // shader writes (starVisibility): color = sky + stars * starVisibility
            blending: THREE.CustomBlending,
            blendEquation: THREE.AddEquation,
            blendSrc: THREE.OneFactor,
            blendDst: THREE.SrcAlphaFactor
        });
        this.sky = new THREE.Mesh(geometry, this.skyMaterial);
        this.sky.name = 'sky dome';
        this.sky.frustumCulled = false;
        // after the stars (-2), before the Moon, the Sun and the rest (skyview.js)
        this.sky.renderOrder = -1;

        this.groundMaterial = new THREE.ShaderMaterial({
            name: 'GroundShader',
            uniforms: {
                ...this.uniforms,
                groundAlbedo: new THREE.Uniform(new THREE.Vector3(...this.parameters.groundAlbedo)),
                hazeAngle: new THREE.Uniform(this.parameters.hazeAngle),
                daylight: new THREE.Uniform(1)
            },
            vertexShader: skyDomeVertexShader,
            fragmentShader: groundFragmentShader,
            side: THREE.BackSide,
            depthTest: false,
            depthWrite: false,
            // in the transparent pass, after everything else, including the lines and labels
            // drawn there; the shader's alpha is the pixel's coverage, 1 below the horizon
            transparent: true
        });
        this.ground = new THREE.Mesh(geometry, this.groundMaterial);
        this.ground.name = 'ground';
        this.ground.frustumCulled = false;
        this.ground.renderOrder = 100;

        if (window.mobileAndSafariCheck?.()) {
            // fewer samples along each view ray on phones (as earth.js does for the globe)
            this.skyMaterial.defines = { SKY_SAMPLES: 10 };
        }
    }

    addTo(scene) {
        scene.add(this.sky, this.ground);
    }

    // "Hide Daylight": take the air away, to see the stars and satellites as if it were night
    setDaylight(daylight) {
        this.daylight = daylight;
        this.sky.visible = daylight;
        this.groundMaterial.uniforms.daylight.value = daylight ? 1 : 0;
    }

    // Call every frame, after the camera has moved. sunDirection is a unit vector in the scene.
    // rendererExposure: the renderer's toneMappingExposure, which the sky's exposure is on top of
    update(camera, observer, sunDirection, sunAltitude, rendererExposure) {
        this.sky.position.copy(camera.position);
        this.ground.position.copy(camera.position);
        this.uniforms.observerUp.value.copy(observer.up);
        this.uniforms.sunDirection.value.copy(sunDirection);
        this.uniforms.skyExposure.value = skyExposure(this.daylight ? sunAltitude : -90) / rendererExposure;
        this.skyMaterial.uniforms.starVisibility.value = starVisibility(sunAltitude);
    }
}
