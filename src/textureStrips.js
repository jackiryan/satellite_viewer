/* textureStrips.js - how an image is cut into the strips its pixels go to the GPU in
 * (textureWorker.js sends them, textureStream.js draws them into the texture).
 */

// The strips of an image of the given size and number of channels, each of about stripBytes:
// { rows, starts }, the number of rows in every strip and the row each one starts at. Every
// strip has the same number of rows, so that they can all go through one texture of that size.
// Where the image's height isn't a multiple of it, the last strip starts early enough to end on
// the last row, and repeats some rows of the one before.
export function stripLayout(width, height, channels, stripBytes) {
    const rows = Math.max(1, Math.min(height, Math.floor(stripBytes / (width * channels))));
    const starts = [];
    for (let row = 0; row < height; row += rows) {
        starts.push(Math.min(row, height - rows));
    }
    return { rows, starts };
}
