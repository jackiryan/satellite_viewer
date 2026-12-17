/* skyTableFragment.glsl - the sky view's sky, worked out across the spectrum into a table, once a
 * frame (skyDome.js: renderSkyTable), which skyFromGround() reads for the sky and for the sea's
 * mirror of it.
 *
 * Each texel is a line of sight from the observer, at an elevation and an azimuth from the
 * Sun's. Its rows run from the horizon (row 0) to the zenith, closest together near the
 * horizon, where the sky changes fastest (the elevation goes as the square of the row's share
 * of the way up); its columns run from toward the Sun to away from it, twice over: in the left
 * half, the light the air molecules scatter toward the eye, and in the right, the haze's. Each
 * is without its phase function, which depends only on the angle from the Sun and is applied
 * for each pixel (skyFromGround), so the haze's narrow peak around the Sun is as sharp as the
 * screen, not the table. The sky around the Sun is the same either side of the Sun's
 * vertical, so half the azimuths are enough.
 *
 * The light is summed over the line of sight as skyFromGround() sums it in three colors (see
 * there), but in SPECTRUM_SIZE bands of wavelength (spectrum.js), and only then turned into
 * the screen's colors. It is stored times the sky's exposure, so that the faint light of late
 * twilight keeps its precision in half floats.
 *
 * And the ozone is where it is, in a layer high in the stratosphere (ozoneColumn), rather than
 * spread through the air as the air molecules are, as in three colors. After sunset the sky
 * overhead is lit by sunlight that has come in sideways through the air 20 to 40 km up, which
 * is thin, but runs through the middle of the ozone layer for hundreds of kilometers; the
 * ozone's band takes out its yellow and orange, which is what keeps the twilight sky blue (the
 * blue hour, Hulburt 1953). Spread through the air, the ozone hardly touches that light, and
 * twilight goes the green of sunlight that has lost only its blue.
 */
#include ../common/atmosphere.glsl;

// vec4s to a spectrum: SPECTRUM_SIZE (12) bands in all
#define SPECTRUM 3
// Steps along each line of sight
#ifndef SKY_TABLE_SAMPLES
#define SKY_TABLE_SAMPLES 32
#endif

uniform vec3 observerUp;            // the zenith at the observer, in the scene
uniform float skyExposure;          // as in skyFromGround.glsl
uniform vec2 skyTableSize;          // the table's azimuths and elevations (it is twice as wide)
uniform vec4 rayleighSpectrum[SPECTRUM]; // vertical optical depths in each band (spectrum.js: airSpectra)
uniform vec4 ozoneSpectrum[SPECTRUM];
uniform vec4 mieSpectrum[SPECTRUM];
uniform vec4 spectrumToRed[SPECTRUM];    // and how much each band counts toward each color (spectrumToScreen)
uniform vec4 spectrumToGreen[SPECTRUM];
uniform vec4 spectrumToBlue[SPECTRUM];
uniform vec2 ozoneLayer;            // the radii (scene units) between which the ozone lies (OZONE_LAYER in spectrum.js)

// The ozone along the ray from `position` in direction `dir` out to space, in units of the
// layer's vertical column: the length of the ray between the layer's two spheres, over the
// layer's thickness (the ozone spread evenly through it). A ray that meets the ground goes no
// further, but its light is gone anyway (airColumns gives it no end of air).
float ozoneColumn(vec3 position, vec3 dir) {
    float b = dot(position, dir);
    float c = dot(position, position);
    float lengths[2];
    for (int i = 0; i < 2; i++) {
        float radius = i == 0 ? ozoneLayer.y : ozoneLayer.x;
        float disc = b * b - c + radius * radius;
        float s = sqrt(max(disc, 0.0));
        lengths[i] = disc > 0.0 ? max(-b + s - max(-b - s, 0.0), 0.0) : 0.0;
    }
    return (lengths[0] - lengths[1]) / (ozoneLayer.y - ozoneLayer.x);
}

