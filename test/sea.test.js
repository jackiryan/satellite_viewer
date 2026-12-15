import test from 'node:test';
import assert from 'node:assert/strict';
import {
    SEA, WAVE_LOOP, WAVE_COUNT, WAVE_COUNT_MOBILE, CREST_SLOPE, seaWaves, seaTime, moonPhaseLight
} from '../src/sea.js';

const TWO_PI = 2 * Math.PI;

// The waves as objects: { east, north, frequency, height, number, length }
function list(waves) {
    const out = [];
    for (let i = 0; i < waves.length; i += 4) {
        const [east, north, frequency, height] = waves.subarray(i, i + 4);
        const number = Math.hypot(east, north);
        out.push({ east, north, frequency, height, number, length: TWO_PI / number });
    }
    return out;
}

test('the shape of a wave has the mean square slope the shader takes it to have', () => {
    // height exp(sin(x) - 1): the mean of its slope squared over a wave
    const steps = 100000;
    let sum = 0;
    for (let i = 0; i < steps; i++) {
        const x = TWO_PI * (i + 0.5) / steps;
        sum += (Math.exp(Math.sin(x) - 1) * Math.cos(x)) ** 2;
    }
    assert.ok(Math.abs(sum / steps - CREST_SLOPE) < 1e-5);
});

test('the waves run from the longest to the shortest, all as steep as each other', () => {
    for (const count of [WAVE_COUNT, WAVE_COUNT_MOBILE]) {
        const waves = list(seaWaves(count));
        assert.equal(waves.length, count);
        assert.ok(Math.abs(waves[0].length - SEA.longestWave) < 1e-4);
        assert.ok(Math.abs(waves[count - 2].length - SEA.shortestWave) < 1e-6);
        for (let i = 2; i < count; i++) {
            // (the two of a pair are nearly one length; each pair is shorter than the last)
            assert.ok(waves[i].length < waves[i - 2].length);
        }
        const steepness = waves.map((wave) => wave.height * wave.number);
        for (const steep of steepness) {
            assert.ok(Math.abs(steep - steepness[0]) < 1e-6 * steepness[0]);
        }
    }
});

test('together the waves are as rough as asked, however many there are', () => {
    for (const [count, roughness] of [[WAVE_COUNT, SEA.roughness], [WAVE_COUNT_MOBILE, SEA.roughness], [5, 0.05]]) {
        const waves = list(seaWaves(count, { roughness }));
        // waves of different lengths and directions add their mean square slopes
        const total = waves.reduce((sum, wave) => sum + CREST_SLOPE * (wave.height * wave.number) ** 2, 0);
        assert.ok(Math.abs(total - roughness) < 1e-6 * roughness);
    }

    // and measured: the slope of the summed surface over a stretch of sea and a while
    const waves = list(seaWaves(WAVE_COUNT));
    let sum = 0;
    let samples = 0;
    for (let n = 0; n < 40000; n++) {
        // (scattered, not on a grid, which the waves could line up with)
        const x = 977 * ((n * 0.754877666) % 1);
        const y = 977 * ((n * 0.569840291) % 1);
        const t = WAVE_LOOP * ((n * 0.362891) % 1);
        let east = 0;
        let north = 0;
        for (const wave of waves) {
            const phase = wave.east * x + wave.north * y - wave.frequency * t;
            const steep = wave.height * Math.exp(Math.sin(phase) - 1) * Math.cos(phase);
            east += wave.east * steep;
            north += wave.north * steep;
        }
        sum += east * east + north * north;
        samples++;
    }
    assert.ok(Math.abs(sum / samples - SEA.roughness) < 0.05 * SEA.roughness, `measured ${sum / samples}`);
});

test('the waves travel about the heading, the two of a pair crossing at a shallow angle', () => {
    const waves = list(seaWaves(WAVE_COUNT, { heading: 250, spread: 70 }));
    const bearing = (wave) => Math.atan2(wave.east, wave.north) * 180 / Math.PI;
    const off = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
    for (let i = 0; i < waves.length; i++) {
        assert.ok(off(bearing(waves[i]), 250) <= 70 + 20, `wave ${i} heads ${bearing(waves[i])}`);
    }
    for (let i = 0; i < waves.length; i += 2) {
        const crossing = off(bearing(waves[i]), bearing(waves[i + 1]));
        assert.ok(crossing >= 20 && crossing <= 40, `pair ${i / 2} crosses at ${crossing}`);
        assert.ok(Math.abs(waves[i + 1].length / waves[i].length - 0.93) < 1e-6);
    }
    // a different heading turns them all
    const turned = list(seaWaves(WAVE_COUNT, { heading: 340, spread: 70 }));
    turned.forEach((wave, i) => assert.ok(Math.abs(off(bearing(wave), bearing(waves[i])) - 90) < 1e-3));
});

test('the waves run at the speed of deep water, and all come round again together', () => {
    const waves = list(seaWaves(WAVE_COUNT));
    for (const wave of waves) {
        // frequency^2 = g * wave number, to within the rounding to a whole number of turns
        const deep = Math.sqrt(9.81 * wave.number);
        assert.ok(Math.abs(wave.frequency - deep) <= Math.PI / WAVE_LOOP + 1e-6);
        const turns = wave.frequency * WAVE_LOOP / TWO_PI;
        assert.ok(Math.abs(turns - Math.round(turns)) < 1e-3, `${turns} turns in the loop`);
        assert.ok(turns >= 1);
    }
    // a long wave runs faster than a short one
    const speed = (wave) => wave.frequency / wave.number;
    assert.ok(speed(waves[0]) > 5 * speed(waves[waves.length - 1]));

    // half speed, and none
    const slow = list(seaWaves(WAVE_COUNT, { speed: 0.5 }));
    slow.forEach((wave, i) => assert.ok(Math.abs(wave.frequency - 0.5 * waves[i].frequency) <= Math.PI / WAVE_LOOP + 1e-6));
    assert.ok(list(seaWaves(WAVE_COUNT, { speed: 0 })).every((wave) => wave.frequency === 0));
});

test('the time handed to the shader stays small and comes round with the waves', () => {
    assert.equal(seaTime(0), 0);
    assert.equal(seaTime(12.5), 12.5);
    assert.ok(Math.abs(seaTime(WAVE_LOOP + 12.5) - 12.5) < 1e-9);
    // a page left open for a month
    const month = 30 * 86400 + 0.25;
    assert.ok(seaTime(month) >= 0 && seaTime(month) < WAVE_LOOP);
    assert.ok(Math.abs(seaTime(month) - (month % WAVE_LOOP)) < 1e-6);

    // the same sea a loop later: every wave's phase is a whole number of turns on
    for (const wave of list(seaWaves(WAVE_COUNT))) {
        const turns = wave.frequency * WAVE_LOOP / TWO_PI;
        assert.ok(Math.abs(Math.sin(TWO_PI * turns)) < 1e-2);
    }
});

test('the Moon lights the sea by its phase', () => {
    assert.equal(moonPhaseLight(-1), 1, 'full, opposite the Sun');
    assert.equal(moonPhaseLight(1), 0, 'new, beside it');
    // a half Moon gives about a tenth of the full Moon's light
    assert.ok(Math.abs(moonPhaseLight(0) - 0.1) < 0.01);
    assert.ok(moonPhaseLight(-0.5) > moonPhaseLight(0) && moonPhaseLight(0) > moonPhaseLight(0.5));
    // rounding that takes the cosine a hair past 1 either way does no harm
    assert.equal(moonPhaseLight(-1.0000001), 1);
    assert.equal(moonPhaseLight(1.0000001), 0);
});
