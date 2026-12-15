/* textureWorker.js - fetches and decodes the globe's textures off the main thread, and hands
 * their pixels to the page a strip at a time (textureStream.js draws the strips into the
 * texture, one a frame). Decoding an 8192 x 4096 image takes a tenth of a second and makes
 * 128 MB of pixels; here that holds up no frame, and the page never has more than a couple of
 * strips of it.
 *
 * The page posts
 *     { action: 'load', data: { id, url, channels, stripBytes } }
 *                                         fetch the image and send its pixels: all four channels
 *                                         (RGBA), or just the first (channels: 1), in strips of
 *                                         about stripBytes
 *     { action: 'next', data: { id } }    a strip has been drawn: one more may be sent
 * and gets back
 *     { type: 'size', id, width, height, rows, strips }
 *                                         the image's size, how many rows each strip has and how
 *                                         many strips are coming (textureStrips.js)
 *     { type: 'strip', id, y, data }      rows y to y + rows of the image, bottom row first (the
 *                                         order WebGL keeps a texture's rows in), as a Uint8Array
 *                                         that is handed over, not copied
 *     { type: 'failed', id, reason, unsupported }
 *                                         the image couldn't be fetched or decoded. unsupported:
 *                                         this browser can't do it this way at all
 *
 * The images are fetched as soon as they are asked for, but decoded one at a time, in the order
 * they were asked for, and the next one only once the last strip of the one before has gone:
 * one decoded image is held at a time. Strips are read out of it READ_AHEAD ahead of the page.
 *
 * The pixels are the image's own values, exactly as three's ImageBitmapLoader would upload
 * them: not premultiplied, and with no color space conversion. They pass through a 2D canvas on
 * the way, which keeps its pixels premultiplied, so the color of a pixel that isn't opaque
 * would come out rounded. The globe's textures are all opaque.
 */
import { stripLayout } from './textureStrips.js';

// Strips the worker may have sent that the page hasn't drawn yet
const READ_AHEAD = 2;

// The loads asked for and not yet finished, by id, as { id, channels, stripBytes, allowed, wake }:
// allowed is how many more strips may be sent, and wake is called when it goes up
const loads = new Map();
// Resolves when the image being decoded has been sent in full
let turn = Promise.resolve();
// Whether an image has been through here, which shows that this browser can do it
let proven = false;

self.onmessage = (e) => {
    const { action, data } = e.data;
    switch (action) {
        case 'load': {
            const load = { ...data, allowed: READ_AHEAD, wake: null };
            loads.set(load.id, load);
            const response = fetch(load.url);
            // looked at in sendImage(), when its turn comes
            response.catch(() => { });
            turn = turn.then(() => sendImage(load, response));
            break;
        }
        case 'next': {
            const load = loads.get(data.id);
            if (load !== undefined) {
                load.allowed++;
                load.wake?.();
            }
            break;
        }
        default:
            break;
    }
};

async function sendImage(load, response) {
    const { id, channels, stripBytes } = load;
    let bitmap = null;
    try {
        if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') {
            self.postMessage({ type: 'failed', id, reason: 'no OffscreenCanvas or createImageBitmap in workers', unsupported: true });
            return;
        }
        let blob;
        try {
            const fetched = await response;
            if (!fetched.ok) {
                throw new Error(`HTTP ${fetched.status}`);
            }
            blob = await fetched.blob();
        } catch (error) {
            self.postMessage({ type: 'failed', id, reason: String(error?.message ?? error), unsupported: false });
            return;
        }

        bitmap = await createImageBitmap(blob, {
            imageOrientation: 'flipY',
            premultiplyAlpha: 'none',
            colorSpaceConversion: 'none'
        });
        const { width, height } = bitmap;
        const { rows, starts } = stripLayout(width, height, channels, stripBytes);
        self.postMessage({ type: 'size', id, width, height, rows, strips: starts.length });

        const canvas = new OffscreenCanvas(width, rows);
        const context = canvas.getContext('2d', { willReadFrequently: true });
        // each strip replaces the one before on the canvas
        context.globalCompositeOperation = 'copy';
        for (const y of starts) {
            while (load.allowed === 0) {
                await new Promise((resolve) => { load.wake = resolve; });
            }
            load.allowed--;
            context.drawImage(bitmap, 0, y, width, rows, 0, 0, width, rows);
            const rgba = context.getImageData(0, 0, width, rows).data;
            const data = channels === 1 ? firstChannel(rgba) : new Uint8Array(rgba.buffer);
            self.postMessage({ type: 'strip', id, y, data }, [data.buffer]);
            proven = true;
        }
    } catch (error) {
        // An image that won't decode is the image's fault if others have been through here.
        // If none has, it may be the browser's: the page then loads its textures the old way.
        self.postMessage({ type: 'failed', id, reason: String(error?.message ?? error), unsupported: !proven });
    } finally {
        bitmap?.close();
        loads.delete(id);
    }
}

// The red channel of RGBA pixels, which is all there is to a greyscale image
function firstChannel(rgba) {
    const channel = new Uint8Array(rgba.length / 4);
    for (let i = 0, j = 0; i < channel.length; i++, j += 4) {
        channel[i] = rgba[j];
    }
    return channel;
}
