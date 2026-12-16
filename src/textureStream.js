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
 *
 * Not every browser hands a worker an image's pixels as they are in the file. The worker finds
 * out whether this one does before it sends any, for color images and for greyscale ones
 * (selfTest() in textureWorker.js). For a kind it doesn't, or if there is no worker to be had,
 * streamTexture() rejects with an error marked `unsupported`, and the caller loads the texture
 * in one piece instead.
 */
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import TextureWorker from './textureWorker.js?worker';
import stripVertexShader from './shaders/common/fullscreenVertex.glsl';
import stripFragmentShader from './shaders/earth/textureStripFragment.glsl';

// Size of the strips (bytes of texture): 256 rows of an 8192-wide color texture, 1024 rows of
// the clouds at that width. One strip is drawn per frame, so an 8192 x 4096 color texture takes
// 16 frames from when its pixels start to arrive.
const STRIP_BYTES = 8 * 1024 * 1024;

// The textures being loaded, by id, as { id, url, renderer, settings, channels, resolve, reject,
// target, strip, rows, remaining }: channels is how many the worker sends (4, or 1 for a
// single-channel texture), target the render target whose texture is being filled, strip the
// small texture each strip is uploaded into, and remaining how many strips are still to be drawn
const loads = new Map();
// Strips that have arrived and not been drawn yet, as { load, y, data }, in the order they came
const arrived = [];
let worker = null;
let lastId = 0;
// Whether a frame callback is on its way
let scheduled = false;
// The kinds of texture (4 channels, 1 channel) that have turned out not to be streamable here:
// the worker found that it can't give their pixels in this browser, or it didn't start at all
const unsupported = new Set();
// Draws a strip; made when the first one arrives
let quad = null;

// Load the image at a URL as a texture with mipmaps, set up as `settings` says: format
// (THREE.RGBAFormat, the default, or THREE.RedFormat for the first channel alone), colorSpace,
// wrapS and anisotropy. Resolves with the texture once all of it is on the GPU, ready to be
// drawn with. Rejects if the image can't be had; the error's `unsupported` is true if that is
// because this browser can't load textures of that kind this way, as it then is for every one
// after it.
export function streamTexture(renderer, url, settings = {}) {
    return new Promise((resolve, reject) => {
        const channels = settings.format === THREE.RedFormat ? 1 : 4;
        if (worker === null && unsupported.size === 0) {
            startWorker();
        }
        if (unsupported.has(channels)) {
            reject(unsupportedError('textures like this one can\'t be streamed here'));
            return;
        }
        const load = {
            id: ++lastId, url, renderer, settings, channels, resolve, reject, target: null, strip: null, rows: 0, remaining: 0
        };
        loads.set(load.id, load);
        worker.postMessage({ action: 'load', data: { id: load.id, url, channels, stripBytes: STRIP_BYTES } });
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

// Textures of some kind (or of any, by default) can't be streamed in this browser: whoever asks
// for one from now on is told so, and loads it some other way
function giveUp(reason, kinds = [1, 4]) {
    const added = kinds.filter((channels) => !unsupported.has(channels));
    if (added.length > 0) {
        added.forEach((channels) => unsupported.add(channels));
        const which = added.length > 1 ? 'Textures' : added[0] === 1 ? 'Single-channel textures' : 'Color textures';
        console.warn(`${which} can't be streamed here (${reason}); loading them in one piece instead.`);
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
        case 'size':
            if (Math.max(message.width, message.height) > load.renderer.capabilities.maxTextureSize) {
                // (loaded in one piece, three makes a smaller copy of it that does fit)
                fail(load, unsupportedError(`${load.url} is larger than a texture can be here`));
                break;
            }
            load.rows = message.rows;
            load.remaining = message.strips;
            load.target = createTarget(message.width, message.height, load.settings);
            break;
        case 'strip':
            arrived.push({ load, y: message.y, data: message.data });
            if (!scheduled) {
                scheduled = true;
                requestAnimationFrame(drawNextStrip);
            }
            break;
        case 'failed':
            if (message.unsupported) {
                giveUp(message.reason, [load.channels]);
            }
            fail(load, Object.assign(new Error(`Failed to load texture from ${load.url}: ${message.reason}`),
                { unsupported: message.unsupported }));
            break;
        default:
            break;
    }
}

// The render target whose texture a load's strips are drawn into, made so that the texture can
// be used and disposed of like any other with mipmaps. Both of the numbered steps lean on how
// three works inside rather than on anything it promises: they were checked against three
// 0.167.1 (setupRenderTarget() and the render target's 'dispose' listener in WebGLTextures.js),
// and want checking again when three is updated.
function createTarget(width, height, settings) {
    const { format = THREE.RGBAFormat, colorSpace = THREE.NoColorSpace, wrapS, anisotropy } = settings;
    const target = new THREE.WebGLRenderTarget(width, height, {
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
    // 1. Have every mipmap level allocated from the start, as three does for a render target
    // whose texture has entries in `mipmaps`. Left for generateMipmap to add later, the levels
    // cost the whole texture's memory again in Chrome on a Mac: 299 MB for an 8192 x 4096 color
    // texture instead of 171 MB.
    const levels = Math.floor(Math.log2(Math.max(width, height))) + 1;
    for (let level = 0; level < levels; level++) {
        target.texture.mipmaps.push({});
    }
    // 2. three frees a render target's texture when the target is disposed of, and not when the
    // texture is
    target.texture.dispose = () => target.dispose();
    return target;
}

function fail(load, error) {
    loads.delete(load.id);
    // Tell the worker, which may be waiting to hear that this load's strips have been drawn,
    // with every image after it waiting behind
    worker?.postMessage({ action: 'cancel', data: { id: load.id } });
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
