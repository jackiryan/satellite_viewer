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
 *
 * Where the device can draw into a table of half floats (SKY_TABLE), the sky's light is worked
 * out once a frame across the spectrum, rather than in the screen's three colors, into a table
 * of lines of sight (skyTableFragment.glsl), and skyFromGround() reads it: in three colors, the
 * sky of a low Sun comes out with a green band between the gold and the blue, and its horizon
 * as orange far from the Sun as under it (spectrum.js). Without, it adds up the air for each
 * pixel in three colors, as described below. Either way the sunlight that gets through the
 * air is the spectrum's (sunThrough).
 */
#include ../common/atmosphere.glsl;

#ifndef SKY_SAMPLES
#define SKY_SAMPLES 16
#endif

uniform vec3 observerUp;   // the zenith at the observer, in the scene
uniform float skySaturation; // saturation of the air's light about its luminance (skyDome.js)
uniform float sunlitAir;   // 1 while sunlight reaches any of the air that is seen, 0 deep in the night, when the shaders skip adding it up (skyDome.js)
uniform float sunSkyline;  // the sine of the altitude of the observer's horizon in the Sun's direction
uniform vec4 moonSphere;   // the Moon's center and radius in the scene, which can cover the Sun
uniform float daylight;    // 0 draws the sky and the ground as at night, for "Hide Daylight"
uniform float skyExposure; // the eye's adaptation, on top of the renderer's exposure (skyDome.js)

uniform sampler2D sunlightTable; // the color of the sunlight that gets through the air, by its air columns (spectrum.js)
uniform vec3 sunlightTableShape; // its scales for the two columns, and its size (SUNLIGHT_SCALE, SUNLIGHT_TABLE_SIZE)

// The Sun's angular radius (radians), over which it goes behind the observer's skyline
const float SUN_RADIUS = 0.00465;

// The share of the Sun's light, in each of the screen's colors, that gets through these air
// columns (as airColumns() measures them): worked out across the spectrum (spectrum.js), which
// keeps the setting Sun's light golden through more air than three colors do
vec3 sunThrough(vec2 columns) {
    vec2 at = columns / (columns + sunlightTableShape.xy);
    return textureLod(sunlightTable, (at * (sunlightTableShape.z - 1.0) + 0.5) / sunlightTableShape.z, 0.0).rgb;
}

// The renderer's exposure, applied after the shaders' own colors (as the screen shows them,
// 1 being full, once multiplied by it)
float toneMappingScale() {
#ifdef TONE_MAPPING
    return toneMappingExposure;
#else
    return 1.0;
#endif
}

// How bright each channel looks (Rec. 709 luminance)
const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

// Angle (radians) between two unit vectors, accurate for small angles
float angleBetween(vec3 a, vec3 b) {
    return atan(length(cross(a, b)), dot(a, b));
}

// How near white a light is, 0 to 1: 1 where its weakest channel is at least half its
// strongest (sunlight from about 12 degrees up, after the air: 1, 0.79, 0.49), 0 where it is
// a fifth or less (the Sun below about 5 degrees: 1, 0.61, 0.22 there; 1, 0.29, 0.02 at 1)
float lightWhiteness(vec3 light) {
    float strongest = max(max(light.r, light.g), light.b);
    float weakest = min(min(light.r, light.g), light.b);
    return smoothstep(0.2, 0.5, weakest / max(strongest, 1e-6));
}

// Sunlight scattered toward an observer at `origin` (on the ground) along dir, which must point
// at or above the horizon, in radiance units (a white Lambertian surface under the overhead sun
// is 1), with the multiple-scattering boost; and in `transmittance`, the fraction of the light
// from beyond the atmosphere that gets through (the light of the stars and the Moon).
#ifdef SKY_TABLE
uniform sampler2D skyTable;   // the sky's light, without its phase functions (skyTableFragment.glsl)
uniform vec2 skyTableSize;    // its azimuths and elevations (it is twice as wide: the haze's half after the air's)

