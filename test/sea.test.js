import test from 'node:test';
import assert from 'node:assert/strict';
import {
    SEA, WAVE_LOOP, WAVE_COUNT, WAVE_COUNT_MOBILE, SHAPED_WAVE_COUNT, CRESTED_WAVE_COUNT, CREST_SLOPE, seaWaves, seaTime, moonPhaseLight,
    RIPPLE_OCTAVES, RIPPLE_SLOPE, RIPPLE_CELLS, RIPPLE_PERIOD, RIPPLE_STRETCH, RIPPLE_ROUNDING, waveShare, rippleShare, rippleOctaves, rippleDrift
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

test('the shader takes the mean of a wave off its height, and knows how high and low it goes', () => {
    // CREST_MEAN in shaders/skyview/sea.glsl, and the trough of exp(sin(x) - 1), e^-2, which
    // sets how deep the line of sight is followed down
    const steps = 100000;
    let sum = 0;
    let lowest = Infinity;
    for (let i = 0; i < steps; i++) {
        const value = Math.exp(Math.sin(TWO_PI * (i + 0.5) / steps) - 1);
        sum += value;
        lowest = Math.min(lowest, value);
    }
    assert.ok(Math.abs(sum / steps - 0.46576) < 1e-5);
    assert.ok(Math.abs(lowest - 0.13534) < 1e-5);
});

test('the waves raised into shapes are the tall ones, and fewer than all of them', () => {
    assert.ok(SHAPED_WAVE_COUNT > 0 && SHAPED_WAVE_COUNT < WAVE_COUNT);
    // (the shader follows the narrow crests of the waves it raises)
    assert.ok(SHAPED_WAVE_COUNT <= CRESTED_WAVE_COUNT && CRESTED_WAVE_COUNT < WAVE_COUNT_MOBILE);
    const waves = list(seaWaves(WAVE_COUNT));
    // each of the rest is under 10 cm crest to trough
    waves.slice(SHAPED_WAVE_COUNT).forEach((wave) =>
        assert.ok(wave.height * (1 - Math.exp(-2)) < 0.1, `${wave.height} m`));
    // and the tallest of the shapes is a calm sea's, under a meter crest to trough
    assert.ok(waves[0].height * (1 - Math.exp(-2)) < 1);
});

test('the waves run from the longest to the shortest, all as steep as each other', () => {
    for (const count of [WAVE_COUNT, WAVE_COUNT_MOBILE]) {
        const waves = list(seaWaves(count));
        assert.equal(waves.length, count);
        assert.ok(Math.abs(waves[0].length - SEA.longestWave) < 1e-4);
        assert.ok(Math.abs(waves[count - 1].length - SEA.shortestWave) < 1e-6);
        for (let i = 1; i < count; i++) {
            // each shorter than the last, by an uneven step: a tenth of an octave at the least
            assert.ok(waves[i].length < 0.93 * waves[i - 1].length, `wave ${i}`);
        }
        const steps = waves.slice(1).map((wave, i) => wave.length / waves[i].length);
        assert.ok(Math.max(...steps) - Math.min(...steps) > 0.1, 'the steps are uneven');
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
        for (const [i, wave] of waves.entries()) {
            // (as sea.glsl draws them: the short ones sines as steep, sqrt(2 CREST_SLOPE))
            const phase = wave.east * x + wave.north * y - wave.frequency * t;
            const shape = i < CRESTED_WAVE_COUNT ? Math.exp(Math.sin(phase) - 1) : Math.sqrt(2 * CREST_SLOPE);
            const steep = wave.height * shape * Math.cos(phase);
            east += wave.east * steep;
            north += wave.north * steep;
        }
        sum += east * east + north * north;
        samples++;
    }
    assert.ok(Math.abs(sum / samples - SEA.roughness) < 0.05 * SEA.roughness, `measured ${sum / samples}`);
});

test('the waves travel about the heading, the short ones further from it, and no two alike', () => {
    const waves = list(seaWaves(WAVE_COUNT, { heading: 250, spread: 110 }));
    const bearing = (wave) => Math.atan2(wave.east, wave.north) * 180 / Math.PI;
    const off = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
    waves.forEach((wave, i) => {
        const along = i / (waves.length - 1);
        assert.ok(off(bearing(wave), 250) <= 110 * (0.2 + 0.8 * along) + 10, `wave ${i} heads ${bearing(wave)}`);
    });
    // the longest close to the heading, and the short ones both sides of it, well spread
    assert.ok(off(bearing(waves[0]), 250) <= 22);
    const short = waves.slice(WAVE_COUNT / 2).map((wave) => ((bearing(wave) - 250 + 540) % 360) - 180);
    assert.ok(Math.min(...short) < -50 && Math.max(...short) > 50, `${short}`);
    // no two of much the same length heading much the same way
    for (let i = 0; i < waves.length; i++) {
        for (let j = i + 1; j < waves.length; j++) {
            const ratio = waves[j].length / waves[i].length;
            if (ratio < 0.8) continue;
            assert.ok(off(bearing(waves[i]), bearing(waves[j])) > 5, `waves ${i} and ${j}`);
        }
    }
    // a different heading turns them all
    const turned = list(seaWaves(WAVE_COUNT, { heading: 340, spread: 110 }));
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

// The ripples' pattern as sea.glsl draws it (rippleHash and rippleNoise): [value, d/dx, d/dy]
const fract = (x) => x - Math.floor(x);
function rippleHash(x, y) {
    x = x - Math.floor(x / RIPPLE_PERIOD) * RIPPLE_PERIOD;
    y = y - Math.floor(y / RIPPLE_PERIOD) * RIPPLE_PERIOD;
    let p = [fract(x * 0.1031), fract(y * 0.1030), fract(x * 0.0973)];
    const d = p[0] * (p[1] + 33.33) + p[1] * (p[2] + 33.33) + p[2] * (p[0] + 33.33);
    p = p.map((v) => v + d);
    return [fract((p[0] + p[1]) * p[2]) * 2 - 1, fract((p[0] + p[2]) * p[1]) * 2 - 1];
}
function rippleNoise(px, py) {
    const ix = Math.floor(px), iy = Math.floor(py);
    const fx = px - ix, fy = py - iy;
    const fade = (f) => f * f * f * (f * (f * 6 - 15) + 10);
    const dfade = (f) => 30 * f * f * (f * (f - 2) + 1);
    const ux = fade(fx), uy = fade(fy), dux = dfade(fx), duy = dfade(fy);
    const ga = rippleHash(ix, iy), gb = rippleHash(ix + 1, iy), gc = rippleHash(ix, iy + 1), gd = rippleHash(ix + 1, iy + 1);
    const va = ga[0] * fx + ga[1] * fy;
    const vb = gb[0] * (fx - 1) + gb[1] * fy;
    const vc = gc[0] * fx + gc[1] * (fy - 1);
    const vd = gd[0] * (fx - 1) + gd[1] * (fy - 1);
    const k = va - vb - vc + vd;
    const slope = [0, 1].map((j) => ga[j] + ux * (gb[j] - ga[j]) + uy * (gc[j] - ga[j]) + ux * uy * (ga[j] - gb[j] - gc[j] + gd[j]));
    slope[0] += dux * (uy * k + vb - va);
    slope[1] += duy * (ux * k + vc - va);
    return [va + ux * (vb - va) + uy * (vc - va) + ux * uy * k, slope[0], slope[1]];
}

// and folded into sharp crests, stretched across the wind (rippleSlope): its slope
function rippleSlope(px, py, rounding) {
    const [v, dx, dy] = rippleNoise(0.5 * px, 0.5 * py / RIPPLE_STRETCH);
    const fold = -v / Math.sqrt(v * v + rounding * rounding);
    return [fold * 0.5 * dx, fold * 0.5 * dy / RIPPLE_STRETCH];
}

test('the ripples\' pattern has the slope the shader takes it to have, and repeats where it says', () => {
    let squares = 0;
    let worst = 0;
    const n = 40000;
    for (let i = 0; i < n; i++) {
        // a spread of places that look random, with no pattern of their own to line up with it
        const x = fract(i * 0.7548776662) * 300 + 0.5, y = fract(i * 0.5698402910) * 300 + 0.5;
        const [v, dx, dy] = rippleNoise(x, y);
        const [sx, sy] = rippleSlope(x, y, RIPPLE_ROUNDING);
        squares += sx * sx + sy * sy;
        const h = 1e-4;
        worst = Math.max(worst, Math.abs((rippleNoise(x + h, y)[0] - rippleNoise(x - h, y)[0]) / (2 * h) - dx),
            Math.abs((rippleNoise(x, y + h)[0] - rippleNoise(x, y - h)[0]) / (2 * h) - dy));
        if (i < 200) {
            const [w] = rippleNoise(x + RIPPLE_PERIOD, y - RIPPLE_PERIOD);
            assert.ok(Math.abs(w - v) < 1e-9);
        }
    }
    assert.ok(Math.abs(squares / n / RIPPLE_SLOPE - 1) < 0.04, `mean square slope ${squares / n}`);
    assert.ok(worst < 1e-5, `slope off by ${worst}`);
});

test('the waves and the ripples share the roughness by their lengths', () => {
    const share = waveShare();
    assert.ok(share > 0 && share < 1);
    assert.equal(waveShare({ longestRipple: SEA.shortestWave }), 1);
    const waves = list(seaWaves(WAVE_COUNT, { shortestWave: SEA.longestRipple, roughness: SEA.roughness * share }));
    assert.ok(Math.abs(waves.at(-1).length - SEA.longestRipple) < 1e-6);
    const octaves = rippleOctaves(RIPPLE_OCTAVES);
    let ripples = 0;
    for (let i = 0; i < octaves.length; i += 4) {
        const cells = Math.hypot(octaves[i], octaves[i + 1]);
        ripples += RIPPLE_SLOPE * (octaves[i + 3] * cells) ** 2;
    }
    // (and the pattern's octaves shorter than the shortest wave, their part of the ripples')
    assert.ok(rippleShare() > 0 && rippleShare() < 1);
    assert.equal(rippleShare({ shortestRipple: SEA.shortestWave }), 0);
    assert.ok(Math.abs(ripples - SEA.roughness * (1 - share) - SEA.ripples * rippleShare()) < 1e-6);
});

test('the ripples run from the longest ripple to the shortest, downwind, their grids turned apart', () => {
    const octaves = rippleOctaves(RIPPLE_OCTAVES);
    const lengths = [];
    const grids = [];
    for (let i = 0; i < octaves.length; i += 4) {
        const cells = Math.hypot(octaves[i], octaves[i + 1]);
        lengths.push(RIPPLE_CELLS / cells);
        const direction = Math.atan2(octaves[i], octaves[i + 1]) * 180 / Math.PI;
        const off = ((direction - SEA.heading) % 360 + 540) % 360 - 180;
        assert.ok(Math.abs(off) <= 45 + 1e-9, `octave ${i / 4} drifts ${off}° off the heading`);
        assert.ok(octaves[i + 2] > 0);
        grids.push(((direction % 90) + 90) % 90);
    }
    assert.ok(Math.abs(lengths[0] - SEA.longestRipple) < 1e-6);
    assert.ok(Math.abs(lengths.at(-1) - SEA.shortestRipple) < 1e-6);
    for (let i = 1; i < lengths.length; i++) assert.ok(lengths[i] < lengths[i - 1]);
    grids.sort((a, b) => a - b);
    for (let i = 0; i < grids.length; i++) {
        const gap = ((grids[(i + 1) % grids.length] - grids[i]) % 90 + 90) % 90;
        assert.ok(gap > 45 / grids.length, `two octaves' grids only ${gap}° apart`);
    }
});

test('the ripples drift steadily, kept within the period of their pattern', () => {
    const octaves = rippleOctaves(RIPPLE_OCTAVES);
    const a = rippleDrift(octaves, 10, octaves.slice());
    const b = rippleDrift(octaves, 1e6, octaves.slice());
    for (let i = 2; i < octaves.length; i += 4) {
        assert.ok(Math.abs(a[i] - octaves[i] * 10) < 1e-3);
        assert.ok(b[i] >= 0 && b[i] < RIPPLE_PERIOD);
        assert.equal(a[i - 2], octaves[i - 2]);
        assert.equal(a[i + 1], octaves[i + 1]);
    }
});
