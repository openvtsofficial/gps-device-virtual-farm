'use strict';

const { randomUUID } = require('node:crypto');
const { setImmediate: yieldToControls } = require('node:timers/promises');
const { sameRegion, validateRegions, pointInRegion } = require('./region-planner');
const { fetchRoadSamples, MAX_SAMPLE_ROUNDS } = require('./road-samples');
const { generateDrivingLoops } = require('./driving-loops');
const { coordinatesDigest } = require('./route-validator');
const { createNoveltyIndex } = require('./diversity-evaluator');
const { evaluateCoverage } = require('./route-capacity');
const { MAX_ACTIVE_ROUTE_POINTS, MAX_ROUTES_PER_PACK } = require('./route-pack-store');

const SOURCE = 'osm-driving-loops';
const MAX_REQUESTS = 12;

// This is the first coverage check, not a fixed library quota. A short road,
// shared corridors or a shortage of parking positions can require more loops.
function firstCheck(regions, moving) {
  const minimum = Math.max(3, Math.ceil(moving / 25));
  return regions.reduce((sum, r) => sum + Math.ceil(minimum * r.fleetWeight), 0);
}

function supports(region, continuous) {
  return region.routeCount > 0 && region.capacity >= region.requestedMoving &&
    region.parkedPositionCapacity >= region.requestedParked && (!continuous || !region.deficits.length);
}

function enough(coverage, continuous) {
  return coverage.regions.every(r => supports(r, continuous)) &&
    coverage.parkedPositionCapacity >= coverage.requestedParked && (!continuous || coverage.ready);
}

function asRoute(loop, region) {
  if (!loop.closedLoop || !loop.points?.length ||
      loop.points.some(point => !pointInRegion(point, region))) return null;
  const digest = coordinatesDigest(loop.points);
  return { ...loop, digest, id: 'loop-' + digest.slice(0, 32), regionId: region.id,
    family: loop.roadClassSummary?.localShare < 0.2 ? 'suburban' : 'urban', provider: SOURCE, profile: 'car' };
}

// Rotate among locations before choosing more loops on the same streets.
function* spread(loops, region) {
  const groups = new Map();
  for (const loop of loops) {
    const start = loop.points?.[0];
    if (!start) continue;
    const size = Math.min(2, region.radiusKm / 4);
    const x = Math.round((start.longitude - region.centerLongitude) * 111.32 *
      Math.cos(region.centerLatitude * Math.PI / 180) / size);
    const y = Math.round((start.latitude - region.centerLatitude) * 111.32 / size);
    const cell = x + '/' + y;
    if (!groups.has(cell)) groups.set(cell, []);
    groups.get(cell).push(loop);
  }
  for (let i = 0; groups.size; i++) {
    for (const [key, group] of groups) {
      yield group[i];
      if (i + 1 === group.length) groups.delete(key);
    }
  }
}

class RoutePreparationCoordinator {
  constructor({ store, budget, fetchSamples = fetchRoadSamples, generateLoops = generateDrivingLoops }) {
    this.store = store;
    this.budget = budget;
    this.fetchSamples = fetchSamples;
    this.generateLoops = generateLoops;
  }

