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
 * On devices that can afford it (SEA_SHAPED, which skyDome.js sets on all but phones and
 * Safari), the longest of the waves also raise the surface into shapes. The line of sight is
 * followed down onto the surface they make (seaSurfaceRange): so the crests stand up from the
 * water, hide the troughs behind them, and pass in front of one another as they run, and the
 * water is read where the line of sight really meets it. Light that the low Sun sends through
 * the thin tops of those waves shows as a glow of the water's own color in the crests (seaLight).
 * On the rest the surface stays level and only its tilt is drawn, as above.
 *
 * On those devices, too (SEA_RIPPLE_OCTAVES), the shortest ripples, under a couple of meters,
 * are not waves but a few octaves of a random pattern (rippleNoise) drifting downwind, and the
 * crests of the waves are bent a little, differently from place to place (seaBend). Straight
 * crests that run on unchanged to the horizon, and a few short waves crossing, both show as a
 * pattern that repeats across the whole sea, which the eye picks out at once.
 *
 * The air between the water and the eye, and the shadows of the land on it, are the ground's:
 * the sea is handed its light and handed back to be seen through the same haze as the land.
 */

// How many waves are added up (skyDome.js sets it, and fewer on phones)
#ifndef SEA_WAVES
#define SEA_WAVES 12
#endif
// How many of them, the longest, have narrow crests; the rest are sines (CRESTED_WAVE_COUNT in
// sea.js). A ripple only a few pixels long with a narrow crest draws a thin bright line, and a
// few such lines crossing draw a net of diamonds.
#ifndef SEA_CRESTED_WAVES
#define SEA_CRESTED_WAVES 8
#endif

uniform sampler2D terrainWater;   // how much of each pixel of the land's picture is sea (Observer.land)
uniform float seaInView;          // 1 where that picture has sea in it, 0 where there is none to look for
uniform vec4 seaWaves[SEA_WAVES]; // the waves: wave vector east and north (radians per m), frequency (radians per s), height (m) (sea.js)
uniform float seaTime;            // seconds on the wall clock, within the time the waves repeat in
uniform vec3 seaColor;            // the share of the daylight on the sea that comes back up out of it
uniform float seaRipples;         // the mean square slope of the ripples too small to draw
uniform vec3 seaCrestColor;       // the light of the low Sun through the tops of the waves, against the sunlight (SEA_SHAPED)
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
// The slope of a sine as steep as that, against its height times its wave number:
// sqrt(2 CREST_SLOPE), a sine's mean square slope being half its steepest
const float SINE_SLOPE = 0.46396;
// How far each wave carries the shorter ones along with it, in heights of the wave
const float WAVE_DRAG = 1.5;
// The share of light that water mirrors when it falls square on
const float WATER_MIRROR = 0.02;
// The mean of exp(sin(phase) - 1) over a wave, I0(1) / e, I0 being the modified Bessel
// function: taken off each wave's height so the sea's mean level stays at sea level
const float CREST_MEAN = 0.46576;
// Meters to a scene unit
const float SEA_METERS = 6371000.0;

#ifdef SEA_SHAPED
// How many of the waves, the longest, raise the surface (the shorter ones are a few
// centimeters high at most, and only tilt it)
#ifndef SEA_SHAPED_WAVES
#define SEA_SHAPED_WAVES 8
#endif
// Steps down through the layer of water the waves stand in, and steps to close in on the
// surface once a step has gone under it
#ifndef SEA_MARCH_STEPS
#define SEA_MARCH_STEPS 12
#endif
#ifndef SEA_REFINE_STEPS
#define SEA_REFINE_STEPS 4
#endif
// The waves are followed onto only where they stand at least this much of a pixel high on
// the screen; beyond, the line of sight meets the level sea, as on phones
const float SEA_SHAPE_PIXELS = 0.25;
#endif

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

