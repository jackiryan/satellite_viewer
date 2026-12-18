/* cloudCacheFragment.glsl - the clouds round the observer drawn into the cache that the sky and
 * the sea's mirror read (CLOUD_CACHE in clouds.glsl, which says how it is laid out; skyDome.js:
 * renderClouds). Each texel marches its line of sight through the layers as the sky once did
 * for each pixel (cloudsOver), and keeps what the clouds and the air in front of them add to
 * the sky behind, and how much of it they let through. The sky behind is worked out here as
 * well only for that: the light the air in front of a cloud scatters is a share of it.
 */
#include ./skyFromGround.glsl;

uniform vec2 cloudCacheSize; // the cache's columns and rows (not CLOUD_CACHE: this pass draws it, so must not read it)

void main() {
    // (the texel's line of sight: gl_FragCoord is at the texel's middle)
    float azimuth = gl_FragCoord.x / cloudCacheSize.x * 2.0 * PI;
    float up = (gl_FragCoord.y - 0.5) / (cloudCacheSize.y - 1.0);
    float elevation = up * up * 0.5 * PI;
    vec3 dir = cos(elevation) * (sin(azimuth) * cloudEast + cos(azimuth) * cloudNorth) + sin(elevation) * observerUp;
    dir = normalize(dir + max(0.001 - dot(dir, observerUp), 0.0) * observerUp);
    // the angle a texel covers, for the clouds' detail (as a pixel's)
    float pixelAngle = max(length(fwidth(dir)), 1e-6);

    vec3 origin = observerUp * earthRadius;
    vec3 transmittance = vec3(1.0);
    vec3 sky = vec3(0.0);
    if (sunlitAir > 0.5) {
        sky = skyFromGround(origin, dir, transmittance);
    }
    float through;
    vec3 seen = cloudsOver(origin, dir, sky, transmittance, pixelAngle, CLOUD_STEPS, through);
    gl_FragColor = vec4(max(seen - through * sky, 0.0) * skyExposure, through);
}
