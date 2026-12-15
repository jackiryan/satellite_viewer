/* projection.js - where a point of the scene shows on the page, for the HTML that follows
 * things in the scene: the label of the selected satellite (selectionTracker.js on the globe,
 * skySatellitePointer.js in the sky view) and the globe's marker (groundMarker.js).
 */
import * as THREE from 'three';

const _projected = new THREE.Vector3();

// The point of the page (client coordinates, CSS pixels) where a position in the scene is
// drawn, for a camera that draws into a canvas with this client rect ({ left, top, width,
// height }). Written to target (a Vector2), which is returned, or null if the position is
// behind the camera or past its near or far plane. The camera's world matrix must be up to
// date (camera.updateMatrixWorld()). The point may be outside the canvas.
export function projectToClient(position, camera, rect, target) {
    _projected.copy(position).project(camera);
    if (Math.abs(_projected.z) > 1) {
        return null;
    }
    return target.set(
        rect.left + (_projected.x + 1) / 2 * rect.width,
        rect.top + (1 - _projected.y) / 2 * rect.height
    );
}
