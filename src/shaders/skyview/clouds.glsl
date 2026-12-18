/* clouds.glsl - the clouds of the sky view (skyClouds.js), included at the end of
 * skyFromGround.glsl where the page has clouds to show (CLOUDS).
 *
 * Up to three layers, low, middle and high, each a shell round the Earth between a base and a
 * top at their real heights. Satellite and model data are a few kilometers to the pixel, far
 * too coarse to draw overhead, so they say only how much of each layer is cloud, how thick and
 * of what kind; the clouds' shapes are noise, thresholded so that the share of the sky they
 * cover is the layer's coverage (cloudMap, which can vary round the observer).
 *
 *   shape      fractal noise across the layer, in kilometers on the ground. Heaped clouds
 *              (cumuliform, cumulus and altocumulus) stand on a flat base and rise into domes
 *              as high as the noise is far over its threshold, so that toward the horizon their
 *              sides and tops show; layered ones (stratus, altostratus) fill the layer wherever
 *              there is cloud. High ice clouds (cirrus) are drawn out into streaks along the wind.
 *   light      the sunlight that reaches the cloud's height (sunThrough, so it reddens at sunset
 *              and stays on high cloud after the ground is dark), scattered once (the bright
 *              rim of thin cloud toward the Sun, Henyey-Greenstein) and many times (two-stream:
 *              the thick base of a cloud is grey, its sunlit side white), and lit from below
 *              once the Sun is under the cloud's own horizon, as sunset lights cloud bases;
 *              plus the blue light of the sky on it. Higher layers shade lower ones by their
 *              mean transmission.
 *   the air    between the eye and the cloud dims and blues it, and adds the share of the sky's
 *              light that comes from in front of it, so far cloud banks fade into the horizon.
 *
 * A line of sight is marched through each layer in CLOUD_STEPS steps (one, on phones: the
 * layer as a flat sheet), each a few reads of noise. The clouds are put together with the sky
 * here, before the screen's one conversion to sRGB, which is why they are drawn in this shader
 * and not as a pass of their own blended over it (skyDome.js).
 */

#include ./cloudField.glsl;

// The share of the sky's light around a cloud that it scatters back to the eye
const float CLOUD_AMBIENT = 0.55;
// The ground's light that comes back from a cloud's base (the ground's albedo, roughly)
const float CLOUD_GROUND_BOUNCE = 0.08;
// How much of a step's length through a layer is blurred over (as a pixel's footprint is)
const float CLOUD_STEP_BLUR = 0.6;
// The most steps through a layer (more than CLOUD_STEPS where the line of sight through it is
// long)
#define CLOUD_MAX_STEPS (CLOUD_STEPS * 12)
// Steps to each cloud a line of sight passes (to a feature's width, cloudShape.x): heaped
// cloud needs them to find its faces, a layered one's light changes slowly through it
const float CLOUD_STEPS_PER_CLOUD = 4.0;
const float CLOUD_STEPS_PER_SHEET = 1.0;

// A small number that changes from pixel to pixel, to start the steps at, so that the steps
// through a layer don't show as bands (white noise: a pattern would show as hatching)
float cloudDither() {
    vec3 p = fract(vec3(gl_FragCoord.xyx) * 0.1031);
    p += dot(p, p.zyx + 31.32);
    return fract((p.x + p.y) * p.z);
}

// How far into a cloud the looks toward the Sun go (km), and the share of the sky's light that
// a cloud's lit face sends back, as a white surface's
const vec3 CLOUD_SUN_LOOKS = vec3(0.12, 0.35, 0.9);
const float CLOUD_REFLECT = 0.8;
// (how dark a field of heaped clouds is, to light crossing it, per cloud width as far as it
// covers the sky)
const float CLOUD_FIELD_SHADE = 0.7;

