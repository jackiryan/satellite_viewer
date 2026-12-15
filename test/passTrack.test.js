import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { twoline2satrec, propagate } from 'satellite.js';
import gstime from '../src/gstime.js';
import { Observer } from '../src/observer.js';
import { KM_TO_SCENE } from '../src/frames.js';
import { AZIMUTH_BINS, EYE_HEIGHT } from '../src/terrainHorizon.js';
import { PassTrackWindow, passTrack, TRACK_BEFORE, TRACK_AFTER, TRACK_STEP, TRACK_MAX_PIECES } from '../src/passTrack.js';

const DEG = Math.PI / 180;
const Y_AXIS = new THREE.Vector3(0, 1, 0);

// The ISS, a Starlink satellite and a GPS satellite, as they were on 14 Dec 2026: a low orbit
// that crosses the sky in minutes, and a high one that stays up for hours
const ISS = twoline2satrec(
    '1 25544U 98067A   26348.20833333  .00010000  00000-0  18000-3 0  9991',
    '2 25544  51.6400 120.0000 0005000  60.0000 300.0000 15.50000000    09');
const STARLINK = twoline2satrec(
    '1 44714U 19074B   26348.20833333  .00002000  00000-0  15000-3 0  9990',
    '2 44714  53.0500 200.0000 0001500  90.0000 270.0000 15.06400000    03');
const GPS = twoline2satrec(
    '1 32711U 08012A   26348.20833333  .00000010  00000-0  00000-0 0  9994',
    '2 32711  55.5000  80.0000 0100000 230.0000 130.0000  2.00560000    02');

const START = Date.parse('2026-12-14T22:12:00Z');
const STEP_MS = TRACK_STEP * 1000;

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

function observerAt(latitude, longitude, withTerrain) {
    const observer = new Observer(latitude, longitude);
    if (withTerrain) observer.setTerrain(terrainAt(observer.latitude, observer.longitude));
    return observer;
}

/* The pass track as it was worked out before the samples were kept: every sample propagated
 * afresh, at date and every TRACK_STEP seconds either side of it, and the track cut where it
 * crosses the horizon. With date on the grid of sample times, these are the same samples as
 * PassTrackWindow's, and the two must agree. */
function referenceTrack(satrec, date, observer) {
    const turn = gstime(date);
    const look = (fixed) => {
        const d = fixed.clone().sub(observer.fixedPosition);
        const up = d.dot(observer.fixedUp);
        return { up, clearance: up / d.length() - observer.horizonSine(d.dot(observer.fixedNorth), d.dot(observer.fixedEast)) };
    };
    const samples = [];
    for (let k = -TRACK_BEFORE / TRACK_STEP; k <= TRACK_AFTER / TRACK_STEP; k++) {
        const time = date.getTime() + k * STEP_MS;
        const at = new Date(time);
        const p = propagate(satrec, at).position;
        if (!p) {
            samples.push({ time, position: null });
            continue;
        }
        const g = gstime(at);
        const fixed = new THREE.Vector3(Math.cos(g) * p.x + Math.sin(g) * p.y, p.z, Math.sin(g) * p.x - Math.cos(g) * p.y)
            .multiplyScalar(KM_TO_SCENE);
        samples.push({ time, fixed, position: fixed.clone().applyAxisAngle(Y_AXIS, turn), ...look(fixed) });
    }
    const crossing = (a, b) => {
        let f;
        if (observer.terrain === null) {
            f = a.up / (a.up - b.up);
        } else {
            let from = 0;
            let to = 1;
            for (let i = 0; i < 16; i++) {
                const middle = (from + to) / 2;
                const above = look(new THREE.Vector3().lerpVectors(a.fixed, b.fixed, middle)).clearance >= 0;
                if (above === (a.clearance >= 0)) from = middle; else to = middle;
            }
            f = (from + to) / 2;
        }
        return { time: a.time + f * (b.time - a.time), position: new THREE.Vector3().lerpVectors(a.position, b.position, f) };
    };

    const segments = [];
    let current = null;
    let previous = null;
    const close = () => {
        if (current !== null && current.points.length >= 2) segments.push(current);
        current = null;
    };
    for (const sample of samples) {
        if (sample.position === null) {
            close();
            previous = null;
            continue;
        }
        const above = sample.clearance >= 0;
        if (previous === null) {
            if (above) current = { points: [sample] };
        } else if (previous.clearance >= 0) {
            if (above) {
                current.points.push(sample);
            } else {
                current.points.push(crossing(previous, sample));
                close();
            }
        } else if (above) {
            current = { points: [crossing(previous, sample), sample] };
        }
        previous = sample;
    }
    close();
    return segments;
}

