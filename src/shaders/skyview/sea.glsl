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
 *               The Sun's is made of glints, one at every ripple turned just so: far off, a
 *               pixel takes in thousands and the path is smooth; near, and at its edges, a
 *               few, and it sparkles (seaSparkle). The Moon's, seen by the eye in the dark,
 *               is a glow.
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
uniform float moonlight;          // the Moon's light on the sea and the land against the Sun's, 0 while it is down (skyDome.js)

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
// The faces the sky is mirrored in (seaLight): their slopes either side of the mean, in
// spreads of the slopes, and their shares. Where the device can afford it (SEA_SHAPED), the
// three of Gauss and Hermite's rule, which take a Gaussian spread of slopes in exactly as far
// as its fifth moment; on the rest, one, at the mean.
#ifdef SEA_SHAPED
const int SEA_MIRROR_FACES = 3;
const float MIRROR_SLOPES[3] = float[3](-1.7320508, 0.0, 1.7320508);
const float MIRROR_SHARES[3] = float[3](1.0 / 6.0, 2.0 / 3.0, 1.0 / 6.0);
#else
const int SEA_MIRROR_FACES = 1;
const float MIRROR_SLOPES[1] = float[1](0.0);
const float MIRROR_SHARES[1] = float[1](1.0);
#endif
// How many glints the Sun makes on the water (seaGlint): the mean curvature of its surface in
// its ripples (the product of the two ways it bends, per square meter), where every specular
// point is a glint. Almost all of the curvature is in the shortest ripples, a centimeter or
// two long, whose slopes are as steep as any wave's, and a ripple that size holds about one
// glint the Sun can see, or none: so this is about the share of the ripples' faces whose
// slopes span the slope that is wanted, a tenth or so, over the area of a ripple, a few
// square centimeters. That is a glint for every few square centimeters in the middle of the
// Sun's path.
const float SEA_CURVATURE = 200.0;
// A pixel with this many glints in it on average shows their mean (seaSparkle), to within 5%
const float SEA_SPARKLE_SMOOTH = 400.0;
// The view is cut into cells for the glints of a power of two times this (radians) across,
// the nearest to a pixel's width
const float SEA_SPARKLE_CELL = 0.0001;
// How many times a second each cell's glints are drawn anew: about how long a glint holds
const float SEA_SPARKLE_RATE = 12.0;
// Cells with fewer glints than this on average have them drawn as points, each spread over a
// spot this many pixels wide (the spread of a Gaussian); with more, the cell is lit evenly
const float SEA_GLINT_POINTS = 6.0;
const float SEA_GLINT_WIDTH = 0.45;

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
// The ripples' crests are sharp and their troughs broad and round, as a short wave's are,
// and they run across the wind, a few times longer than the ripples are apart (rippleSlope):
// how many times longer the pattern is drawn across the way it drifts than along it, and how
// far its crests are rounded at the least (RIPPLE_STRETCH and RIPPLE_ROUNDING in sea.js)
const float RIPPLE_STRETCH = 1.6;
const float RIPPLE_ROUNDING = 0.02;
// The mean square slope of the pattern as drawn (rippleSlope), for cells 1 long
// (RIPPLE_SLOPE in sea.js)
const float RIPPLE_SLOPE = 0.0794;
// The wave number (radians per cell) the pattern's slopes are filtered as having: most of
// them are in waves about 1.7 cells long, along the way it drifts (and RIPPLE_STRETCH times
// as long across it)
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

