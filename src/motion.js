/* motion.js - small helpers for the moves the pages animate: the camera's flights on the globe
 * (selectionTracker.js, groundMarker.js), the sky view's turns (skyViewControls.js) and the
 * fades between the two views (viewSwitch.js).
 */

// Eases in and out, for a move from x = 0 to x = 1 that starts and ends at rest
export function easeInOutCubic(x) {
    return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

// Whether the viewer has asked their system for less motion, so that moves are made at once
export function prefersReducedMotion() {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
