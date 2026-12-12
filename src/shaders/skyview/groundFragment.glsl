// Sky View: the ground (skyDome.js)
//
// Everything below the horizon. The ground is drawn last, over everything else, so it hides
// whatever has set (the Sun, the Moon, the planets, the stars, satellites and their tracks)
// along the true horizon, the plane square to the zenith. The edge is smoothed over a pixel.
//
// The ground is a plain dark surface lit the way the globe's land is (earthFragment.glsl): the
// direct sunlight that gets through the air, and the skylight, which keeps it lit, in blue, for a
// while after sunset. Toward the horizon it fades into the haze: the sky just above the horizon,
// as distant hills do.

#define SKY_SAMPLES 8
#include ./skyFromGround.glsl;

uniform vec3 groundAlbedo;    // color of the ground
uniform float hazeAngle;      // sine of the angle below the horizon where the haze is 1/e
uniform vec3 nightSky;        // as in skyDomeFragment.glsl, for the haze
uniform float daylight;       // 0 draws the ground as at night, for "Hide Daylight"
uniform float skyExposure;    // as in skyDomeFragment.glsl

varying vec3 vDirection;

void main() {
    vec3 dir = normalize(vDirection);
    float mu = dot(dir, observerUp);
    // fraction of the pixel below the horizon
    float coverage = clamp(0.5 - mu / max(fwidth(mu), 1e-6), 0.0, 1.0);
    if (coverage <= 0.0) {
        discard;
    }

    // light on level ground
    float mu0 = dot(sunDirection, observerUp);
    vec2 sunColumns = airColumnsAt(0.0, max(mu0, 0.0));
    vec3 direct = exp(-extinction(sunColumns)) * max(mu0, 0.0);
    vec3 irradiance = (direct + skyIrradiance(mu0, sunColumns)) * sunColor * daylight;
    vec3 color = groundAlbedo * irradiance + 0.25 * nightSky;

    // haze toward the horizon
    float haze = exp(min(mu, 0.0) / hazeAngle);
    if (haze > 0.004) {
        vec3 level = normalize(dir + (0.001 - mu) * observerUp);
        vec3 transmittance;
        vec3 horizon = daylight * skyFromGround(observerUp * earthRadius, level, transmittance) + nightSky;
        color = mix(color, horizon, haze);
    }

    // the haze's highlights are brought in as the sky's are, so the two meet at the horizon
    gl_FragColor = vec4(skyHighlights(color * skyExposure), coverage);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    gl_FragColor.rgb = ditherOutput(gl_FragColor.rgb);
}
