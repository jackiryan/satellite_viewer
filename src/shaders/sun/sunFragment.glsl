// Sun Shader

// Permission is hereby granted, free of charge, to any person obtaining a copy of
// this software and associated documentation files (the “Software”), to deal in the
// Software without restriction, including without limitation the rights to use, copy,
// modify, merge, publish, distribute, sublicense, and/or sell copies of the Software,
// and to permit persons to whom the Software is furnished to do so, subject to the
// following conditions:
//
// The above copyright notice and this permission notice shall be included in all copies
// or substantial portions of the Software.

// THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
// PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
// HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
// OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
// SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

uniform vec3 uSunDirection;
// The Earth and the Moon (center and radius), which hide the disk where they are in front of it
// and put out the glare as they cover it. A radius of 0 leaves one out.
uniform vec4 uEarth;
uniform vec4 uMoon;

varying vec3 vDirection;

// Sun glare, the way the eye sees a light far too bright to look at (after Spencer et al. 1995,
// "Physically-based glare effects for digital images", and Ritschel et al. 2009, "Temporal
// glare"). Light scattered inside the eye spreads around the sun as a bloom, and diffraction by
// the fibers of the eye's lens fans it out into the ciliary corona: a dense burst of fine needles
// of uneven length, whose tips run slightly red because red light diffracts further than blue.
// Both happen in the eye rather than in the sky, so they follow the view:
//   - the needles keep their direction on screen however the camera turns;
//   - they shimmer as the eye moves (here, as the sun moves across the view), each needle
//     brightening, fading and changing length on its own;
//   - the glare is largest looking straight at the sun and shrinks into peripheral vision;
//   - it lies over everything in view, the Earth included, and goes out as the Earth or the
//     Moon covers the sun.
const float SUN_ANGULAR_RADIUS = 0.00296; // radians; the disk drawn by the SDF in sunDisk()
const float GLARE_REACH = 0.25;           // longest needles, looking straight at the sun (radians, ~7 degrees); sunVertex.glsl sizes the quad to it
const float PERIPHERAL_GLARE = 0.4;       // size and brightness of the glare at the edge of vision, relative to straight on
const float GAZE_FALLOFF = 0.35;          // tan of the angle off the view center where the glare is halfway there (~19 degrees)
const float SHIMMER_PERIOD = 0.12;        // how far the sun moves across the view (tan of the angle, ~7 degrees) for a needle to brighten and fade
const float NEEDLE_WIDTH = 0.0005;        // radians; needles are never drawn thinner than a pixel
// Needle length for red, green and blue relative to green (diffraction angle grows with wavelength)
const vec3 NEEDLE_DISPERSION = vec3(1.12, 1.0, 0.86);

// Limb glow: sunlight scattered forward by the air above the limb, which lights up a stretch of
// the limb either side of the sun as it comes up to the limb or sets behind it. It is in the sky,
// not the eye, so it shows while the Earth hides the sun, and it keeps to the air: it falls off
// with the height above the ground of the line of sight's closest approach, as the amount of air
// along it does. The atmosphere's own glow (atmosphereFragment.glsl) is not changed.
const float LIMB_GLOW_STRENGTH = 2.5;     // brightness on the limb straight in front of the sun
const float LIMB_GLOW_WIDTH = 0.018;      // radians from the sun for the glow to fade to 1/e (it is gone by GLARE_REACH)
const float LIMB_GLOW_HEIGHT = 0.025;      // scene units above the ground for it to fade to 1/e: the air's scale height (8 km), stretched by earth.js's atmosphereHeightScale

// Hash without sine (Dave Hoskins), stable across GPUs
float hash11(float p) {
    p = fract(p * 0.1031);
    p *= p + 33.33;
    p *= p + p;
    return fract(p);
}

// One ring of needles around the sun, one per angular cell, each with its own direction jitter,
// length and brightness. u: angle around the sun in cells (0 to count), dist: angular distance
// from the sun (radians), width: needle half-width (radians), reach: the longest needle,
// shimmer: the sun's position in the view in units of SHIMMER_PERIOD. A needle can lie anywhere
// in its cell, so the cells either side are checked too.
vec3 needleRing(float u, float count, float dist, float width, float reach, vec2 shimmer, float seed) {
    float cellAngle = 6.2831853 / count;
    float home = floor(u);
    vec3 sum = vec3(0.0);
    for (int k = -1; k <= 1; k++) {
        float cell = home + float(k);
        float id = mod(cell, count) + seed;           // wraps around the circle
        float offset = hash11(id);
        float size = hash11(id + 0.37);
        float phase = hash11(id + 0.71);
        float heading = 6.2831853 * hash11(id + 0.13);
        float strength = hash11(id + 0.53);
        // Each needle swings between dim and bright as the sun moves across the view, along a
        // direction of its own, so moving the camera reshuffles which ones stand out
        float swing = 0.5 + 0.5 * sin(6.2831853 * (dot(shimmer, vec2(cos(heading), sin(heading))) + phase));
        // A few long, bright needles and many short, faint ones
        float needleLength = reach * (0.15 + 0.85 * size * size) * (0.6 + 0.4 * swing);
        float across = (u - cell - offset) * cellAngle * dist;   // distance from the needle's center line
        vec3 along = max(1.0 - dist / (needleLength * NEEDLE_DISPERSION), 0.0);
        sum += (0.15 + strength * strength) * (0.25 + 0.75 * swing)
             * exp(-across * across / (width * width)) * along * along;
    }
    return sum;
}