// The slope of the ripples' pattern at p (cells, along the way it drifts and across it). Its
// height is -sqrt(n^2 + r^2), n being rippleNoise: folded down about the lines where n is 0,
// which are the crests, sharp to within r (`rounding`), between broad, round troughs. Folding
// halves the pattern's length, so n is read at half the rate; and across the way the pattern
// drifts, it is read RIPPLE_STRETCH times slower still, so the crests run across the wind and
// break off a few ripples long, rather than wandering every way as n's own lines do.
vec2 rippleSlope(vec2 p, float rounding) {
    vec3 n = rippleNoise(vec2(0.5 * p.x, 0.5 * p.y / RIPPLE_STRETCH));
    float fold = -n.x / sqrt(n.x * n.x + rounding * rounding);
    return fold * vec2(0.5 * n.y, 0.5 * n.z / RIPPLE_STRETCH);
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
//
// The glitter is made of glints, each a tiny image of the light in a ripple, and `glints` is
// how many of them there are, on average, on `area` (m2) of water. A face is turned just so
// to mirror the light at its specular points, of which there are as many to the square meter
// as the share of the faces' slopes that are right for it, times how curved the faces are
// (Longuet-Higgins 1960): seaSparkle takes it from there.
float seaGlint(vec3 dir, vec3 toLight, vec3 normal, vec3 up, float rough, float masking, float slopes, float area, out float glints) {
    glints = 0.0;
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
    // (faces * turned2^2 / pi is the share of the slopes right for it, per unit of slope)
    glints = faces * turned2 * turned2 / PI * shown * SEA_CURVATURE * area;
    return mirror * faces * shown / (4.0 * max(dot(normal, -dir), level));
}

// Three numbers between 0 and 1 that look random, for three whole numbers (Jarzynski and
// Olano's pcg3d, 2020)
vec3 sparkleHash(ivec3 cell) {
    uvec3 v = uvec3(cell) * 1664525u + 1013904223u;
    v.x += v.y * v.z;
    v.y += v.z * v.x;
    v.z += v.x * v.y;
    v ^= v >> 16u;
    v.x += v.y * v.z;
    v.y += v.z * v.x;
    v.z += v.x * v.y;
    return vec3(v) * (1.0 / 4294967296.0);
}

// How many glints there are in a stretch of water that has `mean` of them on average, for two
// random numbers u and v: Poisson's law, read off its sum term by term, or near enough
// Gauss's for many
float glintCount(float mean, float u, float v) {
    if (mean > 16.0) {
        return max(floor(mean + sqrt(mean) * sqrt(-2.0 * log(max(u, 1e-7))) * cos(2.0 * PI * v) + 0.5), 0.0);
    }
    float term = exp(-mean);
    float sum = term;
    float count = 0.0;
    for (int i = 0; i < 40; i++) {
        if (u <= sum) {
            break;
        }
        count += 1.0;
        term *= mean / count;
        sum += term;
    }
    return count;
}

/* The glitter of a pixel against its mean (seaGlint), for one with `glints` glints in it on
 * average: what makes glitter glitter. Far off a pixel takes in thousands of them, and the
 * Sun's path there is as smooth as its mean. Near, and out at the edges of the path, where few
 * faces are turned right, it takes in a few, or one, or none: the water there is dark but for
 * scattered points of light, each as bright as the share of the path's light it carries.
 *
 * The view is cut into cells about a pixel wide (in angles, so they keep to the water as the
 * view turns), and each is handed its own count of glints. A glint lasts only as long as the
 * ripple that makes it holds its tilt, so the counts are drawn again SEA_SPARKLE_RATE times a
 * second, each cell at its own moment. Where there are few, each cell's glints are drawn as a
 * point of light somewhere in it, spread a little over the pixels around (SEA_GLINT_WIDTH), so
 * they don't line up on the cells; where there are many, the cell is lit evenly. seed tells
 * the lights apart.
 *
 * And in `peak`, the same for the brightest point of light the pixel is in, which is what sets
 * how white it is (addHighlight): each glint is a tiny image of the Sun, as white or as gold
 * as the Sun itself in its middle, and its spread over the pixels around is the blur of the
 * eye or the lens, which spreads it in that color, not in a fainter, redder one. */
float seaSparkle(vec3 dir, float glints, float pixelAngle, int seed, out float peak) {
    peak = 1.0;
    if (glints > SEA_SPARKLE_SMOOTH) {
        return 1.0;
    }
    float size = SEA_SPARKLE_CELL * exp2(floor(log2(pixelAngle / SEA_SPARKLE_CELL) + 0.5));
    vec2 angles = vec2(atan(dot(dir, observerEast), dot(dir, observerNorth)), asin(clamp(dot(dir, observerUp), -1.0, 1.0)));
    vec2 at = angles / size;
    float mean = glints * (size / pixelAngle) * (size / pixelAngle);
    if (mean > SEA_GLINT_POINTS) {
        ivec2 cell = ivec2(floor(at));
        float moment = sparkleHash(ivec3(cell, -1 - seed)).x;
        vec3 random = sparkleHash(ivec3(cell, seed + 2 * int(floor(seaTime * SEA_SPARKLE_RATE + moment))));
        peak = glintCount(mean, random.x, random.y) / mean;
        return peak;
    }
    // the glints of the pixel's cell and the eight around it, each a point at its own place in
    // its cell, the light of a cell's glints spread over a round spot (in cells) as wide as
    // SEA_GLINT_WIDTH pixels, whose light comes to a cell's worth in all. A spot is up to two
    // thirds of a cell wide, so a glint near the far side of the next cell over still reaches
    // the pixel: the four nearest cells alone cut spots off with straight edges and lost up to
    // a quarter of the sparse glitter's light.
    float width = SEA_GLINT_WIDTH * pixelAngle / size;
    float spot = 1.0 / (2.0 * PI * width * width * max(mean, 1e-12));
    ivec2 first = ivec2(floor(at)) - 1;
    float sum = 0.0;
    peak = 0.0;
    for (int i = 0; i < 9; i++) {
        ivec2 cell = first + ivec2(i % 3, i / 3);
        float moment = sparkleHash(ivec3(cell, -1 - seed)).x;
        vec3 random = sparkleHash(ivec3(cell, seed + 2 * int(floor(seaTime * SEA_SPARKLE_RATE + moment))));
        float count = glintCount(mean, random.x, random.y);
        if (count > 0.0) {
            vec2 off = at - (vec2(cell) + random.yz);
            float share = exp(-0.5 * dot(off, off) / (width * width));
            sum += count * share;
            // (a point whose spread reaches this pixel at all: past three of its widths, none)
            peak = share > 0.01 ? max(peak, count * spot) : peak;
        }
    }
    return sum * spot;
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
                         waveKeep(side * (RIPPLE_NUMBER / RIPPLE_STRETCH), ahead, along, across));
        float octaveSlope = RIPPLE_SLOPE * dot(axis, axis) * octave.w * octave.w;
        rough += octaveSlope * (1.0 - keep * keep);
        slopes += octaveSlope;
        masking += octaveSlope;
        if (keep > 0.01) {
            // (each octave on its own part of the pattern; its crests rounded more as it
            // fades, so that a crest far thinner than a pixel doesn't shimmer)
            vec2 ripple = rippleSlope(vec2(dot(axis, ripplePlace) + octave.z, dot(side, ripplePlace)) + 131.0 * float(o),
                                      RIPPLE_ROUNDING / max(keep, 0.2));
            slope += (octave.w * keep) * (ripple.x * axis + ripple.y * side);
        }
    }
