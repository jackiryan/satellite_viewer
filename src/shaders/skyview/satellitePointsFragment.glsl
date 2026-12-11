// Sky View: the satellites, as points of light (skySatellites.js, satellitePointsVertex.glsl)
//
// A round disc with an edge softened over a pixel, in the group's color (the same color as on
// the satellites page and in the Satellites menu). With SELECTION_RING, a thin ring instead,
// mostly white so that it stands out from the satellites around it.

uniform vec3 uColor;
uniform float uPixelRatio;

#ifdef SELECTION_RING
varying vec3 vColor;
#endif

varying float vBrightness;
varying float vEdge;

// Thickness of the selection ring (CSS pixels)
const float RING_WIDTH = 1.6;

void main() {
    // distance from the point's center, 1 at the edge of the point
    float r = length(gl_PointCoord * 2.0 - 1.0);
    if (r > 1.0) {
        discard;
    }
    float outer = 1.0 - vEdge;

    #ifdef SELECTION_RING
    float inner = outer - RING_WIDTH * uPixelRatio * vEdge;
    float alpha = smoothstep(inner - vEdge, inner, r) * (1.0 - smoothstep(outer, 1.0, r));
    vec3 color = mix(vColor, vec3(1.0), 0.75);
    #else
    float alpha = 1.0 - smoothstep(outer, 1.0, r);
    vec3 color = uColor * vBrightness;
    #endif

    if (alpha <= 0.0) {
        discard;
    }
    gl_FragColor = vec4(color, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
}
