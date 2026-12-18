/* cloudField.glsl - where the sky view's clouds are and how dense (clouds.glsl): the layers'
 * uniforms (skyClouds.js), the noise their shapes are drawn from, and the share of the light
 * from beyond them that gets through along a line of sight (cloudThrough). Without the lighting,
 * so that the Moon, the planets and the satellites, drawn over the sky, can be hidden behind
 * the clouds as well (skyview.js).
 */

#ifndef CLOUD_STEPS
#define CLOUD_STEPS 4
#endif
#define CLOUD_LAYERS 3
#define CLOUD_OCTAVES 6

uniform vec4 cloudShell[CLOUD_LAYERS];  // base radius, thickness (scene units), optical depth of a full column, how heaped (0 layered, 1 cumuliform)
uniform vec4 cloudShape[CLOUD_LAYERS];  // feature size (km), stretch along the wind (1 none), edge softness, ice (0 water, 1 ice)
uniform vec4 cloudMotion[CLOUD_LAYERS]; // the wind's direction (east, north, unit), and how far the clouds have drifted (km east, north)
uniform vec3 cloudCover;     // the most coverage of each layer anywhere (0: the layer is skipped)
uniform sampler2D cloudMap;  // coverage of the low, middle and high layers (r, g, b) round the observer
uniform float cloudMapScale; // its texture coordinates per km (0 for one value everywhere)
uniform vec3 cloudEast;      // the observer's east and north, unit vectors in the scene
uniform vec3 cloudNorth;
uniform float cloudKm;       // km per scene unit
uniform vec3 cloudOrigin;    // the observer on the model's Earth, below every layer (observerUp * earthRadius)

// The noise's spread: one octave of gradientNoise has a standard deviation of 0.176
const float CLOUD_NOISE_SIGMA = 0.176;
vec2 cloudHash(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.xx + p3.yz) * p3.zy) * 2.0 - 1.0;
}

float gradientNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = p - i;
    vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    float a = dot(cloudHash(i), f);
    float b = dot(cloudHash(i + vec2(1.0, 0.0)), f - vec2(1.0, 0.0));
    float c = dot(cloudHash(i + vec2(0.0, 1.0)), f - vec2(0.0, 1.0));
    float d = dot(cloudHash(i + vec2(1.0, 1.0)), f - vec2(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// The inverse of the normal distribution, near enough (the logistic's)
float probit(float p) {
    p = clamp(p, 0.001, 0.999);
    return log(p / (1.0 - p)) / 1.702;
}

// The layer's coverage at x (km east and north of the observer)
float cloudCoverAt(int layer, vec2 x) {
    vec4 map = textureLod(cloudMap, x * cloudMapScale + 0.5, 0.0);
    return layer == 0 ? map.r : layer == 1 ? map.g : map.b;
}

// How much cloud of this layer there is at x (km), at the height `z` up through the layer
// (0 its base, 1 its top), 0 to 1, on average over the heights from z - dz/2 to z + dz/2 (the
// part of the layer a step through it crosses); and in `top`, how high the cloud there reaches
// (the same scale). footprint.x: the width of ground (km) a pixel covers there, past which the noise's
// finer octaves are left out, and the cloud thins toward the layer's mean.
float cloudDensity(int layer, vec2 x, float z, float dz, vec2 footprint, out float top) {
    vec4 shape = cloudShape[layer];
    vec4 motion = cloudMotion[layer];
    float cover = cloudCoverAt(layer, x);
    top = 0.0;
    if (cover <= 0.001) {
        return 0.0;
    }
    // in the wind's frame, drawn out along it
    vec2 wind = motion.xy;
    vec2 at = x + motion.zw;
    vec2 p = vec2(dot(at, wind), dot(at, vec2(-wind.y, wind.x))) / shape.x;
    p.x /= shape.y;
    // a little warp, so the clouds don't all look alike
    p += 0.35 * vec2(gradientNoise(p * 0.31 + 7.3), gradientNoise(p * 0.31 + 19.1));

    float sum = 0.0;
    float amplitude = 1.0;
    float kept = 0.0;
    float seen = 0.0;
    float all = 0.0;
    float wavelength = shape.x;
    for (int k = 0; k < CLOUD_OCTAVES; k++) {
        // (an octave fades out as a pixel grows past its wavelength)
        float keep = 1.0 - smoothstep(0.5 * wavelength, 2.0 * wavelength, max(footprint.x, footprint.y));
        float shows = 1.0 - smoothstep(0.5 * wavelength, 2.0 * wavelength, footprint.x);
        seen += amplitude * amplitude * shows * shows;
        if (keep > 0.0) {
            sum += amplitude * keep * gradientNoise(p);
        }
        kept += amplitude * amplitude * keep * keep;
        all += amplitude * amplitude;
        // (turned and stretched less along the wind each octave: streaks break up finely)
        p = mat2(0.8776, 0.4794, -0.4794, 0.8776) * p * 2.03 + vec2(17.1, 31.7);
        p.x *= mix(1.0, 1.3, step(1.5, shape.y));
        amplitude *= 0.5;
        wavelength *= 0.5;
    }
    float lost = 1.0 - seen / all;
    float n = sum / (CLOUD_NOISE_SIGMA * sqrt(max(kept, 1e-6)));
    float over = n - probit(1.0 - cover);
    float heaped = cloudShell[layer].w;
    // heaped: a dome over a flat base, as high as the noise is over its threshold
    float dome = clamp(over / 2.6, 0.0, 1.0);
    float domeTop = sqrt(dome);
    // (the share of the heights the step crosses that are under the dome's top)
    float span = max(dz, shape.z);
    // and thinning out toward the cloud's edge, where the air mixed into it evaporates it
    float heap = clamp((domeTop - z) / span + 0.5, 0.0, 1.0) * smoothstep(0.0, 0.5, over) * step(0.001, dome);
    // layered: the whole layer, a little thicker where the noise is higher
    float sheet = smoothstep(0.0, shape.z * 3.0, over) * (0.65 + 0.35 * clamp(over / 2.5, 0.0, 1.0));
    float density = mix(sheet, heap, heaped);
    // ice cloud (cirrus) is fibrous: fine strands along the wind, a tenth of the patches'
    // size across, fading out where a pixel is wider than a strand
    float strand = shape.x / 10.0;
    float strands = shape.w * (1.0 - smoothstep(0.5 * strand, 2.0 * strand, footprint.x));
    if (strands > 0.0) {
        vec2 f = vec2(dot(at, wind) / (1.5 * shape.x), dot(at, vec2(-wind.y, wind.x)) / strand);
        f.y += 0.6 * gradientNoise(f * vec2(2.0, 0.15) + 3.7);
        float fiber = gradientNoise(f) + 0.5 * gradientNoise(f * vec2(2.1, 2.3) + 11.3);
        density *= mix(1.0, 1.7 * smoothstep(-0.12, 0.25, fiber), strands);
    }
    top = mix(1.0, domeTop, heaped);
    // and far off, where the noise is too fine to see, the layer's mean
    float mean = cover * mix(0.8, 0.35, heaped);
    top = mix(top, mix(1.0, 0.6, heaped), lost);
    return mix(density, mean, lost);
}

// Where a line of sight from inside the shell of this radius leaves it
float shellExit(vec3 origin, vec3 dir, float radius) {
    float b = dot(origin, dir);
    float c = dot(origin, origin) - radius * radius;
    return -b + sqrt(max(b * b - c, 0.0));
}

// The share of the light along a line through this point that gets through the layers above
// it (lower than `fromLayer`), on average: how much the higher clouds shade the lower
float cloudShadeAbove(int fromLayer, float mu0) {
    float shade = 1.0;
    for (int j = fromLayer + 1; j < CLOUD_LAYERS; j++) {
        if (cloudCover[j] > 0.0) {
            float tau = cloudShell[j].z;
            float g = mix(0.85, 0.75, cloudShape[j].w);
            // what a sheet of it lets through, direct and scattered (two-stream)
            float through = 2.0 / (2.0 + (1.0 - g) * tau);
            shade *= mix(1.0, through, cloudCover[j] * 0.8);
        }
    }
    return shade;
}

// The transmittance of the clouds along a line from `origin` (inside all the layers, below
// them) in direction dir: one look at each layer, for shadows and for the Sun's glare
float cloudThrough(vec3 origin, vec3 dir) {
    float through = 1.0;
    for (int i = 0; i < CLOUD_LAYERS; i++) {
        if (cloudCover[i] <= 0.0 || dot(dir, normalize(origin)) < -0.2) {
            continue;
        }
        vec4 shell = cloudShell[i];
        float t0 = length(origin) < shell.x ? shellExit(origin, dir, shell.x) : 0.0;
        float t1 = shellExit(origin, dir, shell.x + shell.y);
        vec3 p = origin + dir * (0.5 * (t0 + t1));
        vec2 x = vec2(dot(p, cloudEast), dot(p, cloudNorth)) * cloudKm;
        float top;
        float density = cloudDensity(i, x, 0.5, 1.0, vec2(0.0), top);
        through *= exp(-shell.z / shell.y * density * (t1 - t0));
    }
    return through;
}

