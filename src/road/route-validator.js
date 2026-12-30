'use strict';

const { createHash } = require('node:crypto');
const { haversineKm } = require('../simulator/geo');

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function distanceMeters(a, b) {
  return haversineKm(a, b) * 1000;
}

function coordinatesDigest(points) {
  // Route packs use signed microdegrees, independent of transient OSM node IDs.
  return sha256(points.map((p) => `${Math.round(p.latitude * 1e6)},${Math.round(p.longitude * 1e6)}`).join(';'));
}

function chooseRouteAnchors(points, closedLoop, family = 'local', legEndIndices = []) {
  // Directions geometry does not establish legal parking. Use requested
  // waypoints on lower-speed journey families as stationary anchors, never an
  // arbitrary interior vertex of a regional or suburban through route.
  if (!['local', 'urban', 'depot', 'delivery'].includes(family)) return [];
  const candidates = closedLoop
    ? legEndIndices.slice(0, -1)
    : [points.length - 1, ...legEndIndices.slice(0, -1)];
  const anchors = [0];
  for (const index of candidates) {
    if (Number.isInteger(index) && index > 0 && index < points.length &&
        distanceMeters(points[0], points[index]) >= 50) {
      anchors.push(index);
      break;
    }
  }
  return anchors;
}

module.exports = { coordinatesDigest, chooseRouteAnchors, distanceMeters, sha256 };
