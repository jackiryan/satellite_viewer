/* skyDome.js - the sky and the ground of the sky view (skyview.js)
 *
 * Two spheres follow the camera. The sky (shaders/skyview/skyDomeFragment.glsl) is drawn just
 * after the stars, at the far plane: it adds the light of the air, worked out from the same
 * atmosphere model as the globe's on the satellites page (but across the spectrum rather than in
 * three colors, into a table drawn each frame: spectrum.js, renderSkyTable below, and with the
 * ozone where it is, high up), and the Sun's disk at its true size
 * (about half a degree), and lets through as much of the stars behind it as the eye would see
 * (starVisibility below). The Sun is drawn here, in the same shader as the sky, rather than as a
 * separate quad added on top: three blends after converting to sRGB, so light added by a second
 * draw over a bright sky comes out far too strong, and the edge of the quad shows. The ground
 * (shaders/skyview/groundFragment.glsl) is drawn last, over everything, so whatever is below the
 * horizon is hidden behind it. Its edge is the observer's horizon (observer.js): the skyline of
 * the land around them where that is known, and the level horizon otherwise. Below the edge it
 * is the land as seen from where the observer stands (terrainPanorama.js), lit by the Sun and
 * the sky through the same air as the sky's: slopes facing the Sun bright, the shadows the
 * mountains cast, and far ridges fading into the haze. Where that land is sea, it is water
 * (shaders/skyview/sea.glsl, with the waves and the look that sea.js sets): it mirrors the sky,
 * and glitters under the Sun and the Moon.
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
 *
 * Night. Adding up the air's light along every pixel's line of sight is most of the work of a
 * frame, and deep in the night it adds up to nothing: the shaders are told when (the uniform
 * sunlitAir, see DARK_AIR_ALTITUDE below) and skip it, leaving the night's own faint glow.
 */
import * as THREE from 'three';
import { atmosphereShape, createAirColumnTable } from './atmosphereTable.js';
import { EYE_HEIGHT } from './terrainHorizon.js';
import { ROW_SPREAD, NEAREST, FARTHEST, SHADOW_SECTORS, panoramaRowScale } from './terrainPanorama.js';
import { mobileAndSafariCheck } from './device.js';
import { prefersReducedMotion } from './motion.js';
import { seenDirection, flattening } from './refraction.js';
import {
    SEA, WAVE_COUNT, WAVE_COUNT_MOBILE, SHAPED_WAVE_COUNT, CRESTED_WAVE_COUNT, RIPPLE_OCTAVES,
    seaWaves, waveShare, rippleShare, rippleOctaves, rippleDrift, seaTime, moonPhaseLight
} from './sea.js';
import {
    SPECTRUM_SIZE, SUNLIGHT_SCALE, SUNLIGHT_TABLE_SIZE, OZONE_LAYER, airSpectra, spectrumToScreen, sunlightTable
} from './spectrum.js';
import { SkyClouds } from './skyClouds.js';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import skyDomeVertexShader from './shaders/skyview/skyDomeVertex.glsl';
import skyDomeFragmentShader from './shaders/skyview/skyDomeFragment.glsl';
import groundFragmentShader from './shaders/skyview/groundFragment.glsl';
import fullscreenVertexShader from './shaders/common/fullscreenVertex.glsl';
import skyTableFragmentShader from './shaders/skyview/skyTableFragment.glsl';
import cloudCacheFragmentShader from './shaders/skyview/cloudCacheFragment.glsl';

// The globe's radius in the scene (earth.js), which the atmosphere model is scaled to
const EARTH_RADIUS = 5;
// Scene units to the meter, for the heights and distances of the land
const METERS_TO_SCENE = EARTH_RADIUS / 6371000;