// (from the table, for the observer, whichever origin: the line of sight's elevation and its
// azimuth from the Sun's find the light of the air molecules and of the haze along it, and
// their phase functions for its angle from the Sun weigh the two)
vec3 skyFromGround(vec3 origin, vec3 dir, out vec3 transmittance) {
    transmittance = sunThrough(airColumns(origin, dir));
    float mu = clamp(dot(dir, observerUp), 0.0, 1.0);
    vec3 toSun = sunDirection - dot(sunDirection, observerUp) * observerUp;
    vec3 across = dir - dot(dir, observerUp) * observerUp;
    float cosAzimuth = dot(across, toSun) / max(length(across) * length(toSun), 1e-12);
    vec2 at = vec2(acos(clamp(cosAzimuth, -1.0, 1.0)) / PI, sqrt(asin(mu) / (0.5 * PI)));
    at = at * (skyTableSize - 1.0) + 0.5;
    vec2 scale = 1.0 / vec2(2.0 * skyTableSize.x, skyTableSize.y);
    vec3 molecules = textureLod(skyTable, at * scale, 0.0).rgb;
    vec3 haze = textureLod(skyTable, (at + vec2(skyTableSize.x, 0.0)) * scale, 0.0).rgb;
    float cosTheta = dot(dir, sunDirection);
    vec3 color = (PI * rayleighPhase(cosTheta) * molecules + mieAlbedo * PI * miePhase(cosTheta) * haze)
               * sunColor / skyExposure;
    float luminance = dot(color, LUMA);
    return max(mix(vec3(luminance), color, skySaturation), 0.0);
}
#else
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
    vec3 color = inscatter * sunColor * (1.0 + multipleScattering * (1.0 - prevT));
    transmittance = sunThrough(columnsToSpace);
    float luminance = dot(color, LUMA);
    return max(mix(vec3(luminance), color, skySaturation), 0.0);
}
#endif

// The sky's highlights ease off from this share of what the screen can show (skyHighlights)
const float HIGHLIGHT_KNEE = 0.6;

// Brings colors of the sky that would go past what the screen can show back within it: the
// brightest channel eases off above HIGHLIGHT_KNEE and only nears full, and as the light goes
// past full the others rise toward it, so the bright sky around the Sun and along the horizon
// turns white, as it looks to the eye, rather than the flat cyan that clipping each channel on
// its own gives, and it still brightens toward the Sun rather than stopping in a flat patch of
// white. Light deep in a warm color, as around the Sun as it sets, goes only part of the way
// (SKY_DEEP_WHITE), to a pale orange, so the sky there stays the color of the low Sun in it;
// the day's blue sky, and the sky around the Sun from about 12 degrees up, go all the way.
// But light so bright that even its weakest color is past full goes white whatever its color
// (SKY_DAZZLE: as that goes from half of full to eight times it), as the blaze around a Sun
// still too bright to look at does to the eye and to a camera, through gold and yellow where
// the blue is still within what can be shown: it is only once the Sun is low enough to look at that the
// sky around it is orange. color is the sky's light after the sky's exposure; the renderer's
// exposure, applied after this, is taken into account.
const float SKY_DEEP_WHITE = 0.35;
const vec2 SKY_DAZZLE = vec2(0.5, 8.0);
vec3 skyHighlights(vec3 color) {
    float scale = toneMappingScale();
    vec3 shown = color * scale;
    float peak = max(max(shown.r, shown.g), shown.b);
    if (peak <= HIGHLIGHT_KNEE) {
        return color;
    }
    float over = (peak - HIGHLIGHT_KNEE) / (1.0 - HIGHLIGHT_KNEE);
    float eased = HIGHLIGHT_KNEE + (1.0 - HIGHLIGHT_KNEE) * over / (1.0 + over);
    float deep = (1.0 - lightWhiteness(shown)) * smoothstep(0.0, 0.2, (shown.r - shown.b) / peak)
               * (1.0 - smoothstep(SKY_DAZZLE.x, SKY_DAZZLE.y, min(min(shown.r, shown.g), shown.b)));
    float white = (1.0 - 1.0 / max(peak, 1.0)) * mix(1.0, SKY_DEEP_WHITE, deep);
    return eased * mix(shown / peak, vec3(1.0), white) / scale;
}

// The sky's light (before exposure) in the color the screen shows it in (skyHighlights), at its
// own brightness: the sky as the sea mirrors it (sea.glsl). Fresnel's mirror takes nothing
// from one color more than another, so what the water mirrors is the color of the sky over it,
// as the eye sees it, dimmed; mirrored in the light's own color instead, a bright sky that is
// shown pale (past full, toward white) comes back a few times dimmer, below full, and a deeper
// blue than any of the sky that is shown over it.
vec3 skyShownColor(vec3 light) {
    vec3 shown = skyHighlights(light * skyExposure);
    return shown * (dot(light, LUMA) / max(dot(shown, LUMA), 1e-12));
}

// How slowly light added by addHighlight nears full: the smaller, the more of its range shows.
// The Sun's glitter on the sea runs to a thousand times what the screen can show; at 0.4, ten
// times that room fills three quarters of it, a hundred times nine tenths.
const float HIGHLIGHT_SPREAD = 0.4;
// Light added by addHighlight goes white when it is near white itself, bright in every color,
// as the eye sees the midday Sun, its glare and its glitter (lightWhiteness); as its
// brightness (luminance) goes up to WHITE_LIGHT times what the screen can show; and as even
// its weakest color goes past full, as the sky's does (SKY_DAZZLE). The setting Sun, whose
// blue and much of whose green the air has taken out, keeps its orange however far its red
// goes past full, as it does to the eye, rather than turning white where each channel is cut
// off on its own; but its glitter a little before, where the water mirrors a good part of a
// Sun still too bright to look at, is a white blaze.
const float WHITE_LIGHT = 100.0;

