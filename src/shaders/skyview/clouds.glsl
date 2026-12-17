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

// How far the sides of a heaped cloud catch the light of a Sun level with it (the cosine they
// count as facing it with, at the least)
const float CLOUD_SIDE_LIGHT = 0.3;
// The share of the sky's light around a cloud that it scatters back to the eye
const float CLOUD_AMBIENT = 0.55;
// The ground's light that comes back from a cloud's base (the ground's albedo, roughly)
const float CLOUD_GROUND_BOUNCE = 0.08;

// A small number that changes from pixel to pixel, to start the steps at, so that the steps
// through a layer don't show as bands
float cloudDither() {
    return fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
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
        float stride = (t1 - t0) / float(steps);

        vec3 light = vec3(0.0);
        float cloudT = 1.0;
        float tMid = 0.5 * (t0 + t1);
        for (int k = 0; k < CLOUD_STEPS; k++) {
            if (k >= steps || cloudT < 0.01) {
                break;
            }
            float t = t0 + (float(k) + (steps > 1 ? jitter : 0.5)) * stride;
            vec3 p = origin + dir * t;
            float r = length(p);
            vec3 up = p / r;
            vec2 x = vec2(dot(p, cloudEast), dot(p, cloudNorth)) * cloudKm;
            float z = steps > 1 ? clamp((r - shell.x) / shell.y, 0.0, 1.0) : 0.5;
            float footprint = t * cloudKm * pixelAngle / max(abs(dot(dir, up)), 0.05);
            float top;
            float density = cloudDensity(i, x, z, footprint, top);
            if (density <= 0.0) {
                continue;
            }
            float tau = sigma * stride * density;
            float alpha = 1.0 - exp(-tau);

            // The light on the cloud here: the Sun's, through the air down to its height and
            // the clouds above, from above while the Sun is over the cloud's own horizon and
            // from below once it is under it (and from the side, as far as a heaped cloud has
            // sides to catch it); through the cloud between here and the face toward the Sun
            float mu0 = dot(sunDirection, up);
            vec3 sun = sunColor * sunThrough(airColumns(p, sunDirection)) * shade;
            float facing = sqrt(mu0 * mu0 + pow(CLOUD_SIDE_LIGHT * shell.w + 0.05, 2.0));
            float depth = shell.z * (mu0 >= 0.0 ? max(top - z, 0.0) : z);
            float direct = exp(-depth / facing);
            float scattered = facing * 2.0 / (2.0 + (1.0 - g) * depth) * (1.0 - direct);
            vec3 skyOn = skyIrradiance(mu0, airColumnsAt(r - earthRadius, max(mu0, 0.0)));
            vec3 source = sun * (scattered + phase * direct) + skyOn * CLOUD_AMBIENT
                        + CLOUD_GROUND_BOUNCE * (sun * max(mu0, 0.0) + skyOn);
            light += cloudT * alpha * source;
            cloudT *= 1.0 - alpha;
        }
        if (cloudT >= 1.0) {
            continue;
        }
        // The air between the eye and the cloud: what it lets through, and the share of the
        // sky's light it makes (the air's light in front of the cloud), in the shade of the
        // clouds above it
        vec3 p = origin + dir * tMid;
        vec3 near = sunThrough(max(toSpace - airColumns(p, dir), 0.0));
        vec3 share = clamp((1.0 - near) / max(1.0 - skyThrough, vec3(1e-4)), 0.0, 1.0);
        vec3 airLight = sky * share * cloudShadeAbove(i - 1, 1.0);
        color = airLight + cloudT * (color - airLight) + near * light;
        through *= cloudT;
    }
    return color;
}

// The sky with its clouds, for the sea's mirror (one step through each layer)
vec3 skyWithClouds(vec3 origin, vec3 dir, float pixelAngle, out vec3 transmittance) {
    vec3 sky = skyFromGround(origin, dir, transmittance);
    float through;
    sky = cloudsOver(origin, dir, sky, transmittance, pixelAngle, 1, through);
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