vec3 toScreen(vec4 light[SPECTRUM]) {
    vec3 color = vec3(0.0);
    for (int k = 0; k < SPECTRUM; k++) {
        color += vec3(dot(spectrumToRed[k], light[k]), dot(spectrumToGreen[k], light[k]), dot(spectrumToBlue[k], light[k]));
    }
    return color;
}

void main() {
    vec2 texel = floor(gl_FragCoord.xy);
    bool haze = texel.x >= skyTableSize.x;
    float azimuth = PI * (haze ? texel.x - skyTableSize.x : texel.x) / (skyTableSize.x - 1.0);
    float rise = texel.y / (skyTableSize.y - 1.0);
    float elevation = 0.5 * PI * rise * rise;

    // The line of sight, in the scene: azimuth from the Sun's (any way at all, when the Sun is
    // straight overhead and the sky the same all round)
    vec3 toSun = sunDirection - dot(sunDirection, observerUp) * observerUp;
    if (length(toSun) < 1e-6) {
        toSun = cross(observerUp, abs(observerUp.x) < 0.9 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0));
    }
    toSun = normalize(toSun);
    vec3 side = cross(observerUp, toSun);
    vec3 dir = cos(elevation) * (cos(azimuth) * toSun + sin(azimuth) * side) + sin(elevation) * observerUp;

    // as skyFromGround(), band by band
    vec3 origin = observerUp * earthRadius;
    float b = dot(origin, dir);
    float tTop = -b + sqrt(max(b * b - dot(origin, origin) + atmosphereTop * atmosphereTop, 0.0));
    // (the air columns from the observer: the air molecules', the haze's and the ozone's)
    vec3 columnsToSpace = vec3(airColumns(origin, dir), ozoneColumn(origin, dir));

    vec3 prevColumns = vec3(0.0);
    float prevDist = 0.0;
    vec4 prevT[SPECTRUM];
    vec4 light[SPECTRUM];
    for (int k = 0; k < SPECTRUM; k++) {
        prevT[k] = vec4(1.0);
        light[k] = vec4(0.0);
    }
    for (int i = 1; i <= SKY_TABLE_SAMPLES; i++) {
        float s = float(i) / float(SKY_TABLE_SAMPLES);
        float dist = tTop * s * s;
        vec3 point = origin + dir * dist;
        vec3 columns = i == SKY_TABLE_SAMPLES ? columnsToSpace
                     : max(columnsToSpace - vec3(airColumns(point, dir), ozoneColumn(point, dir)), 0.0);
        vec3 seg = max(columns - prevColumns, 0.0);
        vec3 middle = origin + dir * (0.5 * (prevDist + dist));
        vec3 sunColumns = vec3(airColumns(middle, sunDirection), ozoneColumn(middle, sunDirection));
        for (int k = 0; k < SPECTRUM; k++) {
            vec4 T = exp(-(rayleighSpectrum[k] * columns.x + mieSpectrum[k] * columns.y + ozoneSpectrum[k] * columns.z));
            // the share of what the segment takes out of the line of sight that this half's
            // part of the air scatters (the molecules, or the haze; the ozone only absorbs),
            // lit by the sunlight that reaches the segment's middle
            vec4 segMolecules = rayleighSpectrum[k] * seg.x;
            vec4 segHaze = mieSpectrum[k] * seg.y;
            vec4 scattered = (haze ? segHaze : segMolecules)
                           / max(segMolecules + segHaze + ozoneSpectrum[k] * seg.z, 1e-7);
            vec4 sunlight = exp(-(rayleighSpectrum[k] * sunColumns.x + mieSpectrum[k] * sunColumns.y
                                  + ozoneSpectrum[k] * sunColumns.z));
            light[k] += sunlight * (prevT[k] - T) * scattered;
            prevT[k] = T;
        }
        prevColumns = columns;
        prevDist = dist;
    }
    // with the boost for light scattered more than once
    for (int k = 0; k < SPECTRUM; k++) {
        light[k] *= 1.0 + multipleScattering * (1.0 - prevT[k]);
    }
    gl_FragColor = vec4(max(toScreen(light), 0.0) * skyExposure, 1.0);
}
