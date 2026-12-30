'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');

// Keep the network response, road topology and loop search isolated from
// Electron's event loop. Neither tracking credentials nor IMEIs cross this API.
class RoadPreparationJob {
  constructor({ rootDir, config, onProgress, onWarning }) {
    const { scenarioSeed, deviceCount, movingPercent, road } = config;
    const { regions, selectedRoutePackDigests, requireEnterpriseDiversityGate } = road;
    this.worker = new Worker(path.join(__dirname, 'road-preparation-worker.js'), {
      workerData: { rootDir, config: { scenarioSeed, deviceCount, movingPercent,
        road: { regions, selectedRoutePackDigests, requireEnterpriseDiversityGate } } }
    });
    this.done = new Promise((resolve, reject) => {
      let result;
      let failure;
      this.worker.on('message', message => {
        if (message.type === 'progress') onProgress(message.event);
        if (message.type === 'warning') onWarning?.(message.message);
        if (message.type === 'result') result = message.result;
        if (message.type === 'failure') failure = new Error(message.message);
      });
      this.worker.once('error', error => { failure = error; });
      this.worker.once('exit', code => {
        this.worker = null;
        if (failure || code !== 0 || !result) reject(failure || new Error('Route preparation ended unexpectedly.'));
        else resolve(result);
      });
    });
  }

  control(action) {
    if (!this.worker) return false;
    this.worker.postMessage(action);
    return true;
  }
}

module.exports = { RoadPreparationJob };
