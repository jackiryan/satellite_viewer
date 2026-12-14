import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { Observer } from '../src/observer.js';
import { AZIMUTH_BINS, EYE_HEIGHT } from '../src/terrainHorizon.js';

const DEG = Math.PI / 180;

// A terrain as terrainHorizon() gives it: the skyline at 10 degrees from north-west round to
// north-east, 1 degree below level to the south, and level elsewhere
function terrainAt(latitude, longitude, height = 400) {
    const sines = new Float32Array(AZIMUTH_BINS);
    for (let b = 0; b < AZIMUTH_BINS; b++) {
        const azimuth = b * 360 / AZIMUTH_BINS;
        if (azimuth <= 45 || azimuth >= 315) sines[b] = Math.sin(10 * DEG);
        if (azimuth >= 135 && azimuth <= 225) sines[b] = Math.sin(-1 * DEG);
    }
    return { latitude, longitude, height, eyeHeight: EYE_HEIGHT, sines, distances: new Float32Array(AZIMUTH_BINS) };
}

test('without terrain the horizon is level and the observer is on the ellipsoid', () => {
    const observer = new Observer(34.2, -118.17);
    observer.update(new Date('2026-12-15T04:00:00Z'));
    assert.equal(observer.terrain, null);
    assert.equal(observer.height, 0);
    assert.equal(observer.horizonSine(1, 0), 0);
    assert.equal(observer.horizonAltitude(0), 0);
    assert.ok(observer.isAboveHorizon(observer.directionAt(0, 0.001)));
    assert.ok(!observer.isAboveHorizon(observer.directionAt(0, -0.001)));
    assert.ok(observer.horizonSines.every((sine) => sine === 0));
    assert.equal(observer.horizonTexture.image.data, observer.horizonSines);
    assert.equal(observer.horizonTexture.image.width, AZIMUTH_BINS);
});

test('terrain raises the observer and makes the skyline their horizon', () => {
    const observer = new Observer(34.2, -118.17);
    observer.update(new Date('2026-12-15T04:00:00Z'));
    const sea = observer.position.length();
    const version = observer.horizonTexture.version;
    observer.setTerrain(terrainAt(observer.latitude, observer.longitude));

    assert.ok(Math.abs(observer.height - 0.402) < 1e-12);
    // 402 m further from the Earth's center, in scene units (the Earth's radius is 5)
    assert.ok(Math.abs((observer.position.length() - sea) - 0.402 * 5 / 6371) < 1e-6);
    // the shaders' copy of the horizon is sent again
    assert.ok(observer.horizonTexture.version > version);

    assert.ok(Math.abs(observer.horizonAltitude(0) - 10) < 1e-4);
    assert.ok(Math.abs(observer.horizonAltitude(350) - 10) < 1e-4);
    assert.ok(Math.abs(observer.horizonAltitude(180) + 1) < 1e-4);
    assert.ok(Math.abs(observer.horizonAltitude(90)) < 1e-6);
    // behind the mountains to the north, though above level; any length of vector
    assert.ok(!observer.isAboveHorizon(observer.directionAt(10, 9.9)));
    assert.ok(observer.isAboveHorizon(observer.directionAt(10, 10.1)));
    assert.ok(!observer.isAboveHorizon(observer.directionAt(10, 9.9).multiplyScalar(250)));
    assert.ok(observer.isAboveHorizon(observer.directionAt(10, 10.1).multiplyScalar(0.02)));
    // below level but above the dipped horizon to the south
    assert.ok(observer.isAboveHorizon(observer.directionAt(180, -0.9)));
    assert.ok(!observer.isAboveHorizon(observer.directionAt(180, -1.1)));
    assert.ok(!observer.isAboveHorizon(observer.directionAt(90, -0.1)));
    assert.ok(observer.isAboveHorizon(observer.up));

    // the horizon turns with the Earth along with the observer
    observer.update(new Date('2026-12-15T10:00:00Z'));
    assert.ok(!observer.isAboveHorizon(observer.directionAt(10, 9.9)));
    assert.ok(observer.isAboveHorizon(observer.directionAt(10, 10.1)));
    // and is the same in the Earth-fixed frame, which the pass tracks are worked out in
    const fixed = new THREE.Vector3().copy(observer.fixedNorth).multiplyScalar(Math.cos(9 * DEG))
        .addScaledVector(observer.fixedUp, Math.sin(9 * DEG));
    assert.ok(fixed.dot(observer.fixedUp) < observer.horizonSine(fixed.dot(observer.fixedNorth), fixed.dot(observer.fixedEast)));
});

test('the terrain does not go with the observer to another place', () => {
    const observer = new Observer(34.2, -118.17);
    const terrain = terrainAt(observer.latitude, observer.longitude);
    observer.setTerrain(terrain);
    // the observer keeps its own copy of the horizon
    assert.notEqual(observer.horizonSines, terrain.sines);

    // staying put keeps it
    observer.setLocation(34.2, -118.17);
    assert.equal(observer.terrain, terrain);
    assert.ok(Math.abs(observer.height - 0.402) < 1e-12);

    const version = observer.horizonTexture.version;
    observer.setLocation(45.92, 6.87);
    assert.equal(observer.terrain, null);
    assert.equal(observer.height, 0);
    assert.ok(observer.horizonSines.every((sine) => sine === 0));
    assert.ok(observer.horizonTexture.version > version);
    assert.equal(observer.horizonAltitude(0), 0);
    assert.ok(observer.isAboveHorizon(observer.directionAt(10, 1)));

    // a height given with the move is kept, as before
    observer.setTerrain(terrainAt(observer.latitude, observer.longitude, 1035));
    observer.setLocation(0, -30, 0.01);
    assert.equal(observer.terrain, null);
    assert.equal(observer.height, 0.01);
    // and without terrain, moving keeps the height
    observer.setLocation(1, -30);
    assert.equal(observer.height, 0.01);

    // setTerrain(null) goes back to the ellipsoid
    observer.setTerrain(terrainAt(observer.latitude, observer.longitude));
    observer.setTerrain(null);
    assert.equal(observer.terrain, null);
    assert.equal(observer.height, 0);
    assert.ok(observer.horizonSines.every((sine) => sine === 0));
});
