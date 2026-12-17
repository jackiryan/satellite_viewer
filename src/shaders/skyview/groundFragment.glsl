// Sky View: the ground (skyDome.js)
//
// Everything below the horizon. The ground is drawn last, over everything else, so it hides
// whatever has set (the Sun, the Moon, the planets, the stars, satellites and their tracks).
// Its edge is the observer's horizon (terrainHorizon.glsl): the skyline of the land around
// them where that is known, so that things set behind the mountains, and otherwise the level
// horizon, the plane square to the zenith. The edge is smoothed over a pixel.
//
// Below that edge the ground is the land as it is seen from where the observer stands, read
// from a picture of it made once for the place (src/terrainPanorama.js): for each direction,
// how far away the land there is, which way it faces, and how high its own horizon stands
// round the compass. Without terrain the picture is of a level plain seen from eye height.
// From those the land is lit for the Sun where it is now, with the same air as the sky
// (common/atmosphere.glsl), at the cost of a few lookups in the picture: nothing here walks
// over the land.
//
//   sunlight   on a slope by how squarely it faces the Sun, after the air the light has crossed
//              to get there (so it reddens toward sunset, and a high peak stays lit after the
//              valley has gone dark), and not at all where the land's own horizon toward the
//              Sun is above the Sun: the shadows that mountains cast
//   skylight   the blue light of the rest of the sky, which is all that lights a slope turned
//              away from the Sun or in shadow, and keeps the land lit for a while after sunset;
//              less of it where the horizons around hide much of the sky, as in a valley
//   the air    between the land and the eye: it takes out some of the land's light and adds
//              sunlight of its own scattered toward the eye, the more of both the further off
//              the land is. So a near ridge is dark and a far one pale and blue, and the
//              hills under a low Sun are dark shapes, each paler than the one in front: but
//              darker than the sky behind them, which is the same haze with no end to it.
//
// The land itself is a plain dark surface, a little green. A plain seen from eye height has
// no haze to speak of in front of it, since all of it that is far away is in the last tenth of
// a degree under the horizon: its horizon is a clean edge.
//
// Where the picture says the ground is sea, it is drawn as water instead (sea.glsl), under the
// same Sun and shadows and behind the same air. Where the picture has no sea in it at all, as
// inland, none of that is looked at.

// Steps along the line of sight to the land, for the light the air adds. skyDome.js sets
// fewer on phones.
#ifndef GROUND_SAMPLES
#define GROUND_SAMPLES 2
#endif
// Steps along a ray up through the air, for the sky that the sea mirrors, where the sky isn't
// read from its table (SKY_TABLE): fewer than the sky itself is drawn with (SKY_SAMPLES in
// skyFromGround.glsl, which only the sea uses here), since the mirror is ruffled and dim.
// skyDome.js sets fewer still on phones.
#ifndef SEA_SKY_SAMPLES
#define SEA_SKY_SAMPLES 6
#endif
#define SKY_SAMPLES SEA_SKY_SAMPLES

#include ./skyFromGround.glsl;
#include ./terrainHorizon.glsl;

uniform vec3 observerNorth;   // north and east along the level horizon, unit vectors
uniform vec3 observerEast;
uniform sampler2D horizonProfile; // the observer's horizon (Observer.horizonTexture)
uniform sampler2D terrainSurface; // the picture of the land: its normal, its distance and how open it is to the sky (Observer.land)
uniform sampler2D terrainShadow;  // and its own horizons, in two halves one above the other
uniform vec3 surfaceRows;     // the picture's rows: the altitude of its top (radians), 1 / ROW_SPREAD, and the scale (terrainPanorama.js: panoramaRow)
uniform vec2 surfaceDistance; // its distances: the nearest (scene units), and the logarithm of farthest / nearest
uniform vec4 sunSectors[2];   // how much each of the land's eight horizons counts toward the Sun's direction
uniform float eyeHeight;      // of the observer's eye above sea level (scene units)
uniform vec3 groundAlbedo;    // color of the ground
uniform vec3 nightSky;        // as in skyDomeFragment.glsl
uniform float nightGround;    // how much brighter than the sky's exposure the ground is shown, as the eye adapts to it in the dark (skyDome.js)

#include ./sea.glsl;

varying vec3 vDirection;

