'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { fetchRoadSamples, planRoadSamples, MAX_SAMPLE_BYTES, MAX_SAMPLE_ROUNDS } = require('../src/road/road-samples');
const { createRegionZones, pointInRegion } = require('../src/road/region-planner');

const region = { id: 'zone1', centerLatitude: 28.6139, centerLongitude: 77.209, radiusKm: 50 };
const endpoint = 'https://roads.example.org/api/interpreter';
const elements = [
  { type: 'node', id: 1, lat: 28.614, lon: 77.209 },
  { type: 'node', id: 2, lat: 28.615, lon: 77.21, tags: { barrier: 'gate', access: 'private' } },
  { type: 'way', id: 100, nodes: [1, 2], tags: { highway: 'primary', oneway: 'yes', name: 'सड़क' } },
  { type: 'relation', id: 30, members: [
    { type: 'way', ref: 100, role: 'from' }, { type: 'node', ref: 2, role: 'via' },
    { type: 'way', ref: 101, role: 'to' }
  ], tags: { type: 'restriction', restriction: 'no_left_turn' } }
];
const bytes = Buffer.from(JSON.stringify({ elements }));

test('regional sampling starts near the base and visits fresh zone cores without scaling downloads to the whole radius', () => {
  for (const radiusKm of [5, 50, 350]) {
    const area = { ...region, radiusKm };
    const zones = createRegionZones(area);
    const initial = planRoadSamples(area);
    assert.equal(initial.pockets.length, 5);
    assert.match(initial.query, /\(around:900,28\.614,77\.209\)/);
    assert.doesNotMatch(initial.query, /\d+\.\d{4}/);
    assert.equal(initial.pockets[0].latitude, area.centerLatitude);
    assert.equal(initial.pockets[0].longitude, area.centerLongitude);
    for (const p of initial.pockets) {
      assert.ok(p.radiusMeters >= 800 && p.radiusMeters <= 1000);
      const zone = zones.find((item) => item.id === p.zoneId);
      assert.equal(p.latitude, zone.point.latitude);
      assert.equal(p.longitude, zone.point.longitude);
    }
    const used = new Set();
    for (let round = 0; round < MAX_SAMPLE_ROUNDS; round++) {
      const { pockets } = planRoadSamples(area, { round });
      assert.ok(pockets.length >= 5 && pockets.length <= 7);
      if (radiusKm > 5) {
        const covered = zones.filter((zone) => pockets.some((p) => p.zoneId === zone.id));
        assert.ok(covered.filter((z) => Math.hypot(z.row, z.column) >= 2).length >= 2);
        assert.ok(covered.some((z) => Math.hypot(z.row, z.column) === 1));
        for (const axis of ['row', 'column']) {
          assert.ok(covered.some((z) => z[axis] > 0));
          assert.ok(covered.some((z) => z[axis] < 0));
        }
      }
      for (const p of pockets) {
        assert.ok(pointInRegion(p, area));
        assert.equal(used.has(p.zoneId), false);
        used.add(p.zoneId);
      }
    }
    assert.notEqual(planRoadSamples(area, { offset: 1 }).query, initial.query);
  }
  assert.deepEqual(planRoadSamples(region, { offset: 3 }), planRoadSamples(region, { offset: 3 }));
  const large = planRoadSamples(region, { wantedRoutes: 1000 });
  assert.equal(large.pockets.length, 7);
  assert.ok(large.pockets[0].radiusMeters > 2000);
  assert.ok(large.pockets.every((p) => p.radiusMeters <= 3200));
  const changingDemand = [1000, 10, 2].flatMap((wantedRoutes, round) =>
    planRoadSamples(region, { round, wantedRoutes, offset: 3 }).pockets);
  assert.equal(new Set(changingDemand.map((p) => p.zoneId)).size, changingDemand.length);
});

