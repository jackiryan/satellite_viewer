/* earth.js - Earth globe rendering for Satellite Demo */
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import gstime from './gstime.js';
import getSunPointingAngle from './sunangle.js';
import earthVertexShader from './shaders/earth/earthVertex.glsl';
import earthFragmentShader from './shaders/earth/earthFragment.glsl';
import nightGlowVertexShader from './shaders/earth/nightGlowVertex.glsl';
import nightGlowFragmentShader from './shaders/earth/nightGlowFragment.glsl';
import atmosphereVertexShader from './shaders/atmosphere/atmosphereVertex.glsl';
import atmosphereFragmentShader from './shaders/atmosphere/atmosphereFragment.glsl';
import { atmosphereShape, createAirColumnTable } from './atmosphereTable.js';

// Mobile devices (including tablets). Taken from this very popular stackoverflow thread:
// https://stackoverflow.com/questions/11381673/detecting-a-mobile-browser
// no I do not intend to support iemobile or blackberry, but it doesn't hurt anything to have them in there.
const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);

window.mobileAndSafariCheck = function () {
    // Detect Safari
    const isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);

    return isSafari || isMobile;
};

// The pixel ratio to render at (viewer.js and landing.js). The globe's shaders run for every
// pixel it covers and are the most expensive part of the frame, and phones have screens of up to
// 3 device pixels per CSS pixel. On mobile devices this is capped at 2, which shades 2.25 times
// fewer pixels than 3 with little visible difference at arm's length.
export function renderPixelRatio() {
    return isMobile ? Math.min(window.devicePixelRatio, 2) : window.devicePixelRatio;
}

// Samples along each line of sight through the air in front of the globe (scatterAlong() in
// common/atmosphere.glsl), where it isn't the default 8. Mobile GPUs get 6, which is a quarter
// less work and looks nearly the same; with 4 the twilight haze where the terminator meets the
// limb breaks into bright and dark arcs (scripts/atmosphere_prototype.py '{"samples": 4}').
const EARTH_ATMOSPHERE_DEFINES = isMobile ? { ATMOSPHERE_SAMPLES: 6 } : {};

// Widths of the day and night textures on the server (BlueMarble_WxH.avif and
// BlackMarble_WxH.avif, H = W / 2). The globe starts with the smallest, which satellites.html
// preloads, and moves up a size when the view shows more detail than the texture has.
const EARTH_TEXTURE_WIDTHS = [2048, 4096, 8192];

// The largest day/night and cloud textures mobile devices and Safari get (getMaxTextureWidth).
// The 8192-wide day and night textures take 360 MB of GPU memory together (with mipmaps), which
// can make the WebGL context fail on lower-end mobile devices; the 4096-wide ones take 90 MB.
const MOBILE_MAX_TEXTURE_WIDTH = 4096;

// Cloud texture sizes the gibs-cloud-texture worker makes. tileMatrix is the lowest GIBS level
// with at least as many pixels as the texture, so the worker shrinks the tiles rather than
// enlarging them; these match what its hourly job keeps ready (PREWARM_TILE_MATRIX in
// gibs-cloud-texture/wrangler.jsonc).
const CLOUD_RESOLUTIONS = [
    { name: '2k', width: 2048, tileMatrix: '3' },
    { name: '4k', width: 4096, tileMatrix: '3' },
    { name: '8k', width: 8192, tileMatrix: '4' }
];
const CLOUD_WIDTHS = CLOUD_RESOLUTIONS.map((r) => r.width);

// A texture has enough detail while it has at least this many texels per screen pixel where
// the globe is closest to the camera (and more everywhere else). Slightly under 1 so that a
// texture that is just short at the default view isn't replaced by one four times the size.
// Mobile devices go lower, to keep GPU memory down: at the default view a phone in portrait has
// about 0.6 texels per pixel from the 2048-wide textures, so they stay until the viewer zooms in.
const MIN_TEXELS_PER_PIXEL = isMobile ? 0.5 : 0.8;

// Widest the night glow is made (bakeNightGlow). On mobile devices it stays at 2048 x 1024
// (11 MB) when the night texture moves up to 4096: the glow is a soft blur, and at 4096 x 2048 it
// would take 45 MB, and another 34 MB while it is being drawn.
const MAX_NIGHT_GLOW_WIDTH = isMobile ? 2048 : 4096;

// Larger textures start loading once the camera's distance has held still this long (ms), so
// that zooming in loads the size for where the zoom ends, not every size on the way there
const DETAIL_SETTLE_MS = 250;

// Thickness of the green and sodium airglow layers (one standard deviation of their Gaussian
// profile, km): the real layers are about 10 km thick. Stretched by atmosphereHeightScale, as
// their heights are.
const AIRGLOW_WIDTH_KM = 4;
// Scale height of the red airglow layer (km), a Chapman layer: it is at over half its peak from
// one scale height below the peak to 2.5 above. The real layer is 50-100 km thick.
const AIRGLOW_RED_SCALE_HEIGHT_KM = 20;
// How far above its peak the shaders follow the red layer, in scale heights (AIRGLOW_RED_ABOVE
// in common/atmosphere.glsl)
const AIRGLOW_RED_ABOVE = 7;
// The north pole of the Earth's magnetic dipole (IGRF-13, 2020), degrees: the red airglow's
// patches and arcs follow magnetic latitude
const GEOMAGNETIC_POLE = { latitude: 80.65, longitude: -72.68 };
// Size of the white noise texture the red airglow's patches are made from (TANOISE_SIZE in
// common/atmosphere.glsl), and how far the second and third dimensions of the noise are from the
// first in it, in texels (TANOISE_Z, TANOISE_W)
const TANOISE_SIZE = 64;
const TANOISE_Z = [51, 111];
const TANOISE_W = [103, 61];
// The noise's second octave changes this many times faster than its first
const AIRGLOW_RED_OCTAVE_RATE = 2.5;
// Likewise for the city lights' twinkle (cityLightTwinkleFactor() in earthFragment.glsl), which
// is made from the same noise texture
const CITY_LIGHT_OCTAVE_RATE = 3;

