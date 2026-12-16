// Tests for the strips a texture's pixels are sent to the GPU in (src/textureStrips.js)
import test from 'node:test';
import assert from 'node:assert/strict';
import { stripLayout } from '../src/textureStrips.js';

const MB = 1024 * 1024;

// Every row of the image is in some strip, and no strip reaches outside the image
function assertCovers(height, { rows, starts }) {
    const covered = new Array(height).fill(false);
    for (const start of starts) {
        assert.ok(start >= 0 && start + rows <= height, `strip at ${start} is inside the image`);
        covered.fill(true, start, start + rows);
    }
    assert.ok(covered.every(Boolean), 'every row is covered');
}

test('an 8192 x 4096 color texture goes in 16 strips of 8 MB', () => {
    const layout = stripLayout(8192, 4096, 4, 8 * MB);
    assert.equal(layout.rows, 256);
    assert.equal(layout.starts.length, 16);
    assert.deepEqual(layout.starts.slice(0, 3), [0, 256, 512]);
    assertCovers(4096, layout);
});

test('a single-channel texture has four times the rows per strip', () => {
    const layout = stripLayout(8192, 4096, 1, 8 * MB);
    assert.equal(layout.rows, 1024);
    assert.deepEqual(layout.starts, [0, 1024, 2048, 3072]);
});

test('an image smaller than a strip is one strip', () => {
    assert.deepEqual(stripLayout(2048, 1024, 1, 8 * MB), { rows: 1024, starts: [0] });
    assert.deepEqual(stripLayout(2048, 1024, 4, 8 * MB), { rows: 1024, starts: [0] });
});

test('the last strip of an image that is not a whole number of strips overlaps the one before', () => {
    const layout = stripLayout(1000, 1000, 4, 1200000);
    assert.equal(layout.rows, 300);
    assert.deepEqual(layout.starts, [0, 300, 600, 700]);
    assertCovers(1000, layout);
});

test('a row wider than a strip still goes, a row at a time', () => {
    const layout = stripLayout(4096, 3, 4, 1000);
    assert.equal(layout.rows, 1);
    assert.deepEqual(layout.starts, [0, 1, 2]);
});