// The edge of a shadow is spread over this much either side of the land's horizon (as the sine
// of the Sun's altitude: 1.5 degrees). The Sun's disk accounts for a quarter of a degree; the
// rest is for the horizons being known only toward eight directions.
const float SHADOW_EDGE = 0.026;
// The land has the observer's own horizon out to the first of these distances from them
// (scene units: 150 m), and its own from the second (1.5 km)
const vec2 OBSERVERS_SHADOW = vec2(0.000118, 0.00118);
// The ground is shown up to nightGround times brighter at night from this far below the
// horizon (the sine of the angle: about 4 degrees), and as bright as the sky shows it at the
// horizon
const float NIGHT_GROUND_BELOW = 0.07;
// Land nearer than this (scene units: 30 m) has no air to speak of in front of it
const float CLEAR_AIR = 0.0000235;
// The land's own light is held below the sky's highlights: on screen it is as it comes up to
// LAND_KNEE (of the full range, 1), and levels off toward LAND_PEAK (landHighlights)
const float LAND_KNEE = 0.35;
const float LAND_PEAK = 0.7;

// A pixel of one of the land's pictures, read at `at` (in pixels across and down, the middles
// of the first column and the first row at 0). The picture's rows are `rows` of the texture's
// rows, starting `offset` of the way down it (the shadow picture is two in one texture).
//
// A pixel of the surface picture is a quarter of a degree wide, many pixels of the screen when
// the view is zoomed in, and the GPU's own filtering (straight lines between the four pixels
// around) shows every slanting ridge line and shadow edge as a staircase. So the pictures are
// read through a smoother filter instead, a cubic B-spline over the sixteen pixels around,
// which four filtered lookups between them make up (Sigg and Hadwiger, GPU Gems 2, chapter
// 20). Phones make do with the one lookup.
vec4 pictureAt(sampler2D picture, vec2 at, vec2 size, float rows, float offset) {
#if GROUND_SAMPLES > 1
    vec2 cell = floor(at);
    vec2 f = at - cell;
    vec2 f2 = f * f;
    vec2 f3 = f2 * f;
    // the spline's weights for the pixels at cell - 1, cell, cell + 1 and cell + 2
    vec2 w0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0;
    vec2 w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
    vec2 w3 = f3 / 6.0;
    vec2 w2 = 1.0 - w0 - w1 - w3;
    // each pair, as one filtered lookup at the right place between its two pixels
    vec2 g0 = w0 + w1;
    vec2 g1 = w2 + w3;
    vec2 p0 = cell - 1.0 + w1 / g0;
    vec2 p1 = cell + 1.0 + w3 / g1;
    // (kept within the picture's own rows; the columns wrap)
    float y0 = (clamp(p0.y, 0.0, rows - 1.0) + 0.5) / size.y + offset;
    float y1 = (clamp(p1.y, 0.0, rows - 1.0) + 0.5) / size.y + offset;
    float x0 = (p0.x + 0.5) / size.x;
    float x1 = (p1.x + 0.5) / size.x;
    return g0.y * (g0.x * texture2D(picture, vec2(x0, y0)) + g1.x * texture2D(picture, vec2(x1, y0)))
         + g1.y * (g0.x * texture2D(picture, vec2(x0, y1)) + g1.x * texture2D(picture, vec2(x1, y1)));
#else
    return texture2D(picture, vec2((at.x + 0.5) / size.x, (clamp(at.y, 0.0, rows - 1.0) + 0.5) / size.y + offset));
#endif
}

// Brings the land's own light, after the sky's exposure, in under the sky's: bright slopes
// level off below white, keeping their color, where the sky's highlights go on to white
// (skyHighlights). The exposure is set for the sky, and shows level ground under a high Sun
// about as bright as the blue overhead, as it is; a slope square to the Sun is twice that, and
// would otherwise show as bright as the sky along the horizon, which is really several times
// brighter still than the screen can show. The renderer's exposure, applied after this, is
// taken into account.
vec3 landHighlights(vec3 color) {
#ifdef TONE_MAPPING
    float scale = toneMappingExposure;
#else
    float scale = 1.0;
#endif
    float shown = max(max(color.r, color.g), color.b) * scale;
    if (shown <= LAND_KNEE) {
        return color;
    }
    float range = LAND_PEAK - LAND_KNEE;
    return color * ((LAND_KNEE + range * (1.0 - exp(-(shown - LAND_KNEE) / range))) / shown);
}

