'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateDrivingLoops } = require('../src/road/driving-loops');
const { countUniqueParkedPositionCapacity } = require('../src/simulator/road-allocator');
const { evaluateCoverage } = require('../src/road/route-capacity');
const { coordinatesDigest } = require('../src/road/route-validator');
const { haversineKm } = require('../src/simulator/geo');

const region = { id: 'city', centerLatitude: 28.61, centerLongitude: 77.20, radiusKm: 2, fleetWeight: 1 };
const node = (id, y, x, tags = {}) => ({ type: 'node', id, tags,
  lat: region.centerLatitude + y / 1000, lon: region.centerLongitude + x / 1000 });
const way = (id, nodes, tags) => ({ type: 'way', id, nodes, tags: { highway: 'residential', ...tags } });
const corners = [node(1, 0, 0), node(2, 0, 1), node(3, 1, 1), node(4, 1, 0)];
const ring = (tags) => [...corners, way(10, [1, 2, 3, 4, 1], tags)];
const square = (tags = {}) => [...corners,
  way(10, [1, 2], { oneway: 'yes', ...tags }),
  way(11, [2, 3], { oneway: 'yes', highway: 'tertiary_link' }),
  way(12, [3, 4], { oneway: 'yes' }), way(13, [4, 1], { oneway: 'yes' })];
const member = (role, ref, type = 'way') => ({ role, ref, type });
const restriction = (kind, to = 11, tags = {}, via = member('via', 2, 'node')) => ({
  type: 'relation', id: 30, tags: { type: 'restriction', restriction: kind, ...tags },
  members: [member('from', 10), via, member('to', to)]
});

function pathIds(loop) {
  const ids = loop.points.slice(0, -1).map(({ latitude, longitude }) =>
    corners.find((n) => Math.abs(n.lat - latitude) + Math.abs(n.lon - longitude) < 1e-8).id);
  const start = ids.indexOf(1);
  return ids.slice(start).concat(ids.slice(0, start));
}

test('closed paths follow one-way, reverse, roundabout and directional automobile tags', () => {
  for (const tags of [{ oneway: 'yes' }, { junction: 'roundabout' }, { 'motor_vehicle:backward': 'no' }]) {
    assert.deepEqual(generateDrivingLoops(ring(tags), region).map(pathIds), [[1, 2, 3, 4]]);
  }
  for (const tags of [{ oneway: '-1' }, { oneway: 'yes', 'oneway:motorcar': '-1' }]) {
    assert.deepEqual(generateDrivingLoops(ring(tags), region).map(pathIds), [[1, 4, 3, 2]]);
  }
  assert.equal(generateDrivingLoops(ring({ junction: 'roundabout', oneway: 'no' }), region).length, 2);
  assert.deepEqual(generateDrivingLoops(square({ oneway: '-1' }), region), []);
});

test('restrictions apply to every transition including the closure, and car exemptions are honored', () => {
  const loops = (relation, seed = 'a') => generateDrivingLoops([...square(), relation], region, { seed });
  for (const rule of [restriction('no_left_turn'), restriction('only_right_turn', 99),
    restriction('no_right_turn', 11, {}, member('via', 12)),
    restriction('only_straight_on', 11, {}, member('via', 12)),
    restriction(undefined, 11, { 'restriction:motorcar': 'no_left_turn' }),
    restriction(undefined, 11, { 'restriction:conditional': 'no_left_turn @ (Mo-Fr)' })]) {
    for (const seed of ['a', 'b', 'c']) assert.deepEqual(loops(rule, seed), []);
  }
  assert.equal(loops(restriction('only_left_turn')).length, 1);
  assert.equal(loops(restriction('no_left_turn', 11, { except: 'bus;motorcar' })).length, 1);
  const sameWay = [...ring({ oneway: 'yes' }), restriction('no_u_turn', 10)];
  assert.equal(generateDrivingLoops(sameWay, region).length, 1);
});

test('access and barriers fail closed without connecting across removed nodes or grade-separated crossings', () => {
  for (const tags of [{ access: 'private' }, { vehicle: 'no' }, { motorcar: 'no', access: 'yes' },
    { highway: 'footway' }, { highway: 'construction' }, { area: 'yes' }, { oneway: 'alternating' },
    { highway: 'service', service: 'parking_aisle' }, { 'access:conditional': 'no @ (Mo-Fr)' }]) {
    assert.deepEqual(generateDrivingLoops(square(tags), region), []);
  }
  assert.equal(generateDrivingLoops(square({ access: 'no', motorcar: 'yes' }), region).length, 1);
  for (const gap of [undefined, node(2, 0, 1, { barrier: 'bollard' }), node(2, 0, 1, { access: 'no' }),
    node(2, 0, 1, { barrier: 'gate' }), node(2, 0, 20.8), node(2, NaN, 1)]) {
    const data = ring();
    data[1] = gap;
    assert.deepEqual(generateDrivingLoops(data, region), []);
  }
  const overpass = [...corners, node(5, 0, 0), way(12, [1, 2, 3]), way(13, [3, 4, 5])];
  assert.deepEqual(generateDrivingLoops(overpass, region), []);
  assert.deepEqual(generateDrivingLoops([...corners, way(10, [1, 2, 3, 4])], region), []);
  const retrace = [...corners, node(5, 0, 0.5), way(20, [1, 2, 5, 3, 4, 1])];
  assert.deepEqual(generateDrivingLoops(retrace, region), []);
});

