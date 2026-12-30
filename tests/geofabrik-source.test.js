'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { INDEX_URL, allowedGeofabrikUrl, regionBounds, geometryContainsBounds,
  selectGeofabrikExtract, loadGeofabrikIndex, downloadGeofabrikExtract } =
  require('../src/road/geofabrik-source');
const fixtureRoot = path.join(__dirname, '..', '.runtime', 'tests');

async function makeFixtureDirectory() {
  await fs.mkdir(fixtureRoot, { recursive: true });
  return fs.mkdtemp(path.join(fixtureRoot, 'gps-geofabrik-'));
}

const square = (west, south, east, north) => ({ type: 'Polygon', coordinates: [[
  [west, south], [east, south], [east, north], [west, north], [west, south]
]] });
const feature = (id, geometry, parent = null) => ({ type: 'Feature', properties: {
  id, name: id, parent, urls: { pbf: `https://download.geofabrik.de/asia/${id}-latest.osm.pbf` }
}, geometry });
const region = (lat, lon, radiusKm = 2) =>
  ({ centerLatitude: lat, centerLongitude: lon, radiusKm });

test('extract selection covers the entire padded region box and chooses the smaller graph', () => {
  const index = { type: 'FeatureCollection', features: [
    feature('parent', square(0, 0, 10, 10)),
    feature('child', square(1, 1, 5, 5), 'parent')
  ] };
  assert.equal(selectGeofabrikExtract(index, [region(2.5, 2.5)], { marginKm: 0 }).id, 'child');
  assert.equal(selectGeofabrikExtract(index, [region(4.5, 4.5, 100)], { marginKm: 0 }).id, 'parent');
  assert.equal(selectGeofabrikExtract(index, [region(2.5, 2.5), region(7, 7)],
    { marginKm: 0 }).id, 'parent');
  assert.deepEqual(regionBounds(region(0, 0, 2), 0).map((value) => Math.sign(value)), [-1, -1, 1, 1]);
});

test('extract selection rejects holes and concave incursions into the region box', () => {
  const hole = { type: 'Polygon', coordinates: [
    square(0, 0, 10, 10).coordinates[0], square(2, 2, 3, 3).coordinates[0]
  ] };
  const notch = { type: 'Polygon', coordinates: [[
    [0, 0], [5, 0], [5, 5], [3, 5], [3, 2], [2, 2], [2, 5], [0, 5], [0, 0]
  ]] };
  const box = regionBounds(region(2.5, 2.5, 55), 0);
  assert.equal(geometryContainsBounds(hole, box), false);
  assert.equal(geometryContainsBounds(notch, regionBounds(region(2.5, 2.5, 110), 0)), false);
  const index = { type: 'FeatureCollection', features: [feature('hole', hole)] };
  assert.throws(() => selectGeofabrikExtract(index, [region(2.5, 2.5)], { marginKm: 0 }),
    (error) => error.code === 'ROAD_EXTRACT_UNAVAILABLE');
});

test('selection rejects unsafe URLs and regions outside supported extract polygons', () => {
  const index = { type: 'FeatureCollection', features: [
    feature('land', square(0, 0, 10, 10)),
    { ...feature('unsafe', square(0, 0, 2, 2)), properties: { id: 'unsafe',
      urls: { pbf: 'https://attacker.example/roads.osm.pbf' } } }
  ] };
  assert.equal(selectGeofabrikExtract(index, [region(1, 1)], { marginKm: 0 }).id, 'land');
  assert.throws(() => selectGeofabrikExtract(index, [region(30, 30)], { marginKm: 0 }),
    (error) => error.code === 'ROAD_EXTRACT_UNAVAILABLE');
  for (const url of ['http://download.geofabrik.de/asia/land.osm.pbf',
    'https://download.geofabrik.de.evil.test/land.osm.pbf',
    'https://download.geofabrik.de/asia/%2e%2e/land.osm.pbf',
    'https://download.geofabrik.de/asia/land.osm.pbf?token=x']) {
    assert.throws(() => allowedGeofabrikUrl(url), /official HTTPS/);
  }
});

test('official index fetch is bounded and validated', async () => {
  const index = { type: 'FeatureCollection', features: [feature('land', square(0, 0, 10, 10))] };
  const loaded = await loadGeofabrikIndex({ fetchImpl: async (url, options) => {
    assert.equal(url, INDEX_URL);
    assert.equal(options.redirect, 'manual');
    return new Response(JSON.stringify(index));
  } });
  assert.deepEqual(loaded, index);
  await assert.rejects(loadGeofabrikIndex({ fetchImpl: async () =>
    new Response('{}', { headers: { 'content-length': String(33 * 1024 * 1024) } }) }),
  /size limit/);
});

