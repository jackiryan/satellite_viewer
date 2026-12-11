// Sky View: the sky (skyDome.js)
//
// The light of the air (skyFromGround.glsl), drawn over the stars. The stars stay in the picture
// below it, dimmed by the blending (skyDome.js) by starVisibility: the eye can't see them while it
// is adapted to a bright sky, and they come out one by one as the twilight fades.

#include ./skyFromGround.glsl;

uniform float starVisibility; // how much of the starlight behind the sky shows through
uniform vec3 nightSky;        // the faint glow of a dark night sky (airglow, zodiacal light, starlight)
uniform float skyExposure;    // the eye's adaptation, on top of the renderer's exposure (skyDome.js)

varying vec3 vDirection;

void main() {
    vec3 dir = normalize(vDirection);
    // below the horizon the ground (groundFragment.glsl) covers the sky, so the sky there is
    // the sky just above the horizon, which is what the haze over the ground fades to
    float mu = dot(dir, observerUp);
    dir = normalize(dir + max(0.001 - mu, 0.0) * observerUp);

    vec3 transmittance;
    vec3 color = skyFromGround(observerUp * earthRadius, dir, transmittance) + nightSky;

    gl_FragColor = vec4(color * skyExposure, starVisibility);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    gl_FragColor.rgb = ditherOutput(gl_FragColor.rgb);
}
