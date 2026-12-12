// Sky View: the planets (planetMarkers.js)
//
// A planet shows to the eye as a point of light, like a bright star: its disk is far smaller
// than a pixel unless the view is zoomed in a long way. The sprite draws the disk at its true
// radius (never under about a pixel) with an edge softened over about a pixel, the way a star's
// light spreads, so a point brighter than 1 burns out a little wider, as bright stars do. There
// is no glow around it. It is added to the sky behind it (additive blending), so it shows over
// the night sky and the day sky alike, and brightness, which also fades the planet out as the
// sky gets too bright to see it, scales all of it.

varying vec3 vColor;
varying float vBrightness;
varying float vSize;
varying float vRadius;

// How far the edge spreads, in pixels (the sigma of the falloff outside the disk)
const float EDGE_SIGMA = 0.75;

void main() {
    if (vBrightness <= 0.0) discard;
    // distance from the middle of the point, in drawing-buffer pixels
    float r = length(gl_PointCoord - 0.5) * vSize;
    float outside = max(r - vRadius, 0.0);
    float light = exp(-0.5 * outside * outside / (EDGE_SIGMA * EDGE_SIGMA));
    // the sprite's corners hold nothing, so no square shows around it
    light *= 1.0 - smoothstep(0.5 * vSize - 1.0, 0.5 * vSize, r);
    if (light <= 0.002) discard;

    // a bright point burns out toward white
    vec3 color = mix(vColor, vec3(1.0), 0.3) * light * vBrightness;

    gl_FragColor = vec4(color, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
}
