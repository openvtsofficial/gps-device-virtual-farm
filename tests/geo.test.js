'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bearingDegrees, fnv1a, haversineKm } = require('../src/simulator/geo');

test('haversineKm measures great-circle ground distance', () => {
  const equatorDegree = haversineKm(
    { latitude: 0, longitude: 0 },
    { latitude: 0, longitude: 1 }
  );
  assert.ok(equatorDegree > 110 && equatorDegree < 112);
  assert.equal(haversineKm(
    { latitude: 10, longitude: 20 },
    { latitude: 10, longitude: 20 }
  ), 0);
});

test('bearingDegrees reports cardinal headings', () => {
  const origin = { latitude: 10, longitude: 20 };
  assert.equal(Math.round(bearingDegrees(origin, { latitude: 11, longitude: 20 })), 0);
  assert.equal(Math.round(bearingDegrees(origin, { latitude: 10, longitude: 21 })), 90);
});

test('fnv1a is deterministic and distinguishes inputs', () => {
  assert.equal(fnv1a('358988888800001'), fnv1a('358988888800001'));
  assert.notEqual(fnv1a('358988888800001'), fnv1a('358988888800002'));
});
