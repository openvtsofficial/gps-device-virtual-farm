'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { RoadPreparationStatusStore, preparationScope } =
  require('../src/main/road-preparation-status-store');

const config = { scenarioSeed: 'fleet-1', road: { regions: [{ id: 'default',
  centerLatitude: 28.6139, centerLongitude: 77.209, radiusKm: 50, fleetWeight: 1 }] } };

test('preparation status resumes after restart and ignores another region', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gps-road-status-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const scope = preparationScope(config);
  const store = new RoadPreparationStatusStore(root);
  await store.write(scope, { state: 'running', stage: 'routes', phase: 'accepted',
    routeCount: 169, targetRouteCount: 2000, attempts: 1282,
    accepted: 169, rejected: 1113, estimatedRemainingMs: 300_000,
    attemptsSinceAccepted: 120, resumeAvailable: true,
    composition: { cityRoutes: 122, regionalRoutes: 47, intercityRoutes: 24 } });
  const restarted = new RoadPreparationStatusStore(root);
  const status = await restarted.read(scope);
  assert.equal(status.state, 'interrupted');
  assert.equal(status.routeCount, 169);
  assert.equal(status.estimatedRemainingMs, null);
  assert.equal(status.resumeAvailable, true);
  assert.equal(status.attemptsSinceAccepted, 120);
  assert.deepEqual(status.composition,
    { cityRoutes: 122, regionalRoutes: 47, intercityRoutes: 24 });
  const changed = structuredClone(config);
  changed.road.regions[0].centerLatitude += 0.1;
  assert.equal(await restarted.read(preparationScope(changed)), null);
});

test('corrupt preparation status cannot block a new route action', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gps-road-status-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new RoadPreparationStatusStore(root);
  const scope = preparationScope(config);
  await store.write(scope, { state: 'canceled', routeCount: 40, targetRouteCount: 2000 });
  await fs.writeFile(store.filePath, '{broken');
  assert.equal(await store.read(scope), null);
  await store.write(scope, { state: 'ready', routeCount: 2000, targetRouteCount: 2000 });
  assert.equal((await store.read(scope)).state, 'ready');
});

test('usable partial catalog status survives restart', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gps-road-usable-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new RoadPreparationStatusStore(root);
  const scope = preparationScope(config);
  await store.write(scope, { state: 'usable', status: 'usable', routeCount: 500,
    savedRouteCount: 500, targetRouteCount: 2000, resumeAvailable: true });
  const loaded = await new RoadPreparationStatusStore(root).read(scope);
  assert.equal(loaded.state, 'usable');
  assert.equal(loaded.savedRouteCount, 500);
  assert.equal(loaded.resumeAvailable, true);
});

test('paused transfer recovers as interrupted without stale speed, ETA or retry times', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gps-road-pause-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const scope = preparationScope(config);
  const store = new RoadPreparationStatusStore(root);
  const transfer = { bytes: 5 * 1024 ** 3, totalBytes: 32 * 1024 ** 3,
    estimatedTotalBytes: null, resumedBytes: 4 * 1024 ** 3, resumable: true,
    complete: false, sourceIndex: 2, sourceCount: 3, extractName: 'Northern region' };
  await store.write(scope, { state: 'paused', stage: 'download', phase: 'download',
    preferRegional: true, stopAtUsableRouteCount: false, retryAt: Date.now(),
    retryInMs: 10_000, estimatedRemainingMs: 100_000, canPause: true,
    transfer: { ...transfer, bytesPerSecond: 100, etaMs: 30_000, localPath: 'private' } });
  const result = await new RoadPreparationStatusStore(root).read(scope);
  assert.equal(result.state, 'interrupted');
  assert.equal(result.preferRegional, true);
  assert.equal(result.stopAtUsableRouteCount, false);
  assert.equal(result.estimatedRemainingMs, null);
  assert.equal(result.retryAt, null);
  assert.equal(result.retryInMs, null);
  assert.deepEqual(result.transfer, transfer);
  assert.doesNotMatch(await fs.readFile(store.filePath, 'utf8'), /bytesPerSecond|etaMs|private|canPause/);
});

test('stopped actions retain their choices and catalog after clearing transfer progress', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gps-road-stop-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const scope = preparationScope(config);
  const store = new RoadPreparationStatusStore(root);
  assert.equal(await store.forgetTransfer(), false);
  assert.deepEqual(await fs.readdir(root), []);
  const transfer = { bytes: 8192, totalBytes: null, estimatedTotalBytes: 8000,
    resumedBytes: 0, resumable: false, complete: false };
  const saved = { state: 'stopped', status: 'stopped', stage: 'complete', phase: 'complete',
    preferRegional: false, stopAtUsableRouteCount: true, routeCount: 19,
    savedRouteCount: 17, resumeAvailable: true, attempts: 62 };
  const { lastUpdatedAt } = await store.write(scope, { ...saved, transfer });
  const restarted = new RoadPreparationStatusStore(root);
  assert.deepEqual(await restarted.read(scope), { ...saved, transfer, lastUpdatedAt });
  assert.equal(await restarted.forgetTransfer(), true);
  assert.deepEqual(await restarted.read(scope), { ...saved, lastUpdatedAt });
  assert.equal(await restarted.forgetTransfer(), false);
  assert.deepEqual(await fs.readdir(path.dirname(store.filePath)), ['preparation-status.json']);
});

test('invalid transfer fields cannot overwrite valid preparation progress', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gps-road-invalid-transfer-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const scope = preparationScope(config);
  const store = new RoadPreparationStatusStore(root);
  await store.write(scope, { state: 'ready', transfer: { bytes: 1024, totalBytes: 1024, complete: true } });
  for (const fields of [
    { bytes: '1' }, { bytes: NaN }, { bytes: 1.5 }, { bytes: -1 },
    { totalBytes: 32 * 1024 ** 3 + 1 }, { estimatedTotalBytes: Infinity },
    { resumedBytes: 501 }, { totalBytes: 499 }, { totalBytes: 600, complete: true },
    { sourceIndex: 0 }, { sourceCount: 9 }, { sourceIndex: 3, sourceCount: 2 },
    { resumable: 1 }, { complete: 'false' }, { extractName: 'a'.repeat(301) }
  ]) {
    await assert.rejects(store.write(scope, { state: 'stopped', transfer: { bytes: 500, ...fields } }),
      /road transfer/);
  }
  await assert.rejects(store.write(scope, { state: 'paused', stopAtUsableRouteCount: 'true' }),
    /stopAtUsableRouteCount/);
  await assert.rejects(store.write(scope, { state: 'running', preferRegional: 1 }), /preferRegional/);
  assert.equal((await store.read(scope)).state, 'ready');
});
