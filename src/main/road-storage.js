'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { MAX_MANIFEST_BYTES } = require('../road/route-pack-store');

// Only legacy cleanup needs to match v1 graph bindings to saved areas.
function regionKey({ id, centerLatitude, centerLongitude, radiusKm }) {
  return createHash('sha256').update(JSON.stringify([id, centerLatitude, centerLongitude, radiusKm])).digest('hex');
}

const ROOTS = ['road-engine', 'road-routes', 'road-vehicle-state'];
const MAX_AREAS = 12;
const MAX_MANIFESTS = 128;
const MAX_METADATA_BYTES = 24 * 1024 * 1024;
const EMPTY = () => ({ bytes: 0, files: 0 });

// The renderer can choose a scope, never a path. Only the main process
// supplies the trusted Electron userData directory.
async function profileDirectory(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) ||
      path.resolve(directory) === path.parse(directory).root) {
    throw new Error('Expected an absolute application profile directory');
  }
  try {
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('The application profile must be a directory, not a link');
    }
    return await fs.realpath(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function volumeInfo(directory) {
  // A first run may not have created the profile yet.
  for (let current = directory; ; current = path.dirname(current)) {
    try {
      const { bsize, blocks, bavail } = await fs.statfs(current);
      return { freeBytes: bavail * bsize, volumeBytes: blocks * bsize };
    } catch (error) {
      if (error.code !== 'ENOENT' || current === path.dirname(current)) {
        return { freeBytes: null, volumeBytes: null };
      }
    }
  }
}

async function checkDirectory(directory, stat) {
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      path.relative(directory, await fs.realpath(directory)) !== '') {
    throw new Error('Cannot access a linked or invalid road storage directory');
  }
}

// Use lstat throughout. A junction or symlink anywhere in a deletion scope
// fails preflight. During inventory it and its target are left out of totals.
async function walk(roots, onFile) {
  let skipped = 0;
  const pending = [...roots];
  const top = new Set(roots);
  while (pending.length) {
    const batch = pending.splice(-16);
    await Promise.all(batch.map(async (entry) => {
      try {
        const stat = await fs.lstat(entry);
        if (stat.isDirectory() || top.has(entry)) {
          await checkDirectory(entry, stat);
          for (const name of await fs.readdir(entry)) pending.push(path.join(entry, name));
        } else if (stat.isFile()) {
          onFile?.(entry, stat);
        } else {
          throw new Error('Cannot clear linked or special files in road storage');
        }
      } catch (error) {
        if (error.code === 'ENOENT') return;
        if (!onFile) throw error;
        skipped += 1;
      }
    }));
  }
  return skipped;
}

function metadataType(relative) {
  if (/^road-routes\/regions\/[a-z0-9][a-z0-9_-]{0,63}\/[a-f0-9]{64}\/manifest\.json$/.test(relative)) return 'route';
  if (/^road-engine\/graphs\/[a-f0-9]{24}\/manifest\.json$/.test(relative)) return 'graph';
  if (/^road-engine\/regions\/[a-z0-9][a-z0-9_-]{0,63}\.json$/.test(relative)) return 'binding';
  return null;
}

function validBounds(bounds) {
  return Array.isArray(bounds) && bounds.length === 4 && bounds.every(Number.isFinite) &&
    bounds[0] >= -180 && bounds[2] <= 180 && bounds[1] >= -90 && bounds[3] <= 90 &&
    bounds[0] < bounds[2] && bounds[1] < bounds[3];
}

