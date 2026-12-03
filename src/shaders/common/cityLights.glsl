/* cityLights.glsl - the city lights in the night texture, apart from the ground they are on.
 *
 * The Black Marble is the ground at night (black sea, dark land, and the ice sheets, its
 * brightest, at a luminance of about 0.033) with the lights on top of it, from about 0.05 for a
 * small town to 1 in a city center. Everything above NIGHT_GROUND_LEVEL is taken to be light.
 * The lights switch on and off with the sun and twinkle, while the ground fades in as the eye
 * adapts to the dark (earthFragment.glsl), and only the lights glow under cloud
 * (nightGlowFragment.glsl).
 */
const float NIGHT_GROUND_LEVEL = 0.04;

// The share of a (linear) night texture color that is city light: 0 for the bare ground
float cityLightShare(vec3 night) {
    float luminance = dot(night, vec3(0.2126, 0.7152, 0.0722));
    return max(1.0 - NIGHT_GROUND_LEVEL / max(luminance, 1e-6), 0.0);
}
