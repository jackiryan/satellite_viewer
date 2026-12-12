// Sky View: the sky seen from the ground (skyDome.js): the light of the air (skyFromGround.glsl),
// over the stars drawn before it, and the Sun's disk at its true size.
//
// The Sun is drawn here rather than as a separate quad. The renderer blends after converting
// each draw to sRGB, so light added by a second draw over a bright sky comes out far too strong;
// here the disk adds to the sky's light before the one conversion. Its light crosses the same air
// as the sky's (transmittance), so the disk turns orange and red as it sets.
#include ./skyFromGround.glsl;

uniform float starVisibility; // how much of the starlight behind the sky shows through
uniform vec3 nightSky;        // the faint glow of a dark night sky (airglow, zodiacal light, starlight)
uniform float skyExposure;    // the eye's adaptation, on top of the renderer's exposure (skyDome.js)
uniform float daylight;       // 0 takes away the air's light, for "Hide Daylight"
uniform float sunExposure;    // the exposure for the Sun's light: the day sky's, even with the daylight hidden
uniform float sunAngularRadius; // radians
uniform vec4 moonSphere;      // the Moon's center and radius in the scene, which can cover the Sun

varying vec3 vDirection;

// The Sun's disk is far brighter than anything the screen can show: this only has to be enough
// to stay white at the day sky's exposure, and to keep its color when the air reddens it
const float SUN_RADIANCE = 60.0;
// A little glare around the disk, falling off over about a degree, so it reads as brilliant
// rather than as a flat white dot; the air's own forward scattering adds the wider glow
const float GLARE_STRENGTH = 0.01;
const float GLARE_WIDTH = 0.006; // radians

// Angle (radians) between two unit vectors, accurate for small angles
float angleBetween(vec3 a, vec3 b) {
    return atan(length(cross(a, b)), dot(a, b));
}

void main() {
    vec3 viewDir = normalize(vDirection);
    // the angle one pixel covers, for smooth edges (taken outside any branch)
    float pixelAngle = max(length(fwidth(viewDir)), 1e-6);

    // below the horizon the ground (groundFragment.glsl) covers the sky, so the sky there is
    // the sky just above the horizon, which is what the haze over the ground fades to
    float mu = dot(viewDir, observerUp);
    vec3 dir = normalize(viewDir + max(0.001 - mu, 0.0) * observerUp);

    vec3 transmittance;
    vec3 color = daylight * skyFromGround(observerUp * earthRadius, dir, transmittance) + nightSky;
    transmittance = mix(vec3(1.0), transmittance, daylight);

    // The Sun: a limb-darkened disk, edged over a pixel, hidden where the Moon is in front of it
    float fromSun = angleBetween(viewDir, sunDirection);
    if (fromSun < 0.05) {
        float x = clamp(fromSun / sunAngularRadius, 0.0, 1.0);
        float limb = 1.0 - 0.6 * (1.0 - sqrt(1.0 - x * x));
        float disk = clamp((sunAngularRadius - fromSun) / pixelAngle + 0.5, 0.0, 1.0) * limb;
        // and the glare dims with the share of the disk the Moon leaves showing (roughly)
        float showing = 1.0;
        if (moonSphere.w > 0.0) {
            vec3 toMoon = normalize(moonSphere.xyz - cameraPosition);
            float moonRadius = asin(min(moonSphere.w / length(moonSphere.xyz - cameraPosition), 1.0));
            disk *= clamp((angleBetween(viewDir, toMoon) - moonRadius) / pixelAngle + 0.5, 0.0, 1.0);
            showing = clamp((angleBetween(sunDirection, toMoon) - moonRadius + sunAngularRadius)
                            / (2.0 * sunAngularRadius), 0.0, 1.0);
        }
        float glare = showing * GLARE_STRENGTH * pow(GLARE_WIDTH / (fromSun + GLARE_WIDTH), 2.0)
                    * (1.0 - smoothstep(0.03, 0.05, fromSun));
        // in the sky's units before its exposure, so the sky's exposure is undone and the Sun's put on
        color += SUN_RADIANCE * (disk + glare) * transmittance * sunColor * (sunExposure / skyExposure);
    }

    gl_FragColor = vec4(color * skyExposure, starVisibility);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    gl_FragColor.rgb = ditherOutput(gl_FragColor.rgb);
}