// The optical depth of the cloud of layer i between p (z up through the layer) and the Sun:
// in the cloud it is in (x), whose light it scatters on, and beyond it in the other clouds of
// the layer on the way (y), which shade it as a whole
vec2 cloudToSun(int i, vec3 p, float z, float mu0) {
    vec4 shell = cloudShell[i];
    float sigma = shell.z / (shell.y * cloudKm);  // per km
    float depth = 0.0;
    float last = 0.0;
    for (int k = 0; k < 3; k++) {
        float d = CLOUD_SUN_LOOKS[k];
        vec3 q = p + sunDirection * (d / cloudKm);
        float zq = (length(q) - shell.x) / shell.y;
        if (zq > 1.0 || zq < 0.0) {
            break;
        }
        vec2 x = vec2(dot(q, cloudEast), dot(q, cloudNorth)) * cloudKm;
        float top;
        depth += sigma * (d - last) * cloudDensity(i, x, zq, 0.0, vec2(0.0, 0.5 * d), top);
        last = d;
    }
    // the rest of the way out of the layer, toward the Sun
    float left = (mu0 >= 0.0 ? 1.0 - z : z) * shell.y * cloudKm / max(abs(mu0), 0.01);
    float far = min(left, 300.0) - last;
    float beyond = 0.0;
    if (far > 0.0) {
        vec3 q = p + sunDirection * ((last + 0.5 * far) / cloudKm);
        float cover = cloudCoverAt(i, vec2(dot(q, cloudEast), dot(q, cloudNorth)) * cloudKm);
        // (heaped clouds: about one in so many of a cloud's widths along the way is cloud;
        // layered ones: the whole of it)
        // (within a layered cloud the light goes on diffusing through it, as through the
        // cloud the point is in; ice scatters it mostly onward, so a thin deck of it dims it less)
        float heaped = CLOUD_FIELD_SHADE * far / cloudShape[i].x;
        depth += (1.0 - shell.w) * cover * sigma * far * mix(1.0, 0.3, cloudShape[i].w);
        beyond = shell.w * cover * heaped;
    }
    return vec2(depth, beyond);
}

// Clouds lit by the Sun are many times brighter than the blue sky the view's exposure is set
// for (skyExposure): a white cloud in sunshine is several times past white, and its grey base
// past white too. A camera or the eye brings them within range while keeping their shading,
// the sunlit tops brightest and the bases grey; so here, over a knee about as bright as the
// blue sky, a cloud's light rises only as a power of it (a top in full sunshine, five times
// past white, shows white, and a base a third as bright, a light grey). light: the cloud's own
// light (before exposure).
const float CLOUD_KNEE = 0.3;
const float CLOUD_POWER = 0.43;
vec3 cloudShown(vec3 light) {
    float scale = skyExposure * toneMappingScale();
    float shown = dot(light, LUMA) * scale;
    if (shown <= CLOUD_KNEE) {
        return light;
    }
    return light * (CLOUD_KNEE * pow(shown / CLOUD_KNEE, CLOUD_POWER) / shown);
}

// Steps that find the face of a heaped cloud between two steps through its layer
#define CLOUD_FACE_STEPS 5

// How much cloud of layer i there is at t along the line of sight from origin in direction dir
// (cloudDensity), with the height up through the layer there (z) and the cloud's top; and the
// width of ground (km) a pixel covers there, with a step's length across it (stride; count
// steps through the layer)
float cloudAlong(int i, vec3 origin, vec3 dir, float t, float dz, float stride, float pixelAngle, int count,
                 out float z, out float top, out vec2 footprint) {
    vec3 p = origin + dir * t;
    float r = length(p);
    vec2 x = vec2(dot(p, cloudEast), dot(p, cloudNorth)) * cloudKm;
    z = count > 1 ? clamp((r - cloudShell[i].x) / cloudShell[i].y, 0.0, 1.0) : 0.5;
    float rise = abs(dot(dir, p / r));
    // (finer detail than either would only show as noise; only what is finer than a pixel
    // thins the cloud toward the layer's mean)
    footprint = vec2(t * cloudKm * pixelAngle / max(rise, 0.05),
                     CLOUD_STEP_BLUR * stride * cloudKm * sqrt(max(1.0 - rise * rise, 0.0)));
    return cloudDensity(i, x, z, dz, footprint, top);
}

