/* spectrum.js - the sky view's air across the spectrum, rather than in the screen's three colors
 *
 * The atmosphere model (shaders/common/atmosphere.glsl) takes the light in three channels, red,
 * green and blue, each with one optical depth for the air molecules, the ozone and the haze. That
 * holds while little of the light is taken out. But a channel is a band of wavelengths, and the
 * air takes out the short end of each band far faster than the long end: through the forty air
 * masses of a sunset path, what is left of the blue channel is the light at its green end, which
 * one depth per channel takes out as fast as the rest. So in three channels the low Sun's light,
 * and the sky it lights, come out wrong: a green band between the gold of the horizon and the
 * blue above, a horizon band as orange forty degrees from the Sun as under it.
 *
 * So the sky view works out its air in SPECTRUM_SIZE bands of wavelength instead (the sky's own
 * light in the table that shaders/skyview/skyTableFragment.glsl makes, and the sunlight that gets
 * through the air in sunlightTable() below), and turns each spectrum into the screen's colors as
 * the eye would see it: through the CIE's color matching functions to XYZ, and from there to
 * sRGB's red, green and blue. The light outside the air is the Sun's, which is shown white:
 * each color is scaled so that the Sun's own spectrum comes out as 1, 1, 1.
 *
 * Nothing here touches the DOM or three.js, so it can be tested with `npm test`.
 */

// The bands' middles (nm): SPECTRUM_SIZE of them, BAND apart, across what the eye sees
export const SPECTRUM_SIZE = 12;
export const BAND = 25;
export const WAVELENGTHS = Array.from({ length: SPECTRUM_SIZE }, (_, i) => 405 + BAND * i);

// The CIE 1931 2 degree color matching functions x, y and z at a wavelength (nm): Wyman, Sloan
// and Shirley's (2013) sums of piecewise Gaussians, within a few percent of the tables
function lobe(wavelength, middle, below, above) {
    const t = (wavelength - middle) / (wavelength < middle ? below : above);
    return Math.exp(-0.5 * t * t);
}
export function colorMatch(wavelength) {
    return [
        1.056 * lobe(wavelength, 599.8, 37.9, 31.0) + 0.362 * lobe(wavelength, 442.0, 16.0, 26.7)
            - 0.065 * lobe(wavelength, 501.1, 20.4, 26.2),
        0.821 * lobe(wavelength, 568.8, 46.9, 40.5) + 0.286 * lobe(wavelength, 530.9, 16.3, 31.1),
        1.217 * lobe(wavelength, 437.0, 11.8, 36.0) + 0.681 * lobe(wavelength, 459.0, 26.0, 13.8)
    ];
}

// The Sun's light outside the air at a wavelength (nm), in proportion: a black body at the
// temperature of its surface (5778 K) is close enough for the color of what gets through
const SUN_TEMPERATURE = 5778;
export function sunSpectrum(wavelength) {
    const metres = wavelength * 1e-9;
    return 1 / (metres ** 5 * (Math.exp(0.014388 / (metres * SUN_TEMPERATURE)) - 1));
}

// XYZ to the linear red, green and blue of sRGB
const XYZ_TO_RGB = [
    [3.2406, -1.5372, -0.4986],
    [-0.9689, 1.8758, 0.0415],
    [0.0557, -0.2040, 1.0570]
];

/* How much each band counts toward the screen's red, green and blue: three arrays (red, green,
 * blue) of SPECTRUM_SIZE weights, for a spectrum given as a share of the Sun's in each band (a
 * transmittance, or light scattered from sunlight per unit of it). Each band's weight is its
 * share of the Sun's light seen through the color matching functions (averaged over the band,
 * nanometer by nanometer), turned into sRGB; and each color's weights add up to 1, so the Sun's
 * own light is white. A color's weight can be below 0 in some bands (sRGB's red has a dip in the
 * blue-green): a spectrum deeper in color than sRGB can show comes out below 0 there, and is cut
 * off at 0 where it is shown. */
export function spectrumToScreen() {
    const weights = [new Float64Array(SPECTRUM_SIZE), new Float64Array(SPECTRUM_SIZE), new Float64Array(SPECTRUM_SIZE)];
    WAVELENGTHS.forEach((middle, band) => {
        const xyz = [0, 0, 0];
        for (let step = 0; step < BAND; step++) {
            const wavelength = middle - BAND / 2 + step + 0.5;
            const match = colorMatch(wavelength);
            const sun = sunSpectrum(wavelength);
            for (let k = 0; k < 3; k++) xyz[k] += match[k] * sun;
        }
        for (let color = 0; color < 3; color++) {
            weights[color][band] = XYZ_TO_RGB[color][0] * xyz[0] + XYZ_TO_RGB[color][1] * xyz[1] + XYZ_TO_RGB[color][2] * xyz[2];
        }
    });
    for (const color of weights) {
        const total = color.reduce((sum, w) => sum + w, 0);
        for (let band = 0; band < SPECTRUM_SIZE; band++) color[band] /= total;
    }
    return weights;
}

