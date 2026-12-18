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
uniform float sunAngularRadius; // radians
uniform float sunFlattening;  // how much the air squashes the low Sun up and down (refraction.js)

varying vec3 vDirection;

// The Sun's disk is far brighter than anything the screen can show: this only has to be enough
// to stay white at the day sky's exposure, and to keep its color when the air reddens it
const float SUN_RADIANCE = 60.0;
// The brightest a disk shown in its color goes, to stand out from a bright sky around it
const vec3 SUN_WHITE = vec3(1.0, 0.9, 0.6);

void main() {
    vec3 viewDir = normalize(vDirection);
    // the angle one pixel covers, for smooth edges (taken outside any branch)
    float pixelAngle = max(length(fwidth(viewDir)), 1e-6);

    // below the horizon the ground (groundFragment.glsl) covers the sky, so the sky there is
    // the sky just above the horizon, which is what the haze over the ground fades to
    float mu = dot(viewDir, observerUp);
    vec3 dir = normalize(viewDir + max(0.001 - mu, 0.0) * observerUp);

    // The Sun's glare (skyFromGround.glsl), which the ground carries on below the horizon,
    // brought within what the screen can show with the sky's light, which it adds to
    float fromSun = angleBetween(viewDir, sunDirection);
    vec3 glare = sunGlare(fromSun);

    vec3 origin = observerUp * earthRadius;
    vec3 transmittance;
    vec3 sky;
    if (sunlitAir > 0.5) {
        sky = skyFromGround(origin, dir, transmittance) + nightSky;
    } else {
        // Deep in the night all the air the eye can see is in the Earth's shadow (skyDome.js
        // says when), and what skyFromGround() adds up, which is most of the work of a frame,
        // comes to nothing: the sky is the night's glow alone
        sky = nightSky;
        transmittance = vec3(1.0);
    }
    // The clouds in front of the sky (clouds.glsl), and the share of what is behind them that
    // they let through: of the stars, of the Sun's disk and, toward the Sun, of its glare
    float clouds = 1.0;
#ifdef CLOUDS
#ifdef CLOUD_CACHE
    sky = cloudsFromCache(dir, sky, clouds);
#else
    sky = cloudsOver(origin, dir, sky, transmittance, pixelAngle, CLOUD_STEPS, clouds);
#endif
    if (dot(glare, glare) > 0.0) {
        glare *= cloudsOverSun(origin);
    }
#endif
    vec3 color = skyHighlights((sky + glare) * skyExposure);

    // The Sun: a limb-darkened disk, edged over a pixel, hidden where the Moon is in front of it
    if (fromSun < 0.05) {
        if (sunlitAir <= 0.5) {
            // (the Sun is then far below the horizon, behind the ground; this is the air's
            // dimming of it as skyFromGround() gives it, so the disk is the same either way)
            transmittance = sunThrough(airColumns(origin, dir)) * clouds;
        }
        // (the disk squashed up and down by the air near the horizon: an angle up or down from
        // its middle counts for more, by 1 / sunFlattening)
        vec3 sunUp = observerUp - dot(observerUp, sunDirection) * sunDirection;
        float rise = dot(viewDir - sunDirection, sunUp) / max(length(sunUp), 1e-6);
        float fromMiddle = sqrt(max(fromSun * fromSun + rise * rise * (1.0 / (sunFlattening * sunFlattening) - 1.0), 0.0));
        float x = clamp(fromMiddle / sunAngularRadius, 0.0, 1.0);
        float limb = 1.0 - 0.6 * (1.0 - sqrt(1.0 - x * x));
        float disk = clamp((sunAngularRadius - fromMiddle) / pixelAngle + 0.5, 0.0, 1.0);
        if (moonSphere.w > 0.0) {
            vec3 toMoon = normalize(moonSphere.xyz - cameraPosition);
            float moonRadius = asin(min(moonSphere.w / length(moonSphere.xyz - cameraPosition), 1.0));
            disk *= clamp((angleBetween(viewDir, toMoon) - moonRadius) / pixelAngle + 0.5, 0.0, 1.0);
        }
        // added after the sky's highlights are brought in, so the disk keeps the color the air
        // gives it as it sets, rather than turning white with the sky around it. Near white,
        // with the Sun high, it is simply added, cut off white where it passes full, as a
        // bright white blot; deep in color, with the Sun low, it keeps it (addHighlight)
        vec3 sunLight = SUN_RADIANCE * transmittance * clouds * sunColor * skyExposure;
        float whiteness = lightWhiteness(sunLight);
        vec3 sun = mix(addHighlight(color, sunLight * limb), color + sunLight * limb, whiteness);
        // and the disk is brighter than the sky around it, even where the sky is near full and
        // the disk deep orange: toward a warm white (as a light too bright for the eye goes
        // yellow, then white), as far as it takes
        float around = dot(min(color * toneMappingScale(), 1.0), LUMA);
        float own = dot(min(sun * toneMappingScale(), 1.0), LUMA);
        float most = dot(SUN_WHITE, LUMA);
        float whiter = clamp((min(1.2 * around, most) - own) / max(most - own, 1e-4), 0.0, 1.0);
        sun = mix(sun, SUN_WHITE / toneMappingScale(), whiter);
        color = mix(color, sun, disk);
    }

    // the alpha is the share of the starlight already drawn that is kept; the blending leaves it
    // out of the canvas's own alpha, which stays 1 (skyDome.js)
    gl_FragColor = vec4(color, starVisibility * clouds);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    gl_FragColor.rgb = ditherOutput(gl_FragColor.rgb);
}