// The sky's light along dir (from skyFromGround, with whatever else is in it, before exposure)
// with the clouds in front of it. skyThrough: the air's transmittance along dir to space (as
// skyFromGround gives it); pixelAngle: the angle a pixel covers (radians); steps: steps through
// each layer. In `through`, the share of the light from beyond that gets past the clouds.
vec3 cloudsOver(vec3 origin, vec3 dir, vec3 sky, vec3 skyThrough, float pixelAngle, int steps, out float through) {
    through = 1.0;
    if (cloudCover.x + cloudCover.y + cloudCover.z <= 0.0) {
        return sky;
    }
    vec3 color = sky;
    vec2 toSpace = airColumns(origin, dir);
    float cosTheta = dot(dir, sunDirection);
    float jitter = cloudDither();
    // the far layers first: the highest is behind the others along every line of sight
    for (int i = CLOUD_LAYERS - 1; i >= 0; i--) {
        if (cloudCover[i] <= 0.0) {
            continue;
        }
        vec4 shell = cloudShell[i];
        vec4 shape = cloudShape[i];
        float t0 = length(origin) < shell.x ? shellExit(origin, dir, shell.x) : 0.0;
        float t1 = shellExit(origin, dir, shell.x + shell.y);
        float sigma = shell.z / shell.y;  // extinction per scene unit, inside a cloud
        float g = mix(0.85, 0.75, shape.w);
        float phase = PI * henyeyGreenstein(cosTheta, g);
        float shade = cloudShadeAbove(i, 1.0);
        // (more steps where the line of sight is long through the layer, as toward the horizon,
        // CLOUD_STEPS_PER_CLOUD to each cloud it passes, up to CLOUD_MAX_STEPS)
        float perCloud = shell.w >= 0.5 ? CLOUD_STEPS_PER_CLOUD : CLOUD_STEPS_PER_SHEET;
        int count = steps > 1 ? clamp(int((t1 - t0) * cloudKm * perCloud / shape.x), steps, CLOUD_MAX_STEPS) : 1;
        float stride = (t1 - t0) / float(count);

        vec3 light = vec3(0.0);
        float cloudT = 1.0;
        float tMid = 0.5 * (t0 + t1);
        // Heaped cloud has a face: where the line of sight first meets it, found between the
        // step before and the first step in it, so that its edge is sharp and not noise
        // (and from under the layer, it first meets the flat base, at t0: looked for there first)
        bool heaped = shell.w >= 0.5;
        bool face = heaped && count > 1;
        int first = face ? -1 : 0;
        float before = t0;
        for (int k = -1; k < CLOUD_MAX_STEPS; k++) {
            if (k < first) {
                continue;
            }
            if (k >= count || cloudT < 0.01) {
                break;
            }
            float t = k < 0 ? t0 + 1e-4 * stride : t0 + (float(k) + (count > 1 ? jitter : 0.5)) * stride;
            float dz = k < 0 ? 0.0 : count > 1 ? stride * abs(dot(dir, normalize(origin + dir * t))) / shell.y : 1.0;
            float z, top;
            vec2 footprint;
            float density = cloudAlong(i, origin, dir, t, dz, stride, pixelAngle, count, z, top, footprint);
            if (density <= 0.0) {
                before = t;
                continue;
            }
            if (face) {
                face = false;
                if (k < 0) {
                    before = t;
                }
                float a = before;
                float b = t;
                for (int j = 0; j < CLOUD_FACE_STEPS; j++) {
                    float m = 0.5 * (a + b);
                    float zm, topm;
                    vec2 fm;
                    if (cloudAlong(i, origin, dir, m, 0.0, stride, pixelAngle, count, zm, topm, fm) > 0.0) {
                        b = m;
                    } else {
                        a = m;
                    }
                }
                cloudAlong(i, origin, dir, b, 0.0, stride, pixelAngle, count, z, top, footprint);
                t = b;
            }
            vec3 p = origin + dir * t;
            float r = length(p);
            vec3 up = p / r;
            // (a heaped cloud is opaque but for its thin edges: the share of the step's heights
            // inside it (cloudDensity) stands for the share of the pixel it covers, which keeps
            // the edges of its domes smooth)
            float alpha = mix(1.0 - exp(-sigma * stride * density), density * (1.0 - exp(-sigma * stride)), shell.w);

            // The light on the cloud here: the Sun's, through the air down to its height and
            // the clouds above, from above while the Sun is over the cloud's own horizon and
            // from below once it is under it (and from the side, as far as a heaped cloud has
            // sides to catch it); through the cloud between here and the face toward the Sun
            float mu0 = dot(sunDirection, up);
            vec3 sun = sunColor * sunThrough(airColumns(p, sunDirection)) * shade;
            // How much cloud the sunlight crosses to get here: a few looks toward the Sun close
            // by, for the shade of the cloud's own body (its side away from a low Sun, its base
            // under a high one), and beyond them the rest of the way through the layer on
            // average, as far as the layer there covers the sky (so that a low Sun under a
            // broken deck lights the cloud only where the sky toward it opens up)
            vec2 toSun = cloudToSun(i, p, z, mu0);
            float depth = toSun.x;
            sun *= exp(-toSun.y);
            float direct = exp(-depth);
            // (light scattered many times: as much as comes in, near the cloud's lit face, and
            // less deeper in; only in cloud thick enough to scatter it many times)
            float scattered = CLOUD_REFLECT * 2.0 / (2.0 + (1.0 - g) * depth) * (1.0 - exp(-0.5 * shell.z));
            vec3 skyOn = skyIrradiance(mu0, airColumnsAt(r - earthRadius, max(mu0, 0.0)));
            // (the sky's light on it: on a heaped cloud's sides and top, less on its base; into
            // a layered one through its top, diffusing down through it as the Sun's does)
            float skyward = mix(2.0 / (2.0 + (1.0 - g) * shell.z * max(top - z, 0.0)), mix(0.4, 1.0, min(z, top) / max(top, 1e-3)), shell.w);
            vec3 source = sun * (scattered + phase * direct) + skyOn * (CLOUD_AMBIENT * skyward)
                        + CLOUD_GROUND_BOUNCE * (sun * max(mu0, 0.0) + skyOn);
            light += cloudT * alpha * source;
            cloudT *= 1.0 - alpha;
        }
        if (cloudT >= 1.0) {
            continue;
        }
        // The air between the eye and the cloud: what it lets through, and the share of the
        // sky's light it makes (the air's light in front of the cloud)
        vec3 p = origin + dir * tMid;
        vec3 near = sunThrough(max(toSpace - airColumns(p, dir), 0.0));
        vec3 share = clamp((1.0 - near) / max(1.0 - skyThrough, vec3(1e-4)), 0.0, 1.0);
        // The Sun lights the air only as far as this layer and those above it leave the sky
        // open; under the cloud the air is lit by it instead, and about as brightly as it is
        // (so an overcast stays grey down to the horizon)
        float mu0 = max(dot(sunDirection, normalize(p)), 0.05);
        float sunlit = 1.0;
        for (int j = i; j < CLOUD_LAYERS; j++) {
            sunlit *= mix(1.0, exp(-cloudShell[j].z / mu0), cloudCover[j]);
        }
        vec3 seen = cloudShown(light / (1.0 - cloudT));
        vec3 airLight = sky * share * sunlit + (1.0 - sunlit) * (1.0 - near) * seen;
        color = airLight + cloudT * (color - airLight) + near * seen * (1.0 - cloudT);
        through *= cloudT;
    }
    return color;
}