// Earth globe class to encapsulate all earth rendering functionality
export class Earth {
    constructor(scene, initialDate) {
        this.scene = scene;
        this.initialDate = initialDate || new Date();
        this.earth = null;
        this.atmosphere = null;
        this.earthMaterial = null;
        this.atmosphereMaterial = null;
        this.atmosphereUniforms = null; // shared by both materials (made once in initialize())
        this.sunHelper = null; // unused except when debugging
        // this.sunHelper = this.initSunPointingHelper();

        // Parameters for globe rendering. The lighting and atmosphere ones are explained, with
        // what to change to get a given look, in docs/atmosphere-shader.md. They can be changed
        // at runtime through setParameter().
        this.parameters = {
            radius: 5,
            // color and strength of sunlight above the atmosphere (sRGB). White means the scene
            // is white-balanced to the sun, as a camera in daylight is; '#ffeedd' would reference
            // it to a D65 display white instead (the sun is slightly warm by that standard)
            sunColor: '#ffffff',

            // ---- the air (common/atmosphere.glsl) ----
            // The real atmosphere is thin: at the default view 8 km is about a pixel, so the glow
            // beyond the limb would be a hairline. This stretches the air's heights (the limb
            // glow's thickness and the twilight band's width) without changing how much air
            // there is, so the colors on the disk stay the same. 1 = the real atmosphere. The
            // camera must stay outside the atmosphere (scatterAlong() in common/atmosphere.glsl),
            // which with viewer.js's closest zoom (7) means keeping this under about 26 (and
            // airglowHeight under 84, which keeps the airglow layer inside the atmosphere). The
            // red airglow reaches much higher: to keep the camera above that too, under about 7.
            atmosphereHeightScale: 3,
            // vertical optical depth of Rayleigh scattering (air molecules) in the red, green and
            // blue channels: how much of the overhead sun each channel loses to scattering on
            // its way down. The blue/red ratio is what makes the sky blue and the sunset red.
            // Bruneton and Neyret's (2008) values, at 680, 550 and 440 nm (blue/red 5.8), for a
            // deep, saturated ocean and limb; docs/atmosphere-shader.md has a flatter alternative.
            rayleighDepth: [0.046, 0.108, 0.265],
            // vertical optical depth of ozone absorption (the Chappuis band, 300 Dobson units):
            // mostly red, so long twilight paths come out bluer than Rayleigh alone would give
            ozoneDepth: [0.040, 0.015, 0.0],
            // vertical optical depth of aerosol haze (grey, at 550 nm). 0.04 is a very clean
            // marine atmosphere, 0.1 a typical global average, 0.3+ a dusty or polluted one.
            // More aerosol whitens the haze and the ocean and brightens the limb toward the sun.
            mieDepth: 0.04,
            // fraction of the light aerosols take out of a beam that they scatter rather than
            // absorb (soot lowers it, sea salt is near 1)
            mieAlbedo: 0.9,
            // how strongly aerosols scatter forward (Henyey-Greenstein g, 0 = evenly, 1 = all
            // forward); 0.7-0.8 for real haze
            mieAnisotropy: 0.76,
            // extra light from sunlight scattered more than once, as a multiple of what single
            // scattering gives, applied where the air is optically thick (the limb). 0 = single
            // scattering only (a darker, bluer limb); 1-2 is about what full solutions give.
            multipleScattering: 2.0,
            // scales the diffuse skylight on the ground and cloud tops: it is blue, it lights
            // cloud shadows and the shadowed side of cloud banks, and it is what is left of the
            // daylight in the last few degrees before the terminator
            skylight: 1.0,

            // ---- airglow (common/atmosphere.glsl) ----
            // The colored lines above the limb on the night side: a thin green line (oxygen), an
            // amber band just under it (sodium) and a wide, faint red haze well above them
            // (oxygen again, in the thermosphere).
            // height of the green layer's peak (km), stretched by atmosphereHeightScale like the
            // rest of the air. The real layer is at 97 km, which on the stretched air puts the
            // line well clear of the limb glow; 75 sets it just above it.
            airglowHeight: 75,
            // how far the sun has to be below the horizon (degrees) for the airglow over that
            // ground to show in full. It fades in smoothly from sunset to this angle, so along
            // the limb the lines fade out toward the day side over about this many degrees.
            airglowFadeAngle: 20,
            // brightness of the green line where it is brightest, seen edge-on, in the same
            // units as the rest of the globe (a white surface under the overhead sun is 1). The
            // real glow is about 5e-8 on that scale, so this is set for the eye adapted to the
            // night side; looking straight down through the layer gives 1/34 of it. 0 turns it off.
            airglowBrightness: 0.02,
            // color of the green line (sRGB): the 557.7 nm oxygen line, the nearest color a
            // display can show to it
            airglowColor: '#7cff00',
            // height of the sodium layer's peak (km). The real layer is near 90 km, 7 km under
            // the green one. Originally 66, now set to 63 to make it more distinct from the green.
            airglowSodiumHeight: 63,
            // brightness of the sodium band, as airglowBrightness. To the eye the real band has
            // about a sixth of the green line's luminance; a camera, more sensitive to orange and
            // red than the eye is, and catching the red of the hydroxyl glow at the same height,
            // shows it several times brighter than the green. This is between the two: about
            // half the green line's luminance, enough for the band to show amber under it.
            airglowSodiumBrightness: 0.022,
            // color of the sodium band: the 589 nm sodium D lines
            airglowSodiumColor: '#ff8a00',
            // height of the red layer's peak (km). The real layer is near 250 km, 2.5 times as
            // high as the green one; this keeps that proportion with airglowHeight.
            airglowRedHeight: 190,
            // brightness of the red haze where it is brightest, as airglowBrightness. The eye
            // sees little of the real one (a twentieth of the green line's luminance), a camera
            // rather more.
            airglowRedBrightness: 0.008,
            // color of the red haze: the 630 nm oxygen line
            airglowRedColor: '#ff0045',
            // how patchy the red haze is: the ionosphere it comes from is uneven over hundreds
            // to thousands of km. 0 = an even layer; at 1 the patches mostly run from under half
            // the even layer's brightness to over twice it.
            airglowRedStructure: 1,
            // brightness of the two arcs of red airglow either side of the magnetic equator
            // (the equatorial anomaly), in the evening, relative to the layer around them. The
            // real ones are 2 to 5 times it. 0 = no arcs.
            airglowRedArcs: 2,
            // time (minutes of simulation time) the patches take to change into different ones;
            // their finer detail changes 2.5 times faster
            airglowRedChangeTime: 40,

            // ---- clouds ----
            // scales cloud reflectance; above 1 brightens thin clouds, below 1 makes them sheerer
            cloudBrightness: 1.0,
            // top height (km) of the thickest clouds, used to cast shadows (thinner clouds are
            // lower). Real cloud tops reach about 12 km; shadows from that are under a pixel at
            // globe scale except near the terminator, so this is exaggerated
            cloudShadowHeight: 30,
            // shading of cloud tops by their slope toward or away from the sun (0 = flat)
            cloudRelief: 0.6,
            // direct sunlight a cloud top shaded by another cloud still gets, scattered to it by
            // the cloud around it (0 = only skylight, 1 = shadows have no effect)
            cloudShadowAmbient: 0.3,
            // brightness of cloud on the night side (moonlight, airglow), relative to the
            // cloud's daytime reflectance; the night texture's lights are on the same scale
            nightCloudLight: 0.02,

            // ---- the observer: twilight and the night side (observerAdaptation() in
            // earthFragment.glsl) ----
            // A single exposure shows the band either side of the terminator as black: the ground
            // there gets under 1% of the noon sun's light. The eye adapts to the light around
            // what it looks at, so it sees the clouds in that band, and the city lights beyond it.
            // How far the dim ground near the terminator is brightened: 0 = one fixed exposure
            // (the physical falloff), 1 = everything shown as in full daylight. With 0.8, clouds
            // stay visible to about 5 degrees past the terminator, where the lights have come up.
            twilightAdaptation: 0.8,
            // illumination (fraction of the overhead sun's) above which the eye doesn't adapt, so
            // the sunlit disk looks exactly as the physics gives it. 0.3 is the sun ~20 degrees up.
            adaptationKnee: 0.3,
            // the illumination at which the view is half day- and half night-adapted: the night
            // texture's dark ground (land, sea and ice; not the city lights, see cityLightsOnAngle)
            // is at half brightness here, full well below it and gone well above it. It also caps
            // how far the twilight is brightened. 1e-3 is the sun ~2.5 degrees below the horizon;
            // larger values bring the ground in sooner (closer to the terminator).
            nightAdaptationLevel: 1e-3,

            // ---- city lights (common/cityLights.glsl, earthFragment.glsl) ----
            // sun elevation (degrees) below which the city lights are on, judged over the center
            // of each town (loadCityLightBlobs()). A town's lights switch on all at once in the
            // evening and off in the morning, as street lights on a light sensor do; above 0
            // that is a little before sunset and after sunrise (the sun moves a degree in about
            // 4 minutes)
            cityLightsOnAngle: 2,
            // how much the lights' brightness wavers while they are on: 0 = steady; at 1 it mostly
            // stays within about 0.7 to 1.4 times the night texture's
            cityLightTwinkle: 1,
            // time (seconds, of real time rather than simulation time, so the lights don't race
            // when the clock is sped up) the twinkle's regional pattern takes to change into a
            // different one; the city-sized detail changes 3 times faster
            cityLightTwinkleTime: 3,
            // how far city light spreads sideways inside cloud before it escapes (km, one standard
            // deviation of the glow). Real cloud spreads it over a few km to ten, which is about a
            // pixel at globe scale, so this is a little exaggerated; much more and neighbouring
            // cities run together
            cityLightSpread: 12,

            // ---- sea ice ----
            // color of sea ice (sRGB): nearly white, as snow-covered floes are. Loose floes are
            // drawn a little greyer (thinner ice), and the sea shows between them. At night the
            // sea ice takes the Black Marble's color for the ice sheets instead, read from the
            // night texture (blackMarbleIce() in earthFragment.glsl)
            seaIceColor: '#f1f5f8',
            // concentration from which sea ice is drawn as solid pack; below it, the ice breaks up
            // into floes that get smaller and further apart as the concentration falls
            seaIceFloeThreshold: 0.9,
            // size (km) of the cells holding the large floes; small floes are a quarter of this.
            // Real floes are mostly smaller, but these are what makes the 25 km data look like
            // broken ice at globe scale. They show once a cell is a few pixels across.
            seaIceFloeSize: 80,

            // ---- sea surface ----
            // sea surface wind speed (m/s): calmer seas give a smaller, sharper sun glint
            windSpeed: 5.0,
            // scales the sun glint (its brightest part rolls off softly, like a saturating sensor)
            glintBrightness: 0.75
        };

        // Whether the viewer wants clouds and sea ice shown (the settings menu); each appears once
        // its texture has loaded
        this.cloudsVisible = true;
        this.seaIceVisible = true;

        // Texture sizes in use and being loaded (see updateDetail). The upgrades stop at the
        // largest size the device gets (getMaxTextureWidth), and skip sizes that failed to load.
        this.isMobileOrSafari = window.mobileAndSafariCheck();
        this.useLowRes = false;
        this.earthTextureWidth = 0;
        this.earthTextureLoading = null;
        this.earthTextureFailed = new Set();
        this.cloudResolution = null;
        this.cloudLoading = null;
        this.cloudFailed = new Set();
        this.cameraDistance = 0;
        this.cameraMovedAt = -Infinity;

        // Whether the textured globe is in the scene (initialize() has finished)
        this.ready = false;

        // Resolves when the textured globe goes into the scene, so the clouds can start
        // downloading before then (loadCloudTexture waits for it before applying them)
        this.materialReady = new Promise((resolve) => {
            this.resolveMaterialReady = resolve;
        });

        // Calculate initial rotation based on sidereal time
        this.gmst = gstime(this.initialDate);

        // Create temporary sphere while textures load
        this.createTemporaryEarth();
    }

