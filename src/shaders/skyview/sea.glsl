/* sea.glsl - the sea, for the ground of the sky view (groundFragment.glsl).
 *
 * Where the land's picture says the ground is sea (src/terrainSea.js finds it, and
 * src/terrainPanorama.js keeps how much of each pixel it is), the ground is drawn as water: a
 * level surface at sea level, on the same curve of the Earth as the horizon was worked out
 * over, so the sea's edge is the horizon's, dip and all. What is seen in it:
 *
 *   the sky     mirrored: the light of the air (skyFromGround.glsl) from the way a ray off
 *               the water would go, in the share that water reflects, which is a fiftieth
 *               looking straight down and nearly all at a glancing angle. So the sea is dark
 *               at one's feet, brightens toward the horizon, and takes the color of whatever
 *               sky is over it, through sunset and twilight to the faint glow of the night.
 *   the deep    the daylight that goes into the water and is scattered back up out of it,
 *               blue-green: what colors the sea where the mirror is weak.
 *   glitter     the Sun's own reflection, spread by the waves into a path of light toward it,
 *               long and narrow when the Sun is low; and the Moon's at night, far fainter.
 *
 * The waves (src/sea.js) are a sum of trains of crests, of which only the slopes are used, to
 * tilt the surface. Each has narrow crests and wide troughs, as water does, and is shifted a
 * little by the slopes of the longer waves under it, so the short ones bunch up on the faces
 * of the long ones instead of lying in straight rows. A wave is drawn only while it is wider
 * than a pixel or two on the screen: each is faded out by how far its phase turns across the
 * pixel's footprint on the water, which is long toward the horizon. What is faded out is not
 * thrown away: its share of the sea's roughness goes into the width of the glitter and the
 * blur of the mirror instead. So far water is smooth, with a broad sheen, rather than a crawl
 * of waves too fine to draw.
 *
 * The air between the water and the eye, and the shadows of the land on it, are the ground's:
 * the sea is handed its light and handed back to be seen through the same haze as the land.
 */

// How many waves are added up (skyDome.js sets it, and fewer on phones)
#ifndef SEA_WAVES
#define SEA_WAVES 12
#endif

uniform sampler2D terrainWater;   // how much of each pixel of the land's picture is sea (Observer.land)
uniform float seaInView;          // 1 where that picture has sea in it, 0 where there is none to look for
uniform vec4 seaWaves[SEA_WAVES]; // the waves: wave vector east and north (radians per m), frequency (radians per s), height (m) (sea.js)
uniform float seaTime;            // seconds on the wall clock, within the time the waves repeat in
uniform vec3 seaColor;            // the share of the daylight on the sea that comes back up out of it
uniform float seaRipples;         // the mean square slope of the ripples too small to draw
uniform vec3 moonDirection;       // unit vector toward the Moon
uniform float moonlight;          // the Moon's light on the sea against the Sun's, 0 while it is down (skyDome.js)

// The shore is drawn where half of what is seen is sea
const float SHORE = 0.5;
// The sea is on an Earth this many times larger than the scene's, as the horizon is worked out
// on one (REFRACTION in src/terrainHorizon.js): the air bends the line of sight
const float SEA_REFRACTION = 7.0 / 6.0;
// A wave fades out as its phase turns across this share of a pixel's footprint (see seaLight)
const float WAVE_FILTER = 0.6;
// The mean square slope of a wave of the shape drawn (seaLight), whose height is
// exp(sin(phase) - 1) times its `height`, for a wave vector of length 1: CREST_SLOPE in sea.js
const float CREST_SLOPE = 0.1076;
// How far each wave carries the shorter ones along with it, in heights of the wave
const float WAVE_DRAG = 1.5;
// The share of light that water mirrors when it falls square on
const float WATER_MIRROR = 0.02;

// How much of a pixel is sea, from the land's picture read there (`water`, 0 to 1) and how
// many of the picture's pixels a pixel of the screen takes in (`spread`). The picture is far
// coarser than the screen and is read through a smooth filter, so the shore is a clean line
// where it crosses SHORE, softened over a pixel of the screen.
float seaShare(float water, float spread) {
    return clamp((water - SHORE) / clamp(spread, 0.05, 1.0) + 0.5, 0.0, 1.0);
}

// How far away (scene units) the sea is along a line of sight whose direction has the sine of
// altitude mu, from eyeHeight above it; and in `grazing`, the sine of the angle at which the
// line meets the water, 0 at the sea's horizon. Lines of sight that pass over the horizon
// (where the land's horizon and this curve differ by a hair) get the horizon.
float seaDistance(float mu, out float grazing) {
    float radius = earthRadius * SEA_REFRACTION;
    grazing = sqrt(max(mu * mu - 2.0 * eyeHeight * (1.0 - mu * mu) / radius, 0.0));
    return min(2.0 * eyeHeight / max(grazing - mu, 1e-9), 2.0 * sqrt(2.0 * eyeHeight * radius));
}

// The light of a small source (the Sun, the Moon) toward toLight that the sea sends along
// dir, as a multiple of what a white surface square to the source would: the share of the
// water's faces that are turned to mirror the source to the eye (the faces lean every way,
// by `rough`, their mean square slope, about `normal`), times how much water mirrors at that
// angle. cosView is the cosine of the angle between the line of sight and the faces seen.
float seaGlint(vec3 dir, vec3 toLight, vec3 normal, float rough, float cosView) {
    vec3 halfway = normalize(toLight - dir);
    float turned = dot(normal, halfway);
    if (turned <= 0.0) {
        return 0.0;
    }
    float turned2 = turned * turned;
    float faces = exp((turned2 - 1.0) / (turned2 * rough)) / (rough * turned2 * turned2);
    float mirror = WATER_MIRROR + (1.0 - WATER_MIRROR) * pow(1.0 - max(dot(-dir, halfway), 0.0), 5.0);
    return mirror * faces / (4.0 * cosView);
}

