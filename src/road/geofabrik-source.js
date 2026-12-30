'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { abortError } = require('./provider-budget');

const INDEX_URL = 'https://download.geofabrik.de/index-v1.json';
const MAX_INDEX_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_EXTRACT_BYTES = 8 * 1024 ** 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function allowedGeofabrikUrl(value, kind = 'pbf') {
  let url;
  // URL normalisation can erase encoded `..` components before pathname checks.
  if (typeof value !== 'string' || value.includes('%')) {
    throw new Error('Geofabrik downloads must use an official HTTPS PBF URL');
  }
  try { url = new URL(value); } catch { throw new Error('Invalid Geofabrik download URL'); }
  const suffix = kind === 'index' ? '/index-v1.json' : kind === 'md5' ? '.osm.pbf.md5' : '.osm.pbf';
  if (url.protocol !== 'https:' || url.hostname !== 'download.geofabrik.de' ||
      (url.port && url.port !== '443') || url.username || url.password ||
      url.search || url.hash || !url.pathname.endsWith(suffix) ||
      !(kind === 'index' ? url.pathname === '/index-v1.json' :
        /^\/[a-z0-9/_-]+(?:\.osm\.pbf(?:\.md5)?)$/i.test(url.pathname)) ||
      url.pathname.split('/').slice(1).some((part) => !part || part === '.' || part === '..')) {
    throw new Error('Geofabrik downloads must use an official HTTPS PBF URL');
  }
  return url.href;
}

