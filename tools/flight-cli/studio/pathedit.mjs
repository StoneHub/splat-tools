// Edits of the track's points by index, for commands, the map and "add a view": the same rules the 3D overview
// uses when a point is dragged (studio/overviewmath.mjs), so a point moved by an agent, on the map or in the
// overview ends up the same flight. Pure: flight in, flight out.
//
// The rule that matters: a flight whose height varies keeps it as a profile over the path's length, and moving,
// adding or removing a point changes where every point sits along that length. So before such an edit every point
// is given a height handle of its own ("pinned"), and the handles travel with their points.
import { circleToPoints } from '../editor/flightdoc.mjs';
import { ensureHandles, heightAnchors, insertPoint, movePoint, pointFractionsOf, removePoint, setHeightAt } from './overviewmath.mjs';

export const isPoints = doc => Array.isArray(doc?.track?.points);
/** Where each track point sits along the path, as a fraction of its length; null for a circle. */
export const pointS = doc => (isPoints(doc) ? pointFractionsOf(doc.track.points) : null);
const pinned = (doc, S) => (Array.isArray(doc.height?.profile) ? ensureHandles(doc, S).doc : doc);

/** Move point `index` to [x, z]. */
export function movePointTo(doc, index, xz) {
  const S = pointS(doc);
  return movePoint(pinned(doc, S), index, xz, S);
}
/** Add a point at [x, z] where the path is at fraction `s`. -> { doc, index }, or null when it would sit on a neighbour. */
export function addPointAt(doc, s, xz) {
  const S = pointS(doc);
  return insertPoint(pinned(doc, S), s, xz, S);
}
/** Remove point `index`. -> the flight, or null when fewer than three would be left. */
export function removePointAt(doc, index) {
  const S = pointS(doc);
  return removePoint(pinned(doc, S), index, S);
}
/**
 * The places that have a height of their own, as fractions of the path: every track point, or for a circle its
 * height handles (four quarter points when it has none). These are the grips the overview draws.
 */
export const heightGrips = doc => heightAnchors(doc, pointS(doc));
/**
 * Set the height at grip `index` (a track point; on a circle, one of heightGrips), in the flight's own measure:
 * a world Y for a fixed level, a height above the ground otherwise. -> { doc, handle }
 */
export function setPointHeight(doc, index, value) {
  return setHeightAt(doc, heightGrips(doc), index, value);
}
/** A circle as points (the same loop to within a hair), so that a point can be added to it. */
export const asPoints = (doc, n = 8) => (isPoints(doc) ? doc : circleToPoints(doc, n));