// Whether the Sun reaches the land seen `range` away (scene units) at this place in the land's
// pictures (turns round the compass, and rows down the surface picture, each 0 to 1), where the
// sine of the Sun's altitude is muSun: 1 in the open, 0 in shadow.
float sunReaches(float range, float turns, float row, float muSun) {
    // Around the observer the land has the observer's own horizon, which is known exactly: it
    // is lit while the Sun's disk shows above the skyline, and goes into shadow as the Sun is
    // seen to set behind the mountain.
    float lit = smoothstep(sunSkyline - SUN_RADIUS, sunSkyline + SUN_RADIUS, dot(sunDirection, observerUp));
    // Further off the land has a horizon of its own, the more so the further off it is
    float away = smoothstep(OBSERVERS_SHADOW.x, OBSERVERS_SHADOW.y, range);
    if (away > 0.0) {
        // toward the Sun it is read from the two of the land's eight horizons that the Sun
        // is between: they are in one half of the shadow picture or the other, or one in each
        vec2 shadowSize = vec2(textureSize(terrainShadow, 0));
        vec2 shadowAt = vec2(turns, row) * vec2(shadowSize.x, 0.5 * shadowSize.y) - vec2(0.0, 0.5);
        float sunHorizon = 0.0;
        if (sunSectors[0] != vec4(0.0)) {
            sunHorizon += dot(pictureAt(terrainShadow, shadowAt, shadowSize, 0.5 * shadowSize.y, 0.0), sunSectors[0]);
        }
        if (sunSectors[1] != vec4(0.0)) {
            sunHorizon += dot(pictureAt(terrainShadow, shadowAt, shadowSize, 0.5 * shadowSize.y, 0.5), sunSectors[1]);
        }
        lit = mix(lit, smoothstep(sunHorizon - SHADOW_EDGE, sunHorizon + SHADOW_EDGE, muSun), away);
    }
    return lit;
}