// Metadata only. A graph manifest identifies a cached map, while full graph
// and route validation remains the responsibility of preparation and start.
async function describeAreas(inventory, metadata) {
  const areas = new Map();
  const bindings = new Map();
  const graphs = new Map();
  let budget = MAX_METADATA_BYTES;
  for (const { file, size, type } of metadata.sort((a, b) => b.time - a.time)) {
    if (size > budget || size > (type === 'route' ? MAX_MANIFEST_BYTES : 16_384)) {
      inventory.areasTruncated = true;
      continue;
    }
    budget -= size;
    let data;
    try {
      const raw = await fs.readFile(file, 'utf8');
      data = JSON.parse(raw);
    } catch {
      // Broken or partially written manifests still count as occupied storage.
      continue;
    }
    const parent = path.basename(path.dirname(file));
    if (type === 'route') {
      const region = data?.region;
      if (data?.schemaVersion !== 2 || data.routePackDigest !== parent ||
          region?.id !== path.basename(path.dirname(path.dirname(file))) ||
          !Array.isArray(data.routes) || !data.routes.length || data.routes.length > 2500 ||
          !Number.isFinite(region.centerLatitude) || Math.abs(region.centerLatitude) > 90 ||
          !Number.isFinite(region.centerLongitude) || Math.abs(region.centerLongitude) > 180 ||
          !Number.isFinite(region.radiusKm) || region.radiusKm < 2 || region.radiusKm > 500) continue;
      const key = regionKey(region);
      const { id, centerLatitude, centerLongitude, radiusKm } = region;
      const routeCount = Math.max(areas.get(key)?.routeCount || 0, data.routes.length);
      areas.set(key, { id, centerLatitude, centerLongitude, radiusKm, routeCount, graphReady: false });
    } else if (type === 'binding' && data?.schemaVersion === 1 &&
        /^[a-f0-9]{64}$/.test(data.regionKey) && /^[a-f0-9]{24}$/.test(data.graphKey)) {
      bindings.set(data.regionKey, { id: path.basename(file, '.json'), key: data.graphKey });
    } else if (type === 'graph' && data?.schemaVersion === 1 && data.key === parent &&
        validBounds(data.clipBounds)) {
      graphs.set(parent, data.clipBounds);
    }
  }
  const bound = new Set();
  for (const [key, { id, key: graph }] of bindings) {
    const bounds = graphs.get(graph);
    if (!bounds) continue;
    bound.add(graph);
    const area = areas.get(key);
    if (area) area.graphReady = true;
    else areas.set(key, graphArea(id, bounds));
  }
  for (const [key, bounds] of graphs) {
    if (!bound.has(key)) areas.set(key, graphArea('Map', bounds));
  }
  inventory.areaCount = areas.size;
  inventory.areas = [...areas.values()].slice(0, MAX_AREAS);
  inventory.areasTruncated ||= areas.size > MAX_AREAS;
}

function graphArea(id, [west, south, east, north]) {
  // Graph clips include a routing margin. The original requested radius is
  // unknown when only the graph remains, so never display it as exact.
  return { id, centerLatitude: (south + north) / 2, centerLongitude: (west + east) / 2,
    radiusKm: null, routeCount: 0, graphReady: true };
}

/**
 * Logical file sizes, including partial downloads and every history generation.
 * The four buckets are disjoint. Maps excludes downloads. Skipped counts links
 * and unreadable entries. Areas are a bounded preview, newest route packs first.
 * Route count is the largest sampled generation per area, not a sum of copies.
 */
async function inspectRoadStorage(userDataDirectory) {
  const root = await profileDirectory(userDataDirectory);
  const inventory = { bytes: 0, files: 0, skipped: 0, downloads: EMPTY(), maps: EMPTY(),
    routes: EMPTY(), checkpoints: EMPTY(), areas: [], areaCount: 0, areasTruncated: false,
    ...await volumeInfo(root || userDataDirectory) };
  if (!root) return inventory;
  const metadata = [];
  const roots = ROOTS.map((name) => path.join(root, name));
  inventory.skipped = await walk(roots, (file, stat) => {
    const relative = path.relative(root, file).split(path.sep).join('/');
    const bucket = relative.startsWith('road-engine/extracts/') ? inventory.downloads
      : relative.startsWith('road-engine/') ? inventory.maps
        : relative.startsWith('road-routes/') ? inventory.routes : inventory.checkpoints;
    bucket.files += 1;
    bucket.bytes += stat.size;
    inventory.files += 1;
    inventory.bytes += stat.size;
    const type = metadataType(relative);
    if (!type) return;
    metadata.push({ file, type, size: stat.size, time: stat.mtimeMs });
    if (metadata.length > MAX_MANIFESTS) {
      metadata.sort((a, b) => b.time - a.time).pop();
      inventory.areasTruncated = true;
    }
  });
  await describeAreas(inventory, metadata);
  return inventory;
}

async function clearRoadStorage(userDataDirectory, scope) {
  if (!['downloads', 'maps', 'all'].includes(scope)) throw new Error('Invalid road storage cleanup scope');
  const root = await profileDirectory(userDataDirectory);
  if (!root) return inspectRoadStorage(userDataDirectory);
  const engine = path.join(root, 'road-engine');
  let targets = [engine];
  if (scope === 'downloads') {
    // lstat(extracts) alone would follow an intermediate road-engine junction.
    try { await checkDirectory(engine, await fs.lstat(engine)); }
    catch (error) {
      if (error.code === 'ENOENT') return inspectRoadStorage(root);
      throw error;
    }
    targets = [path.join(engine, 'extracts')];
  } else if (scope === 'all') {
    targets = ROOTS.map((name) => path.join(root, name));
  }
  await walk(targets);
  for (const target of targets) {
    await fs.rm(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
  return inspectRoadStorage(root);
}

module.exports = { inspectRoadStorage, clearRoadStorage, regionKey };