test('generated road geometry has precise closure, pack-compatible metrics and spaced local anchors', () => {
  const [loop] = generateDrivingLoops(square(), region);
  assert.equal(loop.closedLoop, true);
  assert.equal(loop.points.length, 5);
  assert.deepEqual(loop.points.at(-1), loop.points[0]);
  assert.equal(loop.cumulativeMeters[0], 0);
  assert.equal(loop.cumulativeMeters.at(-1), loop.lengthMeters);
  assert.ok(loop.lengthMeters > 400 && loop.lengthMeters < 450);
  assert.deepEqual(loop.legEndIndices, [1, 2, 4]);
  const { localShare, classCounts, classMeters } = loop.roadClassSummary;
  assert.deepEqual(classCounts, { residential: 3, tertiary: 1 });
  assert.ok(Math.abs(classMeters.tertiary + classMeters.residential - loop.lengthMeters) < 1e-6);
  assert.equal(localShare, classMeters.residential / loop.lengthMeters);
  assert.ok(loop.parkedAnchors.length > 0);
  assert.deepEqual(generateDrivingLoops(ring({ highway: 'primary' }), region)[0].parkedAnchors, []);
});

test('seeded search yields varied simple loops in disjoint pockets without artificial connectors', () => {
  const elements = [];
  for (const offset of [0, 1000]) {
    for (let row = 0; row < 8; row += 1) {
      for (let col = 0; col < 8; col += 1) {
        elements.push(node(offset + 8 * row + col + 1, row - 4, offset ? 4 + col : col - 11));
      }
      elements.push(way(offset + row + 100, Array.from({ length: 8 }, (_, col) => offset + row * 8 + col + 1)));
      elements.push(way(offset + row + 200, Array.from({ length: 8 }, (_, col) => offset + col * 8 + row + 1)));
    }
  }
  const options = { seed: 'city-grid', limit: 24 };
  const loops = generateDrivingLoops(elements, region, options);
  assert.equal(loops.length, options.limit);
  assert.deepEqual(generateDrivingLoops(elements, region, options), loops);
  assert.notDeepEqual(generateDrivingLoops(elements, region, { ...options, seed: 'other' }), loops);
  assert.equal(new Set(loops.map((loop) => loop.points[0].longitude < region.centerLongitude)).size, 2);
  const center = { latitude: region.centerLatitude, longitude: region.centerLongitude };
  for (const { points, cumulativeMeters } of loops) {
    assert.deepEqual(points[0], points.at(-1));
    assert.equal(new Set(points.map((point) => JSON.stringify(point))).size, points.length - 1);
    for (let i = 1; i < points.length; i += 1) {
      const distance = haversineKm(points[i - 1], points[i]) * 1000;
      assert.ok(distance > 95 && distance < 112);
      assert.ok(Math.abs(cumulativeMeters[i] - cumulativeMeters[i - 1] - distance) < 1e-6);
      assert.ok(haversineKm(center, points[i]) <= region.radiusKm);
    }
  }
  const routes = loops.map((loop) => {
    const digest = coordinatesDigest(loop.points);
    return { ...loop, digest, id: digest.slice(0, 16), regionId: region.id, family: 'urban' };
  });
  const coverage = evaluateCoverage([{ digest: 'fixture', region, routes }], {
    regions: [region], movingDevices: 25, parkedDevices: 75,
    requireContinuousMotion: true, scenarioSeed: options.seed
  });
  assert.equal(coverage.ready, true);
  assert.equal(coverage.parkedPositionCapacity, 75);
});

test('oversize searches, malformed limits and aborts stop before routing', () => {
  assert.throws(() => generateDrivingLoops(ring(), region, { limit: 2501 }), /Invalid/);
  assert.throws(() => generateDrivingLoops(new Array(150001), region), /Too many road features/);
  assert.throws(() => generateDrivingLoops([way(1, new Array(300001))], region), /references/);
  assert.throws(() => generateDrivingLoops(ring(), region, { signal: AbortSignal.abort() }),
    { name: 'AbortError' });
  assert.deepEqual(generateDrivingLoops([], region), []);
});

test('stationary positions stay inside the marked local edge next to through roads', () => {
  const [tour] = generateDrivingLoops(square(), region);
  const start = tour.points.findIndex(point => point.latitude === corners[0].lat &&
    point.longitude === corners[0].lon);
  assert.ok(start >= 0);
  const route = { ...tour, family: 'urban', provider: 'osm-driving-loops', parkedAnchors: [start] };
  // The local edge is about 98 m long. A third position at 102 m would cross
  // onto the next (tertiary) street. The other side of the anchor is excluded.
  assert.equal(countUniqueParkedPositionCapacity([route], 6), 2);
  assert.equal(countUniqueParkedPositionCapacity([{ ...route, parkedAnchors: [] }], 6), 0);
});
