/* textureStream.js - loads a texture for the globe without holding up a frame, however large
 * it is. The image is fetched and decoded in a worker (textureWorker.js), which sends its pixels
 * a strip at a time, and one strip is put into the texture per frame.
 *
 * Uploading a decoded image as three does it, in one call, stops the page for as long as the
 * copy takes: for an 8192 x 4096 color texture that was 165 ms in Chrome on a Mac (twenty
 * frames at 120 Hz), where uploads into sRGB textures are slow (ANGLE's Metal backend takes
 * 1.3 ms per MB of them, sixteen times what the same pixels take into a texture that isn't
 * sRGB), and 25 ms for the clouds. Making the image upright for WebGL (imageOrientation:
 * 'flipY') took another 30 ms of the main thread per image. scripts/perf/zoom-hitch.mjs measures
 * all of this.
 *
 * A strip doesn't go straight into the texture, because of those slow sRGB uploads (and the
 * usual way around a slow upload, a pixel buffer, stores the wrong values in an sRGB texture in
 * Chrome on a Mac: they come out encoded twice). It is uploaded into a small texture that isn't
 * sRGB, which is quick everywhere, and drawn from there into its place in the texture: the
 * texture is a render target's. A strip takes about a millisecond of the frame it lands in, and
 * the texture ends up with exactly the bytes that are in the image file.
 */
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import TextureWorker from './textureWorker.js?worker';
import stripVertexShader from './shaders/earth/nightGlowVertex.glsl';
import stripFragmentShader from './shaders/earth/textureStripFragment.glsl';

// Size of the strips (bytes of texture): 256 rows of an 8192-wide color texture, 1024 rows of
// the clouds at that width. One strip is drawn per frame, so an 8192 x 4096 color texture takes
// 16 frames from when its pixels start to arrive.
const STRIP_BYTES = 8 * 1024 * 1024;

// The textures being loaded, by id, as { id, url, renderer, settings, resolve, reject, target,
// strip, rows, remaining }: target is the render target whose texture is being filled, strip the
// small texture each strip is uploaded into, and remaining how many strips are still to be drawn
const loads = new Map();
// Strips that have arrived and not been drawn yet, as { load, y, data }, in the order they came
const arrived = [];
let worker = null;
let lastId = 0;
// Whether a frame callback is on its way
let scheduled = false;
// Whether the worker has turned out not to be able to do this here
let unsupported = false;
// Draws a strip; made when the first one arrives
let quad = null;

// Whether textures can be loaded this way in this browser
export function canStreamTextures() {
    return !unsupported && typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined' &&
        typeof createImageBitmap !== 'undefined';
}

// Load the image at a URL as a texture with mipmaps, set up as `settings` says: format
// (THREE.RGBAFormat, the default, or THREE.RedFormat for the first channel alone), colorSpace,
// wrapS and anisotropy. Resolves with the texture once all of it is on the GPU, ready to be
// drawn with. Rejects if the image can't be had; the error's `unsupported` is true if that is
// because this browser can't load textures this way (canStreamTextures() is false from then on).
export function streamTexture(renderer, url, settings = {}) {
    return new Promise((resolve, reject) => {
        if (worker === null && !unsupported) {
            startWorker();
        }
        if (unsupported) {
            reject(unsupportedError('textures can\'t be streamed here'));
            return;
        }
        const load = {
            id: ++lastId, url, renderer, settings, resolve, reject, target: null, strip: null, rows: 0, remaining: 0
        };
        loads.set(load.id, load);
        worker.postMessage({
            action: 'load',
            data: { id: load.id, url, channels: settings.format === THREE.RedFormat ? 1 : 4, stripBytes: STRIP_BYTES }
        });
    });
}

function startWorker() {
    try {
        worker = new TextureWorker();
        worker.onmessage = (event) => onMessage(event.data);
        // the worker's script didn't load, or something in it threw
        worker.onerror = (event) => {
            event.preventDefault?.();
            const reason = event.message || 'the texture worker failed';
            giveUp(reason);
            for (const load of [...loads.values()]) {
                fail(load, unsupportedError(reason));
            }
        };
    } catch (error) {
        giveUp(String(error?.message ?? error));
    }
}

// Textures can't be streamed in this browser: whoever asks from now on is told so, and loads
// them some other way
function giveUp(reason) {
    if (!unsupported) {
        unsupported = true;
        console.warn(`Textures can't be streamed here (${reason}); loading them in one piece instead.`);
    }
}

function unsupportedError(message) {
    return Object.assign(new Error(message), { unsupported: true });
}

