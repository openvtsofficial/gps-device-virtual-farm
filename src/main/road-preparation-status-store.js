'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const SCHEMA_VERSION = 1;
const MAX_STATUS_BYTES = 16_384;
const MAX_TRANSFER_BYTES = 32 * 1024 ** 3;
const STATES = new Set(['running', 'paused', 'stopped', 'ready', 'usable', 'incomplete', 'blocked', 'canceled']);
const NUMBER_FIELDS = ['routeCount', 'savedRouteCount', 'targetRouteCount', 'minimumUsableRouteCount', 'attempts', 'accepted', 'rejected',
  'attemptBudget', 'candidateCount', 'remainingCandidates', 'planningRound',
  'planningRoundLimit', 'attemptsSinceAccepted', 'elapsedMs', 'estimatedRemainingMs', 'retryInMs',
  'retryAttempt', 'maxRetryAttempts'];
const STRING_FIELDS = ['status', 'stage', 'phase', 'reason', 'statusDetail'];

function preparationScope(config, targetRouteCount = 0) {
  const regions = config?.road?.regions;
  if (!Array.isArray(regions) || regions.length === 0 ||
      typeof config.scenarioSeed !== 'string' ||
      !Number.isInteger(targetRouteCount) || targetRouteCount < 0 || targetRouteCount > 2500) {
    throw new Error('Invalid road preparation status scope');
  }
  const identity = { roadsOnly: true, seed: config.scenarioSeed, targetRouteCount, devices: config.deviceCount,
    diversity: config.road.requireEnterpriseDiversityGate,
    regions: regions.map(({ id, centerLatitude, centerLongitude, radiusKm, fleetWeight }) =>
      [id, centerLatitude, centerLongitude, radiusKm, fleetWeight]) };
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

// Transfer rate and ETA only describe an active stream. Persist the counts and
// source label, never network headers, URLs, local filenames or timing samples.
function normalizeTransfer(transfer) {
  if (!transfer || typeof transfer !== 'object' || Array.isArray(transfer) ||
      !Number.isSafeInteger(transfer.bytes)) throw new Error('Invalid road transfer');
  const saved = {};
  for (const field of ['bytes', 'totalBytes', 'estimatedTotalBytes', 'resumedBytes']) {
    const value = transfer[field];
    if (value === undefined) continue;
    if (value === null && (field === 'totalBytes' || field === 'estimatedTotalBytes')) {
      saved[field] = null;
      continue;
    }
    if (!Number.isSafeInteger(value) || value < 0 || value > MAX_TRANSFER_BYTES) {
      throw new Error(`Invalid road transfer ${field}`);
    }
    saved[field] = value;
  }
  for (const field of ['sourceIndex', 'sourceCount']) {
    const value = transfer[field];
    if (value === undefined) continue;
    if (!Number.isInteger(value) || value < 1 || value > 8) throw new Error(`Invalid road transfer ${field}`);
    saved[field] = value;
  }
  for (const field of ['resumable', 'complete', 'decoded']) {
    if (transfer[field] === undefined) continue;
    if (typeof transfer[field] !== 'boolean') throw new Error(`Invalid road transfer ${field}`);
    saved[field] = transfer[field];
  }
  if (transfer.extractName !== undefined) {
    if (typeof transfer.extractName !== 'string' || transfer.extractName.length > 300) {
      throw new Error('Invalid road transfer label');
    }
    saved.extractName = transfer.extractName;
  }
  if (saved.resumedBytes > saved.bytes || saved.sourceIndex > saved.sourceCount ||
      (saved.totalBytes != null && (saved.bytes > saved.totalBytes ||
        (saved.complete && saved.bytes !== saved.totalBytes)))) {
    throw new Error('Inconsistent road transfer progress');
  }
  return saved;
}

function normalizeStatus(status) {
  if (!status || typeof status !== 'object' || !STATES.has(status.state)) {
    throw new Error('Invalid road preparation status');
  }
  const normalized = { state: status.state };
  if (status.sampleCursor !== undefined) {
    const { nextRegion, visits } = status.sampleCursor;
    if (!Array.isArray(visits) || visits.length < 1 || visits.length > 8 ||
        visits.some(v => !Number.isSafeInteger(v) || v < 0 || v >= 63) ||
        !Number.isInteger(nextRegion) || nextRegion < 0 || nextRegion >= visits.length) {
      throw new Error('Invalid road sampling cursor');
    }
    normalized.sampleCursor = { nextRegion, visits: [...visits] };
  }
  for (const field of NUMBER_FIELDS) {
    const value = status[field];
    if (value === undefined || value === null) continue;
    if (!Number.isFinite(value) || value < 0 || value > 30 * 24 * 60 * 60 * 1000) {
      throw new Error(`Invalid road preparation status ${field}`);
    }
    normalized[field] = Math.round(value);
  }
  for (const field of STRING_FIELDS) {
    const value = status[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' || value.length > 300) {
      throw new Error(`Invalid road preparation status ${field}`);
    }
    normalized[field] = value;
  }
  if (status.retryAt !== undefined && status.retryAt !== null) {
    if (!Number.isInteger(status.retryAt) || status.retryAt < 0 ||
        status.retryAt > 4_102_444_800_000) {
      throw new Error('Invalid road preparation retry time');
    }
    normalized.retryAt = status.retryAt;
  }
  for (const field of ['resumeAvailable', 'preferRegional', 'stopAtUsableRouteCount']) {
    if (status[field] === undefined) continue;
    if (typeof status[field] !== 'boolean') throw new Error(`Invalid road preparation status ${field}`);
    normalized[field] = status[field];
  }
  if (status.transfer != null) normalized.transfer = normalizeTransfer(status.transfer);
  if (status.composition !== undefined) {
    const composition = status.composition;
    if (!composition || typeof composition !== 'object' ||
        ['cityRoutes', 'regionalRoutes', 'intercityRoutes'].some((key) =>
          !Number.isInteger(composition[key]) || composition[key] < 0 || composition[key] > 2500)) {
      throw new Error('Invalid road preparation composition');
    }
    normalized.composition = { cityRoutes: composition.cityRoutes,
      regionalRoutes: composition.regionalRoutes,
      intercityRoutes: composition.intercityRoutes };
  }
  return normalized;
}

class RoadPreparationStatusStore {
  constructor(rootDir) {
    if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir)) {
      throw new Error('Road preparation status directory must be absolute');
    }
    this.filePath = path.join(rootDir, 'jobs', 'preparation-status.json');
  }

  async #readRecord() {
    let raw;
    try {
      const stat = await fs.lstat(this.filePath);
      if (!stat.isFile() || stat.size > MAX_STATUS_BYTES) return null;
      raw = await fs.readFile(this.filePath);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    if (raw.length > MAX_STATUS_BYTES) return null;
    try {
      const record = JSON.parse(raw.toString('utf8'));
      if (record.schemaVersion !== SCHEMA_VERSION || typeof record.scope !== 'string' ||
          !/^[a-f0-9]{64}$/.test(record.scope) ||
          !Number.isInteger(record.lastUpdatedAt) || record.lastUpdatedAt < 0) return null;
      return { schemaVersion: SCHEMA_VERSION, scope: record.scope,
        ...normalizeStatus(record), lastUpdatedAt: record.lastUpdatedAt };
    } catch { return null; }
  }

  async read(scope) {
    if (!/^[a-f0-9]{64}$/.test(scope || '')) return null;
    const record = await this.#readRecord().catch(() => null);
    if (!record || record.scope !== scope) return null;
    const { schemaVersion, scope: storedScope, ...status } = record;
    if (status.state === 'running' || status.state === 'paused') {
      return { ...status, state: 'interrupted', estimatedRemainingMs: null,
        retryInMs: null, retryAt: null };
    }
    return status;
  }

  // Called only while preparation is idle. Removing cached downloads must
  // not invalidate the saved catalog or make its last update look newer.
  async forgetTransfer() {
    // A map-only cleanup does not preflight the separate route storage tree.
    const jobs = path.dirname(this.filePath);
    for (const dir of [path.dirname(jobs), jobs]) {
      try {
        if (!(await fs.lstat(dir)).isDirectory()) return false;
      } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
      }
    }
    const record = await this.#readRecord();
    if (!record?.transfer) return false;
    delete record.transfer;
    await this.#persist(record);
    return true;
  }

  async write(scope, status) {
    if (typeof scope !== 'string' || !/^[a-f0-9]{64}$/.test(scope)) {
      throw new Error('Invalid road preparation status scope');
    }
    const record = { schemaVersion: SCHEMA_VERSION, scope,
      ...normalizeStatus(status), lastUpdatedAt: Date.now() };
    return this.#persist(record);
  }

  async #persist(record) {
    const payload = JSON.stringify(record);
    if (Buffer.byteLength(payload) > MAX_STATUS_BYTES) {
      throw new Error('Road preparation status exceeds size limit');
    }
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, payload, { flag: 'wx' });
      await fs.rename(temporary, this.filePath);
    } finally {
      await fs.rm(temporary, { force: true });
    }
    return record;
  }
}

module.exports = { RoadPreparationStatusStore, preparationScope };