/* The sea's light toward the eye, as the screen shows it (after the sky's exposure), before
 * the air in between.
 * dir: the line of sight; heading: its components along east and north
 * range, grazing: as seaDistance gives them; pixelAngle: the angle a pixel covers (radians)
 * up: the zenith where the line of sight meets the water; muSun: the Sun's sine of altitude there
 * sunlight: the Sun's light reaching the water there, per color: nothing in the land's shadow
 * skylight: the light of the whole sky on the water, as skyIrradiance() gives it */
vec3 seaLight(vec3 dir, vec2 heading, float range, float grazing, float pixelAngle, vec3 up, float muSun, vec3 sunlight, vec3 skylight) {
    // Where the line of sight meets the water, in meters east and north of the observer, and
    // the footprint of a pixel there: across the line of sight, and along it, where it is
    // stretched by the glancing angle
    float meters = range * (6371000.0 / earthRadius);
    vec2 ahead = heading / max(length(heading), 1e-6);
    vec2 place = meters * heading;
    float across = WAVE_FILTER * meters * pixelAngle;
    float along = across / max(grazing, 1e-4);

    // The slope of the surface, from the waves that show at this distance, and the roughness
    // of those that don't. A wave averaged over a pixel (a Gaussian this wide) keeps about
    // exp(-phase^2 / 2) of its height, where `phase` is how far it turns across the pixel.
    // The waves come longest first, and each moves the place the shorter ones are read at.
    vec2 slope = vec2(0.0);
    float rough = seaRipples;
    for (int i = 0; i < SEA_WAVES; i++) {
        vec4 wave = seaWaves[i];
        float turnAlong = dot(wave.xy, ahead) * along;
        float turnAcross = (wave.x * ahead.y - wave.y * ahead.x) * across;
        float keep = exp(-0.5 * (turnAlong * turnAlong + turnAcross * turnAcross));
        float phase = dot(wave.xy, place) - wave.z * seaTime;
        // the height is exp(sin(phase) - 1): this is its slope along the wave
        float steep = wave.w * keep * exp(sin(phase) - 1.0) * cos(phase);
        slope += wave.xy * steep;
        float number2 = dot(wave.xy, wave.xy);
        place -= wave.xy * (WAVE_DRAG * steep / number2);
        rough += CREST_SLOPE * number2 * wave.w * wave.w * (1.0 - keep * keep);
    }
    vec3 normal = normalize(up - slope.x * observerEast - slope.y * observerNorth);

    // Of faces leaning every way, the eye sees most of those turned toward it, the more so
    // the lower it looks: at the horizon the sea is all near faces of waves. `seen` is the
    // lean of the faces seen, on average, which is what the sky is mirrored in.
    vec3 toward = -(ahead.x * observerEast + ahead.y * observerNorth);
    float lean = 0.5 * rough / (max(dot(-dir, normal), 0.0) + 0.8 * sqrt(0.5 * rough));
    vec3 seen = normalize(normal + lean * toward);
    float cosView = max(dot(-dir, seen), 0.05);
    float mirror = WATER_MIRROR + (1.0 - WATER_MIRROR) * pow(1.0 - cosView, 5.0);

    vec3 light = vec3(0.0);
    // (deep in the night, and with the daylight hidden, there is no daylight to mirror or to
    // come back out of the water, and the sum over the air is skipped: see skyDome.js)
    if (sunlitAir > 0.5) {
        // The sky is mirrored blurred, by the ripples on every face, so a ray that leaves low
        // takes in sky from some way up as well: it is raised by about the width of that blur,
        // smoothly. So is one that would go down into the sea, off a face turned away: what
        // it meets is another wave, which sends it up. (Left to graze the horizon, such rays
        // draw the thin bright band of a twilight horizon as hard lines around every wave.)
        vec3 toSky = reflect(dir, seen);
        float rise = dot(toSky, up);
        toSky += (sqrt(rise * rise + rough) - rise) * up;
        // (the sky is the observer's, whose zenith is a degree or two from the far water's)
        toSky = normalize(toSky + max(0.002 - dot(toSky, observerUp), 0.0) * observerUp);
        vec3 through;
        light = mirror * skyFromGround(observerUp * earthRadius, toSky, through)
              + (1.0 - mirror) * seaColor * sunColor * (skylight + sunlight * max(muSun, 0.0));
    }
    // with the glow of the night sky, mirrored like the rest, which is all there is at night
    vec3 shown = skyHighlights((light + mirror * nightSky) * skyExposure);

    // The glitter is added after the highlights are brought in, like the Sun's disk in the
    // sky (skyDomeFragment.glsl), so a low Sun's path keeps its color
    vec3 glitter = vec3(0.0);
    if (sunlight != vec3(0.0)) {
        glitter = sunlight * sunColor * seaGlint(dir, sunDirection, normal, rough, cosView);
    }
    if (moonlight > 0.0) {
        float muMoon = dot(moonDirection, up);
        if (muMoon > 0.0) {
            glitter += moonlight * exp(-extinction(airColumnsAt(0.0, muMoon)))
                     * seaGlint(dir, moonDirection, normal, rough, cosView);
        }
    }
    return shown + glitter * skyExposure;
}