// The air, as on the satellites page (earth.js, docs/atmosphere-shader.md), but at its true
// thickness: the globe's atmosphere is stretched three times to show from space, and from the
// ground the true scale heights give the true color gradients of the sky.
const PARAMETERS = {
    atmosphereHeightScale: 1,
    sunColor: '#ffffff',
    rayleighDepth: [0.04, 0.1, 0.27],
    // More ozone than the globe's, and more of it in green: from the ground the ozone's (Chappuis
    // band) absorption of the grazing sunlight that still lights the air high up after sunset
    // is what keeps the twilight sky overhead blue rather than teal
    ozoneDepth: [0.08, 0.07, 0.003],
    // The haze: clean air over the sea, the sea salt and spray of the marine layer, which lies
    // in the lowest kilometer or so (its scale height, km, against the globe's 1.2) under clean
    // air above: so the sky overhead stays blue, while the sea fades a little into the sky over
    // the last few kilometers to its horizon. Its vertical optical depth at 550 nm is the
    // globe's, about the least seen over the open ocean.
    mieDepth: 0.04,
    mieScaleHeight: 0.8,
    // Across the spectrum (spectrum.js): how the haze's depth falls off with the wavelength
    // (Angstrom's exponent: under 1 for sea salt, about 1.3 for haze over land), and the ozone
    // against 300 Dobson units, a usual column of it
    angstrom: 0.6,
    ozoneScale: 1,
    mieAlbedo: 0.9,
    mieAnisotropy: 0.76,
    // and the share of the haze's light that goes into a narrow lobe straight ahead, the bright
    // aureole tight around the Sun (miePhase in shaders/common/atmosphere.glsl)
    mieForwardPeak: 0.25,
    // From the ground the multiple scattering adds a smaller share than along the limb
    multipleScattering: 0.5,
    skylight: 1.0,
    // The air's light in the screen's colors is paler than the sky looks: the blue of the sky lies
    // outside the colors sRGB can show, and three channels flatten its spectrum. Pushing the
    // saturation up, about the luminance, brings back the deep blue overhead and the colors of
    // twilight.
    saturation: 1.35,
    // the Sun's angular radius (radians): 16 arcminutes, a disk about half a degree across
    sunAngularRadius: 0.00465,
    // dark ground, a little green (grass and trees: albedo about 0.1). There is no haze
    // setting for the ground: far land fades by the air in front of it, which is the sky's
    // (rayleighDepth, ozoneDepth and mieDepth above; about a third of the land's own light is
    // left at 30 km).
    groundAlbedo: [0.07, 0.08, 0.06],
    // the glow of a dark night sky, in the sky's radiance units before exposure: at night the
    // exposure shows it as a very dark blue-grey, a little lighter than the ground
    nightSky: [0.0000015, 0.000002, 0.0000035]
};

// The sky's exposure (on top of the renderer's) for the sun at a range of altitudes (degrees),
// as [altitude, exposure]. The sky overhead brightens by about 2.5 times from 10 degrees to a
// high sun, 5 times from sunset to 10 degrees, and darkens by ten times every two degrees
// through civil twilight. The exposure changes more slowly than the sky does, the way the eye
// adapts, so the sky on screen keeps getting brighter as the sun climbs: twilight looks darker as
// it goes on, the day sky is a clear, bright blue (highlights near the sun and the horizon go
// to white, see skyHighlights() in skyFromGround.glsl), and the exposure stops rising at the end
// of civil twilight, which leaves the night sky dark. (An earlier curve fell faster than the sky
// brightened, so the full day sky came out darker and greyer than at sunrise.) Above 5 degrees
// it is held a third lower than it once was, so the sky around a day Sun, and the sea's
// glitter under it, are bright without washing out to white over much of the view.
const EXPOSURE_CURVE = [[60, 6.2], [30, 8.5], [10, 12], [5, 21], [0, 38], [-3, 120], [-6, 770], [-9, 2550]];

