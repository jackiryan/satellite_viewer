/* skyClouds.js - the clouds of the sky view: what the cloud shader (shaders/skyview/clouds.glsl)
 * is told about them.
 *
 * Three layers, low, middle and high, each described by
 *   base, thickness   km above the ground
 *   coverage          the share of the sky it covers, 0 to 1 (or a map of it round the observer)
 *   opticalDepth      of a cloud's full column at 550 nm (a few for thin altostratus, tens for
 *                     a cumulus or a deep overcast, under 3 for cirrus)
 *   heaped            0 layered (stratus, altostratus), 1 heaped (cumulus, altocumulus)
 *   size              the clouds' size, km
 *   streaks           how far they are drawn out along the wind (1 none; cirrus about 4)
 *   softness          how soft their edges are
 *   ice               1 for ice clouds (cirrus), 0 for water
 *   wind              { from: degrees, speed: m/s }, which way they drift
 * This is the prototype of the live clouds plan (spike 4): the values are set by hand
 * (CLOUD_PRESETS) or from a point forecast such as Open-Meteo's (cloudsFromForecast), not yet
 * from the weather tiles.
 */
import * as THREE from 'three';

export const CLOUD_LAYERS = 3;
// The size of the map of coverage round the observer, and how far it reaches each way (km)
export const CLOUD_MAP_SIZE = 32;

const CLEAR = { base: 1, thickness: 1, coverage: 0, opticalDepth: 0, heaped: 0, size: 2, streaks: 1, softness: 0.2, ice: 0, wind: { from: 270, speed: 8 } };

const layer = (overrides) => ({ ...CLEAR, ...overrides, wind: { ...CLEAR.wind, ...(overrides.wind || {}) } });

// Fair-weather cumulus, altocumulus, stratus and cirrus as they usually are (WMO cloud atlas
// heights for the mid latitudes; optical depths of the clouds themselves, not of the cloudy
// pixels of a satellite's picture, which are mostly far less)
export const CLOUD_TYPES = {
    cumulus: layer({ base: 1.2, thickness: 1.0, coverage: 0.35, opticalDepth: 40, heaped: 1, size: 1.3, softness: 0.12 }),
    stratocumulus: layer({ base: 0.8, thickness: 0.6, coverage: 0.75, opticalDepth: 20, heaped: 1, size: 2.5, softness: 0.25 }),
    stratus: layer({ base: 0.5, thickness: 1.0, coverage: 1, opticalDepth: 40, heaped: 0, size: 6, softness: 0.4 }),
    altocumulus: layer({ base: 3.5, thickness: 0.6, coverage: 0.5, opticalDepth: 10, heaped: 1, size: 0.8, softness: 0.15 }),
    altostratus: layer({ base: 3.5, thickness: 1.5, coverage: 0.9, opticalDepth: 8, heaped: 0, size: 8, softness: 0.5 }),
    cirrus: layer({ base: 8.5, thickness: 1.0, coverage: 0.35, opticalDepth: 0.8, heaped: 0, size: 3, streaks: 4, softness: 0.6, ice: 1, wind: { from: 250, speed: 35 } }),
    cirrostratus: layer({ base: 8.5, thickness: 1.5, coverage: 0.95, opticalDepth: 0.4, heaped: 0, size: 12, streaks: 2, softness: 0.8, ice: 1, wind: { from: 250, speed: 35 } })
};

const NONE = layer({});

// Hand-set skies, low, middle and high, for comparing with photos of the same weather
export const CLOUD_PRESETS = {
    clear: [NONE, NONE, NONE],
    cumulus: [CLOUD_TYPES.cumulus, NONE, NONE],
    overcast: [CLOUD_TYPES.stratus, layer({ ...CLOUD_TYPES.altostratus, coverage: 0.6 }), NONE],
    cirrus: [NONE, NONE, CLOUD_TYPES.cirrus],
    // a sunset sky: broken altocumulus and cirrus, clear toward the setting Sun beyond about
    // 150 km (coverageMap, with the setting Sun's azimuth), so a low Sun gets under them
    sunset: [NONE, layer({ ...CLOUD_TYPES.altocumulus, coverage: 0.55 }), layer({ ...CLOUD_TYPES.cirrus, coverage: 0.4 })],
    stratocumulus: [CLOUD_TYPES.stratocumulus, NONE, NONE],
    mixed: [layer({ ...CLOUD_TYPES.cumulus, coverage: 0.25 }), layer({ ...CLOUD_TYPES.altocumulus, coverage: 0.3 }), layer({ ...CLOUD_TYPES.cirrus, coverage: 0.3 })]
};

