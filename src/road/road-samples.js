'use strict';

const { validateRegions, createRegionZones } = require('./region-planner');
const { abortError } = require('./provider-budget');

const MAX_SAMPLE_ROUNDS = 3;
const MAX_SAMPLE_BYTES = 32 * 1024 ** 2;
const DEFAULT_ENDPOINT = 'https://overpass-api.de/api/interpreter';
const HIGHWAYS = '^(motorway|trunk|primary|secondary|tertiary)(_link)?$|^(residential|living_street|unclassified|service)$';

// Interleave inner and outer rows/columns of the 21-zone planner. Even the
// first five samples reach 74% of the radius in both directions, and later
// rounds still cover different sides of the base instead of one quadrant.
const REGIONAL_ORDER = [
  [0, 0], [1, 0], [0, -2], [-1, 0], [0, 2],
  [1, -1], [-2, 0], [1, 1], [0, -1], [2, 0], [-1, 1],
  [-2, -1], [1, 2], [-1, -1], [2, -1], [-1, 2], [0, 1], [1, -2],
  [-2, 1], [2, 1], [-1, -2]
];

// The search radius determines the spread of the samples, never the size of
// a regional download. Visit new zone cores first and expand only on demand.
function planRoadSamples(region, { round = 0, wantedRoutes = 4, offset = 0 } = {}) {
  const [area] = validateRegions([{ ...region, fleetWeight: 1 }]);
  if (!Number.isInteger(round) || round < 0 || round >= MAX_SAMPLE_ROUNDS ||
      !Number.isSafeInteger(offset) || offset < 0 || !Number.isFinite(wantedRoutes) || wantedRoutes < 0) {
    throw new Error('Invalid road sampling request');
  }
  const zones = createRegionZones(area);
  if (area.radiusKm > 5) {
    const rank = (zone) => REGIONAL_ORDER.findIndex(([r, c]) => r === zone.row && c === zone.column);
    zones.sort((a, b) => rank(a) - rank(b));
  } else {
    zones.sort((a, b) => Math.hypot(a.row, a.column) - Math.hypot(b.row, b.column));
  }
  const scale = wantedRoutes > 40 ? 2 : wantedRoutes > 10 ? 1 : 0;
  const compact = area.radiusKm <= 3;
  const count = compact && !round ? 1 : Math.min(7, 5 + round + scale);
  // A fixed seven-zone stride avoids querying the same pocket a second time
  // when the outstanding fleet demand shrinks from one round to the next.
  const start = (offset % zones.length) * 5 + round * 7;
  const pockets = [];
  for (let i = 0; i < count; i++) {
    const zone = zones[(start + i) % zones.length];
    // For many routes, give the first sample room for longer connected trips.
    const radiusMeters = count === 1 ? 1200 : Math.min(
      area.radiusKm <= 5 ? 1200 : 3200,
      (compact ? 700 : 900) + 200 * (round + scale) + (i === 0 ? scale * 800 : 0));
    const distance = 0.37 * Math.hypot(zone.row, zone.column) * area.radiusKm * 1000;
    const factor = distance ? Math.min(1, (area.radiusKm * 1000 - radiusMeters) / distance) : 1;
    const latitude = area.centerLatitude + (zone.point.latitude - area.centerLatitude) * factor;
    const longitude = area.centerLongitude + (zone.point.longitude - area.centerLongitude) * factor;
    pockets.push({ zoneId: zone.id, latitude, longitude, radiusMeters });
  }
  // Sub-metre precision is unnecessary for a street search. Local checks
  // still use the exact configured area and original road geometry.
  const selectors = pockets.map(({ radiusMeters, latitude, longitude }) =>
    `way["highway"~"${HIGHWAYS}"]["area"!="yes"]["motorcar"!~"^(no|private)$"]` +
    '["service"!~"^(parking_aisle|driveway|drive-through|emergency_access)$"]' +
    `(around:${radiusMeters},${latitude.toFixed(3)},${longitude.toFixed(3)});`).join('');
  // Resolve every node of each selected way, including those outside the
  // circles. Read restriction members without recursively fetching extra ways.
  const query = `[out:json][timeout:45][maxsize:134217728];(${selectors})->.roads;` +
    '(.roads;node(w.roads);rel(bw.roads)["type"~"^restriction(:(motorcar|motor_vehicle|vehicle))?$"];);out body qt;';
  const km2 = pockets.reduce((sum, p) => sum + Math.PI * (p.radiusMeters / 1000) ** 2, 0);
  const estimatedTotalBytes = Math.min(MAX_SAMPLE_BYTES, Math.ceil(km2 * 120 * 1024));
  return { pockets, query, estimatedTotalBytes, extractName: `Road samples · ${area.id} · ${round + 1}` };
}

function endpointUrl(endpoint) {
  let url;
  try { url = new URL(endpoint); } catch { /* Report one actionable error below. */ }
  if (url?.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('GPS_FARM_OVERPASS_URL must use HTTPS without credentials, query or fragment');
  }
  return url.href;
}

