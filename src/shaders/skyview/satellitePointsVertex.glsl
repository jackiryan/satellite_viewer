// Sky View: the satellites, as points of light (skySatellites.js)
//
// Each vertex is one satellite, read straight from the snapshot of its group that a satellite
// worker wrote (satelliteSnapshot.js): its position and velocity in the scene at the snapshot's
// time, from which it is carried forward to the time of the frame, uAge later. The same shader
// draws the rings around the selected satellites (SELECTION_RING), from a small buffer of the
// positions they are drawn at.
//
// A satellite is only seen from the ground when the sun lights it against a dark sky, so one in
// the Earth's shadow is drawn much dimmer. Satellites below the horizon, which is the skyline of
// the land around the observer where that is known (terrainHorizon.glsl), are dropped here
// rather than left to the ground, which covers them anyway, so that what is drawn and what can
// be picked (SkySatelliteMap.pick) agree.

#include ./terrainHorizon.glsl;

uniform vec3 uObserverPosition; // scene units
uniform vec3 uObserverUp;       // the zenith, a unit vector
uniform vec3 uObserverNorth;    // north and east along the level horizon, unit vectors
uniform vec3 uObserverEast;
uniform sampler2D uHorizon;     // the observer's horizon (Observer.horizonTexture)
uniform vec3 uSunDirection;     // unit vector toward the Sun
uniform float uEarthRadius;     // scene units
uniform float uKmPerUnit;       // km per scene unit
uniform float uPixelRatio;      // drawing-buffer pixels per CSS pixel
uniform float uGravity;         // the Earth's GM, scene units^3 / s^2

#ifdef SELECTION_RING
attribute vec3 markerColor;
varying vec3 vColor;
#else
attribute vec3 velocity;        // scene units per second of simulation time
uniform float uAge;             // from the snapshot to the frame, seconds of simulation time
#endif

varying float vBrightness; // 1 in sunlight, dimmer in the Earth's shadow
varying float vEdge;       // one drawing-buffer pixel, as a fraction of the point's radius

// Size of a satellite's point in CSS pixels, by its distance from the observer: a little
// larger when it passes close overhead, as a low satellite looks brighter
const float NEAR_RANGE = 400.0;   // km
const float FAR_RANGE = 2000.0;   // km
const float NEAR_SIZE = 4.0;      // CSS pixels
const float FAR_SIZE = 2.0;       // CSS pixels

// The selection ring is this much wider than the satellite's point (CSS pixels)
const float RING_MARGIN = 10.0;

// Brightness of a satellite in the Earth's shadow, which it would only be in a bright sky or
// for a moment as it leaves or enters the shadow; it stays faintly visible so it can be found
const float SHADOWED = 0.15;

#ifdef CLOUDS
#include ./cloudField.glsl;
#endif

void dropVertex() {
    // outside the clip volume, so the point is not drawn at all
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    gl_PointSize = 0.0;
    vBrightness = 0.0;
    vEdge = 1.0;
    #ifdef SELECTION_RING
    vColor = vec3(0.0);
    #endif
}

void main() {
    // the worker zeroes a satellite with no valid position (written so that a NaN position is
    // dropped too)
    float r2 = dot(position, position);
    if (!(r2 > 0.0)) {
        dropVertex();
        return;
    }
    #ifdef SELECTION_RING
    vec3 satellite = position;
    #else
    // Carried forward to the time of the frame: along its velocity, curving toward the Earth's
    // center under gravity, and no more than a radian round its orbit (as carryForward in
    // satelliteSnapshot.js)
    float r = sqrt(r2);
    float limit = r / max(length(velocity), 1e-9);
    float dt = clamp(uAge, -limit, limit);
    vec3 satellite = position + velocity * dt - (0.5 * uGravity * dt * dt / (r2 * r)) * position;
    #endif
    vec3 toSatellite = satellite - uObserverPosition;
    // below the horizon: the sine of its altitude is less than the horizon's in its direction
    // (zero all round for the level horizon)
    float horizon = terrainHorizonSine(uHorizon, dot(toSatellite, uObserverNorth), dot(toSatellite, uObserverEast));
    if (dot(toSatellite, uObserverUp) < horizon * length(toSatellite)) {
        dropVertex();
        return;
    }

    // Cylindrical shadow: behind the Earth, within its radius of the line through its center
    // toward the Sun. The edge is softened over about 25 km, a little like the penumbra and the
    // air's dimming of the grazing sunlight.
    float along = dot(satellite, uSunDirection);
    float offAxis = length(satellite - along * uSunDirection);
    float lit = along > 0.0 ? 1.0 : smoothstep(uEarthRadius, uEarthRadius + 0.02, offAxis);
    vBrightness = mix(SHADOWED, 1.0, lit);
#ifdef CLOUDS
    // and hidden behind the clouds, as far as they hide it (cloudField.glsl)
    vBrightness *= cloudThrough(cloudOrigin, normalize(toSatellite));
#endif

    float rangeKm = length(toSatellite) * uKmPerUnit;
    float t = clamp(log(rangeKm / NEAR_RANGE) / log(FAR_RANGE / NEAR_RANGE), 0.0, 1.0);
    float size = mix(NEAR_SIZE, FAR_SIZE, t);
    #ifdef SELECTION_RING
    size += RING_MARGIN;
    vColor = markerColor;
    #endif
    // one more pixel for the soft edge
    float pointSize = (size + 1.0) * uPixelRatio;
    gl_PointSize = pointSize;
    vEdge = 2.0 / pointSize;

    gl_Position = projectionMatrix * modelViewMatrix * vec4(satellite, 1.0);
}
