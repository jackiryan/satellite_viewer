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
 * exp(sin(phase) - 1) rather than a plain sine, a narrow crest and a wide trough, but for the
 * shortest of them (CRESTED_WAVE_COUNT). Where the device can afford it, the waves stop at a
 * couple of meters, and the ripples shorter than that are a random pattern drifting downwind
 * (rippleOctaves), which has no lines in it for the eye to pick out.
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
    // Where the ripples are drawn as a pattern (all but phones and Safari, RIPPLE_OCTAVES), the
    // waves stop at this length (m), and the ripples shorter than it are a random pattern
    // drifting downwind rather than waves: a few short waves with straight crests show as
    // lines crossing in a net.
    longestRipple: 2,
    // and the pattern goes on past the shortest wave, down to this length (m): the finest
    // texture at the observer's feet, where a centimeter of water is a few pixels on the
    // screen. It takes its roughness from `ripples` below, its share of the octaves from the
    // shortest wave to the shortest ripples of all (rippleShare).
    shortestRipple: 0.03,
    // How rough the sea is: the mean square slope of all the waves together, which with
    // `ripples` below is the whole sea's. Cox and Munk (1954), from the Sun's glitter, found
    // the whole sea's to be about 0.003 + 0.00512 times the wind's speed (m/s): 0.026 in a
    // gentle breeze (4.5 m/s), as here. With the ripples as they are, 0.004 is a light breeze
    // (2 m/s), with a clear mirror of the sky and a tight, bright sun path; 0.025 a moderate
    // breeze (6 m/s); 0.055 a strong breeze (12 m/s), dark toward the horizon, its glitter
    // spread wide.
    roughness: 0.017,
    // The way the waves travel toward (degrees from north through east), and how far either
    // side of it (degrees) the shortest of them stray. The longest keep within a fifth of that
    // of it. A wider spread makes a choppier, less regular sea; a narrow one, long straight
    // lines of ripples.
    heading: 250,
    spread: 110,
    // How fast the waves move, against real waves of their length: 1 is true to life, 0.5
    // half speed, 0 a still sea.
    speed: 1,
    // The mean square slope of the ripples shorter than the shortest wave, down to capillary
    // ripples a few millimeters long. They are steep: where oil had smoothed them away, Cox
    // and Munk found the sea's slopes a good deal gentler, the waves shorter than about 30 cm
    // carrying some 0.011 of a gentle breeze's 0.026 (and more of a stronger wind's). Where
    // the ripples are drawn as a pattern, its share of them is drawn (down to shortestRipple);
    // the rest, too small to draw, are how far the glints spread about each wave face:
    // smaller, and each face flashes a sharper, brighter glint of the Sun; larger, and the
    // sun path is a broad, soft, sparkling sheen.
    ripples: 0.009,
    // The color of the water: the share of the daylight falling on the sea that comes back
    // up out of it, in red, green and blue. More green makes tropical shallows, less of
    // everything a dark northern sea. It shows most looking steeply down; toward the horizon
    // the sea is the mirror of the sky.
    color: [0.001, 0.009, 0.028],
    // The color of the light of a low Sun shining through the thin tops of the waves, as a
    // share of the sunlight, where the waves are drawn as shapes (not on phones and Safari):
    // the glow of green-blue in a crest seen against the Sun. 0 turns it off.
    crestColor: [0.003, 0.03, 0.026],
    // How bright the full Moon's path on the water, and its light on the land, are: the full
    // Moon's light against the Sun's. (The true figure is about 0.0000025. The night's
    // exposure is fixed, so this is set by eye, like the glow of the night sky in skyDome.js:
    // to an eye adapted to the dark, the full Moon's path is the brightest thing on the sea.)
    moonlight: 0.00004
};

// The waves repeat after this long (s)
export const WAVE_LOOP = 600;

