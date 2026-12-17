// Sky View: the planets (planetMarkers.js)
//
// One point per planet. Its disk's radius and the sprite's size (both in drawing-buffer pixels)
// and its brightness are worked out on the CPU from the planet's true size and magnitude.

attribute vec3 color;
attribute float size;
attribute float radius;
attribute float brightness;

varying vec3 vColor;
varying float vBrightness;
varying float vSize;
varying float vRadius;

#ifdef CLOUDS
#include ./cloudField.glsl;
#endif

void main() {
    vColor = color;
    vBrightness = brightness;
#ifdef CLOUDS
    // hidden behind the clouds, as far as they hide it (cloudField.glsl)
    vBrightness *= cloudThrough(cloudOrigin, normalize((modelMatrix * vec4(position, 1.0)).xyz - cameraPosition));
#endif
    vSize = size;
    vRadius = radius;
    gl_PointSize = size;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
