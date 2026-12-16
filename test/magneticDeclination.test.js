import test from 'node:test';
import assert from 'node:assert/strict';
import { magneticDeclination, decimalYear } from '../src/magneticDeclination.js';

// A date from a decimal year
function dateOf(year) {
    const whole = Math.floor(year);
    const start = Date.UTC(whole, 0, 1);
    return new Date(start + (year - whole) * (Date.UTC(whole + 1, 0, 1) - start));
}

test('the declination is the World Magnetic Model\'s, as in its published test values', () => {
    // from WMM2025_TestValues.txt: decimal year, height (km), latitude, longitude, declination
    const values = [
        [2025.0, 28, 89, -121, -99.77],
        [2025.0, 48, 80, -96, -29.91],
        [2025.0, 54, 82, 87, 54.89],
        [2025.0, 65, 43, 93, 0.50],
        [2025.0, 51, -33, 109, -5.49],
        [2025.0, 3, -50, -103, 27.96],
        [2025.0, 18, 0, 21, 1.29],
        [2025.5, 69, 38, -144, 12.93],
        [2025.5, 44, 33, -118, 11.10],
        [2025.5, 22, -37, 140, 9.28],
        [2026.0, 74, -57, 3, -22.51],
        [2026.0, 46, -24, -122, 14.01]
    ];
    for (const [year, height, latitude, longitude, declination] of values) {
        const d = magneticDeclination(latitude, longitude, dateOf(year), height);
        assert.ok(Math.abs(d - declination) < 0.006, `${latitude}, ${longitude}: ${d} for ${declination}`);
    }
});

test('the decimal year counts the year\'s own length', () => {
    assert.equal(decimalYear(new Date(Date.UTC(2025, 0, 1))), 2025);
    assert.ok(Math.abs(decimalYear(new Date(Date.UTC(2028, 6, 2))) - 2028.5) < 1e-9);
});