#ifdef CLOUD_CACHE
// The clouds drawn once into a picture of the whole sky round the observer, a slice of it
// every frame (cloudCacheFragment.glsl, skyDome.js: renderClouds), which the sky and the sea's
// mirror read instead of marching through the clouds for every pixel. Each texel is a line
// of sight: its columns go round the compass from north through east, its rows from the
// horizon to the zenith, closest together near the horizon (the elevation goes as the square
// of the row's share of the way up), where clouds are far away and small. It holds the light
// the clouds and the air in front of them add (times the sky's exposure, for the precision of
// half floats in twilight), and the share of the sky behind them that they let through: so
// the sky behind is still worked out for each pixel, and the clear sky is as sharp as ever.
uniform sampler2D cloudCache;
uniform vec2 cloudCacheSize; // its columns and rows

vec2 cloudCacheAt(vec3 dir) {
    float elevation = asin(clamp(dot(dir, observerUp), 0.0, 1.0));
    float azimuth = atan(dot(dir, cloudEast), dot(dir, cloudNorth));
    float row = sqrt(elevation / (0.5 * PI)) * (cloudCacheSize.y - 1.0) + 0.5;
    return vec2(azimuth / (2.0 * PI), row / cloudCacheSize.y);
}

// The sky with the clouds in front of it, from the cache, and the share of what is behind
// them that they let through
vec3 cloudsFromCache(vec3 dir, vec3 sky, out float through) {
    vec4 cached = textureLod(cloudCache, cloudCacheAt(dir), 0.0);
    through = cached.a;
    return cached.rgb / skyExposure + through * sky;
}
#endif

// The share of the Sun's light that gets through the clouds (for its glare): from the cache
// where there is one, rather than through the noise again for every pixel
float cloudsOverSun(vec3 origin) {
#ifdef CLOUD_CACHE
    return textureLod(cloudCache, cloudCacheAt(sunDirection), 0.0).a;
#else
    return cloudThrough(origin, sunDirection);
#endif
}

// The sky with its clouds, for the sea's mirror (one step through each layer, or the cache)
vec3 skyWithClouds(vec3 origin, vec3 dir, float pixelAngle, out vec3 transmittance) {
    vec3 sky = skyFromGround(origin, dir, transmittance);
    float through;
#ifdef CLOUD_CACHE
    sky = cloudsFromCache(dir, sky, through);
#else
    sky = cloudsOver(origin, dir, sky, transmittance, pixelAngle, 1, through);
#endif
    transmittance *= through;
    return sky;
}

// The sunlight on the ground at `position` that gets through the clouds (cloudThrough), and
// the skylight there under them: under a layer, what the sky's light and the sunlight become
// after crossing it, as far as the layer covers the sky (two-stream, layers on average)
float cloudShadow(vec3 position) {
    return cloudThrough(position, sunDirection);
}

vec3 skylightUnderClouds(vec3 skylight, vec3 sunlight, float mu0) {
    vec3 light = skylight;
    for (int i = CLOUD_LAYERS - 1; i >= 0; i--) {
        if (cloudCover[i] <= 0.0) {
            continue;
        }
        float tau = cloudShell[i].z;
        float g = mix(0.85, 0.75, cloudShape[i].w);
        float total = 2.0 / (2.0 + (1.0 - g) * tau);
        float direct = exp(-tau / max(mu0, 0.05));
        vec3 under = light * total + sunlight * max(mu0, 0.0) * max(total - direct, 0.0);
        float cover = cloudCoverAt(i, vec2(0.0));
        light = mix(light, under, cover);
    }
    return light;
}
