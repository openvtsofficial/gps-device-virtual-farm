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
