import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
    CLOUD_LAYERS, CLOUD_MAP_SIZE, CLOUD_TYPES, CLOUD_PRESETS, coverageMap, cloudsFromForecast, SkyClouds, cloudsFromAddress
} from '../src/skyClouds.js';

test('every preset has a low, a middle and a high layer, each a whole layer', () => {
    for (const [name, layers] of Object.entries(CLOUD_PRESETS)) {
        assert.equal(layers.length, CLOUD_LAYERS, name);
        for (const l of layers) {
            for (const key of ['base', 'thickness', 'coverage', 'opticalDepth', 'heaped', 'size', 'streaks', 'softness', 'ice']) {
                assert.equal(typeof l[key], 'number', `${name}.${key}`);
            }
            assert.ok(l.coverage >= 0 && l.coverage <= 1, name);
            assert.equal(typeof l.wind.from, 'number');
        }
    }
});

test('the layers are at their heights: low under middle under high', () => {
    for (const layers of [CLOUD_PRESETS.mixed, cloudsFromForecast({ cloud_cover_low: 40, cloud_cover_mid: 40, cloud_cover_high: 40 })]) {
        assert.ok(layers[0].base + layers[0].thickness <= layers[1].base);
        assert.ok(layers[1].base + layers[1].thickness <= layers[2].base);
    }
});

test('a forecast hour becomes layers with its coverage, and its winds', () => {
    const [low, mid, high] = cloudsFromForecast({
        cloud_cover_low: 30, cloud_cover_mid: 0, cloud_cover_high: 15,
        temperature_2m: 24, dew_point_2m: 13, cape: 450, weather_code: 2,
        wind_speed_850hPa: 36, wind_direction_850hPa: 290, wind_speed_250hPa: 108, wind_direction_250hPa: 260
    });
    assert.equal(low.coverage, 0.3);
    assert.equal(mid.coverage, 0);
    assert.equal(high.coverage, 0.15);
    // unstable and broken: cumulus, its base at the condensation level (11 degrees of spread)
    assert.equal(low.heaped, CLOUD_TYPES.cumulus.heaped);
    assert.ok(Math.abs(low.base - 1.375) < 1e-9);
    assert.equal(low.wind.from, 290);
    assert.ok(Math.abs(low.wind.speed - 10) < 1e-9);
    assert.ok(Math.abs(high.wind.speed - 30) < 1e-9);
    assert.equal(high.ice, 1);
});

test('a closed, raining low deck is stratus, twice as thick to the light', () => {
    const [low] = cloudsFromForecast({ cloud_cover_low: 100, temperature_2m: 11, dew_point_2m: 10, weather_code: 53 });
    assert.equal(low.heaped, 0);
    assert.equal(low.opticalDepth, 2 * CLOUD_TYPES.stratus.opticalDepth);
    assert.ok(low.base >= 0.2);
});

test('the coverage map clears the sky toward the given azimuth, far off, and only there', () => {
    const layers = CLOUD_PRESETS.sunset;
    const map = coverageMap(layers, { clearAzimuth: 90, clearFrom: 150, extent: 800 });
    assert.equal(map.size, CLOUD_MAP_SIZE);
    const at = (east, north) => {
        const column = Math.floor((east / map.extent + 0.5) * map.size);
        const row = Math.floor((north / map.extent + 0.5) * map.size);
        return map.data[(row * map.size + column) * 4 + 1] / 255;
    };
    assert.ok(Math.abs(at(0, 0) - layers[1].coverage) < 0.01);
    assert.ok(Math.abs(at(-350, 0) - layers[1].coverage) < 0.01);
    assert.ok(Math.abs(at(0, 350) - layers[1].coverage) < 0.01);
    assert.equal(at(350, 0), 0);
});

test('the shader is told each layer\'s shell, and the clouds drift with the wind', () => {
    const clouds = new SkyClouds(6371, 1);
    clouds.set(CLOUD_PRESETS.cumulus);
    const u = clouds.uniforms;
    assert.equal(u.cloudShell.value[0].x, 6371 + CLOUD_TYPES.cumulus.base);
    assert.equal(u.cloudCover.value.x, CLOUD_TYPES.cumulus.coverage);
    assert.equal(u.cloudCover.value.y, 0);
    const observer = { up: new THREE.Vector3(0, 1, 0), north: new THREE.Vector3(0, 0, -1), east: new THREE.Vector3(1, 0, 0) };
    clouds.update(observer, 0);
    const before = u.cloudMotion.value[0].clone();
    clouds.update(observer, 1000);
    const drift = Math.hypot(u.cloudMotion.value[0].z - before.z, u.cloudMotion.value[0].w - before.w);
    assert.ok(Math.abs(drift - CLOUD_TYPES.cumulus.wind.speed) < 1e-6);
});

test('an address asks for a preset by name, and nothing else', () => {
    assert.equal(cloudsFromAddress('?clouds=cumulus').layers, CLOUD_PRESETS.cumulus);
    assert.equal(cloudsFromAddress('?clouds=cumulus').map, null);
    assert.equal(cloudsFromAddress('?clouds=sunset&clear=250').map.size, CLOUD_MAP_SIZE);
    assert.equal(cloudsFromAddress('?clouds=nonsense'), null);
    assert.equal(cloudsFromAddress(''), null);
});