// The pieces of a window after trace(), copied out: eight numbers each
function piecesOf(track) {
    const pieces = [];
    const piece = new Float64Array(8);
    for (let i = 0; i < track.pieceCount; i++) {
        if (track.piece(i, piece)) pieces.push(...piece);
    }
    return pieces;
}

// The largest distances (scene units) from the points of one track to the other track's line:
// { inside, ends }, for the points along its stretches, and for those within a step of where
// a stretch starts or ends
function distanceBetween(segmentsA, segmentsB) {
    const pieces = segmentsB.flatMap((s) => s.points.slice(1).map((p, i) => [s.points[i].position, p.position]));
    const line = new THREE.Line3();
    const nearest = new THREE.Vector3();
    const worst = { inside: 0, ends: 0 };
    for (const { points } of segmentsA) {
        for (const { position, time } of points) {
            let best = Infinity;
            for (const [a, b] of pieces) {
                line.set(a, b).closestPointToPoint(position, true, nearest);
                best = Math.min(best, nearest.distanceTo(position));
            }
            const atEnd = time - points[0].time < STEP_MS || points.at(-1).time - time < STEP_MS;
            const where = atEnd ? 'ends' : 'inside';
            worst[where] = Math.max(worst[where], best);
        }
    }
    return worst;
}

test('with the time on a sample, the track is the one worked out afresh from every sample', () => {
    let segmentsSeen = 0;
    let cutsSeen = 0;
    for (const withTerrain of [false, true]) {
        const observer = observerAt(34.2, -118.17, withTerrain);
        for (const satrec of [ISS, STARLINK, GPS]) {
            // every 7 minutes for a day, on the grid of sample times
            for (let time = Math.ceil(START / STEP_MS) * STEP_MS; time < START + 24 * 3600 * 1000; time += 28 * STEP_MS) {
                const date = new Date(time);
                const expected = referenceTrack(satrec, date, observer);
                const { segments } = passTrack(satrec, date, observer);
                assert.equal(segments.length, expected.length);
                segments.forEach((segment, s) => {
                    assert.equal(segment.points.length, expected[s].points.length);
                    segment.points.forEach((point, p) => {
                        const want = expected[s].points[p];
                        assert.ok(Math.abs(point.time - want.time) < 1e-3, `time ${point.time} for ${want.time}`);
                        assert.ok(point.position.distanceTo(want.position) < 1e-9);
                        if (point.time % STEP_MS !== 0) cutsSeen++;
                    });
                    segmentsSeen++;
                });
            }
        }
    }
    // the case is not an empty one: there were passes, and tracks cut at the horizon
    assert.ok(segmentsSeen > 100);
    assert.ok(cutsSeen > 50);
});

test('a window that slides gives the same pieces as one made afresh, however the time moves', () => {
    for (const withTerrain of [false, true]) {
        const observer = observerAt(46.02, 7.75, withTerrain);
        for (const satrec of [ISS, GPS]) {
            const slid = new PassTrackWindow(satrec, observer);
            let time = START;
            // a frame at a time at the clock's real speed, then at 1 hr/s (a minute a frame),
            // jumps of an hour forward and back, and a slide backward
            const steps = [
                ...Array(200).fill(1000 / 60), ...Array(300).fill(60000), 3600 * 1000, ...Array(50).fill(60000),
                -3600 * 1000, ...Array(50).fill(-7000), ...Array(20).fill(40 * 60 * 1000 + 1), ...Array(100).fill(1017)
            ];
            let pieces = 0;
            for (const step of steps) {
                time += step;
                const count = slid.trace(time);
                const fresh = new PassTrackWindow(satrec, observer);
                assert.equal(fresh.trace(time), count);
                assert.deepEqual(piecesOf(slid), piecesOf(fresh));
                pieces += count;
            }
            assert.ok(pieces > 0);
        }
    }
});