function onMessage(message) {
    const load = loads.get(message.id);
    if (load === undefined) {
        return;
    }
    switch (message.type) {
        case 'size': {
            const { format = THREE.RGBAFormat, colorSpace = THREE.NoColorSpace, wrapS, anisotropy } = load.settings;
            load.rows = message.rows;
            load.remaining = message.strips;
            load.target = new THREE.WebGLRenderTarget(message.width, message.height, {
                format,
                colorSpace,
                wrapS,
                anisotropy,
                depthBuffer: false,
                magFilter: THREE.LinearFilter,
                minFilter: THREE.LinearMipmapLinearFilter,
                // not until the last strip is in (drawStrip)
                generateMipmaps: false
            });
            // Have every mipmap level allocated from the start. Left for generateMipmap to
            // add later, the levels cost the whole texture's memory again in Chrome on a Mac:
            // 299 MB for an 8192 x 4096 color texture instead of 171 MB.
            const levels = Math.floor(Math.log2(Math.max(message.width, message.height))) + 1;
            for (let level = 0; level < levels; level++) {
                load.target.texture.mipmaps.push({});
            }
            // three frees a render target's texture along with the target, and only then
            load.target.texture.dispose = () => load.target.dispose();
            break;
        }
        case 'strip':
            arrived.push({ load, y: message.y, data: message.data });
            if (!scheduled) {
                scheduled = true;
                requestAnimationFrame(drawNextStrip);
            }
            break;
        case 'failed':
            if (message.unsupported) {
                giveUp(message.reason);
            }
            fail(load, Object.assign(new Error(`Failed to load texture from ${load.url}: ${message.reason}`),
                { unsupported: message.unsupported }));
            break;
        default:
            break;
    }
}

function fail(load, error) {
    loads.delete(load.id);
    load.strip?.dispose();
    load.target?.dispose();
    load.reject(error);
}

// Once a frame while there are strips waiting: one strip per frame, whichever texture it is for
function drawNextStrip() {
    const next = arrived.shift();
    scheduled = arrived.length > 0;
    if (scheduled) {
        requestAnimationFrame(drawNextStrip);
    }
    // (a texture that has failed since the strip arrived has nowhere to draw it)
    if (next === undefined || !loads.has(next.load.id)) {
        return;
    }
    try {
        drawStrip(next);
    } catch (error) {
        fail(next.load, error);
        return;
    }
    // the worker may send another
    worker.postMessage({ action: 'next', data: { id: next.load.id } });
}

function drawStrip({ load, y, data }) {
    const { renderer, target } = load;
    if (quad === null) {
        quad = new FullScreenQuad(new THREE.ShaderMaterial({
            uniforms: {
                strip: new THREE.Uniform(null),
                srgbEncoded: new THREE.Uniform(false)
            },
            vertexShader: stripVertexShader,
            fragmentShader: stripFragmentShader,
            depthTest: false,
            depthWrite: false
        }));
    }
    const previousTarget = renderer.getRenderTarget();
    const previousAutoClear = renderer.autoClear;

    const first = load.strip === null;
    if (first) {
        load.strip = new THREE.DataTexture(data, target.width, load.rows, target.texture.format, THREE.UnsignedByteType);
    } else {
        load.strip.image.data = data;
    }
    load.strip.needsUpdate = true;
    load.remaining--;
    if (load.remaining === 0) {
        // three makes the mipmaps after drawing into a render target whose texture wants them
        target.texture.generateMipmaps = true;
    }

    const uniforms = quad.material.uniforms;
    uniforms.strip.value = load.strip;
    uniforms.srgbEncoded.value = target.texture.colorSpace === THREE.SRGBColorSpace;
    target.viewport.set(0, y, target.width, load.rows);
    try {
        // (clearing before each strip would take the strips already drawn with it)
        renderer.autoClear = false;
        renderer.setRenderTarget(target);
        if (first) {
            // Clear the whole texture once, so that the browser knows it has no memory of
            // anything else in it. (It would otherwise make sure of that itself before the
            // first strip is drawn, by whatever means it has.)
            renderer.clear(true, false, false);
        }
        quad.render(renderer);
    } finally {
        renderer.setRenderTarget(previousTarget);
        renderer.autoClear = previousAutoClear;
        uniforms.strip.value = null;
    }

    if (load.remaining === 0) {
        loads.delete(load.id);
        load.strip.dispose();
        target.viewport.set(0, 0, target.width, target.height);
        load.resolve(target.texture);
    }
}