// The sun's disk: a signed distance to its edge, sharpened into a bright core
float sunDisk(float dist) {
    float s = max(0.0, (1.0 - 1.5 * (dist - SUN_ANGULAR_RADIUS)));
    s = pow(s, 50.0);
    return pow(s, 5.0);
}

// Angle between two directions, accurate even when they are close together (unlike the acos of
// their dot product)
float angleBetween(vec3 a, vec3 b) {
    return atan(length(cross(a, b)), dot(a, b));
}

// Angle from direction dir (looking out from the camera) to the outline of a body (center and
// radius); negative inside it. A radius of 0 is no body, farther than any angle.
float pastEdge(vec4 body, vec3 dir) {
    if (body.w <= 0.0) return 4.0;
    vec3 toBody = body.xyz - cameraPosition;
    return angleBetween(dir, toBody) - asin(min(body.w / length(toBody), 1.0));
}

// The same for whichever of the Earth and the Moon is nearer
float pastBodies(vec3 dir) {
    return min(pastEdge(uEarth, dir), pastEdge(uMoon, dir));
}

// The limb glow in direction dir, dist from the sun (see LIMB_GLOW_STRENGTH); edged over a pixel
// at the limb, where the Earth cuts it off
float limbGlow(vec3 dir, float dist, float pixelAngle) {
    vec3 toEarth = uEarth.xyz - cameraPosition;
    float along = dot(toEarth, dir);
    if (along <= 0.0) return 0.0;   // the line of sight leads away from the Earth
    float height = length(toEarth - dir * along) - uEarth.w;
    return LIMB_GLOW_STRENGTH * exp(-dist / LIMB_GLOW_WIDTH) * exp(-max(height, 0.0) / LIMB_GLOW_HEIGHT)
         * clamp(pastEdge(uEarth, dir) / pixelAngle + 0.5, 0.0, 1.0);
}

// Disk, limb glow and glare at sky direction dir, for a sun in direction sun (both unit vectors).
// pixelAngle: the angle one pixel covers, so needles stay at least a pixel wide.
vec3 sunLight(vec3 dir, vec3 sun, float pixelAngle) {
    vec3 offset = dir - sun;
    float dist = length(offset);                 // the chord, which is the angle from the sun this close
    if (dist > GLARE_REACH) return vec3(0.0);    // the rest of the sky
    // The light in the sky: the disk, where neither the Earth nor the Moon is in front of it
    // (edged over a pixel), and the air it lights above the limb
    vec3 sky = vec3(sunDisk(dist) * clamp(pastBodies(dir) / pixelAngle + 0.5, 0.0, 1.0)
                    + limbGlow(dir, dist, pixelAngle));

    // Where the sun is in the view: x and y are the tangents of its angle off the view center
    // along the screen axes. The sun behind the camera can't dazzle.
    mat3 toView = mat3(viewMatrix);
    vec3 sunView = toView * sun;
    if (sunView.z > -1e-3) return sky;
    vec2 sunInView = sunView.xy / -sunView.z;
    float gaze = mix(PERIPHERAL_GLARE, 1.0, 1.0 / (1.0 + dot(sunInView, sunInView) / (GAZE_FALLOFF * GAZE_FALLOFF)));

    // How much of the sun the Earth and the Moon leave showing
    float visible = smoothstep(-SUN_ANGULAR_RADIUS, 3.0 * SUN_ANGULAR_RADIUS, pastBodies(sun));
    if (visible <= 0.0) return sky;

    // Direction away from the sun on screen. A straight line through the sun on screen is a great
    // circle through it on the sky, so this stays the same all along each needle.
    vec3 offsetView = toView * offset;
    vec2 onScreen = offsetView.xy * -sunView.z + sunView.xy * offsetView.z;
    float around = atan(onScreen.y, onScreen.x + 1e-12) / 6.2831853 + 0.5;

    // Ciliary corona: a ring of long needles and a denser ring of short ones, brightest near the sun
    float reach = GLARE_REACH * gaze;
    vec2 shimmer = sunInView / SHIMMER_PERIOD;
    float width = max(NEEDLE_WIDTH, pixelAngle);
    vec3 needles = needleRing(around * 64.0, 64.0, dist, width, reach, shimmer, 0.0)
                 + 0.7 * needleRing(around * 233.0, 233.0, dist, width, 0.5 * reach, shimmer, 97.0);
    needles *= 1.1 * 0.012 / (dist + 0.012);

    // Bloom: a hot core and a glow falling off as a power of the angle, as scattering in the eye
    // does, so it has no edge; it still fades out before GLARE_REACH
    float glowSize = 0.008 * gaze;
    float bloom = 1.2 * exp(-dist / (0.004 * gaze)) + 0.3 * pow(glowSize / (dist + glowSize), 2.0);
    bloom *= 1.0 - smoothstep(0.5 * GLARE_REACH, GLARE_REACH, dist);

    return sky + visible * gaze * (bloom + needles);
}

void main() {
    // The direction of this pixel from the camera, and the angle a pixel covers (taken here,
    // outside any branch)
    vec3 dir = normalize(vDirection);
    float pixelAngle = length(dFdx(dir));
    vec3 sunRays = sunLight(dir, normalize(uSunDirection), pixelAngle);
    // Sorry, everyone... the sun is white actually. Approximating the spectral irradiance of
    // the sun as a 6500k blackbody (observed at the top of the atmosphere), the sRGB value
    // would be (255, 255, 255). This is rather boring to look at, so I've made it a bit more
    // yellow than real life (~5100k) to make things interesting.
    gl_FragColor = vec4(vec3(1.0, 0.98, 0.65) * sunRays, 1.0);

    #include <tonemapping_fragment>
    #include <colorspace_fragment>
}