test('very small regions use a single bounded initial area and keep subsequent searches local', () => {
  for (const radiusKm of [2, 3]) {
    const area = { ...region, radiusKm };
    assert.equal(planRoadSamples(area).pockets.length, 1);
    for (let round = 0; round < MAX_SAMPLE_ROUNDS; round++) {
      for (const p of planRoadSamples(area, { round, wantedRoutes: 200 }).pockets) {
        assert.ok(pointInRegion(p, area));
        assert.ok(p.radiusMeters >= 700 && p.radiusMeters <= 1200);
      }
    }
  }
});

test('one HTTPS POST requests complete road ways, referenced nodes with tags, and turn restrictions', async () => {
  let calls = 0;
  const events = [];
  const result = await fetchRoadSamples(region, { endpoint, onProgress: (p) => events.push(p),
    fetchImpl: async (url, init) => {
      calls++;
      assert.equal(url, endpoint);
      assert.equal(init.method, 'POST');
      assert.equal(init.redirect, 'error');
      assert.equal(init.cache, 'no-store');
      assert.equal(init.headers.Accept, 'application/json');
      assert.deepEqual([...init.body.keys()], ['data']);
      const query = init.body.get('data');
      assert.match(query, /^\[out:json\]\[timeout:\d+\]\[maxsize:\d+\]/);
      assert.equal(query.match(/\(around:/g).length, 5);
      assert.match(query, /way\["highway"~".*residential/);
      assert.match(query, /node\(w\.roads\);rel\(bw\.roads\).*restriction.*out body/);
      assert.doesNotMatch(query, /footway|cycleway|building|out geom|zone1/);
      return new Response(bytes, { headers: { 'content-length': String(bytes.length) } });
    }
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, elements);
  assert.equal(events[0].canPause, false);
  assert.ok(events[0].estimatedTotalBytes > 0);
  assert.equal(events[1].canPause, true);
  assert.equal(events[1].totalBytes, bytes.length);
  assert.equal(events[1].estimatedTotalBytes, undefined);
  assert.equal(events.at(-1).phase, 'downloaded');
  assert.equal(events.at(-1).canPause, false);
  assert.equal(events.at(-1).totalBytes, bytes.length);
  assert.equal(events.at(-1).bytes, bytes.length);
  assert.ok(events.every((p) => p.decoded && p.extractName && p.message && !p.resumable));
});

test('malformed regions, invalid rounds and unsafe endpoints fail before a request', async () => {
  const fetchImpl = async () => assert.fail('unexpected network request');
  for (const bad of ['http://example.org/', 'https://a:b@example.org/', 'https://example.org/?key=x',
    'https://example.org/#here', 'bad']) {
    await assert.rejects(fetchRoadSamples(region, { endpoint: bad, fetchImpl }), /HTTPS/);
  }
  await assert.rejects(fetchRoadSamples({ ...region, centerLatitude: NaN }, { endpoint, fetchImpl }), /coordinates/);
  await assert.rejects(fetchRoadSamples({ ...region, centerLongitude: 180 }, { endpoint, fetchImpl }), /dateline/);
  for (const round of [-1, 0.5, MAX_SAMPLE_ROUNDS]) {
    await assert.rejects(fetchRoadSamples(region, { endpoint, round, fetchImpl }), /sampling/);
  }
});

test('a configured private Overpass HTTPS endpoint is used without an automatic fallback', async (t) => {
  const original = process.env.GPS_FARM_OVERPASS_URL;
  t.after(() => {
    if (original === undefined) delete process.env.GPS_FARM_OVERPASS_URL;
    else process.env.GPS_FARM_OVERPASS_URL = original;
  });
  process.env.GPS_FARM_OVERPASS_URL = endpoint;
  const urls = [];
  await assert.rejects(fetchRoadSamples(region, { fetchImpl: async (url) => {
    urls.push(url);
    return new Response('Overloaded', { status: 503 });
  } }), /HTTP 503/);
  assert.deepEqual(urls, [endpoint]);
});

test('empty samples can be retried separately, while server errors, partial JSON and oversized bodies fail closed', async () => {
  const fetchResponse = (response) => fetchRoadSamples(region, { endpoint, fetchImpl: async () => response });
  assert.deepEqual(await fetchResponse(Response.json({ elements: [] })), []);
  await assert.rejects(fetchResponse(new Response('busy', { status: 429, headers: { 'retry-after': '90' } })),
    { status: 429, retryAfterMs: 90_000 });
  for (const [response, reason] of [
    [new Response('busy', { status: 503 }), /HTTP 503/],
    [new Response(bytes, { status: 206 }), /HTTP 206/],
    [new Response('<html>sorry</html>'), /JSON/],
    [new Response(bytes.subarray(0, -1)), /JSON/],
    [Response.json({ elements, remark: 'runtime error: Query timed out' }), /incomplete/],
    [Response.json({ elements: {} }), /incomplete/],
    [new Response(bytes, { headers: { 'content-length': String(bytes.length + 1) } }), /Incomplete/],
    [new Response(bytes, { headers: { 'content-length': String(MAX_SAMPLE_BYTES + 1) } }), /32 MiB/],
    [new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array(MAX_SAMPLE_BYTES + 1));
      controller.close();
    } }), { headers: { 'content-encoding': 'gzip', 'content-length': '1' } }), /32 MiB/]
  ]) await assert.rejects(fetchResponse(response), reason);
});