// Adds light far brighter than the screen can show (the Sun's disk, its glitter on the sea)
// to a color already brought within it (skyHighlights), so that the light keeps its shading,
// nearing full over a few powers of ten rather than stopping flat at it. The light can go two
// ways at once: keeping its color, the brightest channel of the sum filling the room left
// above the color, and the rest kept in step with it; and going white, each channel filling
// its own room. It goes the second way the whiter and the brighter it is: or the brighter
// `dazzle` is, where the light is the edge of something brighter, which goes as that does
// (the glints on the sea, seaSparkle).
// The renderer's exposure, applied after this, is taken into account.
vec3 addHighlight(vec3 color, vec3 light, vec3 dazzle) {
    float scale = toneMappingScale();
    vec3 shown = color * scale;
    vec3 lit = max(light, 0.0) * scale;
    vec3 bright = max(dazzle, 0.0) * scale;
    // each channel to its own full: white
    vec3 room = max(1.0 - shown, 1e-4);
    vec3 white = shown + room * (1.0 - pow(1.0 + lit / (room * HIGHLIGHT_SPREAD), vec3(-HIGHLIGHT_SPREAD)));
    // the sum kept in its color: only its brightest channel nears full
    vec3 total = shown + lit;
    float base = max(max(shown.r, shown.g), shown.b);
    float peak = max(max(total.r, total.g), total.b);
    float top = max(1.0 - base, 1e-4);
    float eased = base + top * (1.0 - pow(1.0 + (peak - base) / (top * HIGHLIGHT_SPREAD), -HIGHLIGHT_SPREAD));
    vec3 kept = total * (eased / max(peak, 1e-6));
    float whiten = max(max(lightWhiteness(bright), clamp(log(max(dot(bright, LUMA), 1.0)) / log(WHITE_LIGHT), 0.0, 1.0)),
                       smoothstep(SKY_DAZZLE.x, SKY_DAZZLE.y, min(min(bright.r, bright.g), bright.b)));
    return mix(kept, white, whiten) / scale;
}

vec3 addHighlight(vec3 color, vec3 light) {
    return addHighlight(color, light, light);
}

// How much of the Sun's disk shows, 0 to 1: above the observer's skyline, and not behind the
// Moon (roughly)
float sunShowing() {
    float showing = smoothstep(sunSkyline - SUN_RADIUS, sunSkyline + SUN_RADIUS, dot(sunDirection, observerUp));
    if (moonSphere.w > 0.0) {
        vec3 toMoon = moonSphere.xyz - cameraPosition;
        float moonRadius = asin(min(moonSphere.w / length(toMoon), 1.0));
        showing *= clamp((angleBetween(sunDirection, normalize(toMoon)) - moonRadius + SUN_RADIUS)
                         / (2.0 * SUN_RADIUS), 0.0, 1.0);
    }
    return showing;
}

// The glare of the eye: light that its lens and the fluid inside it scatter from a source far
// brighter than everything else, which veils whatever is seen near it. CIE's disability glare
// (Vos 2003) puts it at 10 / theta^2 of the source's light falling on the eye, per steradian,
// theta in degrees, from a tenth of a degree out to tens of degrees: this is 10 in radians.
const float EYE_GLARE = 10.0 * (PI / 180.0) * (PI / 180.0);
// The share of that drawn. All of it, around a Sun a few degrees up, would wash the sky white
// for twenty degrees around, which is how the eye feels it rather than what it makes out when
// it looks; this is about what a camera's lens scatters, which shows the Sun as a blaze a few
// degrees across with the sky's colors around it.
const float GLARE_SHARE = 0.015;

// The Sun's glare, `fromSun` (radians) from it, as light seen there (in the sky's radiance
// units, before exposure): its light at the eye is pi times the light that a white surface
// square to it sends back (as a white Lambertian surface under the overhead Sun is 1), through
// the air toward it. It is drawn over the sky and over the ground alike, for the Sun where it
// shows; it is spread over the Sun's own width, where the formula would run to infinity.
vec3 sunGlare(float fromSun) {
    float showing = sunShowing() * daylight;
    if (showing <= 0.0) {
        return vec3(0.0);
    }
    vec3 through = sunThrough(airColumnsAt(0.0, max(dot(sunDirection, observerUp), 0.0)));
    return sunColor * through * (showing * GLARE_SHARE * EYE_GLARE * PI / (fromSun * fromSun + SUN_RADIUS * SUN_RADIUS));
}

#ifdef CLOUDS
#include ./clouds.glsl;
#endif
