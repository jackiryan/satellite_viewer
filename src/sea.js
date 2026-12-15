/* sea.js - the look of the sea in the sky view, and the waves it is made of
 *
 * Where the ground of the sky view is sea (terrainSea.js) it is drawn as water
 * (shaders/skyview/sea.glsl): a level surface ruffled by waves, which mirrors the sky above it,
 * glitters under the Sun and the Moon, and lets a little of the daylight back up out of the
 * deep. Everything that sets how that looks is in SEA below, to be tuned by eye.
 *
 * The waves are a handful of trains of crests, each travelling its own way at the speed deep
 * water gives a wave of its length (longer waves run faster). Only their slopes are used, to
 * tilt the surface that the light comes off, except where the device can afford to raise the
 * longest of them (SHAPED_WAVE_COUNT) into shapes, which the eye then sees standing up out of
 * the water, hiding the troughs behind them (shaders/skyview/sea.glsl). Their lengths
 * are spread evenly over the octaves between the longest and the shortest, and every wave is
 * as steep as every other, which is roughly how a real sea shares out its roughness: so the
 * long ones are tall and slow, and the short ones a ripple. A wave's height along its way is
 * exp(sin(phase) - 1) rather than a plain sine: a narrow crest and a wide trough.
 *
 * The waves run on the wall clock, not the page's clock (which can run at an hour a second),
 * and repeat exactly every WAVE_LOOP seconds: each wave's frequency is rounded to a whole
 * number of turns in that time, so the shader can be handed a time that never grows large.
 *
 * Nothing here touches the DOM or three.js, so it can be tested with `npm test`.
 */

export const SEA = {
    // The longest and the shortest of the waves (m, crest to crest). The longest sets the size
    // of the swell that shows from a height or a long way off; the shortest, how fine the
    // ripples are at the observer's feet. Further apart, and the waves between are sparser.
    longestWave: 30,
    shortestWave: 0.2,
    // How rough the sea is: the mean square slope of all the waves together. 0.01 is nearly
    // calm, with a clear mirror of the sky and a tight, bright sun path; 0.03 a fresh breeze;
    // 0.06 a rough sea, dark toward the horizon, its glitter spread wide.
    roughness: 0.022,
    // The way the waves travel toward (degrees from north through east), and how far either
    // side of it (degrees) the shortest of them stray. The longest keep close to it. A wider
    // spread makes a choppier, less regular sea.
    heading: 250,
    spread: 70,
    // How fast the waves move, against real waves of their length: 1 is true to life, 0.5
    // half speed, 0 a still sea.
    speed: 1,
    // The mean square slope of the ripples too small to draw. This is the width of the
    // glitter: smaller, and each wave face flashes a sharper, brighter glint of the Sun;
    // larger, and the sun path is a broad soft sheen.
    ripples: 0.004,
    // The color of the water: the share of the daylight falling on the sea that comes back
    // up out of it, in red, green and blue. More green makes tropical shallows, less of
    // everything a dark northern sea. It shows most looking steeply down; toward the horizon
    // the sea is the mirror of the sky.
    color: [0.001, 0.009, 0.028],
    // The color of the light of a low Sun shining through the thin tops of the waves, as a
    // share of the sunlight, where the waves are drawn as shapes (not on phones and Safari):
    // the glow of green-blue in a crest seen against the Sun. 0 turns it off.
    crestColor: [0.003, 0.03, 0.026],
    // How bright the full Moon's path on the water is: the full Moon's light against the
    // Sun's. (The true figure is about 0.0000025. The night's exposure is fixed, so this is
    // set by eye, like the glow of the night sky in skyDome.js.)
    moonlight: 0.000012
};

// The waves repeat after this long (s)
export const WAVE_LOOP = 600;

// How many waves the shader adds up, on most devices and on phones (skyDome.js). Each is a
// few instructions once a pixel; the cost of the sea on capable devices is mostly in raising
// the first SHAPED_WAVE_COUNT of them into shapes.
export const WAVE_COUNT = 32;
export const WAVE_COUNT_MOBILE = 12;
// How many of those, the longest, raise the sea into shapes, where the waves are drawn as
// shapes (all but phones and Safari): the rest are a few centimeters high at most
export const SHAPED_WAVE_COUNT = 8;

// The acceleration of gravity (m/s2), which sets how fast waves run
const GRAVITY = 9.81;

