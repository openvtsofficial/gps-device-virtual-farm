'use strict';

const assert = require('node:assert/strict');
const { coordinatesDigest, distanceMeters } = require('../src/road/route-validator');

function fixtureRoute(id, latitude, longitude, span = 0.001) {
  // A small closed itinerary fixture, with each turn and the return leg kept.
  const points = [
    { latitude, longitude },
    { latitude, longitude: longitude + span },
    { latitude: latitude + span, longitude: longitude + span },
    { latitude: latitude + span, longitude },
    { latitude, longitude }
  ];
  const cumulativeMeters = [0];
  for (let index = 1; index < points.length; index += 1) {
    cumulativeMeters.push(cumulativeMeters.at(-1) +
      distanceMeters(points[index - 1], points[index]));
  }
  return {
    id,
    regionId: 'default',
    family: 'urban',
    closedLoop: true,
    points,
    cumulativeMeters,
    lengthMeters: cumulativeMeters.at(-1),
    digest: coordinatesDigest(points),
    parkedAnchors: [0, 2]
  };
}

function decodeLocation(frame) {
  assert.equal(frame.protocol, 0x12);
  assert.equal(frame.data.length, 19);
  const courseStatus = frame.data.readUInt16BE(17);
  return {
    latitude: frame.data.readUInt32BE(8) / 1_800_000 * (courseStatus & 0x0400 ? 1 : -1),
    longitude: frame.data.readUInt32BE(12) / 1_800_000 * (courseStatus & 0x0800 ? -1 : 1),
    speedKph: frame.data[16],
    course: courseStatus & 0x03ff,
    valid: Boolean(courseStatus & 0x1000)
  };
}

function distanceToRouteMeters(point, route) {
  let nearest = Infinity;
  for (let index = 1; index < route.points.length; index += 1) {
    const from = route.points[index - 1];
    const to = route.points[index];
    const latitudeScale = 111_320;
    const longitudeScale = latitudeScale * Math.cos(from.latitude * Math.PI / 180);
    const dx = (to.longitude - from.longitude) * longitudeScale;
    const dy = (to.latitude - from.latitude) * latitudeScale;
    const px = (point.longitude - from.longitude) * longitudeScale;
    const py = (point.latitude - from.latitude) * latitudeScale;
    const ratio = Math.max(0, Math.min(1, (px * dx + py * dy) / (dx * dx + dy * dy)));
    nearest = Math.min(nearest, Math.hypot(px - ratio * dx, py - ratio * dy));
  }
  return nearest;
}

module.exports = { fixtureRoute, decodeLocation, distanceToRouteMeters };
