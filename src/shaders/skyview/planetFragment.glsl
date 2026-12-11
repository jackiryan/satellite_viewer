// Sky View: the planets (planetMarkers.js)
//
// A planet shows to the eye as a point brighter than the stars around it, with a little glow
// that light scattered in the eye (and the air) spreads around it. The sprite draws that: a small
// near-white core, so it reads as a point of light, inside a soft glow in the planet's color that
// fades to nothing at the sprite's edge. It is added to the sky behind it (additive blending), so
// it shows over the night sky and the day sky alike, and brightness, which also fades the planet
// out as the sky gets too bright to see it, scales all of it.

varying vec3 vColor;
varying float vBrightness;
varying float vSize;

// Radius of the core, as a fraction of the sprite's radius
const float CORE_RADIUS = 0.22;
// How fast the glow falls off from the core (a Gaussian in the distance from the middle)
const float GLOW_FALLOFF = 9.0;
const float GLOW_STRENGTH = 0.55;

void main() {
    if (vBrightness <= 0.0) discard;
    // distance from the middle of the sprite: 0 there, 1 at its edge
    float r = length(gl_PointCoord - 0.5) * 2.0;
    if (r >= 1.0) discard;

    // the core's edge is smoothed over about one pixel, whatever the sprite's size
    float pixel = 2.0 / max(vSize, 1.0);
    float core = 1.0 - smoothstep(CORE_RADIUS - pixel, CORE_RADIUS + pixel, r);
    // the glow ends exactly at the sprite's edge, so no square shows around it
    float glow = GLOW_STRENGTH * exp(-GLOW_FALLOFF * r * r) * (1.0 - r);

    // the core is a little whiter than the glow: a bright point burns out toward white
    vec3 coreColor = mix(vColor, vec3(1.0), 0.45);
    vec3 color = (coreColor * core + vColor * glow) * vBrightness;

    gl_FragColor = vec4(color, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
}
