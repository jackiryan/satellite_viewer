#!/usr/bin/env python3
"""Groups the night texture's city lights into blobs, roughly one per town or city, so that each
blob's lights switch on and off all at once.

The globe's city lights switch on a little before sunset and off a little after sunrise
(cityLightsOnAngle in src/earth.js). Going by the sun over each pixel, the switch would be a line
sweeping across the globe beside the terminator, cutting cities in two. Instead every pixel of a
blob goes by the sun over the blob's center (cityLightsOn() in src/shaders/earth/earthFragment.glsl).

The blobs are found in the 8192 x 4096 night texture, on a grid of 2048 x 1024 texels (about 20 km
at the equator):

  1. The light in each texel: the night texture's luminance above NIGHT_GROUND_LEVEL, the dark
     ground under the lights (src/shaders/common/cityLights.glsl splits them the same way).
  2. The texels with any light are flooded from the brightest down, as water would fill the
     landscape turned upside down: each peak of brightness starts a blob, and where two blobs
     meet they are one town if the brightness where they meet (the saddle) is at least
     MERGE_RATIO of the dimmer one's peak, and two towns otherwise. A blob whose peak is under
     MIN_PEAK is too faint to be a town by itself, and joins the brighter blob it meets.
  3. Each blob spreads DILATE texels onto the dark texels around it, which hold the faint edges
     of the lights in the smaller night textures, and their glow under cloud.
  4. A blob's center is the mean of its texels' directions, weighted by the light from each.

The output, static/CityLightBlobs_2048x1024.webp, holds for each texel the low bytes of the column
(red) and row (green, counted from the south, as the texture's rows are) of the texel its lights go
by: its blob's center, or itself outside the blobs. No texel is more than 127 texels from its
center, so the shader finds the center as the nearest texel with those low bytes. Blue is unused.
It is lossless WebP because the values have to arrive exactly.

Needs Pillow 11.3 or later, whose wheels can read AVIF:
    pip install "pillow>=11.3" numpy
    python scripts/make_city_light_blobs.py
    python scripts/make_city_light_blobs.py --preview blobs.png    # also draws the blobs
"""
import argparse
import pathlib

import numpy as np
from PIL import Image

STATIC = pathlib.Path(__file__).resolve().parent.parent / "static"
NIGHT = STATIC / "BlackMarble_8192x4096.avif"
WIDTH = 2048
OUT = STATIC / f"CityLightBlobs_{WIDTH}x{WIDTH // 2}.webp"

# Luminance (linear) of the brightest dark ground in the night texture, the ice sheets, with a
# little to spare; NIGHT_GROUND_LEVEL in src/shaders/common/cityLights.glsl
NIGHT_GROUND_LEVEL = 0.04
# Two blobs that meet are one town if the brightness where they meet is at least this fraction
# of the dimmer one's peak
MERGE_RATIO = 0.5
# Mean light in a texel (luminance above the ground) a blob's brightest texel needs to make it a
# town of its own: about one small town's lights. Fainter blobs join the brighter one they meet.
MIN_PEAK = 0.005
# Texels each blob spreads onto the dark ground around it. The glow under cloud reaches about
# three times cityLightSpread (12 km) past the lights, under two texels.
DILATE = 2
# How far a texel can be from its center, for the low bytes to find it
MAX_OFFSET = 127


