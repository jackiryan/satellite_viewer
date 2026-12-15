/* passTrack.js - a satellite's path across the sky of the sky view's observer (observer.js),
 * for the pass tracks that skySatellites.js draws, and when it next rises.
 *
 * A pass track is the satellite's path from TRACK_BEFORE seconds before the simulation time to
 * TRACK_AFTER seconds after it, as far as it is above the observer's horizon (the skyline of
 * the land around them, where that is known). It is a line of straight pieces between samples
 * of the orbit TRACK_STEP seconds apart, cut where it crosses the horizon and at its two ends.
 *
 * Everything is worked out in the Earth-fixed frame (TEME turned back by the sidereal time of
 * each sample: the scene's axes at a sidereal time of zero, as Observer.fixedPosition), where
 * the observer stands still. So a sample depends only on its time, and a track drawn turned
 * with the Earth to the current time stays put over the ground, as a real pass does.
 *
 * The samples are taken on a fixed grid of times, every TRACK_STEP seconds since 1970, and
 * kept (PassTrackWindow). As the simulation time moves on, the window slides along the grid:
 * only the samples that come into it are propagated, however fast the clock runs, where
 * working the track out afresh takes 161 of them.
 */
import * as THREE from 'three';
import { propagate } from 'satellite.js';
import gstime from './gstime.js';
import { KM_TO_SCENE } from './frames.js';

const Y_AXIS = new THREE.Vector3(0, 1, 0);

// The pass track: how far before and after the simulation time it reaches, and how often it is
// sampled (seconds). A low satellite crosses the sky in about 10 minutes and moves about 115 km
// in 15 s, which the track's straight pieces follow to within a few hundred meters.
export const TRACK_BEFORE = 20 * 60;
export const TRACK_AFTER = 20 * 60;
export const TRACK_STEP = 15;
const STEP_MS = TRACK_STEP * 1000;

// The most pieces a track can have: one between each two samples of the grid that its window
// touches (those inside it, and one past either end)
export const TRACK_MAX_PIECES = Math.ceil((TRACK_BEFORE + TRACK_AFTER) / TRACK_STEP) + 1;

// nextRiseTime looks ahead in steps this long (ms), then narrows the rise down to this (ms). A
// pass shorter than a step, low on the horizon, can be missed.
const RISE_STEP = 30 * 1000;
const RISE_TOLERANCE = 500;

/* Orbits and the observer, in the Earth-fixed frame */

// Position of the satellite at this time, in scene units, in the scene's axes turned back to a
// sidereal time of zero (the Earth-fixed frame of Observer.fixedPosition), or null if SGP4
// can't place it (it has decayed, or its elements are bad)
function earthFixedPosition(satrec, date, target) {
    let position;
    try {
        position = propagate(satrec, date)?.position;
    } catch (error) {
        return null;
    }
    if (!position || !Number.isFinite(position.x + position.y + position.z)) {
        return null;
    }
    // TEME -> Earth-fixed is a turn back about the pole by the sidereal time
    const g = gstime(date);
    const c = Math.cos(g);
    const s = Math.sin(g);
    const x = c * position.x + s * position.y;
    const y = -s * position.x + c * position.y;
    // TEME (x, y, z) -> scene (x, z, -y), as temeToScene in frames.js
    return target.set(x, position.z, -y).multiplyScalar(KM_TO_SCENE);
}

// How a point in the Earth-fixed frame is seen from the observer: its height above the
// observer's level horizon plane (scene units, the sign of its altitude), and its clearance,
// how far it is above the observer's horizon (the terrain's skyline, where known) as the sine
// of its altitude less the horizon's in its direction, which is negative where the shader drops
// it and the ground covers it
function lookFromObserver(observer, fixed, target = {}) {
    const dx = fixed.x - observer.fixedPosition.x;
    const dy = fixed.y - observer.fixedPosition.y;
    const dz = fixed.z - observer.fixedPosition.z;
    const up = observer.fixedUp;
    const north = observer.fixedNorth;
    const east = observer.fixedEast;
    const u = dx * up.x + dy * up.y + dz * up.z;
    const n = dx * north.x + dy * north.y + dz * north.z;
    const e = dx * east.x + dy * east.y + dz * east.z;
    target.up = u;
    target.clearance = u / Math.sqrt(dx * dx + dy * dy + dz * dz) - observer.horizonSine(n, e);
    return target;
}