test('a compressed response reports decoded UTF-8 bytes, excludes paused time and resumes without another request', async (t) => {
  let now = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => now);
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const events = [];
  const split = bytes.indexOf('स') + 1;
  let pause = false;
  let calls = 0;
  const download = fetchRoadSamples(region, { endpoint,
    fetchImpl: async () => {
      calls++;
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(bytes.subarray(0, split));
        controller.enqueue(bytes.subarray(split));
        controller.close();
      } }), { headers: { 'content-length': '40', 'content-encoding': 'gzip' } });
    },
    waitWhilePaused() {
      if (pause) { paused.resolve(); return resume.promise; }
    },
    onProgress(event) {
      events.push(event);
      if (event.bytes === split) pause = true;
    }
  });
  await paused.promise;
  now += 120_000;
  t.mock.timers.tick(120_000);
  assert.equal(events.at(-1).bytes, split);
  assert.equal(events.at(-1).totalBytes, null);
  assert.ok(events.at(-1).estimatedTotalBytes > 0);
  pause = false;
  resume.resolve();
  assert.deepEqual(await download, elements);
  assert.equal(calls, 1);
  assert.equal(events.at(-1).totalBytes, bytes.length);
});

test('the active download deadline aborts a stalled server without retrying', async (t) => {
  let now = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => now);
  const started = Promise.withResolvers();
  const download = fetchRoadSamples(region, { endpoint, fetchImpl: async (_, init) => {
    started.resolve(init.signal);
    return new Promise(() => {});
  } });
  const signal = await started.promise;
  now += 90_000;
  t.mock.timers.tick(90_000);
  await assert.rejects(download, /timed out/);
  assert.equal(signal.aborted, true);
});

test('cancel interrupts a blocked pause, pending HTTP request and stalled stream and releases the reader', async () => {
  for (const phase of ['before', 'request', 'stream', 'paused']) {
    const controller = new AbortController();
    const entered = Promise.withResolvers();
    let canceled = false;
    let paused = false;
    let calls = 0;
    if (phase === 'before') controller.abort();
    const download = fetchRoadSamples(region, { endpoint, signal: controller.signal,
      waitWhilePaused() {
        if (paused) { entered.resolve(); return new Promise(() => {}); }
      },
      onProgress(event) {
        if (event.canPause && phase === 'paused') paused = true;
      },
      fetchImpl: async () => {
        calls++;
        if (phase === 'request') { entered.resolve(); return new Promise(() => {}); }
        return new Response(new ReadableStream({
          pull() { if (phase === 'stream') entered.resolve(); },
          cancel() { canceled = true; }
        }, { highWaterMark: 0 }));
      }
    });
    if (phase !== 'before') await entered.promise;
    controller.abort();
    await assert.rejects(download, { name: 'AbortError' });
    assert.equal(calls, phase === 'before' ? 0 : 1);
    if (phase === 'stream' || phase === 'paused') assert.equal(canceled, true);
  }
});
