/* skyFromGround.glsl - the daylight and twilight sky seen from the ground, for the sky view.
 *
 * This is the same atmosphere as the globe's (common/atmosphere.glsl, docs/atmosphere-shader.md):
 * the same air, the same table of air columns and the same way of adding up the light scattered
 * toward the eye segment by segment. Only the geometry is turned inside out. From space the
 * camera is outside the air and a ray's light reaches it undimmed until it enters the
 * atmosphere; here the observer stands at the bottom of the air, so the air between a point on
 * the ray and the observer is the air column from the observer to space less the column from
 * that point to space.
 *
 * Sunlight scattered once by the air molecules makes the blue of the sky, brightest and whitest
 * toward the horizon, where the ray runs through 35 times as much air as straight up. The
 * aerosol scatters mostly forward, into the white glow around the sun. As the sun sets, the
 * light that reaches the air near the horizon has crossed so much of it that only the red is
 * left, and after sunset only the air high up is still sunlit: the twilight glow along the
 * horizon under the sun, the deep blue overhead (ozone takes out the red, the "blue hour"), and
 * on the opposite side the Earth's shadow rising as a blue-grey band under the pink Belt of
 * Venus. All of that comes out of the model on its own.
 *
 * The observer is put on the sphere of the model's Earth (radius earthRadius) under the local
 * zenith, at height 0, rather than at their true place on the WGS84 ellipsoid, which is up to
 * 14 km from that sphere: the sky depends only on the height and the sun's angle from the zenith.
 */
#include ../common/atmosphere.glsl;

#ifndef SKY_SAMPLES
#define SKY_SAMPLES 16
#endif

uniform vec3 observerUp;   // the zenith at the observer, in the scene
uniform float skySaturation; // saturation of the air's light about its luminance (skyDome.js)
uniform float sunlitAir;   // 1 while sunlight reaches any of the air that is seen, 0 deep in the night, when the shaders skip adding it up (skyDome.js)

// Sunlight scattered toward an observer at `origin` (on the ground) along dir, which must point
// at or above the horizon, in radiance units (a white Lambertian surface under the overhead sun
// is 1), with the multiple-scattering boost; and in `transmittance`, the fraction of the light
// from beyond the atmosphere that gets through (the light of the stars and the Moon).
vec3 skyFromGround(vec3 origin, vec3 dir, out vec3 transmittance) {
    float cosTheta = dot(dir, sunDirection);
    vec3 scatterRayleigh = rayleighDepth / (rayleighDepth + ozoneDepth) * (PI * rayleighPhase(cosTheta));
    float scatterMie = mieAlbedo * (PI * miePhase(cosTheta));

    // where the ray leaves the top of the atmosphere
    float b = dot(origin, dir);
    float tTop = -b + sqrt(max(b * b - dot(origin, origin) + atmosphereTop * atmosphereTop, 0.0));
    vec2 columnsToSpace = airColumns(origin, dir);

    vec2 prevColumns = vec2(0.0);
    vec3 prevT = vec3(1.0);
    float prevDist = 0.0;
    vec3 inscatter = vec3(0.0);
    for (int i = 1; i <= SKY_SAMPLES; i++) {
        // samples closer together near the ground, where most of the air is
        float s = float(i) / float(SKY_SAMPLES);
        float dist = tTop * s * s;

        // the air between this point and the observer, and the transmittance that gives
        vec2 columns = i == SKY_SAMPLES ? columnsToSpace
                                        : max(columnsToSpace - airColumns(origin + dir * dist, dir), 0.0);
        vec3 T = exp(-extinction(columns));

        // as in scatterAlong(): the segment's share of each kind of air sets the color of what it
        // scatters, and the amount is the light it takes out of the view path, lit by the sun at
        // the segment's middle
        vec2 seg = max(columns - prevColumns, 0.0);
        vec3 segRayleigh = (rayleighDepth + ozoneDepth) * seg.x;
        float segMie = mieDepth * seg.y;
        vec3 total = max(segRayleigh + segMie, 1e-7);
        vec3 scatterShare = (segRayleigh * scatterRayleigh + segMie * scatterMie) / total;

        vec3 midpoint = origin + dir * (0.5 * (prevDist + dist));
        inscatter += sunTransmittance(midpoint) * (prevT - T) * scatterShare;

        prevT = T;
        prevColumns = columns;
        prevDist = dist;
    }
    transmittance = prevT;
    vec3 color = inscatter * sunColor * (1.0 + multipleScattering * (1.0 - transmittance));
    float luminance = dot(color, vec3(0.2126, 0.7152, 0.0722));
    return max(mix(vec3(luminance), color, skySaturation), 0.0);
}

// The sky's highlights ease off from this share of what the screen can show (skyHighlights)
const float HIGHLIGHT_KNEE = 0.6;

// Brings colors of the sky that would go past what the screen can show back within it: the
// brightest channel eases off above HIGHLIGHT_KNEE and only nears full, and as the light goes
// past full the others rise toward it, so the bright sky around the Sun and along the horizon
// turns white, as it looks to the eye, rather than the flat cyan that clipping each channel on
// its own gives, and it still brightens toward the Sun rather than stopping in a flat patch of
// white. color is the sky's light after the sky's exposure; the renderer's exposure, applied
// after this, is taken into account.
vec3 skyHighlights(vec3 color) {
#ifdef TONE_MAPPING
    float scale = toneMappingExposure;
#else
    float scale = 1.0;
#endif
    vec3 shown = color * scale;
    float peak = max(max(shown.r, shown.g), shown.b);
    if (peak <= HIGHLIGHT_KNEE) {
        return color;
    }
    float over = (peak - HIGHLIGHT_KNEE) / (1.0 - HIGHLIGHT_KNEE);
    float eased = HIGHLIGHT_KNEE + (1.0 - HIGHLIGHT_KNEE) * over / (1.0 + over);
    float white = 1.0 - 1.0 / max(peak, 1.0);
    return eased * mix(shown / peak, vec3(1.0), white) / scale;
}

// How slowly light added by addHighlight nears full: the smaller, the more of its range shows.
// The Sun's glitter on the sea runs to a thousand times what the screen can show; at 0.4, ten
// times that room fills three quarters of it, a hundred times nine tenths.
const float HIGHLIGHT_SPREAD = 0.4;

// Adds light far brighter than the screen can show (the Sun's glitter on the sea) to
// a color already brought within it (skyHighlights): each channel fills the room left above
// the color, as it is where the light is faint and nearing full over a few powers of ten, so
// the light keeps its color where it is faint and the glitter's blobs keep their shading,
// rather than stopping flat at full. The renderer's exposure, applied after this, is taken
// into account.
vec3 addHighlight(vec3 color, vec3 light) {
#ifdef TONE_MAPPING
    float scale = toneMappingExposure;
#else
    float scale = 1.0;
#endif
    vec3 room = max(1.0 - color * scale, 1e-4);
    vec3 fill = 1.0 - pow(1.0 + max(light, 0.0) * scale / (room * HIGHLIGHT_SPREAD), vec3(-HIGHLIGHT_SPREAD));
    return color + room * fill / scale;
}