    createTemporaryEarth() {
        const earthGeometry = new THREE.SphereGeometry(this.parameters.radius, 64, 64);
        this.tempEarth = new THREE.Mesh(
            earthGeometry,
            new THREE.MeshBasicMaterial({ color: 0x0e1118 })
        );
        this.scene.add(this.tempEarth);
        return this.tempEarth;
    }

    // Enhanced texture loading function with retry capability
    // This functionality was added in response to texture loads failing on first
    // load on some devices due to a non-deterministic race condition
    async loadTexture(url, options = {}, retryCount = 3, retryDelay = 100) {
        const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

        const attemptLoad = async (remainingAttempts) => {
            try {
                if (!window.mobileAndSafariCheck() && 'createImageBitmap' in window) {
                    // ImageBitmapLoader is preferred for loading textures onto the
                    // globe as it reduces memory usage and load times
                    return await this.loadWithImageBitmap(url, options);
                } else {
                    // TextureLoader is a fallback method for Safari and mobile devices
                    return await this.loadWithTextureLoader(url);
                }
            } catch (error) {
                if (remainingAttempts > 0) {
                    console.warn(`Attempt failed for ${url}, retrying in ${retryDelay}ms. Attempts remaining: ${remainingAttempts}`);
                    await delay(retryDelay);
                    return attemptLoad(remainingAttempts - 1);
                }
                throw error;
            }
        };

        return attemptLoad(retryCount);
    }

    // Helper function for ImageBitmapLoader logic
    loadWithImageBitmap(url, options = {}) {
        return new Promise((resolve, reject) => {
            const imageLoader = new THREE.ImageBitmapLoader();
            imageLoader.setCrossOrigin('anonymous');
            imageLoader.setOptions({ imageOrientation: 'flipY', ...options });

            imageLoader.load(
                url,
                imageBitmap => {
                    const texture = new THREE.CanvasTexture(imageBitmap);
                    resolve(texture);
                },
                undefined,
                error => {
                    reject(new Error(`Failed to load texture from ${url}: ${error.message}`));
                }
            );
        });
    }

    // Helper function for TextureLoader logic
    loadWithTextureLoader(url) {
        return new Promise((resolve, reject) => {
            const textureLoader = new THREE.TextureLoader();
            textureLoader.setCrossOrigin('anonymous');

            textureLoader.load(
                url,
                texture => {
                    resolve(texture);
                },
                undefined,
                error => {
                    reject(new Error(`Failed to load texture from ${url}: ${error.message}`));
                }
            );
        });
    }

    // Day, night and specular textures at the given width of the day and night textures. The
    // specular map (land/ocean mask) is only ever 2048 wide; it has no fine detail.
    getTextureUrls(width = EARTH_TEXTURE_WIDTHS[0]) {
        const baseUrl = window.location.origin || '.';
        return [
            `${baseUrl}/BlueMarble_${width}x${width / 2}.avif`,
            `${baseUrl}/BlackMarble_${width}x${width / 2}.avif`,
            `${baseUrl}/EarthSpec_2048x1024.avif`
        ];
    }

    // The largest of the given texture widths this device gets. Mobile devices and Safari go up
    // to MOBILE_MAX_TEXTURE_WIDTH (Safari, which chokes on loading images as bitmaps, loads them
    // the way mobile devices do). The landing page (useLowRes) stays at 2048.
    getMaxTextureWidth(widths) {
        if (this.useLowRes) {
            return widths[0];
        }
        const maxTextureSize = this.scene.renderer?.capabilities.maxTextureSize ?? 4096;
        const limit = this.isMobileOrSafari ? Math.min(maxTextureSize, MOBILE_MAX_TEXTURE_WIDTH) : maxTextureSize;
        return widths.filter((w) => w <= limit).pop() ?? widths[0];
    }

    // The first cloud texture: 2048 x 1024 on mobile devices, Safari and the landing page,
    // otherwise 4096 x 2048, which has more than a texel per pixel at the default view even on
    // high-DPI screens. Larger ones only load once the camera is close enough to need them
    // (updateDetail).
    getInitialCloudResolution() {
        return this.isMobileOrSafari || this.getMaxTextureWidth(CLOUD_WIDTHS) < 4096 ?
            CLOUD_RESOLUTIONS[0] : CLOUD_RESOLUTIONS[1];
    }

    // URL of the cloud texture made by the gibs-cloud-texture worker (proxied at /cloud-texture).
    // product=albedo returns a greyscale PNG of the clouds' visible reflectance, worked out from
    // NOAA-20 VIIRS cloud optical thickness. GIBS takes about two days to finish a day's data,
    // so ask for the day two days before the scene time (never later than now).
    getCloudTextureUrl(resolution) {
        const sceneTime = Math.min(this.initialDate.getTime(), Date.now());
        const date = new Date(sceneTime - 2 * 86400000).toISOString().slice(0, 10);
        const params = new URLSearchParams({
            date,
            tileMatrix: resolution.tileMatrix,
            outputRes: resolution.name,
            product: 'albedo'
        });
        return `${window.location.origin || '.'}/cloud-texture?${params}`;
    }

    // Load one of the gibs-cloud-texture worker's data textures: a greyscale PNG whose single
    // channel holds a value per texel rather than a color. RedFormat keeps it at one byte per
    // texel on the GPU (32 MB at 8k instead of 128 MB as RGBA).
    async loadDataTexture(url) {
        // premultiplyAlpha must be passed explicitly: setOptions replaces ImageBitmapLoader's defaults
        const texture = await this.loadTexture(url, { premultiplyAlpha: 'none' }, 2, 1000);
        texture.format = THREE.RedFormat;
        texture.colorSpace = THREE.NoColorSpace;
        // wrap across the antimeridian (the cloud shadow lookups step over it)
        texture.wrapS = THREE.RepeatWrapping;
        texture.anisotropy = Math.min(8,
            this.scene.renderer?.capabilities.getMaxAnisotropy() || 8);
        texture.needsUpdate = true;
        return texture;
    }