test('sliding propagates only the samples that enter the window', () => {
    const observer = observerAt(34.2, -118.17, false);
    const track = new PassTrackWindow(ISS, observer);
    let propagated = 0;
    const date = track.date;
    const setTime = date.setTime.bind(date);
    // the window sets its scratch date once for every sample it propagates
    date.setTime = (ms) => {
        propagated++;
        return setTime(ms);
    };

    track.trace(START);
    const samples = (TRACK_BEFORE + TRACK_AFTER) / TRACK_STEP + 1;
    assert.ok(propagated >= samples && propagated <= samples + 1);

    // a second of frames at the real speed: no sample comes into the window, or one
    propagated = 0;
    for (let frame = 1; frame <= 60; frame++) track.trace(START + frame * 1000 / 60);
    assert.ok(propagated <= 1);

    // a frame at 1 hr/s moves the window a minute: four samples
    propagated = 0;
    for (let frame = 1; frame <= 100; frame++) track.trace(START + 1000 + frame * 60000);
    assert.equal(propagated, 400);

    // reset() forgets them all
    track.reset();
    propagated = 0;
    track.trace(START);
    assert.ok(propagated >= samples);
});

test('the track runs from TRACK_BEFORE before the time to TRACK_AFTER after it', () => {
    const observer = observerAt(34.2, -118.17, false);
    // a GPS satellite that is up for the whole window: one unbroken stretch
    let checked = 0;
    for (let time = START + 1234; time < START + 12 * 3600 * 1000; time += 601 * 1000) {
        const track = new PassTrackWindow(GPS, observer);
        assert.ok(track.trace(time) <= TRACK_MAX_PIECES);
        const pieces = piecesOf(track);
        const count = pieces.length / 8;
        const { segments } = passTrack(GPS, new Date(time), observer);
        // (not one that rises or sets within the window)
        if (segments.length !== 1 || pieces[3] !== time - TRACK_BEFORE * 1000
            || pieces[count * 8 - 1] !== time + TRACK_AFTER * 1000) continue;
        assert.equal(segments[0].points.length, count + 1);
        for (let i = 1; i < count; i++) {
            // every piece starts where and when the one before it ended, on a sample
            assert.deepEqual(pieces.slice(i * 8, i * 8 + 4), pieces.slice(i * 8 - 4, i * 8));
            assert.equal(pieces[i * 8 + 3] % STEP_MS, 0);
        }
        // the first and the last are part of a step: the window's ends fall between samples
        assert.ok(pieces[7] - pieces[3] < STEP_MS && pieces[count * 8 - 1] - pieces[count * 8 - 5] < STEP_MS);
        checked++;
    }
    assert.ok(checked > 5);
});

test('between samples the track lies along the same path, to within the bend of a piece', () => {
    // Against the level horizon, which every sampling cuts at the same place. (Against a
    // skyline, a track sampled at other times can miss, or catch, a ridge that hides the
    // satellite for less than a step.)
    const observer = observerAt(34.2, -118.17, false);
    let compared = 0;
    for (let time = START; time < START + 2 * 24 * 3600 * 1000; time += 173 * 1000 + 7) {
        const date = new Date(time);
        const expected = referenceTrack(ISS, date, observer);
        const { segments } = passTrack(ISS, date, observer);
        assert.equal(segments.length, expected.length);
        if (segments.length === 0) continue;
        for (const distance of [distanceBetween(segments, expected), distanceBetween(expected, segments)]) {
            // A piece of a low orbit, 115 km long, bows away from the true path by about 250 m
            // at its middle: 0.0002 scene units. Tracks sampled at different times differ by
            // no more than that along their length,
            assert.ok(distance.inside < 0.00025);
            // and by a kilometer or so in where they end on the horizon, which the two meet
            // at a slant, that little higher or lower
            assert.ok(distance.ends < 0.0015);
        }
        // which the satellite passes within a fraction of a second either way
        segments.forEach((segment, s) => {
            assert.ok(Math.abs(segment.points[0].time - expected[s].points[0].time) < 500);
            assert.ok(Math.abs(segment.points.at(-1).time - expected[s].points.at(-1).time) < 500);
        });
        compared++;
    }
    assert.ok(compared > 20);
});