async function fetchGeofabrik(url, { fetchImpl = globalThis.fetch, signal, kind = 'pbf', resume } = {}) {
  let current = allowedGeofabrikUrl(url, kind);
  const headers = kind === 'pbf'
    ? { Accept: 'application/octet-stream', 'Accept-Encoding': 'identity' }
    : { Accept: 'text/plain' };
  if (resume) {
    headers.Range = `bytes=${resume.bytes}-`;
    if (resume.etag) headers['If-Range'] = resume.etag;
  }
  for (let redirects = 0; redirects <= 4; redirects += 1) {
    if (signal?.aborted) throw abortError();
    const response = await fetchImpl(current, { redirect: 'manual', cache: 'no-store', signal, headers });
    if (!REDIRECT_STATUSES.has(response.status)) {
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        const error = new Error(`Geofabrik returned HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      return { response, resolvedUrl: current };
    }
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => {});
    if (!location) throw new Error('Geofabrik redirect has no target');
    current = allowedGeofabrikUrl(new URL(location, current).href, kind);
  }
  throw new Error('Too many Geofabrik redirects');
}

// Suspend the application deadline while the caller is paused. Keep at most
// one read in flight and gate its result as well as the next read. A pause
// arriving while read() was pending must not advance the saved byte offset.
function downloadControl(signal, waitWhilePaused, timeoutMs) {
  const timeout = new AbortController();
  const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  let timer;
  let paused = false;
  let deadline = performance.now() + timeoutMs;
  const schedule = () => {
    timer = null;
    if (paused) return;
    const remaining = deadline - performance.now();
    if (remaining <= 0) timeout.abort();
    else {
      timer = setTimeout(schedule, Math.ceil(remaining));
      timer.unref?.();
    }
  };
  schedule();
  const checkpoint = async () => {
    if (combined.aborted) throw abortError();
    const gate = waitWhilePaused?.();
    if (gate?.then) {
      const start = performance.now();
      paused = true;
      try { await gate; }
      finally {
        deadline += performance.now() - start;
        paused = false;
        if (!timer) schedule();
      }
    }
    if (combined.aborted) throw abortError();
  };
  async function* chunks(response) {
    const reader = response.body.getReader();
    const cancel = () => reader.cancel().catch(() => {});
    combined.addEventListener('abort', cancel, { once: true });
    try {
      while (true) {
        await checkpoint();
        const { done, value } = await reader.read();
        await checkpoint();
        if (done) return;
        yield value;
      }
    } finally {
      combined.removeEventListener('abort', cancel);
      await cancel();
      reader.releaseLock();
    }
  }
  return { signal: combined, checkpoint, chunks, timedOut: () => timeout.signal.aborted,
    close: () => clearTimeout(timer) };
}

async function readBounded(response, limitBytes) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limitBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Geofabrik response exceeds size limit');
  }
  if (!response.body?.getReader) throw new Error('Geofabrik response is not streamable');
  const reader = response.body.getReader();
  let bytes = 0;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limitBytes) throw new Error('Geofabrik response exceeds size limit');
      chunks.push(value);
    }
    return Buffer.concat(chunks, bytes);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function loadGeofabrikIndex({ fetchImpl = globalThis.fetch, signal } = {}) {
  const { response } = await fetchGeofabrik(INDEX_URL, { fetchImpl, signal, kind: 'index' });
  let index;
  try { index = JSON.parse((await readBounded(response, MAX_INDEX_BYTES)).toString('utf8')); }
  catch (error) { throw new Error(`Invalid Geofabrik region index: ${error.message}`); }
  if (index?.type !== 'FeatureCollection' || !Array.isArray(index.features) ||
      index.features.length > 10_000) throw new Error('Invalid Geofabrik region index');
  return index;
}

function regionBounds(region, marginKm) {
  const lat = region?.centerLatitude;
  const lon = region?.centerLongitude;
  const radius = region?.radiusKm;
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(radius) ||
      !Number.isFinite(marginKm) || radius < 0 || radius > 500 || marginKm < 0 || marginKm > 100 ||
      Math.abs(lat) > 85 || Math.abs(lon) > 180) {
    throw new Error('Invalid road region for Geofabrik selection');
  }
  const halfLat = (radius + marginKm) / 111.32;
  const polewardLat = Math.abs(lat) + halfLat;
  const halfLon = (radius + marginKm) / (111.32 * Math.cos(polewardLat * Math.PI / 180));
  if (polewardLat >= 89 || Math.abs(lon) + halfLon >= 180) {
    throw new Error('Road region crosses an unsupported pole or dateline boundary');
  }
  return [lon - halfLon, lat - halfLat, lon + halfLon, lat + halfLat];
}

function pointOnSegment(point, a, b) {
  const cross = (point[0] - a[0]) * (b[1] - a[1]) - (point[1] - a[1]) * (b[0] - a[0]);
  if (Math.abs(cross) > 1e-10) return false;
  return point[0] >= Math.min(a[0], b[0]) - 1e-10 && point[0] <= Math.max(a[0], b[0]) + 1e-10 &&
    point[1] >= Math.min(a[1], b[1]) - 1e-10 && point[1] <= Math.max(a[1], b[1]) + 1e-10;
}

function pointInRing(point, ring) {
  let inside = false;
  for (let previous = ring.length - 1, current = 0; current < ring.length; previous = current++) {
    const a = ring[previous];
    const b = ring[current];
    if (!Array.isArray(a) || !Array.isArray(b) || !Number.isFinite(a[0]) || !Number.isFinite(a[1]) ||
        !Number.isFinite(b[0]) || !Number.isFinite(b[1])) return false;
    if (pointOnSegment(point, a, b)) return true;
    if ((a[1] > point[1]) !== (b[1] > point[1]) &&
        point[0] < (b[0] - a[0]) * (point[1] - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
}

function orientation(a, b, c) {
  const value = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  return Math.abs(value) < 1e-10 ? 0 : Math.sign(value);
}

function segmentsIntersect(a, b, c, d) {
  const one = orientation(a, b, c);
  const two = orientation(a, b, d);
  const three = orientation(c, d, a);
  const four = orientation(c, d, b);
  return (one !== two && three !== four) || (one === 0 && pointOnSegment(c, a, b)) ||
    (two === 0 && pointOnSegment(d, a, b)) || (three === 0 && pointOnSegment(a, c, d)) ||
    (four === 0 && pointOnSegment(b, c, d));
}

function ringIntersectsBounds(ring, bounds) {
  const [west, south, east, north] = bounds;
  const corners = [[west, south], [east, south], [east, north], [west, north]];
  for (let previous = ring.length - 1, current = 0; current < ring.length; previous = current++) {
    const a = ring[previous];
    const b = ring[current];
    if (!Array.isArray(a) || !Array.isArray(b)) return true;
    if (Math.max(a[0], b[0]) < west || Math.min(a[0], b[0]) > east ||
        Math.max(a[1], b[1]) < south || Math.min(a[1], b[1]) > north) continue;
    for (let edge = 0; edge < 4; edge += 1) {
      if (segmentsIntersect(a, b, corners[edge], corners[(edge + 1) % 4])) return true;
    }
  }
  return false;
}

function polygonContainsBounds(polygon, bounds) {
  if (!Array.isArray(polygon) || !Array.isArray(polygon[0]) || polygon[0].length < 4) return false;
  const [west, south, east, north] = bounds;
  const corners = [[west, south], [east, south], [east, north], [west, north]];
  if (!corners.every((point) => pointInRing(point, polygon[0])) ||
      ringIntersectsBounds(polygon[0], bounds)) return false;
  for (const hole of polygon.slice(1)) {
    if (!Array.isArray(hole) || !hole.length ||
        corners.some((point) => pointInRing(point, hole)) || ringIntersectsBounds(hole, bounds) ||
        hole.some((point) => point[0] > west && point[0] < east && point[1] > south && point[1] < north)) {
      return false;
    }
  }
  return true;
}

function geometryContainsBounds(geometry, bounds) {
  if (geometry?.type === 'Polygon') return polygonContainsBounds(geometry.coordinates, bounds);
  if (geometry?.type === 'MultiPolygon' && Array.isArray(geometry.coordinates)) {
    return geometry.coordinates.some((polygon) => polygonContainsBounds(polygon, bounds));
  }
  return false;
}

function ringArea(ring) {
  let doubleArea = 0;
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    doubleArea += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(doubleArea) / 2;
}

function geometryArea(geometry) {
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  return polygons.reduce((sum, polygon) => {
    if (!Array.isArray(polygon) || !Array.isArray(polygon[0])) return sum;
    return sum + ringArea(polygon[0]) - polygon.slice(1).reduce((holes, ring) => holes + ringArea(ring), 0);
  }, 0);
}

function selectGeofabrikExtract(index, regions, { marginKm = 10 } = {}) {
  if (index?.type !== 'FeatureCollection' || !Array.isArray(index.features) ||
      !Array.isArray(regions) || !regions.length || regions.length > 8) {
    throw new Error('Invalid Geofabrik selection request');
  }
  const bounds = regions.map((region) => regionBounds(region, marginKm));
  const candidates = [];
  for (const feature of index.features) {
    const id = feature?.properties?.id;
    const pbf = feature?.properties?.urls?.pbf;
    if (typeof id !== 'string' || !/^[a-z0-9/_-]{1,100}$/i.test(id) ||
        typeof pbf !== 'string' || !feature.geometry) continue;
    let url;
    try { url = allowedGeofabrikUrl(pbf); } catch { continue; }
    let area;
    try {
      if (!bounds.every((box) => geometryContainsBounds(feature.geometry, box))) continue;
      area = geometryArea(feature.geometry);
    } catch { continue; }
    if (!Number.isFinite(area) || area <= 0) continue;
    candidates.push({ id, name: String(feature.properties.name || id).slice(0, 120),
      url, parent: feature.properties.parent || null, area });
  }
  candidates.sort((a, b) => a.area - b.area || a.id.localeCompare(b.id));
  if (!candidates.length) {
    const error = new Error('No Geofabrik extract fully covers the configured road region and routing margin');
    error.code = 'ROAD_EXTRACT_UNAVAILABLE';
    throw error;
  }
  const { area, ...selected } = candidates[0];
  return selected;
}

async function hashFile(file, { signal, waitWhilePaused, sha256 = createHash('sha256'), md5 } = {}) {
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    while (true) {
      await waitWhilePaused?.();
      if (signal?.aborted) throw abortError();
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      sha256.update(buffer.subarray(0, bytesRead));
      md5?.update(buffer.subarray(0, bytesRead));
    }
  } finally { await handle.close(); }
  return sha256.copy().digest('hex');
}

async function cachedDownload(destination, url, maxBytes, options) {
  try {
    const metadata = JSON.parse(await fs.readFile(`${destination}.json`, 'utf8'));
    const stat = await fs.stat(destination);
    if (metadata.schemaVersion === 1 && metadata.sourceUrl === url &&
        Number.isInteger(metadata.bytes) && metadata.bytes > 0 && metadata.bytes <= maxBytes &&
        stat.isFile() && stat.size === metadata.bytes && /^[a-f0-9]{64}$/.test(metadata.sha256) &&
        metadata.sha256 === await hashFile(destination, options)) return { ...metadata, path: destination, cached: true };
  } catch (error) {
    if (!['ENOENT', 'SyntaxError'].includes(error.code) && !(error instanceof SyntaxError)) throw error;
  }
  return null;
}

async function publishExtract(temporary, destination, metadata) {
  await fs.rename(temporary, destination);
  const metadataTemporary = `${destination}.json.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(metadataTemporary, JSON.stringify(metadata), { flag: 'wx' });
    await fs.rename(metadataTemporary, `${destination}.json`);
  } finally { await fs.rm(metadataTemporary, { force: true }); }
  return { ...metadata, path: destination, cached: false };
}

function extractTooLargeError(sourceUrl, resolvedUrl, maxBytes, advertisedBytes, observedBytes) {
  const size = observedBytes ?? advertisedBytes;
  const verb = observedBytes === null ? 'advertises' : 'has delivered';
  const error = new Error(`Road extract ${sourceUrl} ${verb} ${size.toLocaleString('en-US')} bytes, ` +
    `exceeding the download byte limit of ${maxBytes.toLocaleString('en-US')} bytes`);
  error.code = 'ROAD_EXTRACT_TOO_LARGE';
  error.extractUrl = sourceUrl;
  error.resolvedUrl = resolvedUrl;
  error.advertisedBytes = advertisedBytes;
  error.observedBytes = observedBytes;
  error.maxBytes = maxBytes;
  return error;
}

function strongTag(value) {
  return typeof value === 'string' && /^"[\x21\x23-\x7e]{1,256}"$/.test(value) ? value : null;
}

function pinnedSource(sourceUrl, resolvedUrl, etag) {
  if (typeof resolvedUrl !== 'string') return false;
  // A dated Geofabrik object stays pinned across a rollover of the latest alias.
  if (/-\d{6,8}\.osm\.pbf$/i.test(resolvedUrl)) {
    return sourceUrl === resolvedUrl ||
      sourceUrl === resolvedUrl.replace(/-\d{6,8}\.osm\.pbf$/i, '-latest.osm.pbf');
  }
  return sourceUrl === resolvedUrl && Boolean(strongTag(etag));
}

async function readStoppedDownload(file, sourceUrl, maxBytes) {
  try {
    const info = await fs.lstat(`${file}.json`);
    if (!info.isFile() || info.size > 4096) return null;
    const metadata = JSON.parse(await fs.readFile(`${file}.json`, 'utf8'));
    const stat = await fs.lstat(file);
    if (metadata?.sourceUrl === sourceUrl && stat.isFile() && stat.size === metadata.bytes &&
        metadata.bytes > 0 && metadata.bytes <= metadata.totalBytes &&
        Number.isSafeInteger(metadata.totalBytes) && metadata.totalBytes <= maxBytes &&
        /^[a-f0-9]{64}$/.test(metadata.prefixSha256) &&
        (metadata.etag === null || strongTag(metadata.etag)) &&
        pinnedSource(sourceUrl, metadata.resolvedUrl, metadata.etag)) return metadata;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return null;
}

async function openExtract(sourceUrl, resume, options) {
  if (resume) {
    // Reuse a complete prefix stopped just before the final checksum request.
    if (resume.bytes === resume.totalBytes) {
      return { resolvedUrl: resume.resolvedUrl, resumed: true, response: null };
    }
    let result;
    try { result = await fetchGeofabrik(resume.resolvedUrl, { ...options, resume }); }
    catch (error) {
      // Expired snapshot or unsupported range. Fall back to one full request.
      if (![404, 410, 412, 416].includes(error.status)) throw error;
    }
    if (result) {
      const { response, resolvedUrl } = result;
      const headers = response.headers;
      // HTTP 200 in response to Range is an entire new object, never a suffix.
      if (response.status === 200 && !headers.has('content-range')) return result;
      if (response.status === 206 && resolvedUrl === resume.resolvedUrl &&
          (!resume.etag || headers.get('etag') === resume.etag) &&
          (!headers.has('content-encoding') || headers.get('content-encoding') === 'identity') &&
          headers.get('content-range') === `bytes ${resume.bytes}-${resume.totalBytes - 1}/${resume.totalBytes}` &&
          (!headers.has('content-length') ||
            Number(headers.get('content-length')) === resume.totalBytes - resume.bytes)) {
        return { ...result, resumed: true };
      }
      await response.body?.cancel().catch(() => {});
    }
  }
  const result = await fetchGeofabrik(sourceUrl, options);
  if (result.response.status !== 200 || result.response.headers.has('content-range')) {
    await result.response.body?.cancel().catch(() => {});
    throw new Error('Unexpected partial Geofabrik response');
  }
  return result;
}

async function downloadGeofabrikExtract(url, destination, { fetchImpl = globalThis.fetch, signal,
  waitWhilePaused, onProgress, maxBytes = DEFAULT_MAX_EXTRACT_BYTES } = {}) {
  const sourceUrl = allowedGeofabrikUrl(url);
  if (typeof destination !== 'string' || !path.isAbsolute(destination) ||
      !destination.toLowerCase().endsWith('.osm.pbf') ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 32 * 1024 ** 3 ||
      (onProgress !== undefined && typeof onProgress !== 'function')) {
    throw new Error('Invalid Geofabrik download destination or byte limit');
  }
  if (signal?.aborted) throw abortError();
  const cached = await cachedDownload(destination, sourceUrl, maxBytes, { signal, waitWhilePaused });
  if (cached) return cached;
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.part`;
  const checkpointFile = `${temporary}.json`;
  let saved = await readStoppedDownload(temporary, sourceUrl, maxBytes);
  const control = downloadControl(signal, waitWhilePaused, 2 * 60 * 60 * 1000);
  let keep = false;
  let bytes = 0;
  let sha256 = createHash('sha256');
  let md5 = createHash('md5');
  let pin;
  let response;
  let totalBytes = null;
  try {
    if (saved && saved.prefixSha256 !== await hashFile(temporary, { sha256, md5,
      signal: control.signal, waitWhilePaused: control.checkpoint })) saved = null;
    await control.checkpoint();
    const opened = await openExtract(sourceUrl, saved, { fetchImpl, signal: control.signal });
    response = opened.response;
    const { resolvedUrl, resumed } = opened;
    const declared = Number(response?.headers.get('content-length'));
    if (declared > maxBytes) throw extractTooLargeError(sourceUrl, resolvedUrl, maxBytes, declared, null);
    const encoding = response?.headers.get('content-encoding');
    totalBytes = resumed ? saved.totalBytes :
      (!encoding || encoding === 'identity') && Number.isSafeInteger(declared) && declared > 0 ? declared : null;
    const etag = resumed ? saved.etag : strongTag(response.headers.get('etag'));
    if (!resumed) {
      saved = null;
      await fs.rm(temporary, { force: true });
      await fs.rm(checkpointFile, { force: true });
      sha256 = createHash('sha256');
      md5 = createHash('md5');
    } else bytes = saved.bytes;
    if (totalBytes && pinnedSource(sourceUrl, resolvedUrl, etag) &&
        response?.headers.get('accept-ranges') !== 'none') {
      pin = { sourceUrl, resolvedUrl, totalBytes, etag };
    }
    if (response) {
      if (!response.body?.getReader) throw new Error('Road extract response is not streamable');
      const transfer = { phase: 'download', totalBytes, canPause: true, resumable: Boolean(pin),
        ...(resumed ? { resumedBytes: bytes } : {}) };
      onProgress?.({ ...transfer, bytes });
      let lastProgress = 0;
      const handle = await fs.open(temporary, resumed ? 'a' : 'wx');
      try {
        for await (const chunk of control.chunks(response)) {
          if (bytes + chunk.byteLength > maxBytes) {
            throw extractTooLargeError(sourceUrl, resolvedUrl, maxBytes, totalBytes, bytes + chunk.byteLength);
          }
          if (totalBytes && bytes + chunk.byteLength > totalBytes) throw new Error('Unexpected road extract size');
          await handle.writeFile(chunk);
          bytes += chunk.byteLength;
          sha256.update(chunk);
          md5.update(chunk);
          if (onProgress && Date.now() - lastProgress >= 250) {
            await control.checkpoint();
            onProgress({ ...transfer, bytes });
            lastProgress = Date.now();
          }
        }
        await handle.sync();
      } finally { await handle.close(); }
    }
    if (bytes < 1024 || (totalBytes !== null && bytes !== totalBytes)) {
      throw new Error('Road extract download is incomplete');
    }
    // Resolve the dated URL before checking the adjacent checksum. The `-latest`
    // alias can advance during a long download; the dated object remains pinned.
    const checksumUrl = allowedGeofabrikUrl(`${resolvedUrl}.md5`, 'md5');
    await control.checkpoint();
    const { response: checksumResponse } = await fetchGeofabrik(checksumUrl,
      { fetchImpl, signal: control.signal, kind: 'md5' });
    const checksumText = (await readBounded(checksumResponse, 1024)).toString('utf8').trim();
    await control.checkpoint();
    const match = /^([a-f0-9]{32})(?:\s+\S+)?$/i.exec(checksumText);
    if (!match || match[1].toLowerCase() !== md5.digest('hex')) {
      throw new Error('Road extract checksum does not match Geofabrik');
    }
    const metadata = { schemaVersion: 1, sourceUrl, resolvedUrl,
      sha256: sha256.copy().digest('hex'), md5: match[1].toLowerCase(), bytes,
      downloadedAtUtc: new Date().toISOString() };
    const published = await publishExtract(temporary, destination, metadata);
    onProgress?.({ phase: 'downloaded', bytes, totalBytes: bytes, canPause: false,
      ...(resumed ? { resumedBytes: saved.bytes } : {}) });
    return published;
  } catch (error) {
    if (signal?.reason?.code === 'ROAD_STOPPED') {
      try {
        if (pin && bytes) {
          await fs.rm(checkpointFile, { force: true });
          await fs.writeFile(checkpointFile, JSON.stringify({ ...pin, bytes,
            prefixSha256: sha256.digest('hex') }), { flag: 'wx', flush: true });
          keep = true;
        } else if (saved) keep = true;
      } finally {
        onProgress?.({ phase: 'download', bytes: bytes || saved?.bytes || 0,
          totalBytes: totalBytes || saved?.totalBytes || null, resumable: keep, canPause: false });
      }
    }
    if (signal?.aborted) throw abortError();
    if (control.timedOut()) throw new Error('Regional map download timed out');
    throw error;
  } finally {
    control.close();
    await response?.body?.cancel().catch(() => {});
    if (!keep) await Promise.all([temporary, checkpointFile].map((file) => fs.rm(file, { force: true })));
  }
}

module.exports = { INDEX_URL, MAX_INDEX_BYTES, DEFAULT_MAX_EXTRACT_BYTES,
  allowedGeofabrikUrl, regionBounds, geometryContainsBounds, selectGeofabrikExtract,
  loadGeofabrikIndex, downloadGeofabrikExtract, cachedDownload, publishExtract, hashFile, downloadControl };
