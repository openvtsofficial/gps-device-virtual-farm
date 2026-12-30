'use strict';

// Opt-in live test. Nothing here reads the desktop profile or connects to a
// configured tracking server. Only the public Delhi road extract needs HTTPS.
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { BundledGraphManager } = require('../src/road/bundled-graph-manager');
const { BundledValhallaProvider } = require('../src/road/bundled-valhalla-provider');
const { RoutePackStore } = require('../src/road/route-pack-store');
const { RoutePreparationCoordinator } = require('../src/road/route-preparation-coordinator');
const { SimulatorController } = require('../src/main/simulator-controller');
const { validateConfig } = require('../src/simulator/config');
const { FrameDecoder, buildAck } = require('../src/simulator/gt06');
const { distanceMeters } = require('../src/road/route-validator');
const { decodeLocation, distanceToRouteMeters } = require('../tests/road-fixture');

async function run() {
  const root = path.resolve(__dirname, '../.runtime/qa-real-roads');
  const config = validateConfig({ movementMode: 'real-road', host: '127.0.0.1',
    deviceCount: 100, baseLatitude: 28.6139, baseLongitude: 77.209, road: { radiusKm: 5 } });
  const { regions } = config.road;
  const paths = { rootDir: path.join(root, 'road-engine'),
    runtimeDir: path.resolve(__dirname, '../vendor/valhalla/runtime'),
    clipperDir: path.resolve(__dirname, '../vendor/osmium/runtime') };
  const manager = new BundledGraphManager(paths);
  const provider = new BundledValhallaProvider({
    resolveGraph: (...args) => manager.resolveGraph(...args),
    readHealth: (...args) => manager.readHealth(...args)
  });
  const store = new RoutePackStore(path.join(root, 'road-routes'));
  const started = Date.now();
  const signal = AbortSignal.timeout(180_000);
  await manager.ensureGraphs(regions, { signal, onProgress: (event) => {
    if (event.phase !== 'download' || !event.bytes) console.log(event.message);
  } });
  const coordinator = new RoutePreparationCoordinator({ store, provider });
  await provider.startSession({ signal });
  let result;
  try {
    result = await coordinator.prepare({ regions, seed: config.scenarioSeed,
      requestedMoving: 25, requestedParked: 75, requireContinuousMotion: true,
      targetRouteCount: 2000, stopAtUsableRouteCount: true, maxRequests: 4000, signal,
      onProgress: (event) => {
        if (event.phase === 'blocked' || event.phase === 'rejected') console.log(event.reason);
      } });
  } finally { await provider.stopSession(); }
  console.log({ status: result.status, routes: result.routeCount, attempts: result.attempts,
    preparationMs: Date.now() - started, deficits: result.coverage.deficits });
  assert.ok(result.coverage.ready);
  const noNetwork = () => assert.fail('Warm start tried to download the map again');
  await new BundledGraphManager({ ...paths, loadIndex: noNetwork, downloadNearby: noNetwork,
    downloadExtract: noNetwork, buildGraph: noNetwork }).ensureGraphs(regions);
  config.road.selectedRoutePackDigests = result.packDigests;
  const { routes } = await store.loadPack(result.packDigests[0]);
  const center = { latitude: config.baseLatitude, longitude: config.baseLongitude };
  assert.ok(routes.every((route) => route.closedLoop &&
    route.points.every((point) => distanceMeters(point, center) <= 5000)));
  const controller = new SimulatorController();
  const records = [];
  const server = net.createServer((socket) => {
    const decoder = new FrameDecoder();
    const fixes = [];
    records.push(fixes);
    socket.on('data', (bytes) => {
      for (const frame of decoder.feed(bytes)) {
        if (frame.protocol === 0x01) socket.write(buildAck(0x01, frame.serial));
        if (frame.protocol === 0x12) fixes.push(decodeLocation(frame));
      }
    });
  });
  server.listen(0, config.host);
  await once(server, 'listening');
  config.port = server.address().port;
  try {
    const stats = await controller.start(config, { dataDirectory: root });
    assert.equal(stats.movingDevices, 25);
    assert.equal(stats.parkedDevices, 75);
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline && (records.length < 100 || records.some((row) => !row.length) ||
      records.filter((row) => row.length > 1).length < 25)) await delay(100);
  } finally {
    await controller.stop();
    server.close();
  }
  assert.equal(records.length, 100);
  const moving = records.filter((row) => row.length > 1);
  assert.equal(moving.length, 25);
  // A resumed delivery may still be waiting at a scheduled stop.
  assert.ok(moving.some((row) => distanceMeters(row[0], row[1]) > 0));
  assert.equal(records.filter((row) => row.length === 1 && row[0].speedKph === 0).length, 75);
  const fixes = records.flat();
  assert.ok(fixes.every((fix) => fix.valid));
  const maxError = Math.max(...fixes.map((fix) =>
    Math.min(...routes.map((route) => distanceToRouteMeters(fix, route)))));
  assert.ok(maxError < 0.15, `GT06 position was ${maxError} m from a prepared road`);
  console.log({ devices: records.length, fixes: fixes.length, maxDistanceToRouteMeters: maxError });
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