    // Load the cloud texture in the background and switch the clouds on once it arrives. This
    // can be called before initialize() has finished (the download starts right away and the
    // texture is applied once the globe exists). The globe renders normally in the meantime, and
    // stays cloudless if loading fails. Called again with a larger resolution, it replaces the
    // current texture once the new one has loaded.
    async loadCloudTexture(resolution = this.getInitialCloudResolution()) {
        this.cloudLoading = resolution;
        const url = this.getCloudTextureUrl(resolution);
        try {
            // sqrt(cloud reflectance) per texel
            const cloudTexture = await this.loadDataTexture(url);

            await this.materialReady;
            // Upload it now, in its own task, rather than in the middle of the next frame
            this.scene.renderer?.initTexture(cloudTexture);

            const uniforms = this.earthMaterial.uniforms;
            const previous = uniforms.cloudTexture.value;
            uniforms.cloudTexture.value = cloudTexture;
            // unless the viewer hid the clouds while they were loading
            uniforms.showClouds.value = this.cloudsVisible;
            disposeTexture(previous);
            this.cloudResolution = resolution;
            return cloudTexture;
        } catch (error) {
            // Keep the clouds already shown, if any, and don't try this size again
            console.error('Failed to load cloud texture:', error);
            this.cloudFailed.add(resolution.width);
            if (this.cloudResolution === null && this.earthMaterial) {
                this.earthMaterial.uniforms.showClouds.value = false;
            }
            return null;
        } finally {
            this.cloudLoading = null;
        }
    }

    // URL of the sea ice texture made by the gibs-cloud-texture worker (proxied at
    // /sea-ice-texture): sea ice concentration (0-1) per texel from the NSIDC Sea Ice Index's
    // daily Arctic and Antarctic grids. NSIDC publishes a day's grids the next day, so ask for
    // the day before the scene time (never later than now); the worker serves the newest day it
    // has at or before that. The grids are 25 km, so 4096x2048 (about 10 km per texel north to
    // south) already shows all their detail, and 2048x1024 on mobile devices, Safari and the
    // landing page. Both are what the worker's hourly job keeps ready.
    getSeaIceTextureUrl(useLowRes = false) {
        const sceneTime = Math.min(this.initialDate.getTime(), Date.now());
        const params = new URLSearchParams({
            date: new Date(sceneTime - 86400000).toISOString().slice(0, 10),
            outputRes: this.isMobileOrSafari || useLowRes ? '2k' : '4k'
        });
        return `${window.location.origin || '.'}/sea-ice-texture?${params}`;
    }

    // Load the sea ice texture in the background, as for clouds: the globe renders without sea
    // ice until it arrives, and carries on without it if loading fails. Can be called before
    // initialize() has finished; the texture is applied once the globe exists.
    async loadSeaIceTexture() {
        const url = this.getSeaIceTextureUrl(this.useLowRes);
        try {
            const seaIceTexture = await this.loadDataTexture(url);

            await this.materialReady;
            this.scene.renderer?.initTexture(seaIceTexture);

            const uniforms = this.earthMaterial.uniforms;
            const previous = uniforms.seaIceTexture.value;
            uniforms.seaIceTexture.value = seaIceTexture;
            // unless the viewer hid the sea ice while it was loading
            uniforms.showSeaIce.value = this.seaIceVisible;
            previous?.dispose();
            return seaIceTexture;
        } catch (error) {
            console.error('Failed to load sea ice texture:', error);
            if (this.earthMaterial) {
                this.earthMaterial.uniforms.showSeaIce.value = false;
            }
            return null;
        }
    }

    // Load the blobs of city lights (scripts/make_city_light_blobs.py) in the background, as for
    // clouds: until they arrive, or if they fail to load, the lights switch along the line where
    // the sun is at cityLightsOnAngle rather than town by town (cityLightsOn() in
    // earthFragment.glsl). Can be called before initialize() has finished.
    async loadCityLightBlobs() {
        const url = `${window.location.origin || '.'}/CityLightBlobs_2048x1024.webp`;
        try {
            // Each texel's two bytes are read exactly (texelFetch): no color conversion, no
            // filtering, no mipmaps, and only the red and green channels on the GPU
            const texture = await this.loadTexture(url,
                { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }, 2, 1000);
            texture.format = THREE.RGFormat;
            texture.colorSpace = THREE.NoColorSpace;
            texture.generateMipmaps = false;
            texture.minFilter = THREE.NearestFilter;
            texture.magFilter = THREE.NearestFilter;
            texture.needsUpdate = true;

            await this.materialReady;
            this.scene.renderer?.initTexture(texture);

            const uniforms = this.earthMaterial.uniforms;
            uniforms.cityLightBlobs.value = texture;
            uniforms.showCityLightBlobs.value = true;
            return texture;
        } catch (error) {
            console.error('Failed to load the city light blobs:', error);
            return null;
        }
    }

