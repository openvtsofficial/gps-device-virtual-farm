'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { RoadPreparationProgress } = require('../src/main/road-preparation-progress');
const { RoadPreparationStatusStore } = require('../src/main/road-preparation-status-store');

async function transferFixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gps-road-progress-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const scope = 'e'.repeat(64);
  const store = new RoadPreparationStatusStore(directory);
  const controller = new AbortController();
  const events = [];
  let clock = 1_000;
  const progress = new RoadPreparationProgress({ store, scope,
    signal: controller.signal, now: () => clock, emit: (event) => events.push(event),
    onPersistenceError: (error) => assert.fail(error) });
  await progress.start();
  return { controller, progress, latest: () => events.at(-1), read: () => store.read(scope),
    advance: (ms) => { clock += ms; } };
}

test('pause gates download work and excludes paused time from elapsed time and transfer rate',
  { timeout: 3000 }, async (t) => {
    const { progress, latest, advance } = await transferFixture(t);
    assert.equal(progress.setPaused(true), false);
    const sample = { phase: 'download', canPause: true, totalBytes: 2000 };
    progress.update({ ...sample, bytes: 0 });
    advance(1000);
    progress.update({ ...sample, bytes: 500 });
    assert.equal(latest().transfer.bytesPerSecond, 500);
    assert.equal(latest().transfer.etaMs, 3000);
    assert.equal(progress.setPaused(true), true);
    assert.equal(latest().state, 'paused');
    assert.equal(latest().transfer.bytesPerSecond, 0);
    assert.equal(latest().transfer.etaMs, null);
    let continued = false;
    const waiting = progress.waitWhilePaused().then(() => { continued = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(continued, false);
    advance(300_000);
    assert.equal(progress.setPaused(false), true);
    await waiting;
    assert.equal(latest().elapsedMs, 1000);
    advance(1000);
    progress.update({ ...sample, bytes: 1000 });
    assert.equal(latest().elapsedMs, 2000);
    assert.equal(latest().transfer.bytesPerSecond, 500);
    assert.equal(latest().transfer.etaMs, 2000);
    progress.update({ phase: 'build' });
    assert.equal(latest().transfer.bytesPerSecond, 0);
    assert.equal(latest().transfer.etaMs, null);
    assert.equal(progress.setPaused(true), false);
    await progress.finish({ status: 'ready' });
  });

test('download estimates need fresh samples and reset across stalls and new sources', async (t) => {
  const { progress, latest, advance, read } = await transferFixture(t);
  const nearby = { phase: 'download', sourceIndex: 1, sourceCount: 1,
    extractName: 'Nearby', estimatedTotalBytes: 1000, decoded: true };
  progress.update({ ...nearby, bytes: 0 });
  advance(500);
  progress.update({ ...nearby, bytes: 100 });
  assert.equal(latest().transfer.etaMs, null);
  advance(500);
  progress.update({ ...nearby, bytes: 200 });
  assert.equal(latest().transfer.bytesPerSecond, 200);
  assert.equal(latest().transfer.etaMs, 4000);
  assert.equal(latest().transfer.totalBytes, null);
  advance(9000);
  progress.update({ ...nearby, bytes: 200 });
  assert.equal(latest().transfer.bytesPerSecond, 0);
  assert.equal(latest().transfer.etaMs, null);
  const resumed = { phase: 'download', extractName: 'Regional',
    resumedBytes: 2500, totalBytes: 5000, resumable: true };
  progress.update({ ...resumed, bytes: 2500 });
  assert.equal(latest().transfer.etaMs, null);
  advance(1000);
  progress.update({ ...resumed, bytes: 3000 });
  assert.equal(latest().transfer.bytesPerSecond, 500);
  assert.equal(latest().transfer.etaMs, 4000);
  progress.update({ ...nearby, bytes: 0 });
  advance(2000);
  progress.update({ ...nearby, phase: 'downloaded', bytes: 1200, totalBytes: 1200 });
  assert.equal(latest().transfer.complete, true);
  assert.equal(latest().transfer.bytesPerSecond, 0);
  assert.equal(latest().transfer.estimatedTotalBytes, null);
  assert.equal(latest().transfer.etaMs, null);
  await progress.finish({ status: 'ready' });
  const { transfer } = await read();
  assert.equal(transfer.decoded, true);
  assert.equal(transfer.bytesPerSecond, undefined);
  assert.equal(transfer.etaMs, undefined);
});

test('aborting while paused releases waiters, and only Stop retains transfer progress',
  { timeout: 3000 }, async (t) => {
    for (const stopped of [true, false]) {
      const { controller, progress, latest, advance, read } = await transferFixture(t);
      progress.update({ phase: 'saved', routeCount: 9 });
      progress.update({ phase: 'download', bytes: 2500, totalBytes: 5000,
        canPause: true, resumable: true, resumedBytes: 2000 });
      assert.equal(progress.setPaused(true), true);
      const reason = Object.assign(new Error(stopped ? 'Stopped' : 'Canceled'),
        { code: stopped ? 'ROAD_STOPPED' : 'ROAD_CANCELED' });
      const waiters = [progress.waitWhilePaused(), progress.waitWhilePaused()];
      advance(30_000);
      controller.abort(reason);
      await Promise.all(waiters.map((waiter) => assert.rejects(waiter, { code: reason.code })));
      await progress.fail(reason, true);
      assert.equal(progress.setPaused(false), false);
      assert.equal(latest().canPause, false);
      assert.equal(latest().elapsedMs, 0);
      const saved = await read();
      assert.equal(saved.state, stopped ? 'stopped' : 'canceled');
      assert.equal(saved.resumeAvailable, stopped);
      assert.equal(saved.savedRouteCount, 9);
      assert.equal(saved.transfer?.bytes, stopped ? 2500 : undefined);
    }
  });

test('stopping a paused route build releases the gate and preserves its saved routes', async (t) => {
  const { progress, latest, advance, read } = await transferFixture(t);
  advance(2500);
  progress.update({ phase: 'saved', routeCount: 12 });
  assert.equal(progress.setPaused(true), true);
  const waiting = progress.waitWhilePaused();
  advance(60_000);
  await progress.finish({ status: 'stopped', savedRouteCount: 12, resumeAvailable: true });
  await waiting;
  assert.equal(latest().state, 'stopped');
  assert.equal(latest().elapsedMs, 2500);
  assert.equal((await read()).savedRouteCount, 12);
});

test('route ETA needs measured accepted progress and stops when progress stalls', async () => {
  let clock = 1_000;
  const saved = [];
  const events = [];
  const store = { read: async () => null,
    write: async (_scope, status) => { saved.push(structuredClone(status)); } };
  const progress = new RoadPreparationProgress({ store, scope: 'a'.repeat(64),
    emit: (event) => events.push(event), now: () => clock,
    targetRouteCount: 100, attemptBudget: 200 });
  await progress.start();
  progress.update({ phase: 'download', bytes: 1_000, totalBytes: 10_000 });
  assert.equal(events.at(-1).estimatedRemainingMs, null);
  for (let attempt = 1; attempt <= 12; attempt += 1) {
    clock += 1_000;
    progress.update({ phase: 'accepted', attempts: attempt,
      routeCount: attempt, accepted: attempt, targetRouteCount: 100 });
  }
  assert.ok(events.at(-1).estimatedRemainingMs > 0);
  assert.equal(events.at(-1).stage, 'routes');
  clock += 121_000;
  progress.update({ phase: 'request', attempts: 13, routeCount: 12 });
  assert.equal(events.at(-1).estimatedRemainingMs, null);
  progress.update({ phase: 'saved', routeCount: 12 });
  await progress.finish({ status: 'canceled', routeCount: 12, targetRouteCount: 100,
    attempts: 13, accepted: 12, rejected: 1 });
  assert.equal(saved.at(-1).state, 'canceled');
  assert.equal(saved.at(-1).savedRouteCount, 12);
  assert.equal(saved.at(-1).estimatedRemainingMs, null);
});

test('transient retry progress includes a countdown and final failure preserves route count', async () => {
  let clock = 2_000;
  const events = [];
  const saved = [];
  const progress = new RoadPreparationProgress({ store: {
    read: async () => ({ routeCount: 20, savedRouteCount: 20 }),
    write: async (_scope, status) => { saved.push(structuredClone(status)); }
  }, scope: 'b'.repeat(64), emit: (event) => events.push(event), now: () => clock });
  await progress.start();
  clock += 500;
  progress.update({ phase: 'retrying', reason: 'Router temporarily unavailable',
    retryInMs: 1_000, retryAttempt: 1, maxRetryAttempts: 2, attempts: 1,
    routeCount: 20 });
  assert.equal(events.at(-1).retryAt, 3_500);
  await progress.fail(new Error('Router still unavailable'));
  assert.equal(saved.at(-1).routeCount, 20);
  assert.equal(saved.at(-1).state, 'blocked');
  assert.equal(saved.at(-1).reason, 'Router still unavailable');
});

test('terminal route search status persists its action and diagnosis', async () => {
  const saved = [];
  const progress = new RoadPreparationProgress({ store: {
    read: async () => null,
    write: async (_scope, status) => { saved.push(structuredClone(status)); }
  }, scope: 'c'.repeat(64), emit: () => {} });
  await progress.start();
  await progress.finish({ status: 'search-stalled', statusDetail: 'No new verified routes across varied searches.',
    resumeAvailable: false, routeCount: 169, savedRouteCount: 169,
    targetRouteCount: 2000, attempts: 1500, attemptsSinceAccepted: 1500 });
  assert.equal(saved.at(-1).state, 'blocked');
  assert.equal(saved.at(-1).resumeAvailable, false);
  assert.equal(saved.at(-1).statusDetail, 'No new verified routes across varied searches.');
  assert.equal(saved.at(-1).attemptsSinceAccepted, 1500);
});

test('a fleet-ready partial catalog is usable while its 2000-route goal remains open', async () => {
  const saved = [];
  const progress = new RoadPreparationProgress({ store: {
    read: async () => null,
    write: async (_scope, status) => { saved.push(structuredClone(status)); }
  }, scope: 'd'.repeat(64), emit: () => {} });
  await progress.start();
  await progress.finish({ status: 'usable', routeCount: 500, savedRouteCount: 500,
    targetRouteCount: 2000, resumeAvailable: true,
    statusDetail: 'Saved routes support the configured fleet.' });
  assert.equal(saved.at(-1).state, 'usable');
  assert.equal(saved.at(-1).savedRouteCount, 500);
  assert.equal(saved.at(-1).resumeAvailable, true);
});