// How many waves the shader adds up, on most devices (from the longest wave to the longest
// ripple, with RIPPLE_OCTAVES of ripples under them) and on phones (all the way to the
// shortest wave) (skyDome.js). Each is a few instructions once a pixel; the cost of the sea on
// capable devices is mostly in raising the first SHAPED_WAVE_COUNT of them into shapes.
export const WAVE_COUNT = 16;
export const WAVE_COUNT_MOBILE = 12;
// How many octaves of the ripples' pattern the shader adds up, where it draws them (all but
// phones and Safari): from the longest ripple to the shortest
export const RIPPLE_OCTAVES = 7;
// How many of those, the longest, raise the sea into shapes, where the waves are drawn as
// shapes (all but phones and Safari): the rest are a few centimeters high at most
export const SHAPED_WAVE_COUNT = 8;
// How many of them, the longest, have narrow crests (exp(sin(phase) - 1)) on every device:
// the shorter ones are plain sines, as steep. A ripple a few pixels long with a narrow crest
// is a thin bright line on the screen, and a few such lines crossing make a net of diamonds.
export const CRESTED_WAVE_COUNT = 8;

// The acceleration of gravity (m/s2), which sets how fast waves run
const GRAVITY = 9.81;

// The shortest ripples on the sea (m): capillary waves a few millimeters long, shorter than
// which the water's viscosity damps them out. SEA.ripples is spread over the octaves from the
// shortest wave down to these, as SEA.roughness is over the waves.
export const SHORTEST_CAPILLARY = 0.005;

// The mean square slope of a wave whose height is exp(sin(x) - 1), over a whole wave: the
// mean of (exp(sin(x) - 1) cos(x))^2, which is I1(2) / (2 e^2), I1 being the modified Bessel
// function. (A sine's is 1/2.) The shader has the same number.
export const CREST_SLOPE = 0.10763;

// The ripples' pattern (rippleSlope in shaders/skyview/sea.glsl): a smooth random pattern
// folded down into sharp crests between broad troughs, rounded to within RIPPLE_ROUNDING,
// and drawn RIPPLE_STRETCH times longer across the wind than along it, so its crests run
// across the wind; its mean square slope, for cells 1 long; and how many of its cells long
// its slopes mostly are, along the wind. The pattern repeats after RIPPLE_PERIOD cells, which
// its drift is taken within.
export const RIPPLE_STRETCH = 1.6;
export const RIPPLE_ROUNDING = 0.02;
export const RIPPLE_SLOPE = 0.0794;
export const RIPPLE_CELLS = 1.67;
export const RIPPLE_PERIOD = 1024;
const GOLDEN = (Math.sqrt(5) - 1) / 2;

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
 * x and y in meters east and north (or a sine as steep, for those after CRESTED_WAVE_COUNT),
 * and its mean square slope is `roughness`. They come
 * longest first.
 *
 * No two waves are much alike: each is a little longer or shorter than an even spread of the
 * lengths would make it, and heads its own way, scattered about the heading. Two waves of
 * nearly one length crossing at a set angle make a regular net of diamonds that shows across
 * the whole sea; many unlike waves make crests that come and go, as the crests of real waves
 * do. The more there are, the less the pattern repeats. */
export function seaWaves(count, {
    longestWave = SEA.longestWave, shortestWave = SEA.shortestWave, roughness = SEA.roughness,
    heading = SEA.heading, spread = SEA.spread, speed = SEA.speed
} = {}) {
    const waves = new Float32Array(count * 4);
    // every wave as steep as the others: each has a mean square slope of CREST_SLOPE times
    // the square of (height * wave number)
    const steepness = Math.sqrt(roughness / (count * CREST_SLOPE));
    for (let i = 0; i < count; i++) {
        // lengths evenly spread over the octaves from the longest to the shortest, those in
        // between nudged up to 0.4 of the step between them either way, so that no two are a
        // simple multiple of each other and the steps are uneven
        const nudge = i === 0 || i === count - 1 ? 0 : 0.8 * (scatter(i) - 0.5);
        const along = count > 1 ? (i + nudge) / (count - 1) : 0;
        const length = longestWave * (shortestWave / longestWave) ** along;
        const number = 2 * Math.PI / length;
        // scattered either side of the heading, the long ones within a fifth of the spread
        // and the short ones over all of it, as the wind's ripples run more ways than the swell
        const side = 2 * scatter(i + count) - 1;
        const direction = (heading + spread * side * (0.2 + 0.8 * along)) * Math.PI / 180;
        // deep water: frequency^2 = gravity * wave number
        const turns = Math.sqrt(GRAVITY * number) * speed * WAVE_LOOP / (2 * Math.PI);
        waves[i * 4] = number * Math.sin(direction);
        waves[i * 4 + 1] = number * Math.cos(direction);
        waves[i * 4 + 2] = Math.round(turns) * 2 * Math.PI / WAVE_LOOP;
        waves[i * 4 + 3] = steepness / number;
    }
    return waves;
}