    // Texels needed across the full width (360 degrees) of a texture for it to have
    // MIN_TEXELS_PER_PIXEL where the globe is closest to the camera, which is where the texture
    // is magnified the most. A degree of longitude there spans radius / (distance - radius) of
    // the camera's view, in radians.
    getRequiredTextureWidth(camera) {
        const canvas = this.scene.renderer?.domElement;
        if (!canvas || !camera?.isPerspectiveCamera) {
            return 0;
        }
        const radius = this.parameters.radius;
        const altitude = Math.max(camera.position.distanceTo(this.earth.position) - radius, 0.01 * radius);
        const pixelsPerRadian = (radius / altitude) * camera.zoom * canvas.height /
            (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
        return 2 * Math.PI * pixelsPerRadian * MIN_TEXELS_PER_PIXEL;
    }

    // Called every frame: starts loading larger day/night or cloud textures when the camera has
    // come close enough to show more detail than the current ones have (and has stopped moving
    // toward or away from the globe; see DETAIL_SETTLE_MS). Textures are never
    // swapped for smaller ones (moving away keeps the larger texture, which the GPU's mipmaps
    // already handle), so each size loads at most once.
    updateDetail(camera) {
        if (!this.ready || this.useLowRes) {
            return;
        }
        const now = performance.now();
        const distance = camera.position.distanceTo(this.earth.position);
        if (Math.abs(distance - this.cameraDistance) > 0.002 * distance) {
            this.cameraMovedAt = now;
        }
        this.cameraDistance = distance;
        if (now - this.cameraMovedAt < DETAIL_SETTLE_MS) {
            return;
        }
        const required = this.getRequiredTextureWidth(camera);

        if (this.earthTextureLoading === null) {
            const width = this.pickTextureWidth(EARTH_TEXTURE_WIDTHS, required, this.earthTextureFailed);
            if (width > this.earthTextureWidth) {
                this.loadEarthTextures(width);
            }
        }

        // Upgrades start from the first cloud texture, and not while the clouds are hidden
        if (this.cloudLoading === null && this.cloudResolution !== null && this.cloudsVisible) {
            const width = this.pickTextureWidth(CLOUD_WIDTHS, required, this.cloudFailed);
            if (width > this.cloudResolution.width) {
                this.loadCloudTexture(CLOUD_RESOLUTIONS.find((r) => r.width === width));
            }
        }
    }

    // The smallest of the widths that is at least the required width, or else the largest,
    // leaving out those the device doesn't get and those that failed to load
    pickTextureWidth(widths, required, failed) {
        const maxWidth = this.getMaxTextureWidth(widths);
        const usable = widths.filter((w) => w <= maxWidth && !failed.has(w));
        return usable.find((w) => w >= required) ?? usable[usable.length - 1] ?? 0;
    }

    // Replace the day and night textures with larger ones (see updateDetail)
    async loadEarthTextures(width) {
        this.earthTextureLoading = width;
        try {
            const [dayUrl, nightUrl] = this.getTextureUrls(width);
            const [day, night] = await Promise.all(
                [dayUrl, nightUrl].map((url) => this.loadTexture(url, {}, 1, 500))
            );
            this.configureEarthTextures(day, night);

            // Upload them a frame apart, so neither upload lands in the same task as the other
            // or as the night glow redraw that follows
            const renderer = this.scene.renderer;
            renderer?.initTexture(day);
            await nextFrame();
            renderer?.initTexture(night);
            await nextFrame();

            const uniforms = this.earthMaterial.uniforms;
            const previousDay = uniforms.dayTexture.value;
            const previousNight = uniforms.nightTexture.value;
            uniforms.dayTexture.value = day;
            uniforms.nightTexture.value = night;
            // the glow is made at up to MAX_NIGHT_GLOW_WIDTH, limited by the night texture's width
            this.nightGlow.needsUpdate = true;
            disposeTexture(previousDay);
            disposeTexture(previousNight);
            this.earthTextureWidth = width;
        } catch (error) {
            // e.g. a size that isn't on the server: keep the current textures, and skip this size
            console.warn(`Failed to load the ${width}-wide Earth textures:`, error);
            this.earthTextureFailed.add(width);
        } finally {
            this.earthTextureLoading = null;
        }
    }

    configureEarthTextures(day, night) {
        const anisotropy = Math.min(8, this.scene.renderer?.capabilities.getMaxAnisotropy() || 8);
        for (const texture of [day, night]) {
            texture.colorSpace = THREE.SRGBColorSpace;
            texture.anisotropy = anisotropy;
        }
        // the night glow blur reads across the antimeridian
        night.wrapS = THREE.RepeatWrapping;
    }


    // Show or hide the clouds (null flips them). This is the viewer's choice, so it also holds
    // for clouds still loading: they appear when they arrive only if clouds are on. Returns
    // whether clouds are on.
    toggleClouds(visible = null) {
        this.cloudsVisible = visible === null ? !this.cloudsVisible : Boolean(visible);
        const uniforms = this.earthMaterial?.uniforms;
        if (uniforms) {
            uniforms.showClouds.value = this.cloudsVisible && uniforms.cloudTexture.value !== null;
        }

        console.log(`Clouds are now ${this.cloudsVisible ? 'visible' : 'hidden'}`);
        return this.cloudsVisible;
    }

    // Show or hide the sea ice (null flips it), the same way as toggleClouds. Returns whether
    // sea ice is on.
    toggleSeaIce(visible = null) {
        this.seaIceVisible = visible === null ? !this.seaIceVisible : Boolean(visible);
        const uniforms = this.earthMaterial?.uniforms;
        if (uniforms) {
            uniforms.showSeaIce.value = this.seaIceVisible && uniforms.seaIceTexture.value !== null;
        }

        console.log(`Sea ice is now ${this.seaIceVisible ? 'visible' : 'hidden'}`);
        return this.seaIceVisible;
    }

    // Main initialization function for the globe
    async initialize(interactiveLayer, useLowRes = false) {
        this.useLowRes = useLowRes;
        // Always start with the smallest textures (preloaded by satellites.html): they show the
        // globe soonest, and at the default view on a standard-DPI screen they already have a
        // texel per pixel. updateDetail() loads larger ones when the screen or the zoom needs them.
        const earthImageUrls = this.getTextureUrls(EARTH_TEXTURE_WIDTHS[0]);

        try {
            // Load all textures
            const textures = await Promise.all(
                earthImageUrls.map(url => this.loadTexture(url, {}, 3, 100))
            );

            const [blueMarble, blackMarble, earthSpec] = textures;
            this.configureEarthTextures(blueMarble, blackMarble);
            this.earthTextureWidth = EARTH_TEXTURE_WIDTHS[0];

            this.atmosphereUniforms = this.createAtmosphereUniforms();
            this.applyAirglow();
            this.updateAirglow(this.initialDate, this.gmst, getSunPointingAngle(this.initialDate));
            await this.createEarth(blueMarble, blackMarble, earthSpec, this.atmosphereUniforms, interactiveLayer);
            await this.createAtmosphere(this.atmosphereUniforms);

            // Compile the globe's shaders before showing it. Where the browser has
            // KHR_parallel_shader_compile (Chrome, Edge, Firefox, Safari) they compile in the
            // background, so the frame that first shows the globe doesn't stall on them.
            // (Capped at a few seconds in case the context is lost while compiling.)
            const renderer = this.scene.renderer;
            if (renderer?.compileAsync && renderer.extensions.has('KHR_parallel_shader_compile')) {
                const camera = new THREE.PerspectiveCamera();
                const compiled = Promise.all([this.earth, this.atmosphere].map(
                    (mesh) => renderer.compileAsync(mesh, camera, this.scene)));
                await Promise.race([compiled, new Promise((resolve) => setTimeout(resolve, 3000))]);
            }
            this.scene.add(this.earth);
            this.scene.add(this.atmosphere);
            this.ready = true;
            this.resolveMaterialReady();

            // Remove temporary earth
            if (this.tempEarth) {
                this.scene.remove(this.tempEarth);
                this.tempEarth = null;
            }

            // Debug plane for checking seasonal variation (if needed)
            if (this.initialDate.getTime() === Date.UTC(2024, 2, 24, 3, 6, 0, 0)) {
                this.initSunPointingHelper();
            }

            return this;
        } catch (error) {
            console.error('Failed to load Earth textures:', error);
            throw error;
        }
    }

    // The uniforms declared in shaders/common/atmosphere.glsl, which both the Earth and the
    // atmosphere shaders include. initialize() makes them once and gives the same objects to
    // both materials, so changing a value (setParameter) changes it for both, and the haze on
    // the disk always matches the glow beyond the limb.
    createAtmosphereUniforms() {
        const p = this.parameters;
        const shape = atmosphereShape(p.radius, p.atmosphereHeightScale);
        const table = createAirColumnTable(p.radius, p.atmosphereHeightScale);
        return {
            sunDirection: new THREE.Uniform(new THREE.Vector3(0, 0, 1)),
            sunColor: new THREE.Uniform(new THREE.Color(p.sunColor)),
            earthRadius: new THREE.Uniform(p.radius),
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
            // set by applyAirglow()
            airglowRadius: new THREE.Uniform(0),
            airglowWidth: new THREE.Uniform(0),
            airglowEmission: new THREE.Uniform(new THREE.Color()),
            airglowSodiumRadius: new THREE.Uniform(0),
            airglowSodiumEmission: new THREE.Uniform(new THREE.Color()),
            airglowRedRadius: new THREE.Uniform(0),
            airglowRedScale: new THREE.Uniform(0),
            airglowRedEmission: new THREE.Uniform(new THREE.Color()),
            airglowFade: new THREE.Uniform(0),
            // set as each frame is drawn (nightView())
            airglowAdaptation: new THREE.Uniform(0),
            airglowNoise: new THREE.Uniform(createAirglowNoise()),
            airglowRedStructure: new THREE.Uniform(p.airglowRedStructure),
            airglowRedArcs: new THREE.Uniform(p.airglowRedArcs),
            // set by updateAirglow()
            airglowMagneticFrame: new THREE.Uniform(new THREE.Matrix3()),
            airglowDusk: new THREE.Uniform(new THREE.Vector3(1, 0, 0)),
            airglowRedTime: new THREE.Uniform(new THREE.Vector2())
        };
    }

    // Set what the red airglow's patches and arcs depend on at a given time: where the Earth's
    // magnetic frame has turned to (sidereal time: the Earth's rotation, as for the globe), which
    // side dusk is on, and how far the patches have changed
    updateAirglow(date, siderealTime, sunDirection) {
        const uniforms = this.atmosphereUniforms;
        const up = new THREE.Vector3(0, 1, 0);

        // The pole fixed to the globe: the mesh has longitude 0 on +x and 90 east on -z
        const latitude = THREE.MathUtils.degToRad(GEOMAGNETIC_POLE.latitude);
        const longitude = THREE.MathUtils.degToRad(GEOMAGNETIC_POLE.longitude);
        const pole = new THREE.Vector3(
            Math.cos(latitude) * Math.cos(longitude),
            Math.sin(latitude),
            -Math.cos(latitude) * Math.sin(longitude)).applyAxisAngle(up, siderealTime);
        // The frame's axes in the scene are the rows of the matrix that turns a scene direction
        // into it; y is the pole, so a direction's y in the frame is the sine of its magnetic latitude
        const x = new THREE.Vector3().crossVectors(up, pole).normalize();
        const z = new THREE.Vector3().crossVectors(x, pole);
        uniforms.airglowMagneticFrame.value.set(
            x.x, x.y, x.z,
            pole.x, pole.y, pole.z,
            z.x, z.y, z.z);

        // The Earth turns toward the east, about +y, so the ground at up x sun is moving
        // straight away from the sun: that is where it is setting
        uniforms.airglowDusk.value.crossVectors(up, sunDirection).normalize();

        // The noise repeats every TANOISE_SIZE units of its time coordinate, so that is where to
        // wrap it (in double precision, here; the shaders' floats could not hold the date). The
        // octaves are half a unit apart, so they are never both at a lattice point in time,
        // where the noise pauses.
        const time = date.getTime() / 60000 / this.parameters.airglowRedChangeTime;
        uniforms.airglowRedTime.value.set(
            time % TANOISE_SIZE,
            (time * AIRGLOW_RED_OCTAVE_RATE + 0.5) % TANOISE_SIZE);
    }

    // The airglow layers in scene units: the radius of each one's peak, the width of the green
    // and sodium layers (one standard deviation) and the red layer's scale height
    airglowShape() {
        const p = this.parameters;
        const { kmToScene } = atmosphereShape(p.radius, p.atmosphereHeightScale);
        return {
            airglowRadius: p.radius + p.airglowHeight * kmToScene,
            airglowSodiumRadius: p.radius + p.airglowSodiumHeight * kmToScene,
            airglowWidth: AIRGLOW_WIDTH_KM * kmToScene,
            airglowRedRadius: p.radius + p.airglowRedHeight * kmToScene,
            airglowRedScale: AIRGLOW_RED_SCALE_HEIGHT_KM * kmToScene
        };
    }

    // Set the airglow's uniforms from the parameters. The shell the limb glow is drawn on has to
    // hold the airglow layers, so this resizes it too.
    applyAirglow() {
        const uniforms = this.atmosphereUniforms;
        const values = { ...this.airglowShape(), ...this.airglowEmissions() };
        for (const [name, value] of Object.entries(values)) {
            uniforms[name].value = value;
        }
        uniforms.airglowFade.value = Math.sin(THREE.MathUtils.degToRad(this.parameters.airglowFadeAngle));
        // (initialize() makes the shell just after the globe; one made later gets the new size)
        if (this.atmosphere) {
            this.atmosphere.geometry.dispose();
            this.atmosphere.geometry = new THREE.SphereGeometry(this.atmosphereShellRadius(), 64, 64);
        }
    }

    // Each airglow layer's light per scene unit of path at its peak, which makes it the
    // brightness its parameter sets where it is brightest, seen edge-on. For the green and
    // sodium layers that is where the line of sight passes 0.76 widths below the peak, and its
    // path through the layer, weighted by the emission, is 2.56 sqrt(2 radius width) (the layer
    // is thin enough next to the radius for the line of sight to count as a parabola in height).
    // For the red layer it is 0.6 scale heights below the peak, and 2.80 sqrt(2 radius scale).
    airglowEmissions() {
        const p = this.parameters;
        const shape = this.airglowShape();
        const emission = (color, brightness, peakFactor, radius, thickness) =>
            new THREE.Color(color).multiplyScalar(brightness / (peakFactor * Math.sqrt(2 * radius * thickness)));
        return {
            airglowEmission: emission(p.airglowColor, p.airglowBrightness, 2.56,
                shape.airglowRadius, shape.airglowWidth),
            airglowSodiumEmission: emission(p.airglowSodiumColor, p.airglowSodiumBrightness, 2.56,
                shape.airglowSodiumRadius, shape.airglowWidth),
            airglowRedEmission: emission(p.airglowRedColor, p.airglowRedBrightness, 2.80,
                shape.airglowRedRadius, shape.airglowRedScale)
        };
    }

    // Radius of the shell the limb glow is drawn on: the top of the atmosphere as the shaders
    // see it, or of the highest airglow layer (as far above its peak as the shaders follow it)
    // if that is higher, with a little margin
    atmosphereShellRadius() {
        const { top } = atmosphereShape(this.parameters.radius, this.parameters.atmosphereHeightScale);
        const shape = this.airglowShape();
        return Math.max(top,
            shape.airglowRadius + 4 * shape.airglowWidth,
            shape.airglowSodiumRadius + 4 * shape.airglowWidth,
            shape.airglowRedRadius + AIRGLOW_RED_ABOVE * shape.airglowRedScale) * 1.005;
    }

    // A new atmosphereHeightScale moves the top of the atmosphere, the air's scale heights and the
    // airglow layer, which the table of air columns and the glow's shell are both made for, so it
    // remakes them (the shell in applyAirglow())
    applyAtmosphereHeightScale() {
        const { radius, atmosphereHeightScale } = this.parameters;
        const uniforms = this.atmosphereUniforms;
        const shape = atmosphereShape(radius, atmosphereHeightScale);
        uniforms.atmosphereTop.value = shape.top;
        uniforms.inverseScaleHeights.value.copy(shape.inverseScaleHeights);
        uniforms.airColumnTable.value.dispose();
        uniforms.airColumnTable.value = createAirColumnTable(radius, atmosphereHeightScale);
        this.applyAirglow();
    }

    // Change a rendering parameter while the scene is running, e.g. from a GUI or the console:
    //   earth.setParameter('mieDepth', 0.2)
    //   earth.setParameter('rayleighDepth', [0.046, 0.108, 0.265])
    //   earth.setParameter('sunColor', '#ffeedd')
    //   earth.setParameter('atmosphereHeightScale', 5)
    // Parameters that shape the globe's geometry or textures (radius, cityLightSpread,
    // seaIceFloeSize) are not applied live.
    setParameter(name, value) {
        if (!(name in this.parameters)) {
            throw new Error(`Unknown parameter ${name}`);
        }
        this.parameters[name] = value;
        const uniforms = this.earthMaterial?.uniforms;
        if (!uniforms) return;
        const setters = {
            sunColor: () => uniforms.sunColor.value.set(value),
            atmosphereHeightScale: () => this.applyAtmosphereHeightScale(),
            rayleighDepth: () => uniforms.rayleighDepth.value.fromArray(value),
            ozoneDepth: () => uniforms.ozoneDepth.value.fromArray(value),
            airglowHeight: () => this.applyAirglow(),
            airglowFadeAngle: () => this.applyAirglow(),
            airglowBrightness: () => this.applyAirglow(),
            airglowColor: () => this.applyAirglow(),
            airglowSodiumHeight: () => this.applyAirglow(),
            airglowSodiumBrightness: () => this.applyAirglow(),
            airglowSodiumColor: () => this.applyAirglow(),
            airglowRedHeight: () => this.applyAirglow(),
            airglowRedBrightness: () => this.applyAirglow(),
            airglowRedColor: () => this.applyAirglow(),
            seaIceColor: () => uniforms.seaIceColor.value.set(value),
            cityLightsOnAngle: () => { uniforms.cityLightsOnMu.value = Math.sin(THREE.MathUtils.degToRad(value)); },
            cloudShadowHeight: () => { uniforms.cloudShadowHeight.value = value * this.parameters.radius / 6371; }
        };
        if (setters[name]) {
            setters[name]();
        } else if (name in uniforms) {
            uniforms[name].value = value;
        }
    }

    async createEarth(blueMarble, blackMarble, earthSpec, atmosphereUniforms, interactiveLayer) {
        const earthGeometry = new THREE.SphereGeometry(this.parameters.radius, 64, 64);

        // Shader material with added cloud and sea ice texture uniforms
        this.earthMaterial = new THREE.ShaderMaterial({
            defines: { ...EARTH_ATMOSPHERE_DEFINES },
            uniforms: {
                ...atmosphereUniforms,
                dayTexture: new THREE.Uniform(blueMarble),
                nightTexture: new THREE.Uniform(blackMarble),
                specularMapTexture: new THREE.Uniform(earthSpec),
                twilightAdaptation: new THREE.Uniform(this.parameters.twilightAdaptation),
                adaptationKnee: new THREE.Uniform(this.parameters.adaptationKnee),
                nightAdaptationLevel: new THREE.Uniform(this.parameters.nightAdaptationLevel),
                nightCloudLight: new THREE.Uniform(this.parameters.nightCloudLight),
                // Clouds: set by loadCloudTexture() once the texture has arrived
                cloudTexture: new THREE.Uniform(null),
                showClouds: new THREE.Uniform(false),
                cloudBrightness: new THREE.Uniform(this.parameters.cloudBrightness),
                cloudShadowHeight: new THREE.Uniform(this.parameters.cloudShadowHeight * this.parameters.radius / 6371),
                cloudRelief: new THREE.Uniform(this.parameters.cloudRelief),
                cloudShadowAmbient: new THREE.Uniform(this.parameters.cloudShadowAmbient),
                // Sea ice: set by loadSeaIceTexture() once the texture has arrived
                seaIceTexture: new THREE.Uniform(null),
                showSeaIce: new THREE.Uniform(false),
                seaIceColor: new THREE.Uniform(new THREE.Color(this.parameters.seaIceColor)),
                seaIceFloeThreshold: new THREE.Uniform(this.parameters.seaIceFloeThreshold),
                // cells per unit of the shader's polar plane, which is 2 Earth radii at the pole
                seaIceFloeScale: new THREE.Uniform(2 * 6371 / this.parameters.seaIceFloeSize),
                windSpeed: new THREE.Uniform(this.parameters.windSpeed),
                glintBrightness: new THREE.Uniform(this.parameters.glintBrightness),
                cityLightsOnMu: new THREE.Uniform(Math.sin(THREE.MathUtils.degToRad(this.parameters.cityLightsOnAngle))),
                cityLightTwinkle: new THREE.Uniform(this.parameters.cityLightTwinkle),
                // set by update()
                cityLightTime: new THREE.Uniform(new THREE.Vector2()),
                earthSunDirection: new THREE.Uniform(new THREE.Vector3(0, 0, 1)),
                // set by loadCityLightBlobs() once the texture has arrived
                cityLightBlobs: new THREE.Uniform(null),
                showCityLightBlobs: new THREE.Uniform(false),
                // set in onBeforeRender below
                retinaStrength: new THREE.Uniform(0.0),
                // made from the night texture the first time the globe is drawn (bakeNightGlow)
                nightGlowTexture: new THREE.Uniform(null)
            },
            vertexShader: earthVertexShader,
            fragmentShader: earthFragmentShader
        });

        this.createNightGlow();

        // added to the scene by initialize(), once its shaders are compiled
        this.earth = new THREE.Mesh(earthGeometry, this.earthMaterial);
        this.earth.name = 'earth';

        // The retina effect and the airglow only depend on the camera and the sun, so work
        // them out once per frame here instead of in every fragment (this was retinaEffect() in
        // the shader)
        this.earth.onBeforeRender = (renderer, scene, camera) => {
            const uniforms = this.earthMaterial.uniforms;
            if (this.nightGlow?.needsUpdate) {
                this.bakeNightGlow(renderer);
            }
            const view = this.nightView(camera);
            uniforms.retinaStrength.value = view.retina;
            uniforms.airglowAdaptation.value = view.airglow;
        };

        // Set initial rotation based on sidereal time
        this.earth.rotation.y = this.gmst;

        // Enable raycaster collisions with this object to prevent selecting satellites on the
        // backside of the earth
        if (interactiveLayer !== undefined) {
            this.earth.layers.enable(interactiveLayer);
        }

        return this.earth;
    }

    // How far the camera is into the night: the strength of the retina effect and of the airglow,
    // both 0 unless the night side is all of the globe the camera can see. That is so when the
    // camera is in the Earth's shadow, i.e. when the line through it along the sun's rays meets
    // the globe. The discriminant of that intersection is 0 at the edge of the shadow, where the
    // terminator is on the limb, and 4 radius^2 (100) on the shadow's axis, with the sun straight
    // behind the Earth; each effect comes in over a range of it. The airglow is in full by 0.63
    // radii from the axis, the retina effect only on it.
    nightView(camera) {
        const { smoothstep } = THREE.MathUtils;
        const cameraPosition = scratchPosition.setFromMatrixPosition(camera.matrixWorld);
        const sunToCamera = scratchDirection.copy(this.atmosphereUniforms.sunDirection.value)
            .multiplyScalar(-1000).add(cameraPosition).normalize();
        const b = 2 * sunToCamera.dot(cameraPosition);
        const c = cameraPosition.lengthSq() - this.parameters.radius * this.parameters.radius;
        // (b is negative on the sunward side, where the line meets the globe too)
        const disc = (b * b - 4 * c) * smoothstep(b, 0, 2);
        return { retina: smoothstep(disc, 10, 100), airglow: smoothstep(disc, 0, 60) };
    }

    // City lights under cloud become soft glows (see nightGlowFragment.glsl). The glow is the
    // night texture's lights blurred by cityLightSpread, which never changes, so it is drawn once,
    // the first time the globe is rendered, and the Earth shader reads one texel of it per pixel
    // under cloud. Set this.nightGlow.needsUpdate = true after changing cityLightSpread to redraw it.
    createNightGlow() {
        const material = new THREE.ShaderMaterial({
            uniforms: {
                source: new THREE.Uniform(null),
                spread: new THREE.Uniform(0),
                eastWest: new THREE.Uniform(true),
                sourceLod: new THREE.Uniform(0),
                targetWidth: new THREE.Uniform(1)
            },
            vertexShader: nightGlowVertexShader,
            fragmentShader: nightGlowFragmentShader,
            depthTest: false,
            depthWrite: false
        });
        this.nightGlow = { quad: new FullScreenQuad(material), target: null, needsUpdate: true };
    }

    // Draws the glow. Called from the globe's onBeforeRender, so it runs inside the frame's render
    // (as three's Reflector does) and needs no renderer of its own.
    bakeNightGlow(renderer) {
        const glow = this.nightGlow;
        const night = this.earthMaterial.uniforms.nightTexture.value;
        const nightWidth = night?.image?.width;
        if (!nightWidth) return;

        // Enough resolution for about 1.25 texels per standard deviation, which bilinear
        // filtering turns into smooth round glows: 4096 x 2048 (45 MB with mipmaps) at the default
        // 12 km, or 2048 x 1024 (11 MB) for spreads of 20 km and up, wherever the night texture
        // itself is 2048 wide, and on mobile devices (MAX_NIGHT_GLOW_WIDTH)
        const spread = this.parameters.cityLightSpread / 6371;
        const ideal = 1.25 * 2 * Math.PI / spread;
        const width = Math.min(Math.max(2 ** Math.round(Math.log2(ideal)), 256), MAX_NIGHT_GLOW_WIDTH, nightWidth);
        const height = width / 2;

        // The glow is stored sRGB-encoded in 8 bits, like the night texture itself, which keeps the
        // dim edges of the glows free of banding. The first pass's output is only needed briefly.
        const options = {
            depthBuffer: false,
            colorSpace: THREE.SRGBColorSpace,
            magFilter: THREE.LinearFilter,
            wrapS: THREE.RepeatWrapping
        };
        const eastWest = new THREE.WebGLRenderTarget(width, height, { ...options, minFilter: THREE.LinearFilter });
        if (!glow.target || glow.target.width !== width) {
            glow.target?.dispose();
            glow.target = new THREE.WebGLRenderTarget(width, height, {
                ...options,
                generateMipmaps: true,
                minFilter: THREE.LinearMipmapLinearFilter
            });
        }

        const uniforms = glow.quad.material.uniforms;
        uniforms.spread.value = spread;
        uniforms.targetWidth.value = width;
        const previousTarget = renderer.getRenderTarget();

        uniforms.source.value = night;
        uniforms.eastWest.value = true;
        uniforms.sourceLod.value = Math.max(Math.log2(nightWidth / width), 0);
        renderer.setRenderTarget(eastWest);
        glow.quad.render(renderer);

        uniforms.source.value = eastWest.texture;
        uniforms.eastWest.value = false;
        uniforms.sourceLod.value = 0;
        renderer.setRenderTarget(glow.target);
        glow.quad.render(renderer); // three makes the mipmaps afterwards

        renderer.setRenderTarget(previousTarget);
        uniforms.source.value = null;
        eastWest.dispose();

        this.earthMaterial.uniforms.nightGlowTexture.value = glow.target.texture;
        glow.needsUpdate = false;
    }

    async createAtmosphere(atmosphereUniforms) {
        // The glow beyond the limb is drawn on the inside of a sphere just outside the top of
        // the atmosphere; the globe itself draws the air in front of the disk
        const atmosphereGeometry = new THREE.SphereGeometry(this.atmosphereShellRadius(), 64, 64);

        this.atmosphereMaterial = new THREE.ShaderMaterial({
            vertexShader: atmosphereVertexShader,
            fragmentShader: atmosphereFragmentShader,
            // the same uniform objects as the Earth material (createAtmosphereUniforms)
            uniforms: atmosphereUniforms,
            side: THREE.BackSide,
            // the glow adds its light to the sky behind it (see atmosphereFragment.glsl)
            blending: THREE.AdditiveBlending,
            transparent: true,
            depthWrite: false
        });

        // added to the scene by initialize(), once its shaders are compiled
        this.atmosphere = new THREE.Mesh(atmosphereGeometry, this.atmosphereMaterial);
        this.atmosphere.name = 'atm';

        // The airglow past the limb shows by the same rule as on the globe, which sets this too;
        // the shell sets it for itself in case the globe is out of the picture
        this.atmosphere.onBeforeRender = (renderer, scene, camera) => {
            atmosphereUniforms.airglowAdaptation.value = this.nightView(camera).airglow;
        };

        // Set initial rotation based on sidereal time
        this.atmosphere.rotation.y = this.gmst;

        return this.atmosphere;
    }

    initSunPointingHelper() {
        // Create the sun pointing helper for debugging
        const length = 7;
        const color = 0x00ffff;
        this.sunHelper = new THREE.ArrowHelper(
            getSunPointingAngle(this.initialDate),
            new THREE.Vector3(0, 0, 0),
            length,
            color
        );
        this.scene.add(this.sunHelper);
    }

    // Update method called during animation
    update(currentDate) {
        if (!this.earth || !this.atmosphere) return;

        // Update rotation based on current time
        const siderealTime = gstime(currentDate);
        this.earth.rotation.y = siderealTime;
        this.atmosphere.rotation.y = siderealTime;

        // Update the sun direction (the uniform is shared by the earth and atmosphere materials)
        const sunDirection = getSunPointingAngle(currentDate);
        this.atmosphereUniforms.sunDirection.value.copy(sunDirection);
        this.updateAirglow(currentDate, siderealTime, sunDirection);
        // The city lights go by the sun over their town's center, which is fixed to the Earth,
        // so they need the sun's direction with the Earth's turn taken out
        this.earthMaterial.uniforms.earthSunDirection.value.copy(sunDirection)
            .applyAxisAngle(EARTH_AXIS, -siderealTime);

        // The city lights twinkle by the wall clock, wrapped and offset as the airglow's noise is
        // (updateAirglow())
        const twinkleTime = performance.now() / 1000 / this.parameters.cityLightTwinkleTime;
        this.earthMaterial.uniforms.cityLightTime.value.set(
            twinkleTime % TANOISE_SIZE,
            (twinkleTime * CITY_LIGHT_OCTAVE_RATE + 0.5) % TANOISE_SIZE);

        // Update sun helper if present
        if (this.sunHelper) {
            this.sunHelper.setDirection(sunDirection);
        }
    }

    // Clean up resources
    dispose() {
        if (this.earth) {
            this.scene.remove(this.earth);
            this.earth.geometry.dispose();
            this.earthMaterial.dispose();
            this.earth = null;
        }

        if (this.atmosphere) {
            this.scene.remove(this.atmosphere);
            this.atmosphere.geometry.dispose();
            this.atmosphereMaterial.dispose();
            this.atmosphere = null;
        }

        if (this.atmosphereUniforms) {
            this.atmosphereUniforms.airColumnTable.value.dispose();
            this.atmosphereUniforms.airglowNoise.value.dispose();
            this.atmosphereUniforms = null;
        }

        if (this.sunHelper) {
            this.scene.remove(this.sunHelper);
            this.sunHelper = null;
        }

        if (this.nightGlow) {
            this.nightGlow.target?.dispose();
            this.nightGlow.quad.material.dispose();
            this.nightGlow.quad.dispose();
            this.nightGlow = null;
        }
    }
}

// The texture tanoise() in common/atmosphere.glsl makes smooth 4D noise from, in one lookup (after
// tanoisegen.c in cnlohr's shadertrixx, https://github.com/cnlohr/shadertrixx). Red is white
// noise, one random byte per texel, wrapping at the edges. Green is the same noise TANOISE_Z
// texels away, blue TANOISE_W away and alpha both: the texel's neighbors along the third and
// fourth dimensions. The bytes are from a 20-bit linear feedback shift register (period
// 1,048,575), as tanoise recommends: a short-period generator leaves patterns in the noise.
function createAirglowNoise() {
    const size = TANOISE_SIZE;
    let register = 1;
    const randomByte = () => {
        let byte = 0;
        for (let bit = 0; bit < 8; bit++) {
            const low = register & 1;
            register >>>= 1;
            if (low) {
                register ^= (1 << 19) | (1 << 16);
            }
            byte = (byte << 1) | low;
        }
        return byte;
    };
    const white = Uint8Array.from({ length: size * size }, randomByte);
    const at = (x, y) => white[(y % size) * size + (x % size)];

    const data = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const texel = (y * size + x) * 4;
            data[texel] = at(x, y);
            data[texel + 1] = at(x + TANOISE_Z[0], y + TANOISE_Z[1]);
            data[texel + 2] = at(x + TANOISE_W[0], y + TANOISE_W[1]);
            data[texel + 3] = at(x + TANOISE_Z[0] + TANOISE_W[0], y + TANOISE_Z[1] + TANOISE_W[1]);
        }
    }
    // (linear values, not sRGB: DataTexture's default)
    const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.magFilter = THREE.LinearFilter;
    texture.minFilter = THREE.LinearFilter;
    texture.needsUpdate = true;
    return texture;
}

// Scratch vectors for nightView(), which runs every frame
const scratchPosition = new THREE.Vector3();
const scratchDirection = new THREE.Vector3();
// The axis the globe turns about (its rotation.y is the sidereal time)
const EARTH_AXIS = new THREE.Vector3(0, 1, 0);

// Free a texture's GPU memory and, for one loaded with ImageBitmapLoader, its decoded image
function disposeTexture(texture) {
    if (!texture) {
        return;
    }
    texture.dispose();
    if (typeof ImageBitmap !== 'undefined' && texture.image instanceof ImageBitmap) {
        texture.image.close();
    }
}

function nextFrame() {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

// Function to create and initialize an Earth instance
export async function initEarth(scene, initialDate, interactiveLayer, useLowRes = false) {
    // Yes, I'm a proud globehead :p
    const globe = new Earth(scene, initialDate);
    await globe.initialize(interactiveLayer, useLowRes);
    return globe;
}
