'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { fixtureRoute } = require('./road-fixture');
const { coordinatesDigest } = require('../src/road/route-validator');
const { RoutePackStore } = require('../src/road/route-pack-store');
const { novelty } = require('../src/road/diversity-evaluator');
const { ProviderBudget } = require('../src/road/provider-budget');
const { evaluateCoverage } = require('../src/road/route-capacity');
const { RoutePreparationCoordinator } = require('../src/road/route-preparation-coordinator');

const region = { id: 'san-francisco', centerLatitude: 37.775, centerLongitude: -122.419,
  radiusKm: 10, fleetWeight: 1 };

function sampleLoop() {
  return { ...fixtureRoute('loop', 37.7749, -122.4194, 0.006), regionId: region.id };
}

async function temporaryStore(t) {
  const directory = await fs.mkdtemp(path.join(__dirname, '.gps-farm-road-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return { directory, store: new RoutePackStore(path.join(directory, 'road-routes')) };
}

test('a separately routed reverse direction is useful while repeated geometry is not', () => {
  const routeOut = sampleLoop();
  const points = [...routeOut.points].reverse();
  const routeBack = { ...routeOut, points, digest: coordinatesDigest(points) };
  assert.equal(novelty(routeOut, [routeOut]).accepted, false);
  assert.equal(novelty(routeBack, [routeOut]).accepted, true);
  assert.ok(novelty(routeBack, [routeOut]).directedOverlapRatio < 0.1);
});

test('route packs roundtrip with checksums and reject altered geometry', async (t) => {
  const { store } = await temporaryStore(t);
  const route = sampleLoop();
  const digest = await store.writePack({ region, routes: [route] });
  const pack = await store.loadPack(digest);
  assert.equal(pack.routes.length, 1);
  assert.equal(pack.routes[0].digest, route.digest);
  assert.equal(pack.routes[0].lengthMeters, pack.routes[0].cumulativeMeters.at(-1));
  assert.equal(pack.parkedAnchors.length, 2);
  assert.equal((await store.listPacks(region.id)).length, 1);
  const blobChecksum = pack.manifest.routes[0].blobChecksum;
  const geometryFile = path.join(store.rootDir, 'blobs-v2', blobChecksum.slice(0, 2), `${blobChecksum}.bin`);
  const geometry = await fs.readFile(geometryFile);
  geometry[0] ^= 1;
  await fs.writeFile(geometryFile, geometry);
  await assert.rejects(store.loadPack(digest), /checksum/);
  await assert.rejects(store.listPacks(region.id), /Corrupt selected road route pack/);
  assert.deepEqual(await store.listPacks(undefined, { includeHistorical: true }), []);
});

test('provider budget serializes attempts, persists caps and observes 429 cooldown', async (t) => {
  const { directory } = await temporaryStore(t);
  let now = 1_700_000_000_000;
  const stateFile = path.join(directory, 'state.json');
  const budget = new ProviderBudget({ stateFile, now: () => now,
    sleep: async (ms) => { now += ms; }, dailyLimit: 2, actionLimit: 2 });
  await Promise.all([budget.run('job', async () => 1), budget.run('job', async () => 2)]);
  assert.equal((await budget.readState()).dailyAttempts, 2);
  assert.equal((await budget.readState()).lastAttemptMs, 1_700_000_002_000);
  await assert.rejects(budget.run('job', async () => 3), (error) => error.code === 'BUDGET_EXHAUSTED');
  now += 24 * 60 * 60_000;
  await budget.run('new-day-job', async () => 4);
  assert.equal((await budget.readState()).dailyAttempts, 1);
  assert.deepEqual(Object.keys((await budget.readState()).actions), ['new-day-job']);
  const limited = new ProviderBudget({ stateFile: path.join(directory, 'limited.json'), now: () => now, sleep: async () => {} });
  await assert.rejects(limited.run('job', async () => {
    const error = new Error('rate limited');
    error.status = 429;
    error.retryAfterMs = 30 * 60_000;
    throw error;
  }), /rate limited/);
  await assert.rejects(limited.run('job', async () => 1), (error) => error.code === 'PROVIDER_COOLDOWN');
});

test('readiness counts distinct roads and reports an unprepared region', () => {
  const route = sampleLoop();
  const secondRegion = { ...region, id: 'elsewhere', centerLatitude: 34.05, centerLongitude: -118.24, fleetWeight: 0.5 };
  const firstRegion = { ...region, fleetWeight: 0.5 };
  const duplicate = { ...route, id: `${route.id}-copy` };
  const report = evaluateCoverage([{ region: firstRegion, routes: [route, duplicate] }], {
    regions: [firstRegion, secondRegion], movingDevices: 500
  });
  assert.equal(report.distinctRouteCount, 1);
  assert.equal(report.status, 'insufficient-coverage');
  assert.ok(report.usableMovingCapacityEstimate < 500);
  assert.ok(report.deficits.some((message) => message.includes('elsewhere')));
});

test('continuous-motion readiness counts only closed tours without penalizing other inventory', () => {
  const closed = sampleLoop();
  const open = { ...closed, id: 'open-destination', digest: 'open-destination', closedLoop: false,
    points: closed.points.map((point) => ({ ...point, latitude: point.latitude + 0.002 })) };
  const report = evaluateCoverage([{ region, routes: [closed, open] }], {
    regions: [region], movingDevices: 1, minDistinctRoutes: 1, minZones: 0,
    requireContinuousMotion: true
  });
  assert.equal(report.ready, true);
  assert.equal(report.acceptedRouteCount, 2);
  assert.equal(report.distinctRouteCount, 1);
  assert.ok(report.usableMovingCapacityEstimate >= 1);
  const noAnchors = { ...closed, family: 'regional', parkedAnchors: [] };
  const parkedReport = evaluateCoverage([{ region, routes: [noAnchors] }], {
    regions: [region], movingDevices: 1, parkedDevices: 1,
    minDistinctRoutes: 1, minZones: 0, requireContinuousMotion: true,
    scenarioSeed: 'saved-scenario'
  });
  assert.equal(parkedReport.ready, false);
  assert.ok(parkedReport.deficits.some((message) => message.includes('stationary anchors')));
});

const { RoadPreparationJob } = require('../src/main/road-preparation-job');
const { inspectRoadStorage } = require('../src/main/road-storage');
const { validateConfig } = require('../src/simulator/config');
const { planRoadSamples } = require('../src/road/road-samples');

const fleet = { regions: [region], requestedMoving: 13, requestedParked: 37, seed: 'qa' };

// Disjoint, connected street grids at several real planner locations. There
// are deliberately no roads joining the grids.
function grids(area) {
  const elements = [];
  let offset = 1;
  for (const { latitude, longitude } of planRoadSamples(area).pockets) {
    for (let i = 0; i < 8; i++) {
      for (let j = 0; j < 8; j++) {
        elements.push({ type: 'node', id: offset + 8 * i + j,
          lat: latitude + (i - 4) / 1000, lon: longitude + (j - 4) / 1000 });
      }
      for (const step of [1, 8]) {
        elements.push({ type: 'way', id: offset + 100 * step + i,
          tags: { highway: 'residential' },
          nodes: Array.from({ length: 8 }, (_, k) => offset + i * (step === 1 ? 8 : 1) + k * step) });
      }
    }
    offset += 1000;
  }
  return elements;
}

test('verified loops suffice for a fleet, persist without source files and warm-start in a worker offline', async t => {
  const { store, directory } = await temporaryStore(t);
  const config = validateConfig({ movementMode: 'real-road', deviceCount: 50,
    baseLatitude: region.centerLatitude, baseLongitude: region.centerLongitude, scenarioSeed: fleet.seed,
    road: { radiusKm: region.radiusKm } });
  const phases = [];
  const prep = new RoutePreparationCoordinator({ store, fetchSamples: grids });
  const result = await prep.prepare({ ...fleet, regions: config.road.regions, onProgress: e => phases.push(e.phase) });
  assert.equal(result.status, 'usable');
  assert.equal(result.attempts, 1);
  assert.equal(result.coverage.parkedPositionCapacity, 37);
  assert.ok(result.routeCount >= 13 && result.routeCount < 25);
  assert.ok(phases.includes('routing') && phases.includes('saved'));
  const verified = await store.loadPack(result.packDigests[0]);
  assert.ok(verified.routes.every(r => r.closedLoop && r.parkedAnchors.length));
  const inventory = await inspectRoadStorage(directory);
  assert.equal(inventory.maps.files + inventory.downloads.files, 0);
  assert.ok(inventory.routes.bytes < 300000);
  config.road.selectedRoutePackDigests = result.packDigests;
  const warm = await new RoadPreparationJob({ rootDir: store.rootDir, config,
    onProgress: event => phases.push(event.phase) }).done;
  assert.equal(warm.attempts, 0);
  assert.deepEqual(warm.packDigests, result.packDigests);
  assert.ok(!phases.includes('download'));
  assert.equal((await store.listPackSummaries()).length, 1);
});

test('repeated sparse samples use a bounded number of requests and advance to new locations', async t => {
  const { store } = await temporaryStore(t);
  const requests = [];
  const prep = new RoutePreparationCoordinator({ store, fetchSamples: (area, options) => {
    requests.push(planRoadSamples(area, options).query);
    return [];
  } });
  const result = await prep.prepare(fleet);
  assert.equal(result.status, 'incomplete');
  assert.equal(result.attempts, 3);
  assert.equal(result.packDigests.length, 0);
  await prep.prepare({ ...fleet, sampleCursor: result.sampleCursor });
  assert.equal(new Set(requests).size, 6);
  assert.deepEqual(await store.listPackSummaries(), []);
});

test('weighted regional jobs spend requests only on uncovered regions and can rebalance offline', async t => {
  const { store } = await temporaryStore(t);
  const regions = [{ ...region, fleetWeight: .5 },
    { ...region, id: 'east', centerLongitude: -121.9, fleetWeight: .5 }];
  const calls = [];
  let eastReady = false;
  const prep = new RoutePreparationCoordinator({ store, fetchSamples: area => {
    calls.push(area.id);
    return area.id === 'east' && !eastReady ? [] : grids(area);
  } });
  const partial = await prep.prepare({ ...fleet, regions });
  assert.equal(partial.status, 'incomplete');
  assert.equal(partial.packDigests.length, 1);
  assert.equal(calls.filter(id => id === region.id).length, 1);
  calls.length = 0;
  eastReady = true;
  const ready = await prep.prepare({ ...fleet, regions, sampleCursor: partial.sampleCursor });
  assert.equal(ready.status, 'usable');
  assert.deepEqual(calls, ['east']);
  const changed = await prep.prepare({ ...fleet, regions: regions.map((r, i) => ({
    ...r, fleetWeight: i ? .45 : .55 })) });
  assert.equal(changed.status, 'usable');
  assert.equal(changed.attempts, 0);
  assert.notDeepEqual(changed.packDigests, ready.packDigests);
});

test('a request budget cannot repeatedly starve the last of eight sparse regions', async t => {
  const { store } = await temporaryStore(t);
  const regions = Array.from({ length: 8 }, (_, i) => ({ ...region, id: 'r' + i, fleetWeight: 1 / 8 }));
  const calls = [];
  const prep = new RoutePreparationCoordinator({ store, fetchSamples: r => { calls.push(r.id); return []; } });
  const result = await prep.prepare({ ...fleet, regions });
  assert.equal(result.attempts, 12);
  assert.equal(result.sampleCursor.nextRegion, 4);
  await prep.prepare({ ...fleet, regions, sampleCursor: result.sampleCursor });
  assert.equal(calls[12], 'r4');
  for (const r of regions) assert.equal(calls.filter(id => id === r.id).length, 3);
});

test('stop keeps the verified batch, cancel during the download creates no partial route pack', async t => {
  const { store } = await temporaryStore(t);
  for (const code of ['ROAD_CANCELED', 'ROAD_STOPPED']) {
    const control = new AbortController();
    const abort = () => control.abort(Object.assign(new Error('test'), { name: 'AbortError', code }));
    const prep = new RoutePreparationCoordinator({ store, fetchSamples: area => {
      if (code === 'ROAD_CANCELED') abort();
      return grids(area);
    } });
    const result = await prep.prepare({ ...fleet, signal: control.signal,
      onProgress: e => { if (e.phase === 'saved') abort(); } });
    if (code === 'ROAD_CANCELED') {
      assert.equal(result.status, 'canceled');
      assert.deepEqual(await store.listPackSummaries(), []);
    } else {
      assert.equal(result.status, 'stopped');
      assert.equal(result.packDigests.length, 1);
      const warm = await prep.prepare(fleet);
      assert.equal(warm.status, 'usable');
      assert.equal(warm.attempts, 0);
    }
  }
});

test('a corrupt pack does not block a new build and unsupported roads never become synthetic lines', async t => {
  const { store } = await temporaryStore(t);
  const prep = new RoutePreparationCoordinator({ store, fetchSamples: grids });
  const result = await prep.prepare(fleet);
  const pack = await store.loadPack(result.packDigests[0]);
  const checksum = pack.manifest.routes[0].blobChecksum;
  await fs.writeFile(path.join(store.rootDir, 'blobs-v2', checksum.slice(0, 2), checksum + '.bin'), 'damaged');
  const unavailable = new RoutePreparationCoordinator({ store, fetchSamples: async () => {
    throw new Error('Road source offline');
  } });
  await assert.rejects(unavailable.prepare(fleet), /offline/);
  const retry = await prep.prepare(fleet);
  assert.equal(retry.attempts, 1);
  assert.equal(retry.coverage.ready, true);
});

test('non-drivable samples, identical streets and loops outside the radius cannot pass the fleet gate', async t => {
  const { store } = await temporaryStore(t);
  const distant = fixtureRoute('distant', 37.89, -122.419, 0.001);
  const prep = new RoutePreparationCoordinator({ store, fetchSamples: () => [],
    generateLoops: () => [sampleLoop(), sampleLoop(), distant] });
  const result = await prep.prepare(fleet);
  assert.equal(result.status, 'incomplete');
  assert.equal(result.routeCount, 1);
  assert.equal(result.rejected, 8);
  assert.equal((await store.listPackSummaries()).length, 1);
});
