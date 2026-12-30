'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { compactExtract, downloadCompactRoads } = require('../src/road/compact-road-source');

const region = { id: 'default', centerLatitude: 28.6139, centerLongitude: 77.209, radiusKm: 5 };
const endpoint = 'https://maps.example.com/api/interpreter';
const extract = compactExtract(region, endpoint);
const xml = '<osm version="0.6"><way id="12"><tag k="highway" v="primary"/></way></osm>';

async function fixture(t) {
  const base = path.resolve('.runtime/tests');
  await fs.mkdir(base, { recursive: true });
  const directory = await fs.mkdtemp(path.join(base, 'nearby-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return path.join(directory, 'nearby.osm.pbf');
}

test('the compact query uses rounded south/west/north/east bounds, road ways and turn restrictions', () => {
  assert.deepEqual(extract.bounds, [77.152, 28.564, 77.266, 28.664]);
  assert.ok(extract.query.includes('(28.564,77.152,28.664,77.266)'));
  assert.ok(extract.query.includes('rel(bw.roads)["type"="restriction"]'));
  assert.ok(extract.query.includes('(._;>;);out body;'));
  assert.match(extract.query, /highway.*residential/);
  assert.doesNotMatch(extract.query, /28\.6139|footway|cycleway|building|default/);
  assert.notEqual(compactExtract({ ...region, centerLatitude: -28.6139 }).id, extract.id);
  assert.throws(() => compactExtract({ ...region, radiusKm: 10.01 }), /radius/);
  assert.throws(() => compactExtract({ ...region, centerLongitude: 180 }), /dateline/);
  assert.throws(() => compactExtract(region, 'http://maps.example.com'), /HTTPS/);
  assert.throws(() => compactExtract(region, 'https://a:b@maps.example.com'), /credentials/);
});

test('one bounded request yields a reusable checksummed PBF and corrupt data is replaced', async (t) => {
  const destination = await fixture(t);
  let downloads = 0;
  const options = {
    fetchImpl: async (url, init) => {
      downloads += 1;
      assert.equal(url, endpoint);
      assert.equal(init.method, 'POST');
      assert.equal(init.redirect, 'error');
      assert.deepEqual([...init.body.entries()], [['data', extract.query]]);
      return new Response(xml, { headers: { 'Content-Encoding': 'gzip', 'Content-Length': '30' } });
    },
    clipExtract: async ({ sourcePath, destinationPath, bounds }) => {
      assert.deepEqual(bounds, extract.bounds);
      assert.equal(await fs.readFile(sourcePath, 'utf8'), xml);
      await fs.writeFile(destinationPath, Buffer.alloc(2048, downloads));
    }
  };
  const first = await downloadCompactRoads(extract, destination, options);
  assert.equal(first.cached, false);
  assert.equal((await downloadCompactRoads(extract, destination, options)).cached, true);
  assert.equal(downloads, 1);
  await fs.writeFile(destination, Buffer.alloc(2048, 9));
  const repaired = await downloadCompactRoads(extract, destination, options);
  assert.notEqual(first.sha256, repaired.sha256);
  assert.equal(downloads, 2);
  assert.equal((await fs.readdir(path.dirname(destination))).length, 2);
});

test('partial results, empty areas, HTTP errors and oversized responses cannot enter the map cache', async (t) => {
  const destination = await fixture(t);
  for (const [response, reason] of [
    [new Response('busy', { status: 429 }), /HTTP 429/],
    [new Response(xml, { headers: { 'Content-Length': '200000000' } }), /oversized/],
    [new Response(xml, { headers: { 'Content-Length': '300' } }), /Incomplete/],
    [new Response(xml.slice(0, -6)), /Incomplete/],
    [new Response('<osm></osm>'), /No mapped driving roads/],
    [new Response('<!DOCTYPE osm>' + xml), /incomplete map/],
    [new Response(new ReadableStream({ start(controller) {
      controller.enqueue(Buffer.from(xml.slice(0, -6) + '<rem'));
      controller.enqueue(Buffer.from('ark>server timed out</remark></osm>'));
      controller.close();
    } })), /incomplete map/]
  ]) {
    await assert.rejects(downloadCompactRoads(extract, destination, {
      fetchImpl: async () => response,
      clipExtract: () => assert.fail('Unexpected clip of a bad response')
    }), reason);
    assert.deepEqual(await fs.readdir(path.dirname(destination)), []);
  }
});

test('canceling an active download or conversion removes partial data', async (t) => {
  const destination = await fixture(t);
  for (const step of ['download', 'clip']) {
    const controller = new AbortController();
    await assert.rejects(downloadCompactRoads(extract, destination, {
      signal: controller.signal,
      fetchImpl: async () => new Response(xml),
      onProgress: ({ phase }) => { if (phase === step) controller.abort(); },
      clipExtract: async ({ destinationPath }) => {
        assert.equal(step, 'clip');
        await fs.writeFile(destinationPath, Buffer.alloc(1024));
      }
    }), { name: 'AbortError' });
    assert.deepEqual(await fs.readdir(path.dirname(destination)), []);
  }
});

test('nearby progress distinguishes estimated expanded XML from exact bytes and pauses before the next write', async (t) => {
  const destination = await fixture(t);
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const events = [];
  let paused = false;
  const options = {
    waitWhilePaused: () => {
      if (paused) {
        entered.resolve();
        return resume.promise;
      }
    },
    onProgress: (event) => {
      events.push(event);
      if (event.phase === 'download' && event.bytes === 25) paused = true;
    },
    fetchImpl: async () => new Response(new ReadableStream({ start(controller) {
      controller.enqueue(Buffer.from(xml.slice(0, 25)));
      controller.enqueue(Buffer.from(xml.slice(25)));
      controller.close();
    } }), { headers: { 'content-encoding': 'gzip', 'content-length': '30' } }),
    clipExtract: async ({ sourcePath, destinationPath }) => {
      assert.equal(await fs.readFile(sourcePath, 'utf8'), xml);
      await fs.writeFile(destinationPath, Buffer.alloc(1024));
    }
  };
  const download = downloadCompactRoads(extract, destination, options);
  await entered.promise;
  assert.equal(events[0].bytes, 0);
  assert.equal(events[0].totalBytes, null);
  assert.equal(events[0].estimatedTotalBytes, 10 * 1024 ** 2);
  assert.equal(events[0].resumable, false);
  assert.equal(events[0].canPause, false);
  assert.match(events[0].message, /Waiting/);
  assert.equal(events[1].canPause, true);
  assert.equal(events[1].decoded, true);
  const folder = path.dirname(destination);
  const [partial] = await fs.readdir(folder);
  assert.equal((await fs.stat(path.join(folder, partial))).size, 25);
  paused = false;
  resume.resolve();
  await download;
  const completed = events.find((event) => event.phase === 'downloaded');
  assert.equal(completed.bytes, xml.length);
  assert.equal(completed.totalBytes, xml.length);
  assert.equal(completed.canPause, false);
  assert.equal(completed.decoded, true);
  events.length = 0;
  assert.equal((await downloadCompactRoads(extract, destination, options)).cached, true);
  assert.deepEqual(events, []);
});

test('stopping a blocked compact stream cancels its pending read and discards incomplete XML', async (t) => {
  const destination = await fixture(t);
  const controller = new AbortController();
  let canceled = false;
  await assert.rejects(downloadCompactRoads(extract, destination, {
    signal: controller.signal,
    fetchImpl: async () => new Response(new ReadableStream({ cancel() { canceled = true; } }),
      { headers: { 'content-length': String(xml.length) } }),
    onProgress: (event) => {
      if (!event.canPause) return;
      assert.equal(event.totalBytes, xml.length);
      assert.equal(event.estimatedTotalBytes, undefined);
      setImmediate(() => controller.abort({ code: 'ROAD_STOPPED' }));
    }
  }), { name: 'AbortError' });
  assert.equal(canceled, true);
  assert.deepEqual(await fs.readdir(path.dirname(destination)), []);
});
