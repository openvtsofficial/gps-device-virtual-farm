'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { inspectRoadStorage, clearRoadStorage } = require('../src/main/road-storage');
const { regionKey } = require('../src/road/bundled-graph-manager');

async function fixture(t) {
  const base = path.resolve(__dirname, '..', '.runtime', 'tests');
  await fs.mkdir(base, { recursive: true });
  const directory = await fs.mkdtemp(path.join(base, 'road-storage-'));
  t.after(async () => {
    assert.equal(path.dirname(directory), base);
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  return path.join(directory, 'profile');
}

async function put(root, name, data) {
  const file = path.join(root, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const bytes = typeof data === 'number' ? Buffer.alloc(data) : Buffer.from(JSON.stringify(data));
  await fs.writeFile(file, bytes);
  return bytes.length;
}

async function routeManifest(root, region, tag, routeCount) {
  const digest = tag.repeat(64);
  return put(root, `road-routes/regions/${region.id}/${digest}/manifest.json`, {
    schemaVersion: 2, routePackDigest: digest, region, routes: Array(routeCount).fill({})
  });
}

test('missing profiles and cache directories are empty and inspection never creates them', async (t) => {
  const root = await fixture(t);
  const inventory = await inspectRoadStorage(root);
  assert.equal(inventory.bytes, 0);
  assert.equal(inventory.files, 0);
  assert.equal(inventory.skipped, 0);
  assert.equal(inventory.areaCount, 0);
  assert.ok(inventory.volumeBytes > 0);
  assert.ok(inventory.freeBytes >= 0 && inventory.freeBytes <= inventory.volumeBytes);
  for (const scope of ['downloads', 'maps', 'all']) {
    assert.equal((await clearRoadStorage(root, scope)).bytes, 0);
  }
  await assert.rejects(fs.stat(root), { code: 'ENOENT' });
  await assert.rejects(clearRoadStorage('relative', 'all'), /absolute/);
  await assert.rejects(clearRoadStorage(path.parse(root).root, 'all'), /absolute/);
});

test('exact disjoint totals include temporary files, route history and blobs but exclude settings and logs', async (t) => {
  const root = await fixture(t);
  await put(root, 'settings.json', 1200);
  await put(root, 'logs/latest.log', 900);
  await put(root, 'road-engine-other/keep', 700);
  await put(root, 'road-engine/extracts/map.osm.pbf', 300);
  await put(root, 'road-engine/extracts/map.osm.pbf.json', 55);
  await put(root, 'road-engine/extracts/partial.tmp.osm', 100);
  await put(root, 'road-engine/extracts/zero.part', 0);
  await put(root, 'road-engine/geofabrik-index.json', 60);
  await put(root, 'road-engine/graphs/temp.building/tiles/0/1.gph', 1024);
  await put(root, 'road-engine/regions/default.json', 25);
  await put(root, 'road-routes/jobs/progress.json', 45);
  await put(root, 'road-routes/blobs/a1/one.bin', 1000);
  await put(root, 'road-routes/blobs-v2/b1/two.bin', 512);
  await put(root, 'road-routes/regions/north/partial/.tmp', 10);
  await put(root, 'road-vehicle-state/checkpoints/old.json', 90);
  await put(root, 'road-vehicle-state/checkpoints/new.json', 95);
  const inventory = await inspectRoadStorage(root);
  assert.deepEqual(inventory.downloads, { bytes: 455, files: 4 });
  assert.deepEqual(inventory.maps, { bytes: 1109, files: 3 });
  assert.deepEqual(inventory.routes, { bytes: 1567, files: 4 });
  assert.deepEqual(inventory.checkpoints, { bytes: 185, files: 2 });
  assert.equal(inventory.files, 13);
  assert.equal(inventory.bytes, 3316);
  assert.equal(inventory.skipped, 0);
  for (const scope of ['../logs', '__proto__', root, ['all'], null]) {
    await assert.rejects(clearRoadStorage(root, scope), /scope/);
  }
  const downloadsCleared = await clearRoadStorage(root, 'downloads');
  assert.equal(downloadsCleared.bytes, inventory.bytes - inventory.downloads.bytes);
  assert.equal(downloadsCleared.files, 9);
  assert.deepEqual(downloadsCleared.maps, inventory.maps);
  const mapsCleared = await clearRoadStorage(root, 'maps');
  assert.equal(mapsCleared.files, 6);
  assert.deepEqual(mapsCleared.routes, inventory.routes);
  assert.deepEqual(mapsCleared.checkpoints, inventory.checkpoints);
  await put(root, 'road-engine/extracts/new.pbf', 50);
  const cleared = await clearRoadStorage(root, 'all');
  assert.equal(cleared.bytes, 0);
  assert.equal(cleared.files, 0);
  assert.deepEqual((await fs.readdir(root)).sort(), ['logs', 'road-engine-other', 'settings.json']);
});

test('area preview distinguishes moves, combines route generations and includes graph-only areas', async (t) => {
  const root = await fixture(t);
  const region = { id: 'default', centerLatitude: 28.61, centerLongitude: 77.21, radiusKm: 5 };
  const previous = { ...region, centerLatitude: 27.61 };
  const graphKey = 'e'.repeat(24);
  const other = 'd'.repeat(24);
  const sizes = [
    await routeManifest(root, region, 'a', 10),
    await routeManifest(root, region, 'b', 3),
    await routeManifest(root, previous, 'c', 4),
    await put(root, 'road-engine/regions/default.json', { schemaVersion: 1, graphKey, regionKey: regionKey(region) }),
    await put(root, `road-engine/graphs/${graphKey}/manifest.json`,
      { schemaVersion: 1, key: graphKey, clipBounds: [77.15, 28.55, 77.27, 28.67] }),
    await put(root, `road-engine/graphs/${other}/manifest.json`,
      { schemaVersion: 1, key: other, clipBounds: [-1, -34, 1, -32] }),
    await put(root, `road-routes/regions/default/${'f'.repeat(64)}/manifest.json`, 22)
  ];
  const inventory = await inspectRoadStorage(root);
  assert.equal(inventory.bytes, sizes.reduce((sum, size) => sum + size, 0));
  assert.equal(inventory.areaCount, 3);
  assert.deepEqual(inventory.areas.find((area) => area.centerLatitude === 28.61),
    { ...region, routeCount: 10, graphReady: true });
  assert.deepEqual(inventory.areas.find((area) => area.centerLatitude === 27.61),
    { ...previous, routeCount: 4, graphReady: false });
  assert.deepEqual(inventory.areas.find((area) => area.routeCount === 0),
    { id: 'Map', centerLatitude: -33, centerLongitude: 0, radiusKm: null, routeCount: 0, graphReady: true });
  const routesOnly = await clearRoadStorage(root, 'maps');
  assert.equal(routesOnly.areaCount, 2);
  assert.ok(routesOnly.areas.every((area) => !area.graphReady));
});

test('large histories and oversized manifests never truncate file counters', async (t) => {
  const root = await fixture(t);
  let total = await put(root, `road-engine/graphs/${'e'.repeat(24)}/manifest.json`, 30_000);
  for (let index = 0; index < 16; index += 1) {
    total += await routeManifest(root, { id: `area-${index}`, centerLatitude: index,
      centerLongitude: 72, radiusKm: 8 }, 'a', 3);
  }
  const inventory = await inspectRoadStorage(root);
  assert.equal(inventory.bytes, total);
  assert.equal(inventory.files, 17);
  assert.equal(inventory.areasTruncated, true);
  assert.equal(inventory.areaCount, 16);
  assert.equal(inventory.areas.length, 12);
});

test('linked roots and nested junctions are never traversed or deleted', async (t) => {
  const root = await fixture(t);
  const other = path.join(path.dirname(root), 'other');
  await put(other, 'extracts/valuable', 4096);
  await put(root, 'road-routes/own', 123);
  const engine = path.join(root, 'road-engine');
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  const nested = path.join(root, 'road-routes', 'other');
  let simulatedLink = null;
  try { await fs.symlink(other, engine, kind); }
  catch (error) {
    if (!['EACCES', 'EPERM', 'ENOTSUP'].includes(error.code)) throw error;
    // Some Windows test sandboxes prohibit creating even local junctions.
    // Exercise the same preflight with link metadata and real files in place.
    t.diagnostic('Junction creation denied. Using simulated lstat link metadata.');
    simulatedLink = engine;
    await fs.mkdir(engine);
    const lstat = fs.lstat;
    t.mock.method(fs, 'lstat', async (file) => {
      const stat = await lstat(file);
      if (file === simulatedLink) {
        stat.isDirectory = () => false;
        stat.isSymbolicLink = () => true;
      }
      return stat;
    });
  }
  assert.equal((await inspectRoadStorage(root)).skipped, 1);
  await assert.rejects(clearRoadStorage(root, 'downloads'), /link/);
  await assert.rejects(clearRoadStorage(root, 'all'), /link/);
  if (simulatedLink) simulatedLink = nested;
  else await fs.unlink(engine);
  await put(root, 'road-engine/extracts/own', 456);
  if (simulatedLink) await fs.mkdir(nested);
  else await fs.symlink(other, nested, kind);
  const inventory = await inspectRoadStorage(root);
  assert.equal(inventory.skipped, 1);
  assert.equal(inventory.bytes, 579);
  await assert.rejects(clearRoadStorage(root, 'all'), /link/);
  assert.equal((await fs.stat(path.join(engine, 'extracts', 'own'))).size, 456);
  assert.equal((await clearRoadStorage(root, 'downloads')).bytes, 123);
  assert.equal((await fs.stat(path.join(other, 'extracts', 'valuable'))).size, 4096);
});

test('cleanup retries busy file operations and propagates a persistent failure', async (t) => {
  const root = await fixture(t);
  await put(root, 'road-engine/extracts/in-use.pbf', 400);
  const removal = t.mock.method(fs, 'rm', async (target, options) => {
    assert.equal(target, path.join(root, 'road-engine', 'extracts'));
    assert.ok(options.recursive && options.maxRetries > 0 && options.retryDelay > 0);
    throw Object.assign(new Error('File in use'), { code: 'EBUSY' });
  });
  try {
    await assert.rejects(clearRoadStorage(root, 'downloads'), { code: 'EBUSY' });
  } finally { removal.mock.restore(); }
  assert.equal((await inspectRoadStorage(root)).bytes, 400);
});