// A map of coverage round the observer for these layers: the same everywhere, except that
// toward `clearAzimuth` (degrees from north) beyond `clearFrom` km there is no cloud
export function coverageMap(layers, { clearAzimuth = null, clearFrom = 150, extent = 800 } = {}) {
    const n = CLOUD_MAP_SIZE;
    const data = new Uint8Array(n * n * 4);
    const toward = clearAzimuth === null ? null : [Math.sin(clearAzimuth * Math.PI / 180), Math.cos(clearAzimuth * Math.PI / 180)];
    for (let row = 0; row < n; row++) {
        for (let column = 0; column < n; column++) {
            const east = ((column + 0.5) / n - 0.5) * extent;
            const north = ((row + 0.5) / n - 0.5) * extent;
            let keep = 1;
            if (toward) {
                const along = east * toward[0] + north * toward[1];
                keep = THREE.MathUtils.clamp(1 - (along - clearFrom) / 60, 0, 1);
            }
            for (let i = 0; i < CLOUD_LAYERS; i++) {
                data[(row * n + column) * 4 + i] = Math.round(255 * layers[i].coverage * keep);
            }
            data[(row * n + column) * 4 + 3] = 255;
        }
    }
    return { data, size: n, extent };
}

// One forecast hour from Open-Meteo's forecast API (hourly values: cloud_cover_low, _mid, _high
// in percent; temperature_2m and dew_point_2m in degrees C; cape in J/kg; weather_code (WMO);
// and the wind at 850, 500 and 250 hPa, wind_direction_*hPa and wind_speed_*hPa in km/h), as
// layers. Open-Meteo gives no cloud heights, optical depths or kinds, so those are guessed: the
// low base from the lifting condensation level (125 m per degree of dew point depression),
// heaped low cloud where the air is unstable (CAPE) and it isn't overcast, and the optical
// depths of each kind scaled up where it rains.
export function cloudsFromForecast(hour) {
    const pct = (v) => THREE.MathUtils.clamp((v ?? 0) / 100, 0, 1);
    const low = pct(hour.cloud_cover_low);
    const mid = pct(hour.cloud_cover_mid);
    const high = pct(hour.cloud_cover_high);
    const spread = (hour.temperature_2m ?? 15) - (hour.dew_point_2m ?? 10);
    const lcl = THREE.MathUtils.clamp(0.125 * spread, 0.2, 3);
    const code = hour.weather_code ?? 0;
    const raining = code >= 51 && code <= 99;
    const unstable = (hour.cape ?? 0) > 100 || (code >= 80 && code <= 99);
    const wind = (level, fallback) => ({
        from: hour[`wind_direction_${level}hPa`] ?? fallback.from,
        speed: (hour[`wind_speed_${level}hPa`] ?? fallback.speed * 3.6) / 3.6
    });
    // (cumulus where the air is unstable and it isn't overcast; otherwise stratocumulus, or
    // stratus once the low cloud closes over)
    const kind = unstable && low < 0.85 ? 'cumulus' : low > 0.9 ? 'stratus' : 'stratocumulus';
    const lowLayer = layer({
        ...CLOUD_TYPES[kind],
        base: lcl, coverage: low,
        opticalDepth: CLOUD_TYPES[kind].opticalDepth * (raining ? 2 : 1),
        wind: wind(850, CLEAR.wind)
    });
    const midLayer = layer({
        ...(mid > 0.8 ? CLOUD_TYPES.altostratus : CLOUD_TYPES.altocumulus),
        base: Math.max(3.5, lcl + 1.5), coverage: mid,
        opticalDepth: (mid > 0.8 ? CLOUD_TYPES.altostratus : CLOUD_TYPES.altocumulus).opticalDepth * (raining ? 2 : 1),
        wind: wind(500, CLEAR.wind)
    });
    const highLayer = layer({
        ...(high > 0.85 ? CLOUD_TYPES.cirrostratus : CLOUD_TYPES.cirrus),
        coverage: high,
        wind: wind(250, CLOUD_TYPES.cirrus.wind)
    });
    return [lowLayer, midLayer, highLayer];
}