/* The pass track of one satellite, kept as the simulation time moves.
 *
 * trace(now) brings the track up to the time now (ms), and piece(i, target) then gives it as
 * straight pieces, `pieceCount` of them in order of time, each as eight numbers: where the
 * piece starts (x, y, z, in the Earth-fixed frame, scene units) and when the satellite is
 * there (ms), then the same for where it ends. One that ends where the next starts carries on
 * the same stretch of the track; where it doesn't, the track has gone below the horizon in
 * between, or a sample couldn't be placed.
 *
 * A piece runs between two neighbouring samples of the grid, or as much of that as is above
 * the horizon and inside the window: it is cut where it crosses the horizon (exactly for the
 * level horizon, and to a small fraction of a second where the straight piece meets the
 * skyline of the terrain), and the first and the last are cut at the window's ends, the times
 * TRACK_BEFORE before now and TRACK_AFTER after it. Behind a mountain narrower than a step of
 * the track, the ground drawn over the track does the hiding.
 *
 * The samples and the crossings found between them are kept from one call to the next, each
 * in the slot of a ring that its place on the grid falls in, so a call only has to propagate
 * the samples that have come into the window since the last; and while none has, which at the
 * clock's real speed is most frames, the pieces are kept as well, and only the window's ends
 * move. Nothing is allocated after the first call, but for what SGP4 itself makes for each
 * new sample. All of it depends on where the observer is and on their horizon: call reset()
 * when either changes.
 */
export class PassTrackWindow {
    constructor(satrec, observer) {
        this.satrec = satrec;
        this.observer = observer;

        // The pieces between the samples that the window touches, cut at the horizon but not
        // at the window's ends, which piece() does (so that they keep while the ends move)
        this.pieces = new Float64Array(TRACK_MAX_PIECES * 8);
        this.pieceCount = 0;
        // The window those are for: its ends (ms), and the grid indices of the samples at or
        // before its start and at or after its end
        this.start = NaN;
        this.end = NaN;
        this.first = NaN;
        this.last = NaN;

        // The ring: the sample at grid index i (the time i * STEP_MS) is in slot i modulo the
        // ring's length, while it is in the window. One more slot than a window touches.
        this.slots = [];
        for (let k = 0; k < TRACK_MAX_PIECES + 2; k++) {
            this.slots.push({
                // the grid index of the sample held, or NaN for none
                index: NaN,
                // whether SGP4 could place it
                placed: false,
                // where it is, in the Earth-fixed frame
                fixed: new THREE.Vector3(),
                // its height above the level horizon plane, which changes linearly along a
                // straight piece of the track, so the level horizon can be cut exactly
                up: 0,
                // above the observer's horizon where this isn't negative
                clearance: 0,
                // how far along the piece from this sample to the next the track crosses the
                // horizon (0 to 1), once that has been worked out: NaN until then
                crossing: NaN
            });
        }

        // Scratch objects
        this.date = new Date(0);
        this.point = new THREE.Vector3();
        this.look = {};
    }

    // Forget the samples: the observer has moved, or their horizon has changed
    reset() {
        for (const slot of this.slots) {
            slot.index = NaN;
        }
        this.first = NaN;
        this.last = NaN;
        this.pieceCount = 0;
    }

    // Propagate the sample at a grid index into a slot
    fill(slot, index) {
        slot.index = index;
        slot.crossing = NaN;
        this.date.setTime(index * STEP_MS);
        slot.placed = earthFixedPosition(this.satrec, this.date, slot.fixed) !== null;
        if (slot.placed) {
            const look = lookFromObserver(this.observer, slot.fixed, this.look);
            slot.up = look.up;
            slot.clearance = look.clearance;
        }
    }