test('download follows only official redirects, checks dated PBF MD5, and reuses a verified cache', async () => {
  const folder = await makeFixtureDirectory();
  try {
    const sourceUrl = 'https://download.geofabrik.de/asia/india-latest.osm.pbf';
    const datedUrl = 'https://download.geofabrik.de/asia/india-261012.osm.pbf';
    const destination = path.join(folder, 'india.osm.pbf');
    const bytes = Buffer.alloc(2048, 0x34);
    const checksum = createHash('md5').update(bytes).digest('hex');
    const calls = [];
    const fetchImpl = async (url, options) => {
      calls.push(url);
      assert.equal(options.redirect, 'manual');
      if (url === sourceUrl) return new Response(null, { status: 302,
        headers: { location: '/asia/india-261012.osm.pbf' } });
      if (url === datedUrl) return new Response(bytes,
        { headers: { 'content-length': String(bytes.length) } });
      if (url === `${datedUrl}.md5`) return new Response(`${checksum}  india-261012.osm.pbf\n`);
      throw new Error(`Unexpected URL: ${url}`);
    };
    const first = await downloadGeofabrikExtract(sourceUrl, destination, { fetchImpl });
    assert.deepEqual(calls, [sourceUrl, datedUrl, `${datedUrl}.md5`]);
    assert.equal(first.cached, false);
    assert.equal(first.resolvedUrl, datedUrl);
    assert.equal(first.md5, checksum);
    assert.equal(first.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.deepEqual(await fs.readFile(destination), bytes);
    assert.equal(JSON.parse(await fs.readFile(`${destination}.json`, 'utf8')).bytes, bytes.length);
    const second = await downloadGeofabrikExtract(sourceUrl, destination, { fetchImpl });
    assert.equal(second.cached, true);
    assert.equal(calls.length, 3);
    await fs.writeFile(destination, Buffer.alloc(bytes.length, 0xff));
    const repaired = await downloadGeofabrikExtract(sourceUrl, destination, { fetchImpl });
    assert.equal(repaired.cached, false);
    assert.equal(calls.length, 6);
    assert.deepEqual(await fs.readFile(destination), bytes);
  } finally { await fs.rm(folder, { recursive: true, force: true }); }
});

test('unsafe redirect, oversized content, bad checksum, and cancellation leave no published PBF', async () => {
  const folder = await makeFixtureDirectory();
  try {
    const url = 'https://download.geofabrik.de/asia/india-latest.osm.pbf';
    const destination = path.join(folder, 'india.osm.pbf');
    const bytes = Buffer.alloc(2048, 0x12);
    await assert.rejects(downloadGeofabrikExtract(url, destination, { fetchImpl: async () =>
      new Response(null, { status: 302, headers: { location: 'https://bad.example/india.osm.pbf' } }) }),
    /official HTTPS/);
    await assert.rejects(downloadGeofabrikExtract(url, destination, { maxBytes: 1024,
      fetchImpl: async () => new Response(bytes, { headers: { 'content-length': '2048' } }) }),
    (error) => {
      assert.equal(error.code, 'ROAD_EXTRACT_TOO_LARGE');
      assert.equal(error.extractUrl, url);
      assert.equal(error.resolvedUrl, url);
      assert.equal(error.advertisedBytes, 2048);
      assert.equal(error.observedBytes, null);
      assert.equal(error.maxBytes, 1024);
      assert.match(error.message, /2,048 bytes.*download byte limit of 1,024 bytes/);
      return true;
    });
    await assert.rejects(downloadGeofabrikExtract(url, destination, { maxBytes: 1024,
      fetchImpl: async () => new Response(new ReadableStream({ start(controller) {
        controller.enqueue(bytes);
        controller.close();
      } })) }), (error) => {
      assert.equal(error.code, 'ROAD_EXTRACT_TOO_LARGE');
      assert.equal(error.extractUrl, url);
      assert.equal(error.advertisedBytes, null);
      assert.equal(error.observedBytes, 2048);
      assert.equal(error.maxBytes, 1024);
      assert.match(error.message, /has delivered 2,048 bytes.*download byte limit of 1,024 bytes/);
      return true;
    });
    await assert.rejects(downloadGeofabrikExtract(url, destination, { fetchImpl: async (target) =>
      new Response(target.endsWith('.md5') ? `${'0'.repeat(32)}  india.osm.pbf` : bytes) }),
    /checksum/);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(downloadGeofabrikExtract(url, destination, { signal: controller.signal }),
      (error) => error.name === 'AbortError');
    await assert.rejects(fs.stat(destination), (error) => error.code === 'ENOENT');
    assert.equal((await fs.readdir(folder)).filter((name) => name.endsWith('.part')).length, 0);
  } finally { await fs.rm(folder, { recursive: true, force: true }); }
});

const latest = 'https://download.geofabrik.de/asia/india-latest.osm.pbf';
const dated = latest.replace('latest', '261012');
const pbf = Buffer.concat([Buffer.alloc(1024, 0x34), Buffer.alloc(1024, 0x45)]);
const checksum = createHash('md5').update(pbf).digest('hex');

function splitPbf(headers = {}) {
  return new Response(new ReadableStream({ start(controller) {
    controller.enqueue(pbf.subarray(0, 1024));
    controller.enqueue(pbf.subarray(1024));
    controller.close();
  } }), { headers: { 'content-length': String(pbf.length), ...headers } });
}

async function stopAfterFirstChunk(destination, { url = latest, headers, stop = true } = {}) {
  const controller = new AbortController();
  const events = [];
  await assert.rejects(downloadGeofabrikExtract(latest, destination, {
    signal: controller.signal,
    fetchImpl: async (target) => target === url ? splitPbf(headers)
      : new Response(null, { status: 302, headers: { location: url } }),
    onProgress: (event) => {
      events.push(event);
      if (event.bytes === 1024) controller.abort(stop ? { code: 'ROAD_STOPPED' } : undefined);
    }
  }), { name: 'AbortError' });
  assert.equal(events[0].canPause, true);
  assert.equal(events[0].bytes, 0);
  assert.equal(events[0].totalBytes, pbf.length);
  return events.at(-1);
}

test('a regional pause preserves the prefix until resume and cache hits emit no transfers', async (t) => {
  const root = await makeFixtureDirectory();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const destination = path.join(root, 'region.osm.pbf');
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const events = [];
  let paused = false;
  const options = {
    fetchImpl: async (url) => url.endsWith('.md5') ? new Response(checksum) : splitPbf(),
    onProgress(event) {
      events.push(event);
      if (event.phase === 'download' && event.bytes === 1024) paused = true;
    },
    waitWhilePaused() {
      if (paused) {
        entered.resolve();
        return resume.promise;
      }
    }
  };
  const transfer = downloadGeofabrikExtract(latest, destination, options);
  await entered.promise;
  assert.deepEqual(await fs.readFile(`${destination}.part`), pbf.subarray(0, 1024));
  paused = false;
  resume.resolve();
  await transfer;
  assert.deepEqual(await fs.readFile(destination), pbf);
  assert.equal(events.at(-1).phase, 'downloaded');
  events.length = 0;
  assert.equal((await downloadGeofabrikExtract(latest, destination, options)).cached, true);
  assert.deepEqual(events, []);
});

test('Stop resumes only a matching dated object or strong ETag with range and full checksum verification', async (t) => {
  for (const url of [dated, latest]) {
    const root = await makeFixtureDirectory();
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const destination = path.join(root, 'region.osm.pbf');
    const headers = url === latest ? { etag: '"snapshot"' } : {};
    const stopped = await stopAfterFirstChunk(destination, { url, headers });
    assert.equal(stopped.canPause, false);
    assert.equal(stopped.resumable, true);
    assert.equal(stopped.bytes, 1024);
    const events = [];
    const result = await downloadGeofabrikExtract(latest, destination, {
      fetchImpl: async (target, request) => {
        if (target === `${url}.md5`) return new Response(checksum);
        assert.equal(target, url);
        assert.equal(request.headers.Range, 'bytes=1024-');
        assert.equal(request.headers['If-Range'], headers.etag);
        return new Response(pbf.subarray(1024), { status: 206, headers: { ...headers,
          'content-range': 'bytes 1024-2047/2048', 'content-length': '1024' } });
      },
      onProgress: (event) => events.push(event)
    });
    assert.equal(events[0].bytes, 1024);
    assert.equal(events[0].resumedBytes, 1024);
    assert.equal(events[0].totalBytes, 2048);
    assert.equal(result.sha256, createHash('sha256').update(pbf).digest('hex'));
    assert.deepEqual(await fs.readFile(destination), pbf);
    assert.equal((await fs.readdir(root)).length, 2);
  }
});

test('no range prefix survives ordinary cancel, weak validators, or unsupported ranges', async (t) => {
  const root = await makeFixtureDirectory();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const destination = path.join(root, 'region.osm.pbf');
  for (const options of [{ url: dated, stop: false }, { headers: { etag: 'W/"weak"' } },
    { url: dated, headers: { 'accept-ranges': 'none' } }]) {
    await stopAfterFirstChunk(destination, options);
    assert.deepEqual(await fs.readdir(root), []);
  }
});

test('a changed validator, malformed range, ignored range or corrupt local prefix safely restarts', async (t) => {
  for (const condition of ['changed', 'bad range', 'ignored', 'corrupt']) {
    const root = await makeFixtureDirectory();
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const destination = path.join(root, 'region.osm.pbf');
    await stopAfterFirstChunk(destination, { headers: { etag: '"initial"' } });
    if (condition === 'corrupt') await fs.writeFile(`${destination}.part`, Buffer.alloc(1024));
    const requests = [];
    const replacement = Buffer.alloc(2048, 0x55);
    await downloadGeofabrikExtract(latest, destination, {
      fetchImpl: async (target, request) => {
        if (target.endsWith('.md5')) return new Response(createHash('md5').update(replacement).digest('hex'));
        requests.push(Boolean(request.headers.Range));
        if (request.headers.Range && condition !== 'ignored') {
          return new Response(pbf.subarray(1024), { status: 206, headers: {
            etag: condition === 'changed' ? '"new"' : '"initial"',
            'content-range': condition === 'bad range' ? 'bytes 512-1535/2048' : 'bytes 1024-2047/2048' } });
        }
        return new Response(replacement, { headers: { 'content-length': '2048' } });
      }
    });
    assert.deepEqual(requests, condition === 'ignored' ? [true] : condition === 'corrupt' ? [false] : [true, false]);
    assert.deepEqual(await fs.readFile(destination), replacement);
  }
});
