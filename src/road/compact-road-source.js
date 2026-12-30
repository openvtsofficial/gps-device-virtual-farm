'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { regionBounds, cachedDownload, hashFile, publishExtract, downloadControl } = require('./geofabrik-source');
const { abortError } = require('./provider-budget');

const MAX_COMPACT_RADIUS_KM = 10;
const MAX_XML_BYTES = 128 * 1024 * 1024;
const DEFAULT_ENDPOINT = 'https://overpass-api.de/api/interpreter';

function compactExtract(region, endpoint = process.env.GPS_FARM_OVERPASS_URL || DEFAULT_ENDPOINT) {
  if (region.radiusKm < 2 || region.radiusKm > MAX_COMPACT_RADIUS_KM) {
    throw new Error('Compact road downloads require a radius of 2–10 km');
  }
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('GPS_FARM_OVERPASS_URL must use HTTPS without credentials, query or fragment');
  }
  // Round outwards to share nearby searches. Send only a bounding box. The
  // buffer keeps connections just beyond the edge for local routing.
  const bounds = regionBounds(region, Math.max(0.5, region.radiusKm * 0.1))
    .map((value, index) => (index < 2 ? Math.floor(value * 1000) : Math.ceil(value * 1000)) / 1000);
  const [west, south, east, north] = bounds;
  const roads = '^(motorway|trunk|primary|secondary|tertiary)(_link)?$|^(residential|living_street|unclassified|service|road)$';
  // Fetch complete ways and their referenced nodes in ID order. Preserve
  // access, one-way, barrier and turn restrictions for Valhalla's auto costing.
  const query = '[out:xml][timeout:55][maxsize:201326592];' +
    `way["highway"~"${roads}"]["area"!="yes"](${south},${west},${north},${east})->.roads;` +
    '(.roads;rel(bw.roads)["type"="restriction"];);(._;>;);out body;';
  const id = 'nearby-' + createHash('sha256').update(query).digest('hex').slice(0, 24);
  // Approximate expanded XML only, rounded to whole MiB. A 5 km Delhi sample
  // was about 10 MiB. Local road density can change this substantially.
  const estimatedTotalBytes = Math.round(10 * (region.radiusKm / 5) ** 2) * 1024 ** 2;
  return { id, name: `nearby roads (${region.radiusKm} km)`, url: url.href, bounds, query,
    estimatedTotalBytes };
}

async function writeOsm(response, file, control, onProgress, estimatedTotalBytes) {
  const declared = Number(response.headers.get('content-length'));
  if (!response.ok || declared > MAX_XML_BYTES || !response.body?.getReader) {
    await response.body?.cancel().catch(() => {});
    if (!response.ok) throw new Error(`Overpass returned HTTP ${response.status}`);
    throw new Error('Missing or oversized road data. Try a smaller radius.');
  }
  // Fetch decompresses the stream, while Content-Length may describe gzip.
  const encoding = response.headers.get('content-encoding');
  const totalBytes = (!encoding || encoding === 'identity') &&
    Number.isSafeInteger(declared) && declared > 0 ? declared : null;
  const transfer = { phase: 'download', totalBytes, canPause: true, resumable: false, decoded: true,
    ...(!totalBytes && estimatedTotalBytes ? { estimatedTotalBytes } : {}) };
  let bytes = 0;
  let lastProgress = 0;
  let tail = '';
  let hasWay = false;
  let handle;
  try {
    handle = await fs.open(file, 'wx');
    onProgress?.({ ...transfer, bytes: 0 });
    for await (const value of control.chunks(response)) {
      bytes += value.byteLength;
      if (bytes > MAX_XML_BYTES) throw new Error('Road data exceeds 128 MiB. Try a smaller radius.');
      // Overpass can return HTTP 200 with partial data and an error remark.
      const text = tail + Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('latin1');
      if (/<(?:remark\b|!DOCTYPE|!ENTITY|html\b)/i.test(text)) {
        throw new Error('Overpass returned an error or incomplete map. Try a smaller radius.');
      }
      hasWay ||= /<way\s/.test(text);
      tail = text.slice(-128);
      await handle.writeFile(value);
      if (Date.now() - lastProgress >= 250) {
        await control.checkpoint();
        onProgress?.({ ...transfer, bytes });
        lastProgress = Date.now();
      }
    }
    if (!/<\/osm>\s*$/.test(tail) || (totalBytes && totalBytes !== bytes)) {
      throw new Error('Incomplete OpenStreetMap download');
    }
    if (!hasWay) throw new Error('No mapped driving roads found. Check the coordinates or widen the radius.');
    onProgress?.({ phase: 'downloaded', bytes, totalBytes: bytes, canPause: false, decoded: true });
  } finally {
    await response.body.cancel().catch(() => {});
    await handle?.close();
  }
}

async function downloadCompactRoads(extract, destination, { signal, onProgress, clipExtract,
  binaryPath, fetchImpl = globalThis.fetch, waitWhilePaused } = {}) {
  const cached = await cachedDownload(destination, extract.url, MAX_XML_BYTES, { signal, waitWhilePaused });
  if (signal?.aborted) throw abortError();
  if (cached?.extractId === extract.id) return cached;
  const temporary = `${destination}.${randomUUID()}`;
  const xml = `${temporary}.osm`;
  const pbf = `${temporary}.osm.pbf`;
  await fs.mkdir(path.dirname(destination), { recursive: true });
  try {
    const control = downloadControl(signal, waitWhilePaused, 90_000);
    try {
      await control.checkpoint();
      onProgress?.({ phase: 'download', bytes: 0, totalBytes: null,
        estimatedTotalBytes: extract.estimatedTotalBytes, canPause: false, resumable: false,
        decoded: true, message: 'Waiting for nearby OpenStreetMap roads…' });
      if (signal?.aborted) throw abortError();
      const response = await fetchImpl(extract.url, {
        method: 'POST', redirect: 'error', cache: 'no-store', signal: control.signal,
        headers: { Accept: 'application/osm3s+xml, application/xml, text/xml',
          'User-Agent': 'OpenVTS-GPS-Device-Farm (+https://github.com/openvtsofficial/gps-device-virtual-farm)' },
        body: new URLSearchParams({ data: extract.query })
      });
      await writeOsm(response, xml, control, onProgress, extract.estimatedTotalBytes);
    } catch (error) {
      if (signal?.aborted) throw abortError();
      const detail = control.timedOut() ? 'The map server timed out.' : error.message;
      throw new Error(`Nearby roads download failed. ${detail} Retry later or choose a full regional map in Settings.`,
        { cause: error });
    } finally { control.close(); }
    await waitWhilePaused?.();
    if (signal?.aborted) throw abortError();
    onProgress?.({ phase: 'clip', message: 'Converting nearby OpenStreetMap roads for local routing…' });
    await clipExtract({ binaryPath, sourcePath: xml, destinationPath: pbf,
      bounds: extract.bounds, signal, onProgress });
    const { size } = await fs.stat(pbf);
    if (size < 1024 || size > MAX_XML_BYTES) throw new Error('Invalid compact road extract size');
    const sha256 = await hashFile(pbf, { signal, waitWhilePaused });
    if (signal?.aborted) throw abortError();
    return await publishExtract(pbf, destination, { schemaVersion: 1, sourceUrl: extract.url,
      extractId: extract.id, bytes: size, sha256, downloadedAtUtc: new Date().toISOString() });
  } finally {
    await Promise.all([xml, pbf].map((file) => fs.rm(file, { force: true })));
  }
}

module.exports = { MAX_COMPACT_RADIUS_KM, compactExtract, downloadCompactRoads };
