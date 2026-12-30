'use strict';

const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');
const { movingDeviceCount } = require('../simulator/imei');
const { ProviderBudget } = require('../road/provider-budget');
const { RoutePackStore } = require('../road/route-pack-store');
const { RoutePreparationCoordinator, firstCheck } = require('../road/route-preparation-coordinator');
const { RoadPreparationStatusStore, preparationScope } = require('./road-preparation-status-store');
const { RoadPreparationProgress } = require('./road-preparation-progress');

async function run({ rootDir, config }) {
  const { regions, selectedRoutePackDigests, requireEnterpriseDiversityGate } = config.road;
  const requestedMoving = movingDeviceCount(config.deviceCount, config.movingPercent);
  const controller = new AbortController();
  const { signal } = controller;
  const store = new RoadPreparationStatusStore(rootDir);
  const scope = preparationScope(config);
  const progress = new RoadPreparationProgress({ store, scope, signal,
    targetRouteCount: firstCheck(regions, requestedMoving),
    attemptBudget: Math.min(12, regions.length * 3),
    emit: event => parentPort.postMessage({ type: 'progress', event }),
    onPersistenceError: error => parentPort.postMessage({ type: 'warning', message: error.message })
  });
  parentPort.on('message', action => {
    if (action === 'pause' || action === 'resume') progress.setPaused(action === 'pause');
    if (action === 'stop' || action === 'cancel') {
      controller.abort(Object.assign(new Error(action === 'stop' ? 'Preparation stopped' : 'Preparation canceled'),
        { name: 'AbortError', code: action === 'stop' ? 'ROAD_STOPPED' : 'ROAD_CANCELED' }));
    }
  });
  const coordinator = new RoutePreparationCoordinator({ store: new RoutePackStore(rootDir),
    budget: new ProviderBudget({ stateFile: path.join(rootDir, 'jobs', 'road-requests.json'),
      minSpacingMs: 5000, actionLimit: 12 }) });
  try {
    await progress.start();
    const result = await coordinator.prepare({ regions, requestedMoving,
      requestedParked: config.deviceCount - requestedMoving,
      selectedDigests: selectedRoutePackDigests, seed: config.scenarioSeed,
      requireContinuousMotion: requireEnterpriseDiversityGate,
      sampleCursor: progress.status.sampleCursor,
      signal, waitWhilePaused: () => progress.waitWhilePaused(),
      onProgress: event => progress.update(event) });
    await progress.finish(result);
    return result;
  } catch (error) {
    await progress.fail(error, signal.aborted);
    if (signal.aborted) return { ...progress.status, packDigests: [] };
    throw error;
  }
}

run(workerData).then(
  result => parentPort.postMessage({ type: 'result', result }),
  error => parentPort.postMessage({ type: 'failure', message: error.message })
).finally(() => parentPort.close());
