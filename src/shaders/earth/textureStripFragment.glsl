// Copies a strip of an image's pixels into the texture it belongs to (see textureStream.js).
// The strip is drawn at its own size, so each pixel drawn is one texel of the strip.

uniform sampler2D strip;    // the pixels as they are in the image file
uniform bool srgbEncoded;   // whether those are sRGB values, going into an sRGB texture

varying vec2 vUv;

void main() {
    vec4 texel = texture2D(strip, vUv);
    if (srgbEncoded) {
        // The GPU encodes what is written to an sRGB texture, so undo that first: the texture
        // ends up holding the image's own bytes
        texel.rgb = mix(texel.rgb / 12.92, pow((texel.rgb + 0.055) / 1.055, vec3(2.4)),
            step(0.04045, texel.rgb));
    }
    gl_FragColor = texel;
}
