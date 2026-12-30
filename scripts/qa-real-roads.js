'use strict';

// Opt-in live test. Nothing here reads the desktop profile or connects to a
// configured tracking server. Only public Delhi street samples need HTTPS.
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { RoadPreparationJob } = require('../src/main/road-preparation-job');
const { inspectRoadStorage } = require('../src/main/road-storage');
const { RoutePackStore } = require('../src/road/route-pack-store');
const { RoutePreparationCoordinator } = require('../src/road/route-preparation-coordinator');
const { SimulatorController } = require('../src/main/simulator-controller');
const { validateConfig } = require('../src/simulator/config');
const { FrameDecoder, buildAck } = require('../src/simulator/gt06');
const { distanceMeters } = require('../src/road/route-validator');
const { decodeLocation, distanceToRouteMeters } = require('../tests/road-fixture');

async function run() {
  const radiusKm = Number(process.argv[2] || 5);
  const root = path.resolve(__dirname, '../.runtime/qa-road-samples-v2-' + radiusKm);
  const config = validateConfig({ movementMode: 'real-road', host: '127.0.0.1',
    deviceCount: 100, baseLatitude: 28.6139, baseLongitude: 77.209, road: { radiusKm } });
  const { regions } = config.road;
  const rootDir = path.join(root, 'road-routes');
  const store = new RoutePackStore(rootDir);
  let received = 0;
  const started = Date.now();
  const result = await new RoadPreparationJob({ rootDir, config, onProgress: event => {
    if (event.phase === 'downloaded') received += event.transfer.bytes;
  } }).done;
  assert.ok(result.coverage?.ready, result.statusDetail || result.status);
  const storage = await inspectRoadStorage(root);
  assert.equal(storage.maps.files + storage.downloads.files, 0);
  console.log({ routes: result.routeCount, attempts: result.attempts, preparationMs: Date.now() - started,
    receivedBytes: received, routeBytes: storage.routes.bytes, zones: result.coverage.coveredZoneCount });
  config.road.selectedRoutePackDigests = result.packDigests;
  const noNetwork = () => assert.fail('Warm start tried to download more streets');
  const warm = await new RoutePreparationCoordinator({ store, fetchSamples: noNetwork }).prepare({
    regions, seed: config.scenarioSeed, requestedMoving: 25, requestedParked: 75,
    selectedDigests: result.packDigests, requireContinuousMotion: true });
  assert.deepEqual(warm.packDigests, result.packDigests);
  const { routes } = await store.loadPack(result.packDigests[0]);
  const center = { latitude: config.baseLatitude, longitude: config.baseLongitude };
  assert.ok(routes.every((route) => route.closedLoop &&
    route.points.every((point) => distanceMeters(point, center) <= radiusKm * 1000)));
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