    // How far along the straight piece from sample a to the next, b, it crosses the horizon,
    // one of them being above it and the other below
    crossing(a, b) {
        if (Number.isNaN(a.crossing)) {
            if (this.observer.terrain === null) {
                a.crossing = a.up / (a.up - b.up);
            } else {
                // The skyline isn't a plane, so narrow down where the straight piece goes behind
                // it by halving: 16 times takes a 15 s piece to a quarter of a millisecond
                let from = 0;
                let to = 1;
                for (let i = 0; i < 16; i++) {
                    const middle = (from + to) / 2;
                    this.point.lerpVectors(a.fixed, b.fixed, middle);
                    if ((lookFromObserver(this.observer, this.point, this.look).clearance >= 0) === (a.clearance >= 0)) {
                        from = middle;
                    } else {
                        to = middle;
                    }
                }
                a.crossing = (from + to) / 2;
            }
        }
        return a.crossing;
    }

    // Bring the track up to the time now (ms). Returns pieceCount, the number of pieces to
    // ask piece() for.
    trace(now) {
        this.start = now - TRACK_BEFORE * 1000;
        this.end = now + TRACK_AFTER * 1000;
        // the samples at or before the window's start, and at or after its end
        const first = Math.floor(this.start / STEP_MS);
        const last = Math.ceil(this.end / STEP_MS);
        if (first === this.first && last === this.last) {
            // the same samples as last time, and so the same pieces
            return this.pieceCount;
        }
        this.first = first;
        this.last = last;
        const pieces = this.pieces;
        let count = 0;

        // The first sample's slot in the ring; the samples after it are in the slots that
        // follow. A slot that holds another sample (one that has left the window) is filled.
        const slots = this.slots;
        let slot = ((first % slots.length) + slots.length) % slots.length;
        let a = slots[slot];
        if (a.index !== first) {
            this.fill(a, first);
        }
        for (let index = first; index < last; index++) {
            slot = slot + 1 === slots.length ? 0 : slot + 1;
            const b = slots[slot];
            if (b.index !== index + 1) {
                this.fill(b, index + 1);
            }
            const from = a;
            a = b;
            if (!from.placed || !b.placed) {
                continue;
            }
            // the part of the piece from one sample to the next that is above the horizon, as
            // fractions of the way along it
            const fromAbove = from.clearance >= 0;
            const toAbove = b.clearance >= 0;
            if (!fromAbove && !toAbove) {
                continue;
            }
            let lo = 0;
            let hi = 1;
            if (!toAbove) {
                hi = this.crossing(from, b);
            } else if (!fromAbove) {
                lo = this.crossing(from, b);
            }
            if (!(lo < hi)) {
                continue;
            }
            const time = index * STEP_MS;
            writePoint(pieces, count * 8, from, b, lo, time);
            writePoint(pieces, count * 8 + 4, from, b, hi, time);
            count++;
        }
        this.pieceCount = count;
        return count;
    }

    // Copy piece i of the track, as much of it as is inside the window, into the first eight
    // elements of target. Returns false, and copies nothing, if none of it is: the first
    // pieces and the last can lie past the window's ends.
    piece(i, target) {
        const pieces = this.pieces;
        const o = i * 8;
        const aTime = pieces[o + 3];
        const bTime = pieces[o + 7];
        if (bTime <= this.start || aTime >= this.end) {
            return false;
        }
        for (let k = 0; k < 8; k++) {
            target[k] = pieces[o + k];
        }
        // (a point of a straight piece moves along it evenly with the time)
        if (aTime < this.start) {
            const f = (this.start - aTime) / (bTime - aTime);
            target[0] += (pieces[o + 4] - pieces[o]) * f;
            target[1] += (pieces[o + 5] - pieces[o + 1]) * f;
            target[2] += (pieces[o + 6] - pieces[o + 2]) * f;
            target[3] = this.start;
        }
        if (bTime > this.end) {
            const f = (bTime - this.end) / (bTime - aTime);
            target[4] -= (pieces[o + 4] - pieces[o]) * f;
            target[5] -= (pieces[o + 5] - pieces[o + 1]) * f;
            target[6] -= (pieces[o + 6] - pieces[o + 2]) * f;
            target[7] = this.end;
        }
        return true;
    }
}