// How much a wave of this wave vector keeps of its height, averaged over the footprint of a
// pixel `across` wide and `along` long (m), along the way `ahead` (see seaLight)
float waveKeep(vec2 wave, vec2 ahead, float along, float across) {
    float turnAlong = dot(wave, ahead) * along;
    float turnAcross = (wave.x * ahead.y - wave.y * ahead.x) * across;
    return exp(-0.5 * (turnAlong * turnAlong + turnAcross * turnAcross));
}

#ifdef SEA_RIPPLE_OCTAVES
// The octaves of the ripples' pattern (sea.js), longest first: east and north, the axis of
// the octave's pattern, which it drifts along, in cells of the pattern per meter; how far it
// has drifted (cells, within RIPPLE_PERIOD); and its height (m)
uniform vec4 seaRippleOctaves[SEA_RIPPLE_OCTAVES];
// The pattern repeats after this many cells, so its drift can be handed over without growing
// large: far more than the eye could match up
const float RIPPLE_PERIOD = 1024.0;
// The mean square slope of rippleNoise, for cells 1 long (RIPPLE_SLOPE in sea.js)
const float RIPPLE_SLOPE = 0.5201;
// The wave number (radians per cell) the pattern's slopes are filtered as having: most of
// them are in waves about 1.7 cells long
const float RIPPLE_NUMBER = 4.0;
// The crests of the waves are moved up to about this far (m) either way, by an amount that
// changes over about SEA_BEND_SIZE (m), so they curve gently instead of running straight
const float SEA_BEND = 30.0;
const float SEA_BEND_SIZE = 200.0;

// Two numbers between -1 and 1 that look random, for a cell of the pattern
vec2 rippleHash(vec2 cell) {
    cell = mod(cell, RIPPLE_PERIOD);
    vec3 p = fract(vec3(cell.xyx) * vec3(0.1031, 0.1030, 0.0973));
    p += dot(p, p.yzx + 33.33);
    return fract((p.xx + p.yz) * p.zy) * 2.0 - 1.0;
}

// A smooth random pattern (gradient noise) at p, in cells, and its slope: the pattern, then
// its rate of change along x and y. It is near 0 on average, and has no direction to it.
vec3 rippleNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = p - i;
    vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    vec2 du = 30.0 * f * f * (f * (f - 2.0) + 1.0);
    vec2 ga = rippleHash(i);
    vec2 gb = rippleHash(i + vec2(1.0, 0.0));
    vec2 gc = rippleHash(i + vec2(0.0, 1.0));
    vec2 gd = rippleHash(i + vec2(1.0, 1.0));
    float va = dot(ga, f);
    float vb = dot(gb, f - vec2(1.0, 0.0));
    float vc = dot(gc, f - vec2(0.0, 1.0));
    float vd = dot(gd, f - vec2(1.0, 1.0));
    float k = va - vb - vc + vd;
    vec2 slope = ga + u.x * (gb - ga) + u.y * (gc - ga) + u.x * u.y * (ga - gb - gc + gd)
               + du * (u.yx * k + vec2(vb, vc) - va);
    return vec3(va + u.x * (vb - va) + u.y * (vc - va) + u.x * u.y * k, slope);
}

// How far (m, east and north) the waves are read away from `place` (m), which bends their
// crests; and the rate that changes at, along east (alongEast: how the eastward and northward
// moves change going east) and along north (alongNorth)
vec2 seaBend(vec2 place, out vec2 alongEast, out vec2 alongNorth) {
    vec3 east = rippleNoise(place / SEA_BEND_SIZE + vec2(17.0, 3.0));
    vec3 north = rippleNoise(place / SEA_BEND_SIZE + vec2(-40.0, 71.0));
    alongEast = (SEA_BEND / SEA_BEND_SIZE) * vec2(east.y, north.y);
    alongNorth = (SEA_BEND / SEA_BEND_SIZE) * vec2(east.z, north.z);
    return SEA_BEND * vec2(east.x, north.x);
}
#endif

#ifdef SEA_SHAPED
// The line of sight's range (scene units) once it has fallen `drop` (scene units) below the
// eye, on the curve the sea is on (as seaDistance): the furthest it reaches if it never does
float seaReach(float mu, float drop) {
    float radius = earthRadius * SEA_REFRACTION;
    float grazing = sqrt(max(mu * mu - 2.0 * drop * (1.0 - mu * mu) / radius, 0.0));
    return min(2.0 * drop / max(grazing - mu, 1e-9), 2.0 * sqrt(2.0 * drop * radius));
}