// The cloud shader's uniforms (clouds.glsl), shared by the sky's and the ground's materials
export class SkyClouds {
    // kmToScene: scene units to the km, as the atmosphere's (atmosphereShape)
    constructor(earthRadius, kmToScene) {
        this.earthRadius = earthRadius;
        this.kmToScene = kmToScene;
        this.layers = CLOUD_PRESETS.clear;
        this.drift = Array.from({ length: CLOUD_LAYERS }, () => new THREE.Vector2());
        const map = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1, THREE.RGBAFormat);
        map.magFilter = map.minFilter = THREE.LinearFilter;
        map.needsUpdate = true;
        this.uniforms = {
            cloudShell: new THREE.Uniform(Array.from({ length: CLOUD_LAYERS }, () => new THREE.Vector4())),
            cloudShape: new THREE.Uniform(Array.from({ length: CLOUD_LAYERS }, () => new THREE.Vector4(1, 1, 0.2, 0))),
            cloudMotion: new THREE.Uniform(Array.from({ length: CLOUD_LAYERS }, () => new THREE.Vector4(1, 0, 0, 0))),
            cloudCover: new THREE.Uniform(new THREE.Vector3()),
            cloudMap: new THREE.Uniform(map),
            cloudMapScale: new THREE.Uniform(0),
            cloudEast: new THREE.Uniform(new THREE.Vector3(1, 0, 0)),
            cloudNorth: new THREE.Uniform(new THREE.Vector3(0, 0, -1)),
            cloudKm: new THREE.Uniform(1 / kmToScene),
            cloudOrigin: new THREE.Uniform(new THREE.Vector3(0, earthRadius, 0))
        };
    }

    // layers: low, middle and high (as above); map: a coverage map (coverageMap), or none for
    // each layer's coverage everywhere
    set(layers, map = null) {
        this.layers = layers;
        const u = this.uniforms;
        layers.forEach((l, i) => {
            u.cloudShell.value[i].set(this.earthRadius + l.base * this.kmToScene, Math.max(l.thickness, 0.05) * this.kmToScene,
                l.opticalDepth, l.heaped);
            u.cloudShape.value[i].set(l.size, l.streaks, l.softness, l.ice);
            // the wind blows from `from`: the clouds go the other way
            const to = (l.wind.from + 180) * Math.PI / 180;
            u.cloudMotion.value[i].x = Math.sin(to);
            u.cloudMotion.value[i].y = Math.cos(to);
        });
        const old = u.cloudMap.value;
        let texture;
        if (map) {
            texture = new THREE.DataTexture(map.data, map.size, map.size, THREE.RGBAFormat);
            u.cloudMapScale.value = 1 / map.extent;
            const most = [0, 0, 0];
            for (let k = 0; k < map.data.length; k += 4) {
                for (let i = 0; i < CLOUD_LAYERS; i++) most[i] = Math.max(most[i], map.data[k + i] / 255);
            }
            u.cloudCover.value.set(...most);
        } else {
            const data = new Uint8Array([...layers.map((l) => Math.round(255 * l.coverage)), 255]);
            texture = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat);
            u.cloudMapScale.value = 0;
            u.cloudCover.value.set(...layers.map((l) => l.coverage));
        }
        texture.magFilter = texture.minFilter = THREE.LinearFilter;
        texture.needsUpdate = true;
        u.cloudMap.value = texture;
        old.dispose();
    }

    // Hides what a material draws behind the clouds, where its shader includes cloudField.glsl
    // under CLOUDS (the planets and the satellites): gives it the clouds' uniforms
    hide(material) {
        Object.assign(material.uniforms, this.uniforms);
        material.defines = { ...(material.defines || {}), CLOUDS: '' };
        material.needsUpdate = true;
    }

    // Hides the Moon (moon.js, whose shaders are the globe's too) behind the clouds: the share
    // of its light that gets through them, worked out at its vertices
    hideMoon(material, cloudField) {
        const uniforms = this.uniforms;
        material.onBeforeCompile = (shader) => {
            Object.assign(shader.uniforms, uniforms);
            shader.vertexShader = `#define CLOUDS\n${cloudField}\nvarying float vCloud;\n` + shader.vertexShader.replace(
                'gl_Position =', 'vCloud = cloudThrough(cloudOrigin, normalize(vPosition - cameraPosition));\n    gl_Position =');
            shader.fragmentShader = 'varying float vCloud;\n' + shader.fragmentShader.replace(
                '* brightness, 1.0);', '* brightness * vCloud, 1.0);');
        };
        material.needsUpdate = true;
    }

    // Call every frame: the observer's frame, and the clouds' drift with the wind `seconds` into
    // any steady count of seconds (kept within a few thousand km, where the noise is precise)
    update(observer, seconds) {
        const u = this.uniforms;
        u.cloudEast.value.copy(observer.east);
        u.cloudNorth.value.copy(observer.north);
        u.cloudOrigin.value.copy(observer.up).multiplyScalar(this.earthRadius);
        this.layers.forEach((l, i) => {
            const km = ((l.wind.speed * seconds / 1000) % 4000 + 4000) % 4000;
            // (the noise is laid out in the wind's frame, so the drift is along its x)
            u.cloudMotion.value[i].z = -km * u.cloudMotion.value[i].x;
            u.cloudMotion.value[i].w = -km * u.cloudMotion.value[i].y;
        });
    }
}

// The clouds a page asks for in its address (?clouds=cumulus), as layers and a map, or null;
// &clear=<degrees> clears the sky that way beyond 150 km (for a sunset under a broken deck)
export function cloudsFromAddress(search) {
    const parameters = new URLSearchParams(search);
    const name = parameters.get('clouds');
    const layers = name && CLOUD_PRESETS[name];
    if (!layers) return null;
    const clear = parseFloat(parameters.get('clear'));
    return { layers, map: Number.isFinite(clear) ? coverageMap(layers, { clearAzimuth: clear }) : null };
}