// The share of the sea's roughness in its waves, where the ripples shorter than longestRipple
// are drawn as a pattern: the share of the octaves from the longest wave to the shortest that
// they cover (each octave of waves is as rough as every other)
export function waveShare({ longestWave = SEA.longestWave, longestRipple = SEA.longestRipple, shortestWave = SEA.shortestWave } = {}) {
    return Math.log(longestWave / longestRipple) / Math.log(longestWave / shortestWave);
}

// The share of the roughness of the ripples shorter than the shortest wave (SEA.ripples) that
// the ripples' pattern draws, where it is drawn: the share of the octaves from the shortest
// wave to the shortest capillary ripple that it covers (down to shortestRipple). The rest is
// left to the shader as the roughness of the ripples too small to draw.
export function rippleShare({ shortestWave = SEA.shortestWave, shortestRipple = SEA.shortestRipple } = {}) {
    return Math.log(shortestWave / Math.min(shortestRipple, shortestWave)) / Math.log(shortestWave / SHORTEST_CAPILLARY);
}

/* The octaves of the ripples' pattern, as the shader takes them: `count` of them, four numbers
 * each, longest first,
 *     [east, north, drift, height]
 * east, north: the axis of the octave, which it drifts along, in cells of the pattern per m
 * drift: how fast it drifts along that axis (cells per s), at the speed deep water gives a wave
 *     as long as its slopes mostly are; the shader is handed how far it has drifted instead
 *     (rippleDrift)
 * height: of the pattern (m), which sets how steep it is
 * Their lengths are spread evenly over the octaves from the longest ripple to the shortest.
 * Those as long as the shortest wave or longer share the waves' roughness left to them
 * (`roughness`) evenly, and those shorter share their part of the ripples' (`ripples`). */
export function rippleOctaves(count, {
    longestRipple = SEA.longestRipple, shortestRipple = SEA.shortestRipple,
    shortestWave = SEA.shortestWave, roughness = SEA.roughness * (1 - waveShare()),
    ripples = SEA.ripples * rippleShare(), heading = SEA.heading, speed = SEA.speed
} = {}) {
    const octaves = new Float32Array(count * 4);
    const lengthOf = (i) => longestRipple * (shortestRipple / longestRipple) ** (count > 1 ? i / (count - 1) : 0);
    let waveLike = 0;
    for (let i = 0; i < count; i++) {
        if (lengthOf(i) >= shortestWave * (1 - 1e-9)) waveLike++;
    }
    for (let i = 0; i < count; i++) {
        const length = lengthOf(i);
        const cells = RIPPLE_CELLS / length;
        const share = i < waveLike ? roughness / waveLike : ripples / (count - waveLike);
        // drifting downwind, give or take up to 45°. The pattern is built on a square grid,
        // which leaves it a little stronger along the grid's two axes; where the line of sight
        // runs along one, far off, that shows as streaks toward the horizon. So the octaves'
        // grids are turned to angles spread evenly between those axes (a quarter turn apart),
        // and no two octaves streak the same way.
        const turn = 90 * ((i * GOLDEN) % 1) - 45;
        const direction = (heading + turn) * Math.PI / 180;
        const drift = Math.sqrt(GRAVITY * length / (2 * Math.PI)) * speed * cells;
        octaves[i * 4] = cells * Math.sin(direction);
        octaves[i * 4 + 1] = cells * Math.cos(direction);
        octaves[i * 4 + 2] = drift;
        // its mean square slope is RIPPLE_SLOPE * (height * cells)^2
        octaves[i * 4 + 3] = Math.sqrt(share / RIPPLE_SLOPE) / cells;
    }
    return octaves;
}

// How far the ripples' octaves have drifted `seconds` into any steady count of seconds, into
// `out` (the octaves as the shader takes them, the same as `octaves` but for the drift, which
// is how far each has drifted, within the period of the pattern)
export function rippleDrift(octaves, seconds, out) {
    for (let i = 2; i < octaves.length; i += 4) {
        const cells = octaves[i] * seconds;
        out[i] = cells - Math.floor(cells / RIPPLE_PERIOD) * RIPPLE_PERIOD;
    }
    return out;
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
