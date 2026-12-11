// Sky View: the sky dome and the ground (skyDome.js)
//
// A unit sphere that follows the camera without turning, so a vertex's position is its direction
// from the camera in the scene. Like the star field, it is put at the far plane, so the near and
// far planes never cut it and everything in the scene is in front of it.

varying vec3 vDirection;

void main() {
    vDirection = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    gl_Position.z = gl_Position.w;
}
