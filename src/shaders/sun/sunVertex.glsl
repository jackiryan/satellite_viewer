// Sun Shader

// Permission is hereby granted, free of charge, to any person obtaining a copy of
// this software and associated documentation files (the “Software”), to deal in the
// Software without restriction, including without limitation the rights to use, copy,
// modify, merge, publish, distribute, sublicense, and/or sell copies of the Software,
// and to permit persons to whom the Software is furnished to do so, subject to the
// following conditions:
//
// The above copyright notice and this permission notice shall be included in all copies
// or substantial portions of the Software.

// THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
// PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
// HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
// OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
// SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

uniform vec3 uSunDirection;

varying vec3 vDirection;

// How far the glare reaches from the sun (radians), as in sunFragment.glsl
const float GLARE_REACH = 0.12;

void main() {
    // A square one unit from the camera toward the sun, square on to that direction, that takes
    // in every direction within GLARE_REACH of the sun. The fragment shader measures that as a
    // chord, which is a little shorter than the angle. The sun is far enough away to lie in the
    // same direction from the camera as from the Earth.
    vec3 sun = normalize(uSunDirection);
    vec3 right = normalize(cross(abs(sun.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0), sun));
    vec3 up = cross(sun, right);
    float halfSize = tan(2.0 * asin(0.5 * GLARE_REACH));
    vDirection = sun + halfSize * (position.x * right + position.y * up);

    // Only the camera's rotation matters for something this far away. Like the sky, the quad is
    // put at the far plane, so the near and far planes never cut it.
    gl_Position = projectionMatrix * vec4(mat3(viewMatrix) * vDirection, 1.0);
    gl_Position.z = gl_Position.w;
}
