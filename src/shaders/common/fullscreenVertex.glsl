// Vertex shader for a pass that covers the whole of what it draws into: the night glow blur
// (earth/nightGlowFragment.glsl) and the copy of a strip of a texture into place
// (earth/textureStripFragment.glsl). Drawn with three's FullScreenQuad, whose single triangle is
// already in clip space.
varying vec2 vUv;

void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
}