  async #existing(regions, preferred, signal) {
    const summaries = await this.store.listPackSummaries();
    const packs = new Map();
    let pointBudget = MAX_ACTIVE_ROUTE_POINTS;
    for (const region of regions) {
      // A stopped job can have a larger checkpoint than the active selection.
      const candidates = summaries.filter(s => s.integrity !== 'corrupt' &&
        sameRegion({ ...s.region, fleetWeight: region.fleetWeight }, region))
        .sort((a, b) => Number(sameRegion(b.region, region)) - Number(sameRegion(a.region, region)) ||
          b.routeCount - a.routeCount ||
          Number(preferred.includes(b.digest)) - Number(preferred.includes(a.digest)));
      for (const entry of candidates) {
        signal?.throwIfAborted();
        try {
          let pack = await this.store.loadPack(entry.digest, region.id, { pointBudget });
          if (!sameRegion(pack.region, region)) {
            // Weight changes affect allocation, never the streets or direction of travel.
            const digest = await this.store.writePack({ region, routes: pack.routes,
              provider: pack.manifest.provider, sourceRequests: pack.manifest.sourceRequests });
            pack = await this.store.loadPack(digest, region.id, { pointBudget });
          }
          packs.set(region.id, pack);
          pointBudget -= pack.pointCount;
          break;
        } catch (error) {
          if (error.code && error.code !== 'ENOENT') throw error;
          // Never overwrite a damaged pack. Try the previous immutable version.
        }
      }
    }
    return packs;
  }

  async prepare({ regions, seed = 'default', requestedMoving, requestedParked,
    requireContinuousMotion = true, selectedDigests = [], signal, waitWhilePaused,
    onProgress, sampleCursor = {} }) {
    regions = validateRegions(regions);
    if (![requestedMoving, requestedParked].every(n => Number.isInteger(n) && n >= 0) ||
        requestedMoving + requestedParked > 50_000 || requestedMoving + requestedParked === 0) {
      throw new Error('Invalid fleet size');
    }
    const action = randomUUID();
    const goal = firstCheck(regions, requestedMoving);
    const attemptBudget = Math.min(MAX_REQUESTS, regions.length * MAX_SAMPLE_ROUNDS);
    const options = { regions, movingDevices: requestedMoving, parkedDevices: requestedParked,
      requireContinuousMotion, scenarioSeed: seed };
    const checkpoint = async () => {
      await waitWhilePaused?.();
      signal?.throwIfAborted();
    };
    await checkpoint();
    const packs = await this.#existing(regions, selectedDigests, signal);
    const saved = () => [...packs.values()];
    const assess = () => evaluateCoverage(saved(), options);
    const count = () => saved().reduce((sum, pack) => sum + pack.routes.length, 0);
    const startCount = count();
    const visits = regions.map((_, i) => sampleCursor.visits?.[i] || 0);
    let nextRegion = (sampleCursor.nextRegion || 0) % regions.length;
    let coverage = assess();
    let attempts = 0;
    let rejected = 0;
    let limit = false;
    const counters = () => ({ routeCount: count(), savedRouteCount: count(),
      minimumUsableRouteCount: goal, targetRouteCount: goal, accepted: count() - startCount,
      rejected, attempts, attemptBudget, sampleCursor: { visits: [...visits], nextRegion } });
    const notify = event => onProgress?.({ ...counters(), ...event });
    const result = (status, statusDetail) => ({ status, statusDetail, ...counters(), coverage,
      packDigests: regions.map(r => packs.get(r.id)?.digest).filter(Boolean),
      resumeAvailable: status === 'stopped' || status === 'incomplete' });
    notify({ phase: 'cache', message: 'Checking verified routes for this fleet.' });
    if (enough(coverage, requireContinuousMotion)) return result('usable');

    // One small request per deficient region before any region gets a second.
    // Raw roads live only for this pass. The only persistent payload is a
    // verified route pack, including the stationary anchors used at playback.
    const order = regions.slice(nextRegion).concat(regions.slice(0, nextRegion));
    try {
      for (let round = 0; round < MAX_SAMPLE_ROUNDS && attempts < attemptBudget; round++) {
        for (const region of order) {
          await checkpoint();
          const current = coverage.regions.find(r => r.id === region.id);
          const sharedParkingGap = coverage.regions.every(r => supports(r, requireContinuousMotion)) &&
            coverage.parkedPositionCapacity < requestedParked;
          if (!sharedParkingGap && supports(current, requireContinuousMotion)) continue;
          if (attempts >= attemptBudget) break;
          const prior = packs.get(region.id);
          const routes = [...(prior?.routes || [])];
          let free = MAX_ACTIVE_ROUTE_POINTS - saved().reduce((sum, pack) => sum + pack.pointCount, 0);
          if (free < 4 || routes.length >= MAX_ROUTES_PER_PACK) { limit = true; continue; }
          const wantedRoutes = Math.max(3, Math.ceil((current.requestedMoving - current.capacity) / 8),
            Math.ceil((current.requestedParked - current.parkedPositionCapacity) / 10));
          const index = regions.indexOf(region);
          const sampleRound = visits[index] % MAX_SAMPLE_ROUNDS;
          const offset = Math.floor(visits[index] / MAX_SAMPLE_ROUNDS);
          const request = async () => {
            await checkpoint();
            attempts++;
            return this.fetchSamples(region, { signal, waitWhilePaused, round: sampleRound, wantedRoutes,
              offset, onProgress: notify });
          };
          notify({ phase: 'request', canPause: true, message: 'Requesting driving roads for ' + region.id + '…' });
          const elements = this.budget ? await this.budget.run(action, request, { signal }) : await request();
          await checkpoint();
          notify({ phase: 'routing', canPause: true, planningRound: round + 1, planningRoundLimit: MAX_SAMPLE_ROUNDS,
            message: 'Checking connected streets, driving directions and turns.' });
          const loops = await this.generateLoops(elements, region, {
            seed: [seed, region.id, sampleRound, offset].join('-'), signal,
            limit: Math.min(2400, Math.max(100, wantedRoutes * 5)) });
          await yieldToControls();
          await checkpoint();
          visits[index] = (visits[index] + 1) % (21 * MAX_SAMPLE_ROUNDS);
          nextRegion = (index + 1) % regions.length;
          if (!loops.length) continue;
          const novelty = createNoveltyIndex(routes);
          const initial = routes.length;
          // Diversify small fleets from the roads already in memory. This
          // preference never triggers an additional network request.
          const desired = Math.min(25, current.requestedMoving);
          // Evaluate a growing pack in memory. Stop when parking and moving
          // coverage are both sufficient. Save just one generation per batch.
          let nextCheck = Math.max(1, Math.ceil(Math.max(3, requestedMoving / 25) * region.fleetWeight) - initial);
          let candidate = 0;
          for (const loop of spread(loops, region)) {
            if (++candidate % 32 === 0) {
              await yieldToControls();
              if (signal?.aborted) break;
              try { await checkpoint(); }
              catch (error) {
                if (signal?.reason?.code === 'ROAD_STOPPED') break;
                throw error;
              }
            }
            const route = asRoute(loop, region);
            if (!route || !novelty.check(route).accepted) { rejected++; continue; }
            if (route.points.length > free || routes.length >= MAX_ROUTES_PER_PACK) {
              limit = true;
              continue;
            }
            routes.push(route);
            free -= route.points.length;
            novelty.add(route);
            const added = routes.length - initial;
            if (added < nextCheck || routes.length < desired) continue;
            const trial = { region, routes, digest: 'validation-' + region.id };
            const candidates = [...saved().filter(p => p.region.id !== region.id), trial];
            notify({ phase: 'routing', canPause: true, routeCount: count() + added, candidateCount: loops.length,
              message: 'Checking route diversity and parked vehicle spacing.' });
            // Avoid repeatedly allocating thousands of parked devices until the
            // routes can already accommodate moving vehicles.
            const moving = evaluateCoverage(candidates, { ...options, parkedDevices: 0 });
            if (supports(moving.regions[index], requireContinuousMotion)) {
              const test = evaluateCoverage(candidates, options);
              if (supports(test.regions[index], requireContinuousMotion) &&
                  (!sharedParkingGap || enough(test, requireContinuousMotion))) break;
            }
            nextCheck = added + Math.max(1, Math.floor(added / 4));
          }
          if (routes.length === initial) continue;
          await yieldToControls();
          if (signal?.aborted && signal.reason?.code !== 'ROAD_STOPPED') signal.throwIfAborted();
          const digest = await this.store.writePack({ region, routes,
            provider: { id: SOURCE, costing: 'auto' }, sourceRequests: attempts });
          packs.set(region.id, await this.store.loadPack(digest, region.id));
          coverage = assess();
          notify({ phase: 'saved', message: 'Verified routes saved on this computer.' });
          await checkpoint();
          if (enough(coverage, requireContinuousMotion)) return result('usable');
        }
      }
    } catch (error) {
      if (signal?.aborted) return result(signal.reason?.code === 'ROAD_STOPPED' ? 'stopped' : 'canceled');
      throw error;
    }
    return result('incomplete', limit
      ? 'Route storage limit reached. Reduce the fleet or choose a different area.'
      : 'Not enough connected roads or separated parking positions. Try additional streets, adjust the area or reduce the fleet.');
  }
}

module.exports = { RoutePreparationCoordinator, firstCheck, enough };
