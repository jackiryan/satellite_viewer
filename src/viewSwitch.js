/* viewSwitch.js - going between the globe (satellites.html) and the sky view (skyview.html).
 *
 * Both pages have the same "Globe | Sky" switch (.view-switch in main.css: in the header on
 * wide screens, floating over the bottom of the scene on narrower ones), with the page's own
 * half shown as current and the other half a link to the other page. The link is an ordinary
 * one, so it can be opened in a new tab, but its address is filled in each time it is about to
 * be used, with the place and the time to open the other page at (viewLink.js).
 *
 * Going across, the scene fades out before the other page is opened, and the other page fades
 * its scene in once it has something to show, so the two pages read as one place seen two ways
 * rather than as a page load. The header stays as it is throughout. The other page knows it
 * was come to this way by the address the browser says it came from, so nothing extra is
 * handed over for it.
 *
 * A page that was left with its scene faded out can be shown again as it was, by the browser's
 * Back button (pages are kept alive for that), or because the other page never opened. Then
 * the fade is undone (see reset()).
 */
import { viewUrl, writeAddress } from './viewLink.js';

// How long the scene takes to fade out before the other page is opened, and to fade in on the
// page that opens (ms)
const FADE_OUT = 400;
const FADE_IN = 700;
// The same, for those who have asked for less motion: a fade is not motion, but keep it brief
const FADE_REDUCED = 150;

// The page that opens waits for its scene to be ready before fading it in, but no longer than
// this (ms): a slow connection shows the scene loading rather than nothing
const READY_TIMEOUT = 2500;

// If this page is still here this long (ms) after asking for the other one, it never came
// (the load was stopped, or failed), so show the scene again
const STUCK_TIMEOUT = 6000;