// Exposure for the sun at this altitude (degrees), from EXPOSURE_CURVE: linear in its logarithm
// between the points, and constant beyond the ends
export function skyExposure(sunAltitude) {
    const curve = EXPOSURE_CURVE;
    if (sunAltitude >= curve[0][0]) return curve[0][1];
    // (read by index: taking the pairs apart with [a, b] = ... makes an iterator each time,
    // every frame)
    for (let i = 1; i < curve.length; i++) {
        const alt = curve[i][0];
        const exposure = curve[i][1];
        if (sunAltitude >= alt) {
            const prevAlt = curve[i - 1][0];
            const prevExposure = curve[i - 1][1];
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

/* The Sun's altitude (degrees) below which none of the air an observer on the ground can see is
 * sunlit, and the shaders skip adding up the light it scatters (the uniform sunlitAir), which
 * is most of the work of a frame. Below it the picture is the same to the last bit either way,
 * because the sum comes to exactly nothing:
 *
 * Seen from the ground, the air that is sunlit longest after sunset is the top of the
 * atmosphere on the horizon toward the Sun. A level line of sight reaches the top of the air
 * an angle a = acos(R / top) round the Earth from the observer (R the Earth's radius, top the
 * radius of the top of the air), and sunlight grazing the Earth's surface reaches up to the
 * top of the air an angle a past the edge of the Earth's shadow. So the two meet until the Sun
 * is 2a below the horizon: 20.2 degrees for air 100 km deep. The Earth is a hard edge in the
 * model (sunTransmittance() in common/atmosphere.glsl gives no light at all to a point whose
 * line to the Sun meets the ground), so past that every term of the sum is zero. Half a degree
 * is added for good measure.
 *
 * The air between the eye and the land, which the ground's shader adds up, is lower and nearer
 * and goes dark well before that. With the daylight hidden ("Hide Daylight") the ground takes
 * no light from the air at any time of day, and skips the sum as well.
 */
const DARK_AIR_ALTITUDE = -(2 * Math.acos(EARTH_RADIUS / atmosphereShape(EARTH_RADIUS, PARAMETERS.atmosphereHeightScale).top)
    * 180 / Math.PI + 0.5);

// How much brighter than the sky's exposure the land and the sea below the horizon are shown
// in the dark: the eye adapts to the ground it looks at, which at night is far darker than the
// sky over it. It comes in as the stars come out (starVisibility), and is the whole of it in a
// dark night.
const NIGHT_GROUND = 4;

// The Moon's angular radius, as the sine of it: its light comes onto the sea as its disk
// clears the observer's horizon
const MOON_RADIUS = 0.0045;
// The sea's waves are drawn as they are at this time (s) for a viewer who has asked for less
// motion: still, but not all in step, as they are at time 0
const STILL_SEA_TIME = 100;

// Faintest magnitude the eye can see with the sun at this altitude (degrees), for the planets,
// which are drawn one by one (planetMarkers.js): Venus shows in a clear day sky near the sun's
// setting, Jupiter soon after sunset, and the faint stars only in full darkness.
export function limitingMagnitude(sunAltitude) {
    return THREE.MathUtils.clamp(-3.5 - 0.6 * sunAltitude, -4.5, 6);
}

function createUniforms(parameters) {
    const p = parameters;
    const shape = atmosphereShape(EARTH_RADIUS, p.atmosphereHeightScale, p.mieScaleHeight);
    const table = createAirColumnTable(EARTH_RADIUS, p.atmosphereHeightScale, p.mieScaleHeight);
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
        skySaturation: new THREE.Uniform(p.saturation),
        daylight: new THREE.Uniform(1),
        // 0 deep in the night, when none of the air in view is sunlit (SkyDome.update)
        sunlitAir: new THREE.Uniform(1),
        observerUp: new THREE.Uniform(new THREE.Vector3(0, 1, 0)),
        skyExposure: new THREE.Uniform(1),
        nightSky: new THREE.Uniform(new THREE.Vector3(...p.nightSky)),
        // the observer's own horizon toward the Sun (the sine of its altitude), for the shadow
        // on the land around them and for the Sun's glare (updateLand below)
        sunSkyline: new THREE.Uniform(0),
        // center and radius (scene units) of the Moon, which can cover the Sun
        moonSphere: new THREE.Uniform(new THREE.Vector4(0, 0, 0, 0)),
        // the color of the sunlight that gets through the air, worked out across the spectrum
        sunlightTable: new THREE.Uniform(createSunlightTable(p)),
        sunlightTableShape: new THREE.Uniform(new THREE.Vector3(...SUNLIGHT_SCALE, SUNLIGHT_TABLE_SIZE)),
        // and the sky's light, likewise, where it can be drawn into a table (renderSkyTable)
        skyTable: new THREE.Uniform(null),
        skyTableSize: new THREE.Uniform(new THREE.Vector2(SKY_TABLE_AZIMUTHS, SKY_TABLE_ELEVATIONS))
    };
}

// The table of the sunlight that gets through the air (spectrum.js), as a half-float texture
function createSunlightTable(p) {
    const data = sunlightTable(airSpectra(p), spectrumToScreen());
    const half = new Uint16Array(data.length);
    for (let i = 0; i < data.length; i++) half[i] = THREE.DataUtils.toHalfFloat(data[i]);
    const texture = new THREE.DataTexture(half, SUNLIGHT_TABLE_SIZE, SUNLIGHT_TABLE_SIZE, THREE.RGBAFormat, THREE.HalfFloatType);
    texture.magFilter = THREE.LinearFilter;
    texture.minFilter = THREE.LinearFilter;
    texture.needsUpdate = true;
    return texture;
}

// The sky's table (skyTableFragment.glsl): its azimuths from the Sun's, 0 to 180 degrees, and
// its elevations from the horizon to the zenith, closest together at the horizon. Without the
// phase functions, which are applied for each pixel, the sky's light changes slowly enough
// across both for these to hold it.
const SKY_TABLE_AZIMUTHS = 64;
const SKY_TABLE_ELEVATIONS = 128;

// The clouds' cache (cloudCacheFragment.glsl, CLOUD_CACHE in clouds.glsl): its columns round
// the compass and rows from the horizon to the zenith, and how many slices of it, round the
// compass, are drawn a frame between them. Every slice costs about the same, since each holds
// lines of sight at every elevation, and the whole is drawn again every CLOUD_CACHE_SLICES
// frames (half a second at 60 frames a second), which the clouds' drift and the Sun's
// movement are far too slow to show. Phones get half as many texels each way.
const CLOUD_CACHE_SIZE = [4096, 1024];
const CLOUD_CACHE_SIZE_MOBILE = [2048, 512];
const CLOUD_CACHE_SLICES = 32;

// Four bands of a spectrum at a time, as the shaders take it (SPECTRUM_SIZE / 4 vec4s)
function spectrumVectors(values) {
    return Array.from({ length: SPECTRUM_SIZE / 4 }, (_, k) => new THREE.Vector4(...Array.from(values).slice(4 * k, 4 * k + 4)));
}

export class SkyDome {
    // renderer: the renderer the sky is drawn with, which says whether it can draw the sky's
    // table (half floats, which all but the oldest browsers can)
    constructor(renderer) {
        this.parameters = { ...PARAMETERS };
        // The two materials share the atmosphere's uniforms, so they always agree
        this.uniforms = createUniforms(this.parameters);
        // and the clouds' (skyClouds.js, shaders/skyview/clouds.glsl): none until setClouds
        this.clouds = new SkyClouds(EARTH_RADIUS, atmosphereShape(EARTH_RADIUS, this.parameters.atmosphereHeightScale).kmToScene);
        Object.assign(this.uniforms, this.clouds.uniforms);
        this.daylight = true;
        const extensions = renderer?.extensions;
        if (extensions?.has('EXT_color_buffer_float') || extensions?.has('EXT_color_buffer_half_float')) {
            this.createSkyTable();
        }
        // fewer of the sea's waves on phones, and fewer steps through the sky it mirrors
        const mobile = mobileAndSafariCheck();
        const waveCount = mobile ? WAVE_COUNT_MOBILE : WAVE_COUNT;
        // and on the rest, the waves stop short of the ripples, which are a pattern instead
        // (sea.glsl): the octaves as they are, and as they have drifted (updateSea)
        const waves = mobile ? seaWaves(waveCount)
            : seaWaves(waveCount, { shortestWave: SEA.longestRipple, roughness: SEA.roughness * waveShare() });
        this.ripples = rippleOctaves(RIPPLE_OCTAVES);

        const geometry = new THREE.SphereGeometry(1, 64, 32);

        this.skyMaterial = new THREE.ShaderMaterial({
            name: 'SkyDomeShader',
            uniforms: {
                ...this.uniforms,
                starVisibility: new THREE.Uniform(0),
                sunAngularRadius: new THREE.Uniform(this.parameters.sunAngularRadius),
                sunFlattening: new THREE.Uniform(1)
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
            blendDst: THREE.SrcAlphaFactor,
            // That alpha is only a blend factor, and must not end up in the canvas: the alpha
            // already there (1) is kept. three always gives the canvas an alpha channel, and the
            // browser lays the canvas over the page with it. With the color's factors used for
            // the alpha as well (the default), the day sky was left with an alpha near 0, and
            // WebKit, and Chrome on a display whose color profile isn't sRGB, showed the page's
            // background in its place. (Chrome driven by Puppeteer or Playwright is started with
            // an sRGB profile, and adds the sky to the page's background instead, so the fault
            // doesn't show there without --force-color-profile=display-p3-d65.)
            blendSrcAlpha: THREE.ZeroFactor,
            blendDstAlpha: THREE.OneFactor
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
                // The ground's edge is the observer's horizon: the skyline of the land around
                // them, or the level horizon (Observer.horizonTexture, set in update). North
                // and east give a direction its azimuth, to look the horizon up by.
                observerNorth: new THREE.Uniform(new THREE.Vector3(0, 0, -1)),
                observerEast: new THREE.Uniform(new THREE.Vector3(1, 0, 0)),
                horizonProfile: new THREE.Uniform(null),
                // Below the edge, the picture of the land seen from there (Observer.land, set
                // in update): its two textures, and what the shader needs to read them, which
                // is how terrainPanorama.js lays out the rows and keeps the distances
                terrainSurface: new THREE.Uniform(null),
                terrainShadow: new THREE.Uniform(null),
                surfaceRows: new THREE.Uniform(new THREE.Vector3(0, 1 / ROW_SPREAD, panoramaRowScale(0))),
                surfaceDistance: new THREE.Uniform(new THREE.Vector2(NEAREST * METERS_TO_SCENE, Math.log(FARTHEST / NEAREST))),
                // which of the land's horizons, kept for eight directions of the compass,
                // stand between it and the Sun (updateLand below)
                sunSectors: new THREE.Uniform([new THREE.Vector4(), new THREE.Vector4()]),
                // the eye's height above sea level, in scene units
                eyeHeight: new THREE.Uniform(EYE_HEIGHT * METERS_TO_SCENE),
                // The sea (sea.glsl): where it is in the land's picture, and whether there is
                // any (updateLand); its waves and its look (sea.js); the time the waves are
                // drawn at, and the Moon's light on them (updateSea)
                terrainWater: new THREE.Uniform(null),
                seaInView: new THREE.Uniform(0),
                seaWaves: new THREE.Uniform(waves),
                seaRippleOctaves: new THREE.Uniform(rippleDrift(this.ripples, STILL_SEA_TIME, this.ripples.slice())),
                seaTime: new THREE.Uniform(STILL_SEA_TIME),
                seaColor: new THREE.Uniform(new THREE.Vector3(...SEA.color)),
                // (less the ripples drawn as a pattern, where they are)
                seaRipples: new THREE.Uniform(SEA.ripples * (mobile ? 1 : 1 - rippleShare())),
                seaCrestColor: new THREE.Uniform(new THREE.Vector3(...SEA.crestColor)),
                moonDirection: new THREE.Uniform(new THREE.Vector3(0, 1, 0)),
                moonlight: new THREE.Uniform(0),
                nightGround: new THREE.Uniform(1)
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

        // the longest waves raise the sea into shapes, and the ripples are a pattern, except on
        // phones and Safari (sea.glsl)
        // (and the clouds, marched through in a few steps, or one on phones: a flat sheet)
        const air = {
            MIE_FORWARD_PEAK: this.parameters.mieForwardPeak, ...(this.skyTable ? { SKY_TABLE: '' } : {}),
            CLOUDS: '', CLOUD_STEPS: mobile ? 1 : 4
        };
        if (this.skyTable) {
            // (the clouds go into their cache, which needs a half-float target as the sky's
            // table does: a few steps through them on phones too, since only a slice of it
            // is drawn a frame)
            this.createCloudCache(mobile, { ...air, CLOUD_STEPS: 4, ...(mobile ? { SKY_SAMPLES: 10 } : {}) });
            air.CLOUD_CACHE = '';
            for (const material of [this.skyMaterial, this.groundMaterial]) {
                material.uniforms.cloudCache = this.uniforms.cloudCache;
                material.uniforms.cloudCacheSize = this.uniforms.cloudCacheSize;
            }
        }
        this.skyMaterial.defines = { ...air };
        this.groundMaterial.defines = {
            ...air, SEA_WAVES: waveCount, SEA_CRESTED_WAVES: CRESTED_WAVE_COUNT, SEA_SHAPED: '',
            SEA_SHAPED_WAVES: SHAPED_WAVE_COUNT, SEA_RIPPLE_OCTAVES: RIPPLE_OCTAVES
        };
        if (mobile) {
            // fewer samples along each view ray on phones (as earth.js does for the globe)
            this.skyMaterial.defines = { ...air, SKY_SAMPLES: 10 };
            this.groundMaterial.defines = {
                ...air, SEA_WAVES: waveCount, SEA_CRESTED_WAVES: CRESTED_WAVE_COUNT, GROUND_SAMPLES: 1, SEA_SKY_SAMPLES: 3
            };
        }
    }

    addTo(scene) {
        scene.add(this.sky, this.ground);
    }

    // The sky's table (skyTableFragment.glsl), and the pass that draws it
    createSkyTable() {
        const spectra = airSpectra(this.parameters);
        const { kmToScene } = atmosphereShape(EARTH_RADIUS, this.parameters.atmosphereHeightScale);
        const [red, green, blue] = spectrumToScreen();
        this.skyTable = new THREE.WebGLRenderTarget(2 * SKY_TABLE_AZIMUTHS, SKY_TABLE_ELEVATIONS, {
            type: THREE.HalfFloatType,
            minFilter: THREE.LinearFilter,
            magFilter: THREE.LinearFilter,
            depthBuffer: false,
            generateMipmaps: false
        });
        this.uniforms.skyTable.value = this.skyTable.texture;
        this.skyTablePass = new FullScreenQuad(new THREE.ShaderMaterial({
            name: 'SkyTableShader',
            uniforms: {
                ...this.uniforms,
                rayleighSpectrum: new THREE.Uniform(spectrumVectors(spectra.rayleigh)),
                ozoneSpectrum: new THREE.Uniform(spectrumVectors(spectra.ozone)),
                mieSpectrum: new THREE.Uniform(spectrumVectors(spectra.mie)),
                spectrumToRed: new THREE.Uniform(spectrumVectors(red)),
                spectrumToGreen: new THREE.Uniform(spectrumVectors(green)),
                spectrumToBlue: new THREE.Uniform(spectrumVectors(blue)),
                ozoneLayer: new THREE.Uniform(new THREE.Vector2(...OZONE_LAYER.map((km) => EARTH_RADIUS + km * kmToScene)))
            },
            vertexShader: fullscreenVertexShader,
            fragmentShader: skyTableFragmentShader,
            depthTest: false,
            depthWrite: false
        }));
    }

    // Call every frame, after update() and before the scene is drawn: works out the sky's light
    // into its table, where there is one and any of the air in view is sunlit
    renderSkyTable(renderer) {
        if (!this.skyTable || this.uniforms.sunlitAir.value < 0.5) {
            return;
        }
        const target = renderer.getRenderTarget();
        renderer.setRenderTarget(this.skyTable);
        this.skyTablePass.render(renderer);
        renderer.setRenderTarget(target);
    }

    // The clouds' cache (cloudCacheFragment.glsl), and the pass that draws it
    createCloudCache(mobile, defines) {
        const [width, height] = mobile ? CLOUD_CACHE_SIZE_MOBILE : CLOUD_CACHE_SIZE;
        this.cloudCache = new THREE.WebGLRenderTarget(width, height, {
            type: THREE.HalfFloatType,
            minFilter: THREE.LinearFilter,
            magFilter: THREE.LinearFilter,
            wrapS: THREE.RepeatWrapping,
            depthBuffer: false,
            generateMipmaps: false
        });
        this.cloudCacheSlices = CLOUD_CACHE_SLICES;
        this.cloudCacheSlice = 0;
        // drawn whole at the next frame (after the clouds or the observer change)
        this.cloudCacheStale = true;
        this.uniforms.cloudCache = new THREE.Uniform(this.cloudCache.texture);
        this.uniforms.cloudCacheSize = new THREE.Uniform(new THREE.Vector2(width, height));
        this.cloudCachePass = new FullScreenQuad(new THREE.ShaderMaterial({
            name: 'CloudCacheShader',
            // (all the sky's uniforms but the cache itself, which this pass draws into)
            uniforms: { ...this.uniforms, cloudCache: new THREE.Uniform(null) },
            defines,
            vertexShader: fullscreenVertexShader,
            fragmentShader: cloudCacheFragmentShader,
            depthTest: false,
            depthWrite: false
        }));
    }

    // Call every frame, after renderSkyTable(): draws the next slice of the clouds' cache, or
    // all of it after a change; nothing while the sky is clear and the cache already is
    renderClouds(renderer) {
        if (!this.cloudCache) {
            return;
        }
        const cover = this.uniforms.cloudCover.value;
        const clear = cover.x <= 0 && cover.y <= 0 && cover.z <= 0;
        if (clear && this.cloudCacheClear) {
            return;
        }
        const target = renderer.getRenderTarget();
        const cache = this.cloudCache;
        if (this.cloudCacheStale || clear) {
            cache.scissorTest = false;
            this.cloudCacheStale = false;
        } else {
            const slices = this.cloudCacheSlices;
            const width = cache.width / slices;
            cache.scissor.set(this.cloudCacheSlice * width, 0, width, cache.height);
            cache.scissorTest = true;
            this.cloudCacheSlice = (this.cloudCacheSlice + 1) % slices;
        }
        renderer.setRenderTarget(cache);
        this.cloudCachePass.render(renderer);
        renderer.setRenderTarget(target);
        this.cloudCacheClear = clear;
    }

    // "Hide Daylight": take the air away, to see the stars and satellites as if it were night.
    // The sky, and the Sun's disk drawn in it, are hidden; the page shows the Sun as the
    // satellites page does instead (sun.js).
    setDaylight(daylight) {
        this.daylight = daylight;
        this.sky.visible = daylight;
        this.uniforms.daylight.value = daylight ? 1 : 0;
        // (the clouds' cache holds their light at the old exposure)
        this.cloudCacheStale = true;
    }

    // The clouds: low, middle and high layers, and a map of their coverage round the observer
    // or none (skyClouds.js)
    setClouds(layers, map = null) {
        this.clouds.set(layers, map);
        this.cloudCacheStale = true;
    }

    // The Moon's center and radius in the scene, so its disk can hide the Sun's
    setMoon(position, radius) {
        this.uniforms.moonSphere.value.set(position.x, position.y, position.z, radius);
    }

    // Call every frame, after the camera has moved. sunDirection is a unit vector in the scene.
    // rendererExposure: the renderer's toneMappingExposure, which the sky's exposure is on top of
    // cloudSeconds: any steady count of seconds, which the clouds drift with
    update(camera, observer, sunDirection, sunAltitude, rendererExposure, cloudSeconds = 0) {
        this.sky.position.copy(camera.position);
        this.ground.position.copy(camera.position);
        if (!this.uniforms.observerUp.value.equals(observer.up)) {
            // (the cache's lines of sight are the observer's, so it is drawn again whole)
            this.cloudCacheStale = true;
        }
        this.uniforms.observerUp.value.copy(observer.up);
        this.groundMaterial.uniforms.observerNorth.value.copy(observer.north);
        this.groundMaterial.uniforms.observerEast.value.copy(observer.east);
        this.groundMaterial.uniforms.horizonProfile.value = observer.horizonTexture;
        // The Sun as it is seen, lifted by the air (refraction.js): it is drawn there, lights
        // the land and the sea from there and is mirrored from there, and is squashed up and
        // down. (The sky's light is reckoned from there too, which moves its glow a little
        // way with the Sun, by at most three quarters of a degree, and not at all below -3.)
        const seen = this.uniforms.sunDirection.value;
        const altitude = seenDirection(sunDirection, observer.up, seen);
        this.skyMaterial.uniforms.sunFlattening.value = flattening(altitude);
        this.updateLand(observer, seen);
        this.uniforms.skyExposure.value = skyExposure(this.daylight ? sunAltitude : -90) / rendererExposure;
        this.skyMaterial.uniforms.starVisibility.value = starVisibility(sunAltitude);
        // the ground lifted at night as the stars come out (groundFragment.glsl)
        this.groundMaterial.uniforms.nightGround.value =
            1 + (NIGHT_GROUND - 1) * starVisibility(this.daylight ? sunAltitude : -90);
        this.uniforms.sunlitAir.value = this.daylight && sunAltitude > DARK_AIR_ALTITUDE ? 1 : 0;
        this.clouds.update(observer, cloudSeconds);
    }

    // The land below the horizon, as the observer has it now, and the Sun's place round the
    // compass for its shadows
    updateLand(observer, sunDirection) {
        const uniforms = this.groundMaterial.uniforms;
        const land = observer.land;
        uniforms.terrainSurface.value = land.surface;
        uniforms.terrainShadow.value = land.shadow;
        uniforms.terrainWater.value = land.water;
        uniforms.seaInView.value = land.sea ? 1 : 0;
        uniforms.surfaceRows.value.set(land.top, 1 / ROW_SPREAD, panoramaRowScale(land.top));
        // without terrain the observer is on the ellipsoid, and their eye a little above it
        uniforms.eyeHeight.value = Math.max(observer.height * 1000, EYE_HEIGHT) * METERS_TO_SCENE;

        // The land's horizon toward the Sun is read between the two of its eight directions
        // on either side of the Sun's azimuth: all but those two count for nothing
        const north = sunDirection.dot(observer.north);
        const east = sunDirection.dot(observer.east);
        uniforms.sunSkyline.value = observer.horizonSine(north, east);
        const sector = Math.atan2(east, north) / (2 * Math.PI) * SHADOW_SECTORS;
        const first = Math.floor(sector);
        const share = sector - first;
        const [a, b] = uniforms.sunSectors.value;
        a.set(0, 0, 0, 0);
        b.set(0, 0, 0, 0);
        const count = (index, weight) => {
            const m = ((index % SHADOW_SECTORS) + SHADOW_SECTORS) % SHADOW_SECTORS;
            (m < 4 ? a : b).setComponent(m % 4, weight);
        };
        count(first, 1 - share);
        count(first + 1, share);
    }

    // The Moon's light on the land and the water, which goes by its phase and comes as it
    // clears the observer's horizon; and the sea, where the observer has any in view (nothing
    // more is done where there is none): its waves as they are `seconds` into any steady
    // count of real seconds (the wall clock: the sea doesn't race when the page's clock does),
    // or still, for a viewer who has asked for less motion.
    // moonDirection: a unit vector toward the Moon from the observer, in the scene
    updateSea(seconds, observer, sunDirection, moonDirection) {
        const uniforms = this.groundMaterial.uniforms;
        uniforms.moonDirection.value.copy(moonDirection);
        const skyline = observer.horizonSine(moonDirection.dot(observer.north), moonDirection.dot(observer.east));
        uniforms.moonlight.value = SEA.moonlight * moonPhaseLight(moonDirection.dot(sunDirection)) *
            THREE.MathUtils.smoothstep(moonDirection.dot(observer.up), skyline - MOON_RADIUS, skyline + MOON_RADIUS);
        if (!observer.land.sea) {
            return;
        }
        const still = prefersReducedMotion();
        uniforms.seaTime.value = still ? STILL_SEA_TIME : seaTime(seconds);
        rippleDrift(this.ripples, still ? STILL_SEA_TIME : seconds, uniforms.seaRippleOctaves.value);
    }
}
