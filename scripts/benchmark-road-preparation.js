'use strict';

// Offline preparation benchmark. Only the HTTP response is synthetic. The
// query planner, JSON reader, directed loop search, coverage checks and pack
// store are the same ones used during desktop preparation.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { movingDeviceCount } = require('../src/simulator/imei');
const { generateDrivingLoops } = require('../src/road/driving-loops');
const { fetchRoadSamples, planRoadSamples } = require('../src/road/road-samples');
const { RoutePackStore } = require('../src/road/route-pack-store');
const { RoutePreparationCoordinator } = require('../src/road/route-preparation-coordinator');

const regions = [
  { id: 'west', centerLatitude: 28.61, centerLongitude: 77.20, radiusKm: 30, fleetWeight: 0.6 },
  { id: 'east', centerLatitude: 28.61, centerLongitude: 78.20, radiusKm: 30, fleetWeight: 0.4 }
];

function edgeKey(a, b) {
  return [a.latitude, a.longitude, b.latitude, b.longitude].join(',');
}

// Each pocket contains a separate street grid, including both one-way
// directions. Record the legal directed segments independently of routing.
function fixture(pockets, legalEdges) {
  const elements = [];
  const size = 13;
  const half = (size - 1) / 2;
  for (const { latitude, longitude, radiusMeters } of pockets) {
    const step = Math.min(110, radiusMeters / (half * 1.5)) / 111_320;
    const point = (index) => Number(index.toFixed(6));
    const grid = Array.from({ length: size }, (_, row) =>
      Array.from({ length: size }, (_, col) => {
        const lat = point(latitude + (row - half) * step);
        const lon = point(longitude + (col - half) * step / Math.cos(latitude * Math.PI / 180));
        const id = elements.length + 1;
        elements.push({ type: 'node', id, lat, lon });
        return { id, latitude: lat, longitude: lon };
      }));
    const road = (points, index, direction) => {
      const tags = { highway: index === half ? 'tertiary' : 'residential' };
      if (index % 4 === 0) tags.oneway = direction;
      elements.push({ type: 'way', id: elements.length + 1, nodes: points.map(p => p.id), tags });
      for (let i = 1; i < points.length; i++) {
        if (tags.oneway !== '-1') legalEdges.add(edgeKey(points[i - 1], points[i]));
        if (tags.oneway !== 'yes') legalEdges.add(edgeKey(points[i], points[i - 1]));
      }
    };
    for (let i = 0; i < size; i++) {
      road(grid[i], i, 'yes');
      road(grid.map(row => row[i]), i, '-1');
    }
  }
  return JSON.stringify({ elements });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: npm run benchmark:road-preparation -- [--devices=1000]');
    console.log('Runs a cold preparation and warm restart against synthetic road grids, offline.');
    return;
  }
  const devices = args.length ? Number(/^--devices=(\d+)$/.exec(args[0])?.[1]) : 1000;
  if (args.length > 1 || !Number.isInteger(devices) || devices < 4 || devices > 5000) {
    throw new Error('Use --devices=<integer> between 4 and 5000 for this fixture');
  }
  const moving = movingDeviceCount(devices, 25);
  const fleet = { regions, seed: 'offline-grid-v1', requestedMoving: moving,
    requestedParked: devices - moving, requireContinuousMotion: true };
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gps-farm-preparation-'));
  const legalEdges = new Set();

  async function prepare(warm) {
    const store = new RoutePackStore(directory);
    const metrics = { sampleRequests: 0, sampleJsonBytes: 0, loopSearches: 0,
      loopSearchMs: 0, candidateLoops: 0, saves: 0 };
    const coordinator = new RoutePreparationCoordinator({
      store,
      async fetchSamples(region, options) {
        assert.equal(warm, false, 'Warm restart requested more streets');
        const { pockets, query } = planRoadSamples(region, options);
        return fetchRoadSamples(region, { ...options, endpoint: 'https://fixture.invalid/api/interpreter',
          fetchImpl: async (_url, { body }) => {
            assert.equal(body.get('data'), query);
            const json = fixture(pockets, legalEdges);
            metrics.sampleRequests++;
            metrics.sampleJsonBytes += Buffer.byteLength(json);
            return new Response(json, { headers: { 'content-length': String(Buffer.byteLength(json)) } });
          } });
      },
      generateLoops(...parameters) {
        assert.equal(warm, false, 'Warm restart regenerated routes');
        const started = performance.now();
        const loops = generateDrivingLoops(...parameters);
        metrics.loopSearchMs += performance.now() - started;
        metrics.loopSearches++;
        metrics.candidateLoops += loops.length;
        return loops;
      }
    });
    const started = performance.now();
    const result = await coordinator.prepare({ ...fleet, onProgress: event => {
      if (event.phase === 'saved') metrics.saves++;
    } });
    metrics.elapsedMs = Math.round(performance.now() - started);
    metrics.loopSearchMs = Math.round(metrics.loopSearchMs);
    assert.equal(result.status, 'usable', result.coverage.deficits.join(' | '));
    assert.equal(result.coverage.ready, true);
    assert.equal(result.packDigests.length, regions.length);
    assert.equal(metrics.sampleRequests, result.attempts);
    assert.equal(metrics.loopSearches, metrics.sampleRequests);
    return { result, metrics };
  }

  try {
    const cold = await prepare(false);
    assert.ok(cold.metrics.sampleRequests >= regions.length);
    assert.ok(cold.metrics.saves >= regions.length);
    const warm = await prepare(true);
    assert.deepEqual(warm.result.packDigests, cold.result.packDigests);
    assert.equal(warm.metrics.sampleRequests, 0);
    assert.equal(warm.metrics.saves, 0);
    assert.equal(warm.result.accepted, 0);
    const store = new RoutePackStore(directory);
    let verifiedSegments = 0;
    for (const digest of warm.result.packDigests) {
      const pack = await store.loadPack(digest);
      for (const { points, closedLoop } of pack.routes) {
        assert.equal(closedLoop, true);
        assert.deepEqual(points[0], points.at(-1));
        for (let i = 1; i < points.length; i++) {
          assert.ok(legalEdges.has(edgeKey(points[i - 1], points[i])), 'Invalid directed road segment');
          verifiedSegments++;
        }
      }
    }
    assert.ok(verifiedSegments > 0);
    const { coverage, savedRouteCount } = warm.result;
    console.log(JSON.stringify({ status: 'ok', fixture: 'Synthetic street grids, offline',
      devices, moving, parked: devices - moving, savedRouteCount, verifiedSegments,
      coveredZones: coverage.coveredZoneCount, movingCapacity: coverage.usableMovingCapacityEstimate,
      parkedCapacity: coverage.parkedPositionCapacity, cold: cold.metrics, warm: warm.metrics }, null, 2));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