#endif
    vec3 normal = normalize(up - slope.x * observerEast - slope.y * observerNorth);
#ifdef SEA_SHAPED
    // A face of the waves seen edge on, as at the top of a crest raised into shapes, where the
    // line of sight just grazes it, is a sliver far thinner than a pixel, and the pixel shows
    // mostly the water about it: its tilt fades toward the level sea's as it turns edge on,
    // within half the angle the level sea is seen at. (Left alone, the crests of the long waves
    // draw dead-straight lines of the low sky's light a pixel thick, mirrored edge on, where
    // water mirrors most.)
    float edgeOn = 1.0 - smoothstep(0.0, 0.5 * grazing, dot(-dir, normal));
    normal = normalize(mix(normal, up, edgeOn));
#endif

    // Of faces leaning every way, the eye sees most of those turned toward it, the more so
    // the lower it looks: at the horizon the sea is all near faces of waves. `lean` is how
    // far the faces seen lean toward it, on average, which is what the sky is mirrored in
    // (with the spread of the faces about that, below). That goes for
    // the waves drawn as well as those too small to: drawn on the level sea, the far side of
    // a wave shows where the wave in front would hide it, and mirrors the low sky over the
    // horizon, which is brighter and, at sunset, warmer than what the near sides do. (The
    // waves raised into shapes hide what is behind them themselves.)
    //
    // About that lean the faces' slopes along the line of sight spread by the ripples too
    // small to draw, and the sky is mirrored in SEA_MIRROR_FACES of them, which stand for the
    // whole spread. A face turned further from the eye is seen more nearly edge on, so mirrors
    // more (Fresnel's), and mirrors the sky lower down, nearer the bright horizon; one turned
    // toward it mirrors less, of the sky higher up. Taken all at the mean, as on phones, the
    // far sea mirrors only the sky some way up, bluer and darker than what it sends back: the
    // faces turned away from the eye carry the light of the horizon across the whole sea.
    vec3 toward = -(ahead.x * observerEast + ahead.y * observerNorth);
    float lean = 0.5 * masking / (max(dot(-dir, normal), 0.0) + 0.8 * sqrt(0.5 * masking));
    float spread = sqrt(0.5 * rough);
    // (the blur across the line of sight, and along it too where one face stands for all)
    float blur = SEA_MIRROR_FACES > 1 ? 0.5 * rough : rough;
    float mirror = 0.0;
    float showing = 0.0;
    vec3 mirrored = vec3(0.0);
    for (int j = 0; j < SEA_MIRROR_FACES; j++) {
        vec3 seen = normalize(normal + (lean + MIRROR_SLOPES[j] * spread) * toward);
        float cosView = dot(-dir, seen);
        // (a face turned so far away that it is seen edge on, or from behind, is hidden; where
        // the filtering of the waves leaves every face turned that way, all are taken as seen
        // edge on)
        float share = MIRROR_SHARES[j] * max(smoothstep(0.0, 0.05, cosView), 1e-3);
        float faceMirror = waterMirror(max(cosView, 0.05));
        // (deep in the night, and with the daylight hidden, there is no daylight to mirror or
        // to come back out of the water, and the sum over the air is skipped: see skyDome.js)
        if (sunlitAir > 0.5) {
            // The sky is mirrored blurred, by the ripples on every face, so a ray that leaves
            // low takes in sky from some way up as well: it is raised by about the width of
            // that blur, smoothly. So is one that would go down into the sea, off a face
            // turned away: what it meets is another wave, which mirrors it up again, as much
            // as water does at that angle (the face of that wave halfway between the two
            // ways), for the share of the blur that goes down. (Left to graze the horizon,
            // such rays draw the thin bright band of a twilight horizon as hard lines around
            // every wave.)
            vec3 toSky = reflect(dir, seen);
            float rise = dot(toSky, up);
            float lifted = sqrt(rise * rise + blur);
            float down = 1.0 - smoothstep(-sqrt(blur), sqrt(blur), rise);
            faceMirror *= mix(1.0, waterMirror(0.5 * (lifted - rise)), down);
            toSky += (lifted - rise) * up;
            // (the sky is the observer's, whose zenith is a degree or two from the far water's)
            toSky = normalize(toSky + max(0.002 - dot(toSky, observerUp), 0.0) * observerUp);
            vec3 through;
#ifdef CLOUDS
            // (with the clouds in it: one step through each layer, blurred as the mirror is)
            mirrored += share * faceMirror * skyShownColor(skyWithClouds(observerUp * earthRadius, toSky, 0.02, through));
#else
            mirrored += share * faceMirror * skyShownColor(skyFromGround(observerUp * earthRadius, toSky, through));
#endif
        }
        mirror += share * faceMirror;
        showing += share;
    }
    mirror /= max(showing, 1e-4);

    vec3 light = vec3(0.0);
    if (sunlitAir > 0.5) {
        light = mirrored / max(showing, 1e-4)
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
    // (each made of the glints the pixel takes in, on the water it covers)
    // (and how white each point of light is goes by the brightest it is: `dazzle`)
    float footprint = meters * pixelAngle * meters * pixelAngle / max(grazing, 1e-4);
    float glints;
    float peak;
    vec3 glitter = vec3(0.0);
    vec3 dazzle = vec3(0.0);
    if (sunlight != vec3(0.0)) {
        vec3 mean = sunlight * sunColor * seaGlint(dir, sunDirection, normal, up, rough, masking, slopes, footprint, glints);
        glitter = mean * seaSparkle(dir, glints, pixelAngle, 0, peak);
        dazzle = mean * peak;
    }
    // The Moon's glitter is its mean: by its light the eye sees with its rods, which take in
    // far more of the view at once, and far longer, than the cones do by day, so its path on
    // the water is a glow rather than a twinkling of points
    if (moonlight > 0.0) {
        float muMoon = dot(moonDirection, up);
        if (muMoon > 0.0) {
            vec3 mean = moonlight * sunThrough(airColumnsAt(0.0, muMoon))
                      * seaGlint(dir, moonDirection, normal, up, rough, masking, slopes, footprint, glints);
            glitter += mean;
            dazzle += mean;
        }
    }
    return addHighlight(shown, glitter * skyExposure, dazzle * skyExposure);
}
