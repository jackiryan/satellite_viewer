// Sky View: the planets (planetMarkers.js)
//
// One point per planet. Its size (CSS pixels) and brightness come from its magnitude, worked out
// on the CPU; the sprite holds the planet's core and the glow around it.

uniform float pixelRatio;

attribute vec3 color;
attribute float size;
attribute float brightness;

varying vec3 vColor;
varying float vBrightness;
varying float vSize;

void main() {
    vColor = color;
    vBrightness = brightness;
    vSize = size * pixelRatio;
    gl_PointSize = vSize;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
