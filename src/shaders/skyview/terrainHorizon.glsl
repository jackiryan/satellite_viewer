/* terrainHorizon.glsl - the observer's horizon, for the sky view's shaders.
 *
 * The horizon is the skyline of the land around the observer where that has been worked out
 * (terrainHorizon.js), and the level horizon otherwise. Either way it comes as a texture one
 * pixel high (Observer.horizonTexture): the sine of the horizon's altitude for evenly spaced
 * directions from north through east, the first due north, all zero for the level horizon.
 *
 * The texture is read here exactly as horizonSineAt() in terrainHorizon.js reads the same
 * numbers on the page's side: a straight line between the two directions on either side of the
 * azimuth, worked out by hand rather than by the texture's filtering (which not every GPU does
 * for float textures). So what the shaders hide and what the page takes as hidden agree.
 */

// The sine of the altitude of the horizon toward a direction, given its components along the
// observer's north and east (of any length). Something toward the unit vector d is above the
// horizon when dot(d, up) is at least this.
float terrainHorizonSine(sampler2D profile, float north, float east) {
    int bins = textureSize(profile, 0).x;
    // straight up and straight down have no azimuth, and atan(0, 0) is undefined; neither is
    // ever near the horizon, so any direction will do
    float turns = abs(north) + abs(east) > 0.0 ? atan(east, north) / 6.283185307179586 : 0.0;
    float x = fract(turns) * float(bins);
    // x can round up to bins for an azimuth a hair under a whole turn
    int i = int(floor(x)) % bins;
    int j = (i + 1) % bins;
    return mix(texelFetch(profile, ivec2(i, 0), 0).r, texelFetch(profile, ivec2(j, 0), 0).r, x - floor(x));
}