def srgb_to_linear(c: np.ndarray) -> np.ndarray:
    c = c / 255.0
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def light_per_texel(night_path: pathlib.Path, width: int) -> tuple[np.ndarray, np.ndarray]:
    """The mean light (luminance above the dark ground) in each texel of a grid `width` wide,
    and which texels have any light at all"""
    with Image.open(night_path) as image:
        night = np.asarray(image.convert("RGB"))
    table = srgb_to_linear(np.arange(256)).astype(np.float32)
    luminance = (0.2126 * table[night[..., 0]] + 0.7152 * table[night[..., 1]]
                 + 0.0722 * table[night[..., 2]])
    light = np.maximum(luminance - NIGHT_GROUND_LEVEL, 0.0)
    k = night.shape[1] // width
    blocks = light.reshape(width // 2, k, width, k)
    return blocks.mean(axis=(1, 3)), blocks.max(axis=(1, 3)) > 0


def find_blobs(light: np.ndarray, lit: np.ndarray) -> np.ndarray:
    """A blob number for each lit texel, -1 elsewhere (step 2 in the description above)"""
    height, width = light.shape
    level = light.ravel().tolist()
    parent = [-1] * light.size      # -1: not flooded yet
    peak = {}                       # each blob's brightest texel, by its root

    def find(i: int) -> int:
        root = i
        while parent[root] != root:
            root = parent[root]
        while parent[i] != root:
            parent[i], i = root, parent[i]
        return root

    order = np.flatnonzero(lit)
    order = order[np.argsort(-light.ravel()[order], kind="stable")]
    for i in order.tolist():
        y, x = divmod(i, width)
        roots = set()
        for ny in (y - 1, y, y + 1):
            if 0 <= ny < height:
                for nx in (x - 1, x, x + 1):
                    j = ny * width + nx % width     # (wrapping across the antimeridian)
                    if parent[j] != -1:
                        roots.add(find(j))
        if not roots:
            parent[i] = i
            peak[i] = level[i]
            continue
        # This texel joins the blob with the brightest peak around it, and the other blobs it
        # touches join that one too unless they are towns of their own
        roots = sorted(roots, key=peak.__getitem__, reverse=True)
        for root in roots[1:]:
            if peak[root] < MIN_PEAK or level[i] >= MERGE_RATIO * peak[root]:
                parent[root] = roots[0]
        parent[i] = roots[0]

    blobs = np.full(light.size, -1)
    lit_texels = np.flatnonzero(lit)
    _, blobs[lit_texels] = np.unique([find(i) for i in lit_texels.tolist()], return_inverse=True)
    return blobs.reshape(height, width)


def dilate(blobs: np.ndarray, steps: int) -> np.ndarray:
    """Spread each blob onto the unlit texels next to it, one texel per step (sideways before
    diagonally)"""
    for _ in range(steps):
        grown = blobs.copy()
        for dy, dx in ((0, 1), (0, -1), (1, 0), (-1, 0), (1, 1), (1, -1), (-1, 1), (-1, -1)):
            shifted = np.roll(blobs, (dy, dx), axis=(0, 1))
            take = (grown < 0) & (shifted >= 0)
            grown[take] = shifted[take]
        blobs = grown
    return blobs


def blob_centers(light: np.ndarray, blobs: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Each blob's center, as the column and row (from the north) of the texel it falls in
    (step 4)"""
    height, width = light.shape
    latitude = np.radians(90 - (np.arange(height) + 0.5) * 180 / height)[:, None]
    longitude = np.radians(-180 + (np.arange(width) + 0.5) * 360 / width)[None, :]
    # the light from a texel: its mean times its area
    weight = light * np.cos(latitude)
    x = np.cos(latitude) * np.cos(longitude)
    y = np.cos(latitude) * np.sin(longitude)
    z = np.broadcast_to(np.sin(latitude), light.shape)
    lit = blobs >= 0
    count = blobs.max() + 1
    sums = [np.bincount(blobs[lit], weights=(weight * c)[lit], minlength=count) for c in (x, y, z)]
    center_longitude = np.degrees(np.arctan2(sums[1], sums[0]))
    center_latitude = np.degrees(np.arctan2(sums[2], np.hypot(sums[0], sums[1])))
    column = np.round((center_longitude + 180) / 360 * width - 0.5).astype(int) % width
    row = np.clip(np.round((90 - center_latitude) / 180 * height - 0.5).astype(int), 0, height - 1)
    return column, row


def preview(light: np.ndarray, blobs: np.ndarray, path: pathlib.Path) -> None:
    """Each blob in a color of its own, as bright as its light, and its spread onto the dark
    ground dimly"""
    rng = np.random.default_rng(1)
    colors = rng.uniform(0.25, 1.0, (blobs.max() + 1, 3))
    shade = np.where(light > 0, 0.35 + 0.65 * np.sqrt(np.minimum(light / 0.2, 1)), 0.15)
    image = np.where(blobs[..., None] >= 0, colors[blobs] * shade[..., None], 0)
    Image.fromarray((image * 255).astype(np.uint8), "RGB").save(path)
    print(f"wrote {path}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--night", type=pathlib.Path, default=NIGHT, help="night texture to find the lights in")
    parser.add_argument("--preview", type=pathlib.Path, help="also write a picture of the blobs here")
    args = parser.parse_args()

    light, lit = light_per_texel(args.night, WIDTH)
    height, width = light.shape
    core = find_blobs(light, lit)
    blobs = dilate(core, DILATE)
    center_column, center_row = blob_centers(light, core)

    # Each texel's center: its blob's, or itself
    rows, columns = np.mgrid[0:height, 0:width]
    inside = blobs >= 0
    column = np.where(inside, center_column[blobs], columns)
    row = np.where(inside, center_row[blobs], rows)
    east = (column - columns + width // 2) % width - width // 2
    farthest = max(np.abs(east).max(), np.abs(row - rows).max())
    if farthest > MAX_OFFSET:
        raise SystemExit(f"a blob reaches {farthest} texels from its center, more than {MAX_OFFSET}")

    # The texture's rows count from the south (it is drawn flipped, as the night texture is)
    texture_row = height - 1 - row
    image = np.dstack([column % 256, texture_row % 256, np.zeros_like(row)]).astype(np.uint8)
    Image.fromarray(image, "RGB").save(OUT, lossless=True, quality=100, method=6, exact=True)

    sizes = np.bincount(core[inside & (core >= 0)])
    print(f"{len(sizes)} blobs over {np.sum(sizes)} lit texels; texels per blob: median "
          f"{np.median(sizes):.0f}, 99th percentile {np.percentile(sizes, 99):.0f}, largest {sizes.max()}; "
          f"farthest texel from its center: {farthest}")
    print(f"wrote {OUT} ({OUT.stat().st_size / 1024:.0f} KiB)")
    if args.preview:
        preview(light, blobs, args.preview)


if __name__ == "__main__":
    main()
