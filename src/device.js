/* device.js - what kind of device the page is on, for the render settings that go by it: the
 * pixel ratio the pages render at (viewer.js, landing.js, skyview.js), and the texture sizes,
 * texture loaders and shader sample counts of the Earth, the Moon and the sky (earth.js,
 * moon.js, skyDome.js). It is a module of its own so that a page can ask without loading the
 * Earth.
 */

// Mobile devices (including tablets). Taken from this very popular stackoverflow thread:
// https://stackoverflow.com/questions/11381673/detecting-a-mobile-browser
// no I do not intend to support iemobile or blackberry, but it doesn't hurt anything to have them in there.
const hasMobileUserAgent = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);

// Tablets that say they are desktop computers, so that sites send them their desktop pages:
//   - iPadOS sends a Mac's user agent. No Mac has a touch screen, so a "Mac" with more than one
//     touch point is an iPad (the usual check).
//   - Chrome on the larger Android tablets asks for desktop sites by default, as Chrome on
//     Linux. A Linux computer whose main pointer is a finger is taken to be one of those (a
//     laptop with a touch screen has a mouse or a trackpad for its main pointer).
// An Android tablet that hasn't asked for desktop sites says "Android", and is matched above.
const isIPad = /Macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1;
const isDesktopModeTablet = /X11; Linux/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1 &&
    window.matchMedia('(pointer: coarse)').matches;

export const isMobile = hasMobileUserAgent || isIPad || isDesktopModeTablet;

// Mobile devices and Safari, which get smaller textures, loaded a different way (earth.js,
// moon.js), and fewer samples in the sky's shader (skyDome.js)
export function mobileAndSafariCheck() {
    // Detect Safari
    const isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);

    return isSafari || isMobile;
}

// The pixel ratio to render at (viewer.js, landing.js and skyview.js). The globe's shaders run
// for every pixel it covers and are the most expensive part of the frame, and phones have screens
// of up to 3 device pixels per CSS pixel. On mobile devices this is capped at 2, which shades
// 2.25 times fewer pixels than 3 with little visible difference at arm's length.
export function renderPixelRatio() {
    return isMobile ? Math.min(window.devicePixelRatio, 2) : window.devicePixelRatio;
}