// The mean square slope of a wave whose height is exp(sin(x) - 1), over a whole wave: the
// mean of (exp(sin(x) - 1) cos(x))^2, which is I1(2) / (2 e^2), I1 being the modified Bessel
// function. (A sine's is 1/2.) The shader has the same number.
export const CREST_SLOPE = 0.10763;

// Numbers between 0 and 1 that look random but are the same every time (the fractional parts
// of the multiples of the golden ratio, which never bunch up): the waves must not change from
// one visit to the next, or between the page and its tests
function scatter(i) {
    const x = (i + 1) * 0.6180339887498949;
    return x - Math.floor(x);
}

/* The waves of the sea, as the shader takes them: `count` of them, four numbers each,
 *     [east, north, frequency, height]
 * east, north: the wave vector (radians per m), which points the way the wave travels and is
 *     2 pi over its length long
 * frequency: how fast its phase turns (radians per s): a whole number of turns in WAVE_LOOP
 * height: of its crests above its troughs (m), nearly: the surface is the sum over the waves of
 *     height * exp(sin(east * x + north * y - frequency * t) - 1)
 * x and y in meters east and north, and its mean square slope is `roughness`. They come
 * longest first.
 *
 * The waves go in pairs of nearly one length that cross at a shallow angle. Two such trains
 * together make crests of a few wavelengths' length that come and go, as the crests of real
 * waves do, where one train alone is straight lines to the horizon. The more of them there
 * are, the less the pattern they make together repeats: 32 make a sea, 12 still show a net. */
export function seaWaves(count, {
    longestWave = SEA.longestWave, shortestWave = SEA.shortestWave, roughness = SEA.roughness,
    heading = SEA.heading, spread = SEA.spread, speed = SEA.speed
} = {}) {
    const waves = new Float32Array(count * 4);
    // every wave as steep as the others: each has a mean square slope of CREST_SLOPE times
    // the square of (height * wave number)
    const steepness = Math.sqrt(roughness / (count * CREST_SLOPE));
    const pairs = Math.ceil(count / 2);
    for (let i = 0; i < count; i++) {
        const pair = Math.floor(i / 2);
        const second = i % 2 === 1;
        // lengths evenly spread over the octaves from the longest to the shortest, those in
        // between nudged so that no two are a simple multiple of each other, and the second
        // of a pair an eighth to a fifth shorter than the first (two trains of one length
        // crossing make a regular net of diamonds over the whole sea)
        const nudge = pair === 0 || pair === pairs - 1 ? 0 : 0.5 * (scatter(pair) - 0.5);
        const along = pairs > 1 ? (pair + nudge) / (pairs - 1) : 0;
        const length = longestWave * (shortestWave / longestWave) ** along * (second ? 0.78 + 0.1 * scatter(pair + 3 * pairs) : 1);
        const number = 2 * Math.PI / length;
        // the pairs to one side of the heading and the other in turn, the short ones further;
        // the two of a pair cross at 24 to 60 degrees
        const side = (pair % 2 === 0 ? 1 : -1) * scatter(pair + pairs);
        const crossing = (12 + 18 * scatter(pair + 2 * pairs)) * (second ? 1 : -1);
        const direction = (heading + spread * side * (0.3 + 0.7 * along) + crossing) * Math.PI / 180;
        // deep water: frequency^2 = gravity * wave number
        const turns = Math.sqrt(GRAVITY * number) * speed * WAVE_LOOP / (2 * Math.PI);
        waves[i * 4] = number * Math.sin(direction);
        waves[i * 4 + 1] = number * Math.cos(direction);
        waves[i * 4 + 2] = Math.round(turns) * 2 * Math.PI / WAVE_LOOP;
        waves[i * 4 + 3] = steepness / number;
    }
    return waves;
}

// The time to hand the shader for a time on the wall clock (s, from any start): the same
// sea, since the waves repeat, without the time growing past what the shader's arithmetic
// keeps the fast ripples' phases exact for
export function seaTime(seconds) {
    return seconds - Math.floor(seconds / WAVE_LOOP) * WAVE_LOOP;
}

// How brightly the Moon lights the sea, against the full Moon, when it is this far round the
// sky from the Sun (the cosine of the angle between them as seen from the ground). The Moon's
// light falls off faster than its lit face narrows: a half Moon gives a tenth of the full
// Moon's light.
export function moonPhaseLight(cosElongation) {
    const lit = 0.5 * (1 - Math.min(1, Math.max(-1, cosElongation)));
    return lit ** 3.3;
}