// Gate both sides of a stream read. A pause while a read is pending must not
// advance the byte count. Cancellation also interrupts a pending pause gate.
function downloadControl(parent, waitWhilePaused) {
  const timeout = new AbortController();
  const signal = parent ? AbortSignal.any([parent, timeout.signal]) : timeout.signal;
  let deadline = performance.now() + 75_000;
  let timer;
  let paused = false;
  function schedule() {
    timer = null;
    if (paused) return;
    const remaining = deadline - performance.now();
    if (remaining <= 0) timeout.abort();
    else timer = setTimeout(schedule, Math.ceil(remaining));
  }
  schedule();
  async function interruptible(promise) {
    let cancel;
    const interrupted = new Promise((_, reject) => {
      cancel = () => reject(abortError());
      if (signal.aborted) cancel();
      else signal.addEventListener('abort', cancel, { once: true });
    });
    try { return await Promise.race([promise, interrupted]); }
    finally { signal.removeEventListener('abort', cancel); }
  }
  async function checkpoint() {
    if (signal.aborted) throw abortError();
    const gate = waitWhilePaused?.();
    if (gate?.then) {
      const start = performance.now();
      paused = true;
      try { await interruptible(gate); }
      finally {
        deadline += performance.now() - start;
        paused = false;
        if (!timer) schedule();
      }
    }
    if (signal.aborted) throw abortError();
  }
  return { signal, checkpoint, interruptible, timedOut: () => timeout.signal.aborted,
    close: () => clearTimeout(timer) };
}

function httpError(response) {
  const error = new Error(`Overpass returned HTTP ${response.status}. Try again later.`);
  error.status = response.status;
  const retry = response.headers.get('retry-after');
  if (retry) {
    const ms = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
    if (Number.isSafeInteger(ms) && ms > 0) error.retryAfterMs = ms;
  }
  return error;
}

function parseSamples(text) {
  let result;
  try { result = JSON.parse(text); }
  catch { throw new Error('Invalid or incomplete road sample JSON'); }
  if (result?.remark || !Array.isArray(result?.elements)) {
    throw new Error('Overpass returned incomplete road samples. Try again later.');
  }
  return result.elements;
}

// One request per round. The caller controls persistent request spacing,
// public server cooldowns and whether coverage requires any further rounds.
async function fetchRoadSamples(region, { signal, waitWhilePaused, onProgress, fetchImpl = globalThis.fetch,
  endpoint = process.env.GPS_FARM_OVERPASS_URL || DEFAULT_ENDPOINT, ...options } = {}) {
  if (signal?.aborted) throw abortError();
  const url = endpointUrl(endpoint);
  const { query, estimatedTotalBytes, extractName } = planRoadSamples(region, options);
  const control = downloadControl(signal, waitWhilePaused);
  const progress = { phase: 'download', bytes: 0, totalBytes: null, estimatedTotalBytes, extractName,
    canPause: false, resumable: false, decoded: true, message: 'Waiting for OpenStreetMap roads…' };
  let response;
  let reader;
  try {
    await control.checkpoint();
    onProgress?.({ ...progress });
    if (control.signal.aborted) throw abortError();
    response = await control.interruptible(fetchImpl(url, {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: control.signal,
      headers: { Accept: 'application/json',
        'User-Agent': 'OpenVTS-GPS-Device-Farm (+https://github.com/openvtsofficial/gps-device-virtual-farm)' },
      body: new URLSearchParams({ data: query })
    }));
    if (response.status !== 200) throw httpError(response);
    if (!response.body?.getReader) throw new Error('Road sample response has no body');
    const declared = Number(response.headers.get('content-length'));
    if (declared > MAX_SAMPLE_BYTES) throw new Error('Road samples exceed 32 MiB');
    const encoding = response.headers.get('content-encoding');
    if ((!encoding || encoding === 'identity') && Number.isSafeInteger(declared) && declared > 0) {
      progress.totalBytes = declared;
      delete progress.estimatedTotalBytes;
    }
    progress.canPause = true;
    progress.message = 'Receiving driving roads and turn restrictions…';
    onProgress?.({ ...progress });
    reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '';
    let lastProgress = -Infinity;
    while (true) {
      await control.checkpoint();
      const { value, done } = await control.interruptible(reader.read());
      await control.checkpoint();
      if (done) break;
      progress.bytes += value.byteLength;
      if (progress.bytes > MAX_SAMPLE_BYTES) throw new Error('Road samples exceed 32 MiB');
      text += decoder.decode(value, { stream: true });
      if (performance.now() - lastProgress >= 250) {
        onProgress?.({ ...progress });
        lastProgress = performance.now();
      }
    }
    if (progress.totalBytes && progress.bytes !== progress.totalBytes) {
      throw new Error('Incomplete road sample download');
    }
    const elements = parseSamples(text + decoder.decode());
    onProgress?.({ phase: 'downloaded', bytes: progress.bytes, totalBytes: progress.bytes,
      extractName, canPause: false, resumable: false, decoded: true, message: 'Road samples received.' });
    if (control.signal.aborted) throw abortError();
    return elements;
  } catch (error) {
    if (signal?.aborted) throw abortError();
    if (control.timedOut()) throw new Error('The road sample server timed out. Try again later.');
    throw error;
  } finally {
    control.close();
    (reader || response?.body)?.cancel().catch(() => {});
    reader?.releaseLock();
  }
}

module.exports = { fetchRoadSamples, planRoadSamples, MAX_SAMPLE_BYTES, MAX_SAMPLE_ROUNDS };