// Ozone's absorption in its Chappuis band, at the bands' middles (10^-21 cm^2 a molecule, at
// room temperature): next to nothing in the violet, rising to its peak in the orange, at 603 nm
const OZONE_CROSS_SECTION = [0.01, 0.12, 0.33, 0.80, 1.65, 2.75, 3.6, 4.75, 5.15, 3.9, 2.45, 1.5];
// Molecules of ozone over a square centimeter in a column of 300 Dobson units
const OZONE_COLUMN = 8.07e18;
// Where the ozone is (km up): most of it between these heights, around its peak 20 to 25 km up.
// The sky's table spreads it evenly through them (skyTableFragment.glsl: ozoneColumn).
export const OZONE_LAYER = [15, 35];

/* The vertical optical depths of the sky view's air in each band (three arrays of SPECTRUM_SIZE):
 *   rayleigh  the air molecules' scattering: Hansen and Travis's (1974) fit for the standard
 *             atmosphere at sea level, 0.097 at 550 nm, about the inverse fourth power of the
 *             wavelength
 *   ozone     ozone's absorption, for 300 Dobson units, times ozoneScale
 *   mie       the haze's: mieDepth at 550 nm, falling as the wavelength to the power -angstrom
 *             (Angstrom's exponent: about 1.3 for haze over land, under 1 for sea salt) */
export function airSpectra({ ozoneScale = 1, mieDepth = 0.02, angstrom = 0.6 } = {}) {
    const rayleigh = WAVELENGTHS.map((nm) => {
        const um = nm / 1000;
        return 0.008569 * um ** -4 * (1 + 0.0113 * um ** -2 + 0.00013 * um ** -4);
    });
    const ozone = OZONE_CROSS_SECTION.map((sigma) => sigma * 1e-21 * OZONE_COLUMN * ozoneScale);
    const mie = WAVELENGTHS.map((nm) => mieDepth * (nm / 550) ** -angstrom);
    return { rayleigh, ozone, mie };
}

// The sunlight table's columns run over Rayleigh air columns x as x / (x + SUNLIGHT_SCALE[0]),
// and its rows over the haze's y as y / (y + SUNLIGHT_SCALE[1]), so that the long columns along
// the horizon fit as well as the short ones overhead; SUNLIGHT_TABLE_SIZE texels each way
export const SUNLIGHT_SCALE = [4, 8];
export const SUNLIGHT_TABLE_SIZE = 64;

/* The color of the sunlight that gets through air columns x (Rayleigh: the air molecules and
 * the ozone) and y (the haze), as atmosphere.glsl measures them, for every x and y the table
 * covers: an array of SUNLIGHT_TABLE_SIZE^2 colors, four numbers each (red, green, blue and an
 * unused 1), rows of increasing y. 1, 1, 1 where nothing is taken out; cut off at 0 below. */
export function sunlightTable(spectra = airSpectra(), weights = spectrumToScreen()) {
    const size = SUNLIGHT_TABLE_SIZE;
    const data = new Float32Array(size * size * 4);
    const through = new Float64Array(SPECTRUM_SIZE);
    for (let row = 0; row < size; row++) {
        const v = row / (size - 1);
        const y = v < 1 ? SUNLIGHT_SCALE[1] * v / (1 - v) : Infinity;
        for (let column = 0; column < size; column++) {
            const u = column / (size - 1);
            const x = u < 1 ? SUNLIGHT_SCALE[0] * u / (1 - u) : Infinity;
            for (let band = 0; band < SPECTRUM_SIZE; band++) {
                const depth = (spectra.rayleigh[band] + spectra.ozone[band]) * x + spectra.mie[band] * y;
                through[band] = Number.isFinite(depth) ? Math.exp(-depth) : 0;
            }
            const texel = (row * size + column) * 4;
            for (let color = 0; color < 3; color++) {
                let sum = 0;
                for (let band = 0; band < SPECTRUM_SIZE; band++) sum += weights[color][band] * through[band];
                data[texel + color] = Math.max(sum, 0);
            }
            data[texel + 3] = 1;
        }
    }
    return data;
}
