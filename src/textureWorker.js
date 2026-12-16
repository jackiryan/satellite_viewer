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
 *     { action: 'cancel', data: { id } }  never mind that one: nothing more is sent for it
 * and gets back
 *     { type: 'size', id, width, height, rows, strips }
 *                                         the image's size, how many rows each strip has and how
 *                                         many strips are coming (textureStrips.js)
 *     { type: 'strip', id, y, data }      rows y to y + rows of the image, bottom row first (the
 *                                         order WebGL keeps a texture's rows in), as a Uint8Array
 *                                         that is handed over, not copied
 *     { type: 'failed', id, reason, unsupported }
 *                                         the image couldn't be fetched or decoded. unsupported:
 *                                         this browser can't do it this way for any image with
 *                                         that many channels (selfTest())
 *
 * The images are all fetched at once, so that one that is slow to come (the server can take
 * seconds to make a cloud texture) holds up none of the others. They are decoded one at a time,
 * in the order their downloads finish, and the next one only once the last strip of the one
 * before has gone: one decoded image is held at a time. Strips are read out of it READ_AHEAD
 * ahead of the page.
 *
 * The pixels are the image's own values, exactly as three's loaders would upload them: not
 * premultiplied, and with no color space conversion. They pass through a 2D canvas on the way,
 * which keeps its pixels premultiplied, so the color of a pixel that isn't opaque would come
 * out rounded. The globe's textures are all opaque.
 */
import { stripLayout } from './textureStrips.js';
import { testImage } from './textureTestImage.js';

// Strips the worker may have sent that the page hasn't drawn yet
const READ_AHEAD = 2;
// Rows per strip of a test image, which makes three strips of it, the last overlapping
const TEST_STRIP_ROWS = 96;

// The ways there are of decoding an image file in a worker. Each resolves with something a
// canvas can draw (an ImageBitmap or a VideoFrame, the top row first), or with null if it can't
// give this image's pixels as they are in the file. selfTest() finds out which of them do their
// job in this browser, and those are tried in this order.
const DECODERS = {
    // WebCodecs' ImageDecoder, which Chrome and Firefox have. It comes first because of Firefox,
    // whose createImageBitmap() decodes a worker's image on the main thread after all, holding
    // it up for 100 ms per 8192 x 4096 image. What this gives is a video frame, and only one in
    // RGB holds the pixels as the image decoder made them. One in YUV (as Chrome's are for an
    // AVIF) is converted when it is drawn, by other arithmetic than the image decoder's, and
    // comes out a level off here and there.
    async imageDecoder(blob) {
        if (typeof ImageDecoder === 'undefined' || !(await ImageDecoder.isTypeSupported(blob.type))) {
            return null;
        }
        const decoder = new ImageDecoder({
            data: await blob.arrayBuffer(), type: blob.type, premultiplyAlpha: 'none', colorSpaceConversion: 'none'
        });
        try {
            const { image } = await decoder.decode();
            if (/^(RGB|BGR)[AX]$/.test(image.format)) {
                return image;
            }
            image.close();
            return null;
        } finally {
            decoder.close();
        }
    },
    createImageBitmap(blob) {
        return createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    }
};

// The loads asked for and neither finished nor cancelled, by id, as { id, url, channels,
// stripBytes, allowed, wake, controller }: allowed is how many more strips may be sent, wake is
// called when that changes, and controller aborts the download
const loads = new Map();
// Resolves when the image being decoded has been sent in full
let turn = Promise.resolve();
// Resolves with what selfTest() found: which decoders can be used for which kind of image
const tested = selfTest();
// The decoders that have given null for an image of some type, as 'decoder type', so that the
// next image of that type isn't decoded twice
const declined = new Set();

self.onmessage = (e) => {
    const { action, data } = e.data;
    switch (action) {
        case 'load': {
            const load = { ...data, allowed: READ_AHEAD, wake: null, controller: new AbortController() };
            loads.set(load.id, load);
            download(load);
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
        case 'cancel': {
            const load = loads.get(data.id);
            if (load !== undefined) {
                loads.delete(load.id);
                load.controller.abort();
                // (sendImage() may be waiting to send it a strip)
                load.wake?.();
            }
            break;
        }
        default:
            break;
    }
};

// Whether the page still wants a load: it hasn't finished, failed or been cancelled
function wanted(load) {
    return loads.get(load.id) === load;
}

function fail(load, reason, unsupported = false) {
    // (nobody is waiting for one that was cancelled)
    if (wanted(load)) {
        loads.delete(load.id);
        self.postMessage({ type: 'failed', id: load.id, reason, unsupported });
    }
}

async function download(load) {
    try {
        const { usable, reasons } = await tested;
        if (usable[load.channels].length === 0) {
            fail(load, reasons[load.channels], true);
            return;
        }
        const response = await fetch(load.url, { signal: load.controller.signal });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        const blob = await response.blob();
        // its turn comes after the images that have already arrived
        turn = turn.then(() => sendImage(load, blob));
    } catch (error) {
        fail(load, String(error?.message ?? error));
    }
}

async function sendImage(load, blob) {
    const { id, channels, stripBytes } = load;
    let image = null;
    try {
        if (!wanted(load)) {
            return;
        }
        image = await decode(blob, channels);
        if (!wanted(load)) {
            return;
        }
        const { width, height } = sizeOf(image);
        const { rows, starts } = stripLayout(width, height, channels, stripBytes);
        self.postMessage({ type: 'size', id, width, height, rows, strips: starts.length });

        const read = stripReader(image, rows, channels);
        for (const y of starts) {
            while (load.allowed === 0 && wanted(load)) {
                await new Promise((resolve) => { load.wake = resolve; });
            }
            if (!wanted(load)) {
                return;
            }
            load.allowed--;
            const data = read(y);
            self.postMessage({ type: 'strip', id, y, data }, [data.buffer]);
        }
        loads.delete(id);
    } catch (error) {
        fail(load, String(error?.message ?? error), error?.unsupported === true);
    } finally {
        image?.close();
    }
}

// Decode an image for a texture of that many channels, with the first of the decoders
// selfTest() found fit for it that takes the image
async function decode(blob, channels) {
    const { usable } = await tested;
    let failure = null;
    for (const name of usable[channels]) {
        const key = `${name} ${blob.type}`;
        if (declined.has(key)) {
            continue;
        }
        try {
            const image = await DECODERS[name](blob);
            if (image !== null) {
                return image;
            }
            declined.add(key);
        } catch (error) {
            // (the image's fault, most likely, but the next decoder may think otherwise)
            failure = error;
        }
    }
    throw failure ?? Object.assign(new Error(`no decoder gives the pixels of ${blob.type || 'this kind of'} image`),
        { unsupported: true });
}

function sizeOf(image) {
    return { width: image.displayWidth ?? image.width, height: image.displayHeight ?? image.height };
}

// Reads a decoded image `rows` rows at a time: the function it returns gives rows y to y + rows,
// counted from the bottom of the image and the lower row first, in a Uint8Array of their own:
// RGBA, or the first channel alone (channels: 1), which is all there is to a greyscale image
function stripReader(image, rows, channels) {
    const { width, height } = sizeOf(image);
    const canvas = new OffscreenCanvas(width, rows);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    // Each strip replaces the one before on the canvas, pixel for pixel, and is drawn upside
    // down, which is the cheapest place to turn the image over
    context.globalCompositeOperation = 'copy';
    context.imageSmoothingEnabled = false;
    context.setTransform(1, 0, 0, -1, 0, rows);
    return (y) => {
        context.drawImage(image, 0, height - y - rows, width, rows, 0, 0, width, rows);
        const rgba = new Uint8Array(context.getImageData(0, 0, width, rows).data.buffer);
        if (channels !== 1) {
            return rgba;
        }
        const channel = new Uint8Array(rgba.length / 4);
        for (let i = 0, j = 0; i < channel.length; i++, j += 4) {
            channel[i] = rgba[j];
        }
        return channel;
    };
}

// Which of the decoders give an image's pixels exactly as they are in its file, for each kind
// of image (color, greyscale), found out by sending the test images (textureTestImage.js) the
// way a texture goes. A decoder doesn't in a browser that lacks any of what this takes, that
// converts the colors of what it decodes (Safari shifts a quarter of a greyscale image's pixels
// by one level), or that changes what a page reads back from a canvas (Firefox does in private
// windows, and Brave, so that the page can't tell one computer from another by it). This is the
// one place that decides whether textures are streamed in this browser: the page loads in one
// piece the kinds that can't be.
// Resolves with { usable, reasons }: for 4 channels and for 1, the names of the decoders to
// use, and why not the last of the others.
async function selfTest() {
    const usable = { 1: [], 4: [] };
    const reasons = {};
    for (const channels of [4, 1]) {
        const { width, height, png, pixels } = testImage(channels);
        const blob = new Blob([png], { type: 'image/png' });
        const { starts } = stripLayout(width, height, channels, TEST_STRIP_ROWS * width * channels);
        for (const name of Object.keys(DECODERS)) {
            let image = null;
            try {
                image = await DECODERS[name](blob);
                if (image === null) {
                    continue;
                }
                const read = stripReader(image, TEST_STRIP_ROWS, channels);
                const size = sizeOf(image);
                const same = size.width === width && size.height === height && starts.every((y) => {
                    const data = read(y);
                    const expected = pixels.subarray(y * width * channels, (y + TEST_STRIP_ROWS) * width * channels);
                    return data.length === expected.length && data.every((value, i) => value === expected[i]);
                });
                if (same) {
                    usable[channels].push(name);
                } else {
                    reasons[channels] = 'the pixels of a test image came back changed';
                }
            } catch (error) {
                reasons[channels] = String(error?.message ?? error);
            } finally {
                image?.close();
            }
        }
    }
    return { usable, reasons };
}