// The height (m) of the surface the longest waves make, `range` (scene units) along the line
// of sight: each wave carried along by the longer ones, as in seaLight, whose sum this is the
// first part of. `heights` are the waves' heights as drawn about there, each flattened by the
// footprint of a pixel (seaSurfaceRange); `bend` is how far the waves are read away (seaBend).
float seaHeight(vec2 heading, float range, float heights[SEA_SHAPED_WAVES], vec2 bend) {
    vec2 place = range * (SEA_METERS / earthRadius) * heading + bend;
    float height = 0.0;
    for (int i = 0; i < SEA_SHAPED_WAVES; i++) {
        vec4 wave = seaWaves[i];
        float phase = dot(wave.xy, place) - wave.z * seaTime;
        float crest = exp(sin(phase) - 1.0);
        height += heights[i] * (crest - CREST_MEAN);
        place -= wave.xy * (WAVE_DRAG * heights[i] * crest * cos(phase) / dot(wave.xy, wave.xy));
    }
    return height;
}

/* Where the line of sight meets the waves (its range, scene units), for one that meets the
 * level sea at flatRange. mu, heading, grazing and pixelAngle are as seaLight has them.
 *
 * The waves stand in a layer from the highest their crests can reach down to the lowest of
 * their troughs. The line of sight is followed down through that layer in even steps of
 * height (so a step is short looking down and long looking out, as the waves it passes over
 * are drawn smaller), and where a step has gone under the surface, the two ends of it are
 * closed in on. A crest thinner than a step can be stepped over, but by then it is only a few
 * pixels high. Where even the longest waves are flattened, or stand less than a fraction of a
 * pixel high on the screen, the level sea is met, as without SEA_SHAPED. */
float seaSurfaceRange(float mu, vec2 heading, float flatRange, float grazing, float pixelAngle) {
    vec2 ahead = heading / max(length(heading), 1e-6);
    float meters = flatRange * (SEA_METERS / earthRadius);
    float across = WAVE_FILTER * meters * pixelAngle;
    float along = across / max(grazing, 1e-4);
    // the highest and lowest the waves reach, and how tall they stand at the level sea
    // (each wave flattened as it is at the level sea: the line of sight meets the waves near
    // there, and how much is kept changes little over the few steps between)
    float heights[SEA_SHAPED_WAVES];
    float top = 0.0;
    float bottom = 0.0;
    float shown = 0.0;
    for (int i = 0; i < SEA_SHAPED_WAVES; i++) {
        vec4 wave = seaWaves[i];
        heights[i] = wave.w * waveKeep(wave.xy, ahead, along, across);
        top += heights[i] * (1.0 - CREST_MEAN);
        bottom += heights[i] * (CREST_MEAN - 0.13534);
        shown += heights[i];
    }
    if (shown < SEA_SHAPE_PIXELS * pixelAngle * meters) {
        return flatRange;
    }
    // (the waves are bent by about the same over the few meters the line of sight is followed)
    vec2 bend = vec2(0.0);
#ifdef SEA_RIPPLE_OCTAVES
    vec2 alongEast;
    vec2 alongNorth;
    bend = seaBend(meters * heading, alongEast, alongNorth);
#endif
    float toScene = earthRadius / SEA_METERS;
    float eye = eyeHeight * (SEA_METERS / earthRadius);
    float near = seaReach(mu, max(eye - top, 0.01) * toScene);
    float far = seaReach(mu, (eye + bottom) * toScene);
    if (far <= near) {
        return flatRange;
    }
    // how far the line of sight is above the waves, at a step down to height z (m)
    float before = near;
    float above = min(top, eye - 0.01) - seaHeight(heading, near, heights, bend);
    for (int i = 1; i <= SEA_MARCH_STEPS; i++) {
        float z = top - (top + bottom) * float(i) / float(SEA_MARCH_STEPS);
        float range = i == SEA_MARCH_STEPS ? far : seaReach(mu, (eye - z) * toScene);
        float under = z - seaHeight(heading, range, heights, bend);
        if (under <= 0.0) {
            // under the surface: close in on it between the last step and this one, by where
            // the line between the two heights above it crosses (false position, the Illinois
            // way: an end that stays put twice has its height halved, so both ends close in).
            // Halving the step instead leaves the range a centimeter or so out after a few
            // steps, which moves the ripples read there by a good part of their length: they
            // show broken along every line where the step that first goes under changes.
            float lo = before;
            float hi = range;
            int kept = 0;
            for (int j = 0; j < SEA_REFINE_STEPS; j++) {
                float mid = (lo * under - hi * above) / min(under - above, -1e-9);
                float meet = mu * mid + mid * mid * (1.0 - mu * mu) / (2.0 * earthRadius * SEA_REFRACTION);
                float gap = eye + meet * (SEA_METERS / earthRadius) - seaHeight(heading, mid, heights, bend);
                if (gap <= 0.0) {
                    hi = mid;
                    under = gap;
                    above *= kept < 0 ? 0.5 : 1.0;
                    kept = -1;
                } else {
                    lo = mid;
                    above = gap;
                    under *= kept > 0 ? 0.5 : 1.0;
                    kept = 1;
                }
            }
            return (lo * under - hi * above) / min(under - above, -1e-9);
        }
        before = range;
        above = under;
    }
    // (only a line of sight that passes over the sea's horizon before it gets that low)
    return flatRange;
}
#endif

