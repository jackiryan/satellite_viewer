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

    vec3 origin = observerUp * earthRadius;
    vec3 transmittance;
    vec3 color;
    if (sunlitAir > 0.5) {
        color = skyHighlights((skyFromGround(origin, dir, transmittance) + nightSky) * skyExposure);
    } else {
        // Deep in the night all the air the eye can see is in the Earth's shadow (skyDome.js
        // says when), and what skyFromGround() adds up, which is most of the work of a frame,
        // comes to nothing: the sky is the night's glow alone
        color = skyHighlights(nightSky * skyExposure);
    }

    // The Sun: a limb-darkened disk, edged over a pixel, hidden where the Moon is in front of it
    float fromSun = angleBetween(viewDir, sunDirection);
    if (fromSun < 0.05) {
        if (sunlitAir <= 0.5) {
            // (the Sun is then far below the horizon, behind the ground; this is the air's
            // dimming of it as skyFromGround() gives it, so the disk is the same either way)
            transmittance = exp(-extinction(airColumns(origin, dir)));
        }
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
        // added after the sky's highlights are brought in, so the disk keeps the color the air
        // gives it as it sets, rather than turning white with the sky around it
        color += SUN_RADIANCE * (disk + glare) * transmittance * sunColor * skyExposure;
    }

    // the alpha is the share of the starlight already drawn that is kept; the blending leaves it
    // out of the canvas's own alpha, which stays 1 (skyDome.js)
    gl_FragColor = vec4(color, starVisibility);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    gl_FragColor.rgb = ditherOutput(gl_FragColor.rgb);
}