// Write the point a fraction f of the way from sample a (at `time`, ms) to the next, b, and
// when the satellite is there, into four elements of pieces from offset. The samples
// themselves are written as they are, so that a piece that ends on one ends exactly where the
// next piece starts.
const _point = new THREE.Vector3();
function writePoint(pieces, offset, a, b, f, time) {
    const point = f === 0 ? a.fixed : f === 1 ? b.fixed : _point.lerpVectors(a.fixed, b.fixed, f);
    pieces[offset] = point.x;
    pieces[offset + 1] = point.y;
    pieces[offset + 2] = point.z;
    pieces[offset + 3] = time + f * STEP_MS;
}

/* The satellite's path across the observer's sky around the time date, worked out afresh, for
 * a look at one track (tests, and a check on the drawn tracks): { segments }, the stretches of
 * the track above the horizon in order of time, each { points: [{ time (ms), position }] }
 * with the positions in the scene at date (the Earth-fixed positions turned with the Earth to
 * date's sidereal time, as Observer.applyRotation does). A track that dips below the horizon
 * and comes back up is two segments, as is one with a sample that SGP4 couldn't place.
 *
 * Only the observer's Earth-fixed position and axes, and their horizon, are used, so the
 * observer need not be updated to date.
 */
export function passTrack(satrec, date, observer) {
    const track = new PassTrackWindow(satrec, observer);
    const count = track.trace(date.getTime());
    const turn = gstime(date);
    const piece = new Float64Array(8);
    const pointAt = (o) => ({
        time: piece[o + 3],
        position: new THREE.Vector3(piece[o], piece[o + 1], piece[o + 2]).applyAxisAngle(Y_AXIS, turn)
    });

    const segments = [];
    let current = null;
    let endTime = NaN;
    for (let i = 0; i < count; i++) {
        if (!track.piece(i, piece)) {
            continue;
        }
        // a piece that doesn't start where (and so when) the last one ended starts another
        // stretch
        if (piece[3] !== endTime) {
            current = { points: [pointAt(0)] };
            segments.push(current);
        }
        current.points.push(pointAt(4));
        endTime = piece[7];
    }
    return { segments };
}

// The next time after date that the satellite rises above the observer's horizon (over the
// terrain's skyline, where that is known), within maxHours, or null if it doesn't (or SGP4
// can't place it). If it is up at date, this is the rise after it sets. Looks ahead in
// RISE_STEP steps, then narrows the rise down by bisection.
export function nextRiseTime(satrec, date, observer, maxHours = 24) {
    const fixed = new THREE.Vector3();
    const look = {};
    // how far above the horizon it is (negative below)
    const heightAt = (time) => {
        if (earthFixedPosition(satrec, new Date(time), fixed) === null) {
            return null;
        }
        return lookFromObserver(observer, fixed, look).clearance;
    };

    const start = date.getTime();
    const end = start + maxHours * 3600 * 1000;
    let previousTime = start;
    let previousHeight = heightAt(start);
    while (previousTime < end) {
        const t = Math.min(previousTime + RISE_STEP, end);
        const height = heightAt(t);
        if (height !== null && previousHeight !== null && previousHeight < 0 && height >= 0) {
            let below = previousTime;
            let above = t;
            while (above - below > RISE_TOLERANCE) {
                const middle = (below + above) / 2;
                const h = heightAt(middle);
                if (h !== null && h >= 0) {
                    above = middle;
                } else {
                    below = middle;
                }
            }
            return new Date(Math.round(above));
        }
        previousTime = t;
        previousHeight = height;
    }
    return null;
}