void main() {
    vec3 dir = normalize(vDirection);
    float mu = dot(dir, observerUp);
    float north = dot(dir, observerNorth);
    float east = dot(dir, observerEast);
    // how far above the horizon in this direction, as the difference of the sines of the
    // altitudes (for the level horizon, this is mu)
    float skyline = terrainHorizonSine(horizonProfile, north, east);
    float above = mu - skyline;
    // Fraction of the pixel below the horizon: the edge is smoothed over what `above` changes
    // by across a pixel. That is capped at a few times the angle a pixel covers, which only a
    // skyline that is nearly a cliff reaches; around the zenith and the nadir, where the
    // azimuth and with it the horizon looked up swing right round within a few pixels, the
    // change means nothing, and the cap keeps it from smearing ground into the sky there.
    float pixelAngle = length(fwidth(dir));
    float pixel = min(fwidth(above), 8.0 * pixelAngle);
    float coverage = clamp(0.5 - above / max(pixel, 1e-6), 0.0, 1.0);
    if (coverage <= 0.0) {
        discard;
    }

    // The land seen in this direction. The picture's columns go round the compass, the first
    // due north (in the middle of the first column), and its rows down from its top, closer
    // together near the top (panoramaRow() in terrainPanorama.js is the same sum).
    float turns = abs(north) + abs(east) > 0.0 ? atan(east, north) / 6.283185307179586 : 0.0;
    float below = max(surfaceRows.x - asin(clamp(mu, -1.0, 1.0)), 0.0) * surfaceRows.y;
    float row = asinh(below) * surfaceRows.z;
    vec2 surfaceSize = vec2(textureSize(terrainSurface, 0));
    vec2 surfaceAt = vec2(turns, row) * surfaceSize - vec2(0.0, 0.5);
    vec4 surface = pictureAt(terrainSurface, surfaceAt, surfaceSize, surfaceSize.y, 0.0);
    // the normal's east and north components, as the square roots they are kept as
    vec2 lean = surface.xy * 2.0 - 1.0;
    lean *= abs(lean);
    vec3 normal = normalize(lean.x * observerEast + lean.y * observerNorth
                            + sqrt(max(1.0 - dot(lean, lean), 0.0)) * observerUp);
    float range = surfaceDistance.x * exp(surface.z * surfaceDistance.y);
    // How much of the sky's light reaches the land: what its horizons leave open, and of
    // that, what a slope turned from the zenith still faces
    float openSky = surface.a * (0.5 + 0.5 * dot(normal, observerUp));

    // How much of the pixel is sea, and where the line of sight meets it: on the level sea
    // itself, rather than at the distance the picture has kept, whose steps would show in
    // the waves
    float sea = 0.0;
    float grazing = 0.0;
    float seaRange = range;
    if (seaInView > 0.5) {
        // (the picture's pixels to a pixel of the screen, across and down, from the angle
        // each takes in: not from the change in what was read, which is undefined next to
        // the pixels of sky dropped above)
        float perRadian = max(surfaceSize.x / 6.283185307179586, surfaceSize.y * surfaceRows.y * surfaceRows.z / sqrt(1.0 + below * below));
        sea = seaShare(pictureAt(terrainWater, surfaceAt, surfaceSize, surfaceSize.y, 0.0).r, pixelAngle * perRadian);
        if (sea > 0.0) {
            seaRange = seaDistance(mu, grazing);
#ifdef SEA_SHAPED
            // (and on the waves themselves, where they stand up out of it)
            seaRange = seaSurfaceRange(mu, vec2(east, north), seaRange, grazing, pixelAngle);
#endif
            range = mix(range, seaRange, sea);
        }
    }

    // Where that land is: its height above sea level (the line of sight leaves the curve of
    // the Earth behind as it goes) and its own zenith
    float level = range * range * (1.0 - mu * mu) / (2.0 * earthRadius);
    float height = max(eyeHeight + range * mu + level, 0.0);
    vec3 up = normalize(observerUp * earthRadius + dir * range);
    float muSun = dot(sunDirection, up);

    // Light on the land. The sunlight a level surface there would get lights the land around
    // it, and a little of that comes back from whatever stands in place of the sky.
    vec2 sunColumns = airColumnsAt(height, max(muSun, 0.0));
    vec3 skylight = skyIrradiance(muSun, sunColumns);
    vec3 sunlight = muSun > 0.0 ? sunThrough(sunColumns) : vec3(0.0);
#ifdef CLOUDS
    // under clouds (clouds.glsl): the skylight is what gets through them, and the sunlight is
    // shaded where the cloud above the land along the Sun's direction is
    float cloudShade = cloudShadow(observerUp * (earthRadius + eyeHeight) + dir * range);
    skylight = skylightUnderClouds(skylight, sunlight, muSun);
    sunlight *= cloudShade;
#endif
    vec3 color = vec3(0.0);
    if (sea < 1.0) {
        vec3 irradiance = skylight * openSky + (1.0 - openSky) * groundAlbedo * (sunlight * muSun + skylight);
        float facing = dot(normal, sunDirection);
        if (facing > 0.0 && muSun > -SHADOW_EDGE) {
            float lit = sunReaches(range, turns, row, muSun);
            if (lit > 0.0) {
                // (the Sun can be a little below level and still above the horizon of high land)
                irradiance += (muSun > 0.0 ? sunlight : sunThrough(airColumnsAt(height, muSun))) * (facing * lit);
            }
        }
        // and the Moon's light on what faces it (moonlight, against the Sun's: 0 while it is
        // down), through the air between, which is there with the daylight hidden as well
        float facingMoon = dot(normal, moonDirection);
        vec3 moonlit = facingMoon > 0.0
            ? moonlight * sunThrough(airColumnsAt(height, max(dot(moonDirection, up), 0.0))) * facingMoon
            : vec3(0.0);
        // the land's own light, as the screen shows it
        color = landHighlights(groundAlbedo * (irradiance * daylight + moonlit) * sunColor * skyExposure);
    }
    if (sea > 0.0) {
        // The water's light, under the Sun as far as its disk is above the level sea and out
        // of the land's shadow
        vec3 direct = vec3(0.0);
        if (daylight > 0.5 && muSun > -SUN_RADIUS) {
            // (the light of the part of the disk still above the level sea, which has crossed
            // the air along the horizon)
            direct = sunThrough(sunColumns) * (smoothstep(-SUN_RADIUS, SUN_RADIUS, muSun) * sunReaches(range, turns, row, muSun));
#ifdef CLOUDS
            direct *= cloudShade;
#endif
        }
        color = mix(color, seaLight(dir, vec2(east, north), seaRange, grazing, pixelAngle, up, muSun, direct, skylight), sea);
    }

    // The air between the land and the eye, as skyFromGround() adds up the air to the top of
    // the atmosphere, but along a line of sight that ends on the land. This low and this short,
    // the air along a step is its length times the mean of the two densities at its ends
    // (which fall off exponentially with height).
    vec3 transmittance = vec3(1.0);
    if (range > CLEAR_AIR) {
        float cosTheta = dot(dir, sunDirection);
        vec3 scatterRayleigh = rayleighDepth / (rayleighDepth + ozoneDepth) * (PI * rayleighPhase(cosTheta));
        float scatterMie = mieAlbedo * (PI * miePhase(cosTheta));
        vec3 origin = observerUp * (earthRadius + eyeHeight);

        vec2 columns = vec2(0.0);
        vec2 prevDensity = exp(-eyeHeight * inverseScaleHeights);
        float prevHeight = eyeHeight;
        float prevDist = 0.0;
        vec3 inscatter = vec3(0.0);
        for (int i = 1; i <= GROUND_SAMPLES; i++) {
            float dist = range * float(i) / float(GROUND_SAMPLES);
            float h = max(eyeHeight + dist * mu + dist * dist * (1.0 - mu * mu) / (2.0 * earthRadius), 0.0);
            vec2 density = exp(-h * inverseScaleHeights);
            vec2 fall = (h - prevHeight) * inverseScaleHeights;
            vec2 mean = mix((prevDensity - density) / (abs(fall) + 1e-6) * sign(fall), 0.5 * (prevDensity + density),
                            step(abs(fall), vec2(1e-3)));
            vec2 seg = mean * (dist - prevDist) * inverseScaleHeights;
            columns += seg;
            vec3 T = sunThrough(columns);

            // (deep in the night, and with the daylight hidden, the air has no light to add:
            // see skyDome.js)
            if (sunlitAir > 0.5) {
                // as in skyFromGround()
                vec3 segRayleigh = (rayleighDepth + ozoneDepth) * seg.x;
                float segMie = mieDepth * seg.y;
                vec3 total = max(segRayleigh + segMie, 1e-7);
                vec3 scatterShare = (segRayleigh * scatterRayleigh + segMie * scatterMie) / total;
                vec3 midpoint = origin + dir * (0.5 * (prevDist + dist));
                inscatter += sunThrough(airColumns(midpoint, sunDirection)) * (transmittance - T) * scatterShare;
            }

            transmittance = T;
            prevDensity = density;
            prevHeight = h;
            prevDist = dist;
        }
        if (sunlitAir > 0.5) {
            inscatter *= sunColor * (1.0 + multipleScattering * (1.0 - transmittance));
            float luminance = dot(inscatter, vec3(0.2126, 0.7152, 0.0722));
            inscatter = max(mix(vec3(luminance), inscatter, skySaturation), 0.0);

            // The land's light that gets through, and the air's light. What the air adds is the
            // share (1 - transmittance) of the light the same air would send with no end to it,
            // which is the sky along the horizon. That light is past what the screen can show
            // and is brought within it as the sky's is (skyHighlights), and the air in front of
            // the land shows its share of that. (Brought in after taking the share instead, the
            // air in front of a ridge 15 km off, two fifths of the horizon's light, would show
            // nearly as white as the horizon itself.)
            vec3 endless = inscatter / max(1.0 - transmittance, 1e-5);
            color = color * transmittance + skyHighlights(endless * (daylight * skyExposure)) * (1.0 - transmittance);
        } else {
            color *= transmittance;
        }
    }

    // At night the land is a dark shape against the glow of the night sky, which far land
    // fades toward (the sea has mirrored that glow already, and only fades)
    color += nightSky * (mix(0.25 * (1.0 - sea), 0.7, 1.0 - transmittance.g) * skyExposure);

    // and is shown brighter than the sky's exposure would show it (nightGround), as the eye,
    // adapted to the dark, sees the ground it looks at: it adapts to what is in front of it,
    // and the ground in the dark is far darker than the sky over it. Not along the horizon,
    // where the sky is in view too: the lift comes in over the first few degrees below it, so
    // the far sea still mirrors the sky over it no brighter than that is.
    color *= mix(1.0, nightGround, smoothstep(0.0, NIGHT_GROUND_BELOW, -mu));

    // and over it all the Sun's glare in the eye, which spills down over the land and the sea
    // under a low Sun as it does over the sky (skyFromGround.glsl)
    vec3 glare = sunGlare(angleBetween(dir, sunDirection)) * skyExposure;
#ifdef CLOUDS
    if (dot(glare, glare) > 0.0) {
        glare *= cloudThrough(observerUp * earthRadius, sunDirection);
    }
#endif
    color = mix(addHighlight(color, glare), color + glare, lightWhiteness(glare));

    gl_FragColor = vec4(color, coverage);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    gl_FragColor.rgb = ditherOutput(gl_FragColor.rgb);
}