// The share of light that water mirrors, falling on it at an angle whose cosine is cosTheta
// from square on: Schlick's close fit to Fresnel's
float waterMirror(float cosTheta) {
    return WATER_MIRROR + (1.0 - WATER_MIRROR) * pow(1.0 - clamp(cosTheta, 0.0, 1.0), 5.0);
}

// How much of the water the waves in front hide, seen from (or lit from) a direction cosTheta
// from straight up off the level sea, for faces leaning every way by `rough` (their mean
// square slope): Smith's Lambda, of which the share left showing is 1 / (1 + Lambda). Nothing
// hidden from high up, more the lower the line, and all of it from level. This is Walter et
// al.'s (2007) close fit to it for Beckmann's spread of slopes.
float seaHidden(float cosTheta, float rough) {
    float c = clamp(cosTheta, 1e-4, 1.0);
    float a = c / (sqrt(rough) * sqrt(1.0 - c * c));
    if (a >= 1.6) {
        return 0.0;
    }
    return (1.0 - 1.259 * a + 0.396 * a * a) / (3.535 * a + 2.181 * a * a);
}

// The light of a small source (the Sun, the Moon) toward toLight that the sea sends along
// dir, as a multiple of what a white surface square to the source would: the share of the
// water's faces that are turned to mirror the source to the eye (the faces lean every way,
// by `rough`, their mean square slope, about `normal`), times how much water mirrors at that
// angle (Fresnel's, for the angle on the face itself), times the share of those faces that
// are both lit and seen past the waves in front (Smith's, for the two at once, about the
// level sea, `up`: the waves drawn and the ripples within them shade one another as the one
// field of slopes they are, rather than a wave's back going dark all at once where it turns
// from the Sun), over how far the faces are turned edge on to the eye. This is the Cox and
// Munk (1954) sun glitter: low, the faces that would mirror the Sun are mostly in the shadow
// of the waves in front of them, so a setting Sun's path dims and narrows as it nears the
// horizon, and goes out as the Sun reaches it.
//
// The shadows are cast by all the sea's slopes (`slopes`, its whole mean square slope): no
// wave is drawn standing between the water and the Sun, the longest included. What hides
// the water from the eye is every wave the line of sight doesn't stop on (`masking`): all
// but the ones raised into shapes, where they are. Out toward the horizon the faces are seen
// ever more edge on, and the share of them hidden grows as fast: the two cancel, and the
// glitter there is as bright as the water mirrors, which is brightest of all under the Sun.
// (Off a face drawn turned from the eye, which the waves' filtering can leave, the glitter
// goes by the level sea's angle to the eye, and so stays as the faces about it have it.)
float seaGlint(vec3 dir, vec3 toLight, vec3 normal, vec3 up, float rough, float masking, float slopes) {
    vec3 halfway = normalize(toLight - dir);
    float turned = dot(normal, halfway);
    if (turned <= 0.0) {
        return 0.0;
    }
    float turned2 = turned * turned;
    float faces = exp((turned2 - 1.0) / (turned2 * rough)) / (rough * turned2 * turned2);
    float mirror = waterMirror(dot(-dir, halfway));
    float level = max(dot(up, -dir), 1e-4);
    float shown = 1.0 / (1.0 + seaHidden(dot(up, toLight), slopes) + seaHidden(level, masking));
    return mirror * faces * shown / (4.0 * max(dot(normal, -dir), level));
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
    float meters = range * (SEA_METERS / earthRadius);
    vec2 ahead = heading / max(length(heading), 1e-6);
    vec2 place = meters * heading;
    float across = WAVE_FILTER * meters * pixelAngle;
    float along = across / max(grazing, 1e-4);
#ifdef SEA_RIPPLE_OCTAVES
    // (the waves are read a little way off, which bends their crests)
    vec2 alongEast;
    vec2 alongNorth;
    place += seaBend(place, alongEast, alongNorth);
#endif

    // The slope of the surface, from the waves that show at this distance, and the roughness
    // of those that don't. A wave averaged over a pixel (a Gaussian this wide) keeps about
    // exp(-phase^2 / 2) of its height, where `phase` is how far it turns across the pixel.
    // The waves come longest first, and each moves the place the shorter ones are read at.
    // (and, where the waves are shapes, the height of the water, which is what the light
    // through the crests goes by, against the highest the crests reach)
    // (and the mean square slope of all of them, drawn or not, which is what shades the water
    // from the Sun; and of those the line of sight doesn't stop on, which hide the water from
    // the eye: all but the waves raised into shapes, where they are, which stand in its way
    // themselves. See seaGlint, and `seen` below.)
    vec2 slope = vec2(0.0);
    float rough = seaRipples;
    float slopes = seaRipples;
    float masking = seaRipples;
#ifdef SEA_RIPPLE_OCTAVES
    // (the ripples are read where the waves start, not carried along by them: carried, they
    // bunch up on the crests far finer than a pixel and show as streaks along them)
    vec2 ripplePlace = place;
#endif
#ifdef SEA_SHAPED
    float height = 0.0;
    float highest = 0.0;
#endif
    for (int i = 0; i < SEA_WAVES; i++) {
        vec4 wave = seaWaves[i];
        float keep = waveKeep(wave.xy, ahead, along, across);
        float phase = dot(wave.xy, place) - wave.z * seaTime;
        // the height is exp(sin(phase) - 1), or a sine for the short ones: this is its slope
        // along the wave
        float crest = exp(sin(phase) - 1.0);
        float steep = wave.w * keep * cos(phase) * (i < SEA_CRESTED_WAVES ? crest : SINE_SLOPE);
#ifdef SEA_SHAPED
        if (i < SEA_SHAPED_WAVES) {
            height += wave.w * keep * (crest - CREST_MEAN);
            highest += wave.w * (1.0 - CREST_MEAN);
        }
#endif
        slope += wave.xy * steep;
        float number2 = dot(wave.xy, wave.xy);
        place -= wave.xy * (WAVE_DRAG * steep / number2);
        float waveSlope = CREST_SLOPE * number2 * wave.w * wave.w;
        rough += waveSlope * (1.0 - keep * keep);
        slopes += waveSlope;
#ifdef SEA_SHAPED
        // (of a wave raised into shapes, only the part faded out, too small to stand up)
        masking += i < SEA_SHAPED_WAVES ? waveSlope * (1.0 - keep * keep) : waveSlope;
#else
        masking += waveSlope;
#endif
    }
#ifdef SEA_RIPPLE_OCTAVES
    // The bend tilts the waves as well as moving them: the slope of a wave read at place +
    // bend(place), going east, is its slope there times how much going east moves the place
    // it is read at, east and north
    slope += vec2(dot(slope, alongEast), dot(slope, alongNorth));
    // The ripples: each octave of the pattern, faded as the waves are (by how far it turns
    // across the pixel's footprint, whichever way is the more), and its slope added
    for (int o = 0; o < SEA_RIPPLE_OCTAVES; o++) {
        vec4 octave = seaRippleOctaves[o];
        vec2 axis = octave.xy;
        vec2 side = vec2(-axis.y, axis.x);
        float keep = min(waveKeep(axis * RIPPLE_NUMBER, ahead, along, across),
                         waveKeep(side * RIPPLE_NUMBER, ahead, along, across));
        float octaveSlope = RIPPLE_SLOPE * dot(axis, axis) * octave.w * octave.w;
        rough += octaveSlope * (1.0 - keep * keep);
        slopes += octaveSlope;
        masking += octaveSlope;
        if (keep > 0.01) {
            // (each octave on its own part of the pattern)
            vec3 ripple = rippleNoise(vec2(dot(axis, ripplePlace) + octave.z, dot(side, ripplePlace)) + 131.0 * float(o));
            slope += (octave.w * keep) * (ripple.y * axis + ripple.z * side);
        }
    }
#endif
    vec3 normal = normalize(up - slope.x * observerEast - slope.y * observerNorth);

    // Of faces leaning every way, the eye sees most of those turned toward it, the more so
    // the lower it looks: at the horizon the sea is all near faces of waves. `seen` is the
    // lean of the faces seen, on average, which is what the sky is mirrored in. That goes for
    // the waves drawn as well as those too small to: drawn on the level sea, the far side of
    // a wave shows where the wave in front would hide it, and mirrors the low sky over the
    // horizon, which is brighter and, at sunset, warmer than what the near sides do. (The
    // waves raised into shapes hide what is behind them themselves.)
    vec3 toward = -(ahead.x * observerEast + ahead.y * observerNorth);
    float lean = 0.5 * masking / (max(dot(-dir, normal), 0.0) + 0.8 * sqrt(0.5 * masking));
    vec3 seen = normalize(normal + lean * toward);
    float cosView = max(dot(-dir, seen), 0.05);
    float mirror = waterMirror(cosView);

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
#ifdef SEA_SHAPED
        // The low Sun's light through the thin tops of the waves between it and the eye: the
        // water's own color, lit from behind, in the upper part of each crest, most looking
        // toward the Sun, and gone as the Sun climbs and its light goes down into the sea
        // instead of across it
        float tops = smoothstep(0.3, 0.9, height / max(highest, 1e-4));
        float behind = 0.5 + 0.5 * dot(dir, sunDirection);
        float lowSun = 1.0 - smoothstep(0.1, 0.6, max(muSun, 0.0));
        behind *= behind;
        light += (1.0 - mirror) * seaCrestColor * sunColor * sunlight * (tops * behind * behind * lowSun);
#endif
    }
    // with the glow of the night sky, mirrored like the rest, which is all there is at night
    vec3 shown = skyHighlights((light + mirror * nightSky) * skyExposure);

    // The glitter is added after the highlights are brought in, like the Sun's disk in the
    // sky (skyDomeFragment.glsl), so a low Sun's path keeps its color
    vec3 glitter = vec3(0.0);
    if (sunlight != vec3(0.0)) {
        glitter = sunlight * sunColor * seaGlint(dir, sunDirection, normal, up, rough, masking, slopes);
    }
    if (moonlight > 0.0) {
        float muMoon = dot(moonDirection, up);
        if (muMoon > 0.0) {
            glitter += moonlight * exp(-extinction(airColumnsAt(0.0, muMoon)))
                     * seaGlint(dir, moonDirection, normal, up, rough, masking, slopes);
        }
    }
    return addHighlight(shown, glitter * skyExposure);
}
