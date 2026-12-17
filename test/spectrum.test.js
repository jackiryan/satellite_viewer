import test from 'node:test';
import assert from 'node:assert/strict';
import {
    SPECTRUM_SIZE, WAVELENGTHS, SUNLIGHT_TABLE_SIZE, colorMatch, spectrumToScreen,
    airSpectra, sunlightTable, ozoneAlong
} from '../src/spectrum.js';

// The screen's colors for a spectrum given as a share of the Sun's in each band
const toScreen = (weights, spectrum) => weights.map((color) => color.reduce((sum, w, band) => sum + w * spectrum[band], 0));

test('the bands cover what the eye sees, and the color matching functions peak where they should', () => {
    assert.equal(WAVELENGTHS.length, SPECTRUM_SIZE);
    assert.ok(WAVELENGTHS[0] < 420 && WAVELENGTHS.at(-1) > 670);
    // x at 600 nm (1.06), y at 555 nm (1.0), z at 445 nm (1.78), to within the fit's few percent
    assert.ok(Math.abs(colorMatch(600)[0] - 1.06) < 0.05);
    assert.ok(Math.abs(colorMatch(555)[1] - 1.0) < 0.05);
    assert.ok(Math.abs(colorMatch(445)[2] - 1.78) < 0.1);
});

test('the Sun\'s own light is white, and light with its blue taken out is red', () => {
    const weights = spectrumToScreen();
    const white = toScreen(weights, new Array(SPECTRUM_SIZE).fill(1));
    for (const c of white) assert.ok(Math.abs(c - 1) < 1e-9);
    // Rayleigh scattering's own color (the sky overhead): blue
    const rayleigh = WAVELENGTHS.map((nm) => (550 / nm) ** 4);
    const [r, g, b] = toScreen(weights, rayleigh);
    assert.ok(b > g && g > r, `${r} ${g} ${b}`);
    // and the light through a sunset's air: red, then orange, then little blue
    const { rayleigh: depth } = airSpectra();
    const [sr, sg, sb] = toScreen(weights, depth.map((d) => Math.exp(-11 * d)));
    assert.ok(sr > sg && sg > sb && sb > 0, `${sr} ${sg} ${sb}`);
});

test('the air\'s depths: the molecules\' 0.097 at 550 nm, ozone peaking in the orange, the haze its own', () => {
    const { rayleigh, ozone, mie } = airSpectra({ mieDepth: 0.04, angstrom: 0.6 });
    const at = (nm) => WAVELENGTHS.indexOf(nm);
    const green = rayleigh[at(555)] * (555 / 550) ** 4;
    assert.ok(Math.abs(green - 0.097) < 0.003, `${green}`);
    for (let band = 1; band < SPECTRUM_SIZE; band++) assert.ok(rayleigh[band] < rayleigh[band - 1]);
    assert.equal(ozone.indexOf(Math.max(...ozone)), at(605));
    assert.ok(Math.abs(mie[at(555)] - 0.04 * (555 / 550) ** -0.6) < 1e-12);
});

test('the sunlight table: all of it through no air, less through more, none past the end', () => {
    const size = SUNLIGHT_TABLE_SIZE;
    const data = sunlightTable();
    const texel = (row, column) => Array.from(data.slice((row * size + column) * 4, (row * size + column) * 4 + 3));
    for (const c of texel(0, 0)) assert.ok(Math.abs(c - 1) < 1e-9);
    for (const c of texel(size - 1, size - 1)) assert.equal(c, 0);
    // along the air molecules' columns, each color only falls, and blue fastest
    for (let column = 1; column < size; column++) {
        const [r, g, b] = texel(0, column);
        const [pr, pg, pb] = texel(0, column - 1);
        assert.ok(r <= pr + 1e-12 && g <= pg + 1e-12 && b <= pb + 1e-12);
    }
    const [r, g, b] = texel(0, size / 2);
    assert.ok(b < g && g < r, `${r} ${g} ${b}`);
});

test('the ozone along a ray: as much as the air overhead, about a third of it along the horizon', () => {
    const ozoneFor = ozoneAlong();
    assert.ok(Math.abs(ozoneFor(1) - 1) < 0.01);
    // the air's column along the horizon from the ground is 35.4 (atmosphereTable.js); the layer
    // 15 to 35 km up is crossed far more steeply, about 11.6 of its vertical column
    const horizon = ozoneFor(35.38);
    assert.ok(horizon > 11 && horizon < 12.3, `${horizon}`);
    let last = 0;
    for (let x = 1; x < 80; x += 0.5) {
        const ozone = ozoneFor(x);
        assert.ok(ozone > last && ozone <= x + 0.001, `${x} ${ozone}`);
        last = ozone;
    }
});