function prefersReducedMotion() {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// Whether this page was opened by a link from the other view's page, rather than typed in,
// reloaded or come back to with the browser's Back button
function cameFrom(page) {
    try {
        const navigation = performance.getEntriesByType('navigation')[0];
        if (navigation !== undefined && navigation.type !== 'navigate') {
            return false;
        }
        const from = new URL(document.referrer);
        return from.origin === window.location.origin && from.pathname.endsWith(`/${page}`);
    } catch {
        // no referrer, or one that isn't an address
        return false;
    }
}

export class ViewSwitch {
    /* otherPage      the other view's page: 'skyview.html' on the globe, 'satellites.html' on
     *                the sky view
     * clock          the page's SimClock, whose time is handed over if it isn't the real time
     * getLocation()  the place to open the other page at, as { latitude, longitude }, or null
     *                for none
     * onActivate()   called when the switch is clicked, instead of go(), for a page that has
     *                something of its own to do first (it calls go() itself)
     * isReady()      whether the scene has loaded enough to be shown, for the fade in after
     *                coming from the other page
     * onReveal()     called as that fade in begins
     * onRestore()    called when the page is shown again after it was left by go() */
    constructor({ otherPage, clock, getLocation, onActivate, isReady, onReveal, onRestore }) {
        this.otherPage = otherPage;
        this.clock = clock;
        this.getLocation = getLocation ?? (() => null);
        this.onRestore = onRestore;

        this.main = document.querySelector('main');
        // covers the scene while it is faded out
        this.cover = null;
        this.leaving = false;
        this.timers = [];

        // The time in the address was handed over by the other page and has been read by now
        // (readViewParams): take it out, so that reloading goes back to the real time
        writeAddress();

        this.initSwitch(onActivate);

        // Shown again after being left: brought back alive by the browser's Back button, still
        // faded out, and with the time it was left at in its address, which it has no use for
        window.addEventListener('pageshow', (e) => {
            if (e.persisted) {
                this.reset();
                writeAddress();
            }
        });

        // Whether the scene is waiting to fade in, having come from the other page
        this.arriving = cameFrom(otherPage);
        if (this.arriving) {
            this.fadeIn(isReady ?? (() => true), onReveal);
        }
    }

    initSwitch(onActivate) {
        const link = document.getElementById('view-switch-link');
        const current = document.querySelector('.view-switch-option[aria-current="page"]');

        // this page's own half of the switch goes nowhere
        current?.addEventListener('click', (e) => e.preventDefault());
        if (link === null) {
            return;
        }

        // Fill in where the link goes whenever it is about to be used, by a click or from the
        // browser's own menu ("Open in New Tab", "Copy Link")
        const refresh = () => {
            link.href = this.urlFor(this.getLocation());
        };
        for (const type of ['pointerenter', 'pointerdown', 'focus', 'contextmenu', 'auxclick']) {
            link.addEventListener(type, refresh);
        }
        link.addEventListener('click', (e) => {
            if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
                // opening in a new tab or window: this page stays as it is
                refresh();
                return;
            }
            e.preventDefault();
            if (onActivate) {
                onActivate();
            } else {
                this.go();
            }
        });
    }

    // The other page's address for a place ({ latitude, longitude } or null), at this page's time
    urlFor(place) {
        return viewUrl(this.otherPage, {
            latitude: place?.latitude,
            longitude: place?.longitude,
            clock: this.clock
        });
    }

    /* Leave for the other view: fade the scene out, then open the other page at a place
     * ({ latitude, longitude }, or null for none) and at this page's time. A page that has
     * something to show on the way out (the globe's camera coming down to the marker) says how
     * long that takes (`after`, ms), and the fade is timed to end with it. */
    go(place = this.getLocation(), { after = 0 } = {}) {
        if (this.leaving) {
            return;
        }
        this.leaving = true;
        const fade = prefersReducedMotion() ? FADE_REDUCED : FADE_OUT;
        const delay = Math.max(0, after - fade);

        this.timers.push(window.setTimeout(() => this.setCover(true, fade), delay));
        this.timers.push(window.setTimeout(() => {
            // The address is worked out only now, so that the time is the one the scene
            // showed last. This page's own address gets the same place and time, so that the
            // browser's Back button brings it back as it was left.
            const url = this.urlFor(place);
            writeAddress({
                latitude: place?.latitude ?? null,
                longitude: place?.longitude ?? null,
                clock: this.clock
            });
            window.location.assign(url);
            this.timers.push(window.setTimeout(() => this.reset(), STUCK_TIMEOUT));
        }, delay + fade));
    }

    // Show the scene again after go(), and let the page undo whatever else it did to leave
    reset() {
        for (const timer of this.timers) {
            window.clearTimeout(timer);
        }
        this.timers = [];
        if (!this.leaving) {
            return;
        }
        this.leaving = false;
        this.setCover(false, 0);
        this.onRestore?.();
    }

    /* The cover: an element over the scene, in the page's background color. Fading it in fades
     * the scene out. It leaves the header alone, and the search bar and this switch where they
     * float over the scene on phones, which are the same on both pages. */
    setCover(on, duration) {
        if (this.cover === null) {
            this.cover = document.createElement('div');
            this.cover.className = 'view-cover';
            this.main.appendChild(this.cover);
            // the transition needs a starting point to have been laid out
            void this.cover.offsetWidth;
        }
        this.cover.style.transitionDuration = `${duration}ms`;
        this.cover.classList.toggle('on', on);
        if (!on) {
            // out of the way once it is clear. Without a transition, at once.
            const cover = this.cover;
            this.cover = null;
            window.setTimeout(() => cover.remove(), duration + 50);
        }
    }

    // Come from the other view: keep the scene covered until it is ready, then fade it in
    fadeIn(isReady, onReveal) {
        // covered from the start, with no fade
        this.setCover(true, 0);

        const start = performance.now();
        // a couple of frames after the scene is ready, so that it has been drawn
        let framesReady = 0;
        const wait = () => {
            if (isReady() || performance.now() - start > READY_TIMEOUT) {
                framesReady++;
            }
            if (framesReady < 3) {
                window.requestAnimationFrame(wait);
                return;
            }
            this.arriving = false;
            onReveal?.();
            if (this.cover !== null && !this.leaving) {
                this.setCover(false, prefersReducedMotion() ? FADE_REDUCED : FADE_IN);
            }
        };
        window.requestAnimationFrame(wait);
    }
}
