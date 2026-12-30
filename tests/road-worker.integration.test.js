'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');
const { RoadCheckpointStore } = require('../src/main/road-checkpoint-store');
const { SimulatorController } = require('../src/main/simulator-controller');
const { RoutePackStore } = require('../src/road/route-pack-store');
const { distanceMeters } = require('../src/road/route-validator');
const { fixtureRoute, decodeLocation, distanceToRouteMeters } = require('./road-fixture');
const { FrameDecoder, buildAck, decodeImeiBcd } = require('../src/simulator/gt06');
const { generateImei } = require('../src/simulator/imei');

async function createReceiver() {
  const connections = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    const record = { imei: null, logins: 0, locations: [], heartbeats: 0 };
    connections.push(record);
    const decoder = new FrameDecoder();
    socket.on('data', (bytes) => {
      for (const frame of decoder.feed(bytes)) {
        if (frame.protocol === 0x01) {
          record.imei = decodeImeiBcd(frame.data.subarray(1, 9));
          record.logins += 1;
          socket.write(buildAck(0x01, frame.serial));
        } else if (frame.protocol === 0x12) {
          record.locations.push(decodeLocation(frame));
        } else if (frame.protocol === 0x13) {
          record.heartbeats += 1;
        }
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    connections,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for local GT06 receiver');
}

function checkpointIdentity(seed, packDigest) {
  return {
    runId: createHash('sha256').update(`${seed}|${packDigest}`).digest('hex').slice(0, 32),
    routePackDigest: createHash('sha256').update(packDigest).digest('hex')
  };
}

test('worker sends moving and parked GT06 fixes on the cached route over TCP and resumes on restart',
  { timeout: 5_000 }, async (t) => {
    const dataDirectory = await fs.mkdtemp(path.join(__dirname, '.road-worker-'));
    const receiver = await createReceiver();
    const logs = [];
    const controller = new SimulatorController({ onLog: (entry) => logs.push(entry) });
    t.after(async () => {
      await controller.stop().catch(() => {});
      await receiver.close();
      await fs.rm(dataDirectory, { recursive: true, force: true });
    });

    const packStore = new RoutePackStore(path.join(dataDirectory, 'road-routes'));
    const route = fixtureRoute('fixture-loop', 28.61, 77.20, 0.002);
    const packDigest = await packStore.writePack({
      region: { id: 'default', centerLatitude: 28.611, centerLongitude: 77.201,
        radiusKm: 5, fleetWeight: 1 },
      routes: [route],
      provider: { id: 'offline-fixture', costing: 'auto' },
      sourceRequests: 0
    });
    const scenarioSeed = 'worker-offline-checkpoint';
    const config = {
      host: '127.0.0.1', port: receiver.port,
      deviceCount: 4, movingPercent: 25,
      connectionRatePerSecond: 1_000,
      connectTimeoutMs: 500, loginAckTimeoutMs: 500,
      movingIntervalMs: 100, parkedIntervalMs: 150,
      heartbeatIntervalMs: 60_000, metricsIntervalMs: 100,
      movementMode: 'real-road', scenarioSeed,
      road: { selectedRoutePackDigests: [packDigest],
        requireEnterpriseDiversityGate: true }
    };
    const identity = checkpointIdentity(scenarioSeed, packDigest);

    const started = await controller.start(config, { dataDirectory });
    assert.equal(started.movingDevices, 1);
    assert.equal(started.parkedDevices, 3);
    assert.equal(started.roadRoutesUsed, 1);
    const initialStore = new RoadCheckpointStore(dataDirectory, identity);
    const initial = await initialStore.load();
    assert.equal(initial.generation, 1);
    const firstCursor = initial.states[0].cursorMeters;
    const movingImei = '358988888800001';
    await waitFor(() => receiver.connections.length === 4 &&
      receiver.connections.every(({ imei, locations }) =>
        locations.length >= (imei === movingImei ? 8 : 2)));
    const parked = [];
    for (const { imei, locations } of receiver.connections) {
      assert.ok(locations.every((point) => point.valid && distanceToRouteMeters(point, route) < 0.15));
      if (imei === movingImei) {
        assert.ok(distanceMeters(locations[0], locations.at(-1)) > 0.1);
        assert.ok(locations.at(-1).speedKph > 0);
      } else {
        assert.ok(locations.every((point) => point.speedKph === 0 &&
          point.latitude === locations[0].latitude && point.longitude === locations[0].longitude));
        assert.ok(parked.every((point) => distanceMeters(point, locations[0]) >= 50));
        parked.push(locations[0]);
      }
    }
    assert.equal(parked.length, 3);

    const firstStop = await controller.stop();
    assert.equal(firstStop.online, 0);
    const savedStore = new RoadCheckpointStore(dataDirectory, identity);
    const saved = await savedStore.load();
    assert.ok(saved.generation >= 2, 'clean stop wrote a new checkpoint generation');
    const progress = saved.states[0];
    assert.ok(progress.cursorMeters > firstCursor, 'moving cursor advanced on the cached path');
    assert.equal(progress.imei, '358988888800001');
    assert.equal(progress.routePackDigest, packDigest);

    await controller.start(config, { dataDirectory });
    const resumed = () => receiver.connections.slice(4).find(({ imei }) => imei === progress.imei);
    await waitFor(() => resumed()?.locations.length >= 1);
    const firstAfterRestart = resumed().locations[0];
    assert.ok(Math.abs(firstAfterRestart.latitude - progress.lastQueuedLatitude) < 1e-6);
    assert.ok(Math.abs(firstAfterRestart.longitude - progress.lastQueuedLongitude) < 1e-6);
    assert.equal(firstAfterRestart.speedKph, 0);
    assert.equal(firstAfterRestart.valid, true);
    assert.equal(logs.filter((entry) => entry.source === 'Checkpoint' &&
      entry.level === 'error').length, 0);
    await controller.stop();
  });

test('road worker resumes matching IMEIs and releases obsolete parking slots on 100 → 40 → 100 resize',
  { timeout: 15_000 }, async (t) => {
    const dataDirectory = await fs.mkdtemp(path.join(__dirname, '.road-resize-'));
    const receiver = await createReceiver();
    const controller = new SimulatorController();
    t.after(async () => {
      await controller.stop().catch(() => {});
      await receiver.close();
      await fs.rm(dataDirectory, { recursive: true, force: true });
    });

    // Eight separated loops fit 75 parked vehicles, but cannot keep the
    // fifteen vacated positions reserved when those IMEIs start moving.
    const store = new RoutePackStore(path.join(dataDirectory, 'road-routes'));
    const digest = await store.writePack({
      region: { id: 'default', centerLatitude: 28.61, centerLongitude: 77.2,
        radiusKm: 5, fleetWeight: 1 },
      routes: Array.from({ length: 8 }, (_, index) =>
        fixtureRoute(`block-${index}`, 28.61 + index * 0.005, 77.2, 0.0025)),
      provider: { id: 'offline-fixture', costing: 'auto' },
      sourceRequests: 0
    });
    const scenarioSeed = 'resize';
    const identity = checkpointIdentity(scenarioSeed, digest);
    const config = {
      host: '127.0.0.1', port: receiver.port, movingPercent: 25,
      connectionRatePerSecond: 1_000, movementMode: 'real-road', scenarioSeed,
      road: { selectedRoutePackDigests: [digest], requireEnterpriseDiversityGate: true }
    };
    let previous = [];
    for (const deviceCount of [100, 40, 100]) {
      const offset = receiver.connections.length;
      const started = await controller.start({ ...config, deviceCount }, { dataDirectory });
      assert.equal(started.movingDevices, deviceCount / 4);
      const initial = await new RoadCheckpointStore(dataDirectory, identity).load();
      assert.equal(initial.states.length, deviceCount);
      const parked = [];
      for (const [index, state] of initial.states.entries()) {
        assert.equal(state.imei, generateImei(index));
        assert.equal(state.moving, index < deviceCount / 4);
        assert.equal(Boolean(state.parkedAnchor), !state.moving);
        if (previous[index]?.moving === state.moving) {
          assert.deepEqual(state, previous[index], 'unchanged role keeps its exact checkpoint');
        } else {
          assert.equal(state.lastQueuedWallUtcMs, 0, 'new or changed role gets a fresh assignment');
        }
        if (!state.moving) {
          const point = { latitude: state.lastQueuedLatitude, longitude: state.lastQueuedLongitude };
          assert.ok(parked.every((other) => distanceMeters(point, other) >= 50));
          parked.push(point);
        }
      }
      await waitFor(() => receiver.connections.length === offset + deviceCount &&
        receiver.connections.slice(offset).every(({ locations }) => locations.length > 0), 4_000);
      await controller.stop();
      const checkpoints = new RoadCheckpointStore(dataDirectory, identity);
      previous = (await checkpoints.load()).states;
      assert.ok(previous.every((state) => state.lastQueuedWallUtcMs > 0));
      // Lookup must use the IMEI even for out-of-order snapshots. A stale
      // record for a retired device must not be validated as a live vehicle.
      await checkpoints.save([...previous].reverse().concat({ imei: generateImei(500), moving: false }));
      await checkpoints.close();
    }
    const corrupt = new RoadCheckpointStore(dataDirectory, identity);
    await corrupt.save([{ ...previous[0], moving: 'invalid' }, ...previous.slice(1)]);
    await corrupt.close();
    await assert.rejects(controller.start({ ...config, deviceCount: 100 }, { dataDirectory }),
      /Invalid road checkpoint role/);
  });
