// Sky View: the ground (skyDome.js)
//
// Everything below the horizon. The ground is drawn last, over everything else, so it hides
// whatever has set (the Sun, the Moon, the planets, the stars, satellites and their tracks).
// Its edge is the observer's horizon (terrainHorizon.glsl): the skyline of the land around
// them where that is known, so that things set behind the mountains, and otherwise the level
// horizon, the plane square to the zenith. The edge is smoothed over a pixel.
//
// The ground is a plain dark surface lit the way the globe's land is (earthFragment.glsl): the
// direct sunlight that gets through the air, and the skylight, which keeps it lit, in blue, for a
// while after sunset. Toward a level horizon it fades into the haze: the sky just above the
// horizon, as distant hills do. Where the land stands up against the sky it is nearer and keeps
// its own dark color, so the skyline shows as a silhouette.

#define SKY_SAMPLES 8
#include ./skyFromGround.glsl;
#include ./terrainHorizon.glsl;

uniform vec3 observerNorth;   // north and east along the level horizon, unit vectors
uniform vec3 observerEast;
uniform sampler2D horizonProfile; // the observer's horizon (Observer.horizonTexture)
uniform vec3 groundAlbedo;    // color of the ground
uniform float hazeAngle;      // sine of the angle below the horizon where the haze is 1/e
uniform vec3 nightSky;        // as in skyDomeFragment.glsl, for the haze
uniform float daylight;       // 0 draws the ground as at night, for "Hide Daylight"
uniform float skyExposure;    // as in skyDomeFragment.glsl

varying vec3 vDirection;

void main() {
    vec3 dir = normalize(vDirection);
    float mu = dot(dir, observerUp);
    // how far above the horizon in this direction, as the difference of the sines of the
    // altitudes (for the level horizon, this is mu)
    float skyline = terrainHorizonSine(horizonProfile, dot(dir, observerNorth), dot(dir, observerEast));
    float above = mu - skyline;
    // Fraction of the pixel below the horizon: the edge is smoothed over what `above` changes
    // by across a pixel. That is capped at a few times the angle a pixel covers, which only a
    // skyline that is nearly a cliff reaches; around the zenith and the nadir, where the
    // azimuth and with it the horizon looked up swing right round within a few pixels, the
    // change means nothing, and the cap keeps it from smearing ground into the sky there.
    float pixel = min(fwidth(above), 8.0 * length(fwidth(dir)));
    float coverage = clamp(0.5 - above / max(pixel, 1e-6), 0.0, 1.0);
    if (coverage <= 0.0) {
        discard;
    }

    // light on level ground
    float mu0 = dot(sunDirection, observerUp);
    vec2 sunColumns = airColumnsAt(0.0, max(mu0, 0.0));
    vec3 direct = exp(-extinction(sunColumns)) * max(mu0, 0.0);
    vec3 irradiance = (direct + skyIrradiance(mu0, sunColumns)) * sunColor * daylight;
    vec3 color = groundAlbedo * irradiance + 0.25 * nightSky;

    // Haze toward the level horizon, where the ground is far away. Land that stands up against
    // the sky is nearer, with less air in front of it, the more so the higher its skyline: so
    // the haze thins both away from the level horizon and with the height of the skyline in
    // this direction, and a mountain is a dark shape even where it crosses the level horizon.
    float haze = exp(-(abs(mu) + max(skyline, 0.0)) / hazeAngle);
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
