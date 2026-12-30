'use strict';

const { fnv1a, haversineKm } = require('../simulator/geo');

const HIGHWAYS = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary',
  'residential', 'unclassified', 'living_street', 'service']);
const LOCAL_CLASSES = new Set(['residential', 'unclassified', 'service_other']);
const ACCESS_KEYS = ['motorcar', 'motor_vehicle', 'vehicle', 'access'];
const PUBLIC_ACCESS = new Set(['yes', 'permissive', 'designated', 'official']);
const MAX_ELEMENTS = 150_000;
const MAX_REFERENCES = 300_000;
const MAX_LOOP_EDGES = 1_000;
const MAX_RETURN_SEARCH = 4_096;
const meters = (a, b) => haversineKm(a, b) * 1000;

function accessible(tags, direction) {
  for (const key of ACCESS_KEYS) {
    // There is no local calendar or vehicle permit context for exceptions.
    if (tags[`${key}:conditional`] || (direction && tags[`${key}:${direction}:conditional`])) return false;
    const value = (direction && tags[`${key}:${direction}`]) || tags[key];
    if (value !== undefined) return PUBLIC_ACCESS.has(value);
  }
  return true;
}

function drivingClass(tags) {
  if (typeof tags.highway !== 'string' || tags.area === 'yes' || tags.construction ||
      tags.proposed || tags.impassable === 'yes' || tags.ford === 'yes') return null;
  const type = tags.highway.replace(/_link$/, '');
  if (!HIGHWAYS.has(type)) return null;
  if (type === 'service') {
    if (['parking_aisle', 'driveway', 'drive-through', 'emergency_access'].includes(tags.service)) return null;
    return 'service_other';
  }
  return type === 'living_street' ? 'residential' : type;
}

function directionOf(tags) {
  for (const name of ['oneway:motorcar', 'oneway:motor_vehicle', 'oneway:vehicle', 'oneway']) {
    if (tags[`${name}:conditional`]) return null;
    if (tags[name] === undefined) continue;
    if (['yes', 'true', '1'].includes(tags[name])) return 1;
    if (['no', 'false', '0'].includes(tags[name])) return 0;
    if (['-1', 'reverse'].includes(tags[name])) return -1;
    return null; // e.g. reversible or alternating traffic
  }
  return ['roundabout', 'circular'].includes(tags.junction) ||
    ['motorway', 'motorway_link'].includes(tags.highway) ? 1 : 0;
}

function addRestriction(relation, nodes, excludedWays) {
  const tags = relation.tags || {};
  if (!['restriction', 'restriction:motorcar', 'restriction:motor_vehicle', 'restriction:vehicle']
    .includes(tags.type)) return;
  if (String(tags.except || '').split(/[;,\s]+/).some((item) =>
    ['motorcar', 'motor_vehicle', 'vehicle'].includes(item))) return;
  const restriction = tags['restriction:motorcar'] || tags['restriction:motor_vehicle'] ||
    tags['restriction:vehicle'] || tags.restriction;
  const conditional = ['restriction', 'restriction:motorcar', 'restriction:motor_vehicle',
    'restriction:vehicle'].some((key) => tags[`${key}:conditional`]);
  if (!restriction && !conditional) return; // e.g. restriction:hgv only
  const refs = (role) => relation.members.filter((member) =>
    member?.role === role && member.type === 'way').map((member) => member.ref);
  const from = refs('from');
  const to = new Set(refs('to'));
  const via = relation.members.filter((member) => member?.role === 'via');
  if (via.length !== 1 || via[0].type !== 'node' || !from.length || !to.size) {
    // A via-way restriction requires traversal history. Exclude approaches
    // entirely, including when the relation specifies the only allowed exit.
    for (const way of from.length ? from : to) excludedWays.add(way);
    return;
  }
  const junction = nodes.get(via[0].ref);
  if (!junction) return;
  junction.turns ||= new Map();
  for (const id of new Set(from)) {
    const rules = junction.turns.get(id) || [];
    if (rules.length >= 32) { excludedWays.add(id); continue; }
    rules.push({ kind: conditional || restriction === 'only_u_turn' ? 'blocked' : restriction, to });
    junction.turns.set(id, rules);
  }
}

function canTurn(incoming, outgoing) {
  if (incoming.from === outgoing.to) return false;
  // Different IDs can still describe the same segment in opposite directions.
  // Reject a geometric reversal as well as a return to the previous node ID.
  const a = incoming.from.point;
  const b = incoming.to.point;
  const c = outgoing.to.point;
  const ax = a.longitude - b.longitude;
  const ay = a.latitude - b.latitude;
  const cx = c.longitude - b.longitude;
  const cy = c.latitude - b.latitude;
  const dot = ax * cx + ay * cy;
  if (dot > 0 && Math.abs(ax * cy - ay * cx) < 0.001 * dot) return false;
  const rules = incoming.to.turns?.get(incoming.way);
  if (!rules) return true;
  for (const { kind, to } of rules) {
    // A same-way no-U-turn permits continuing straight along the same way.
    if (kind === 'no_u_turn' && incoming.way === outgoing.way) continue;
    if (String(kind).startsWith('only_')) {
      if (!to.has(outgoing.way)) return false;
    } else if (!String(kind).startsWith('no_') || to.has(outgoing.way)) return false;
  }
  return true;
}

function buildRoads(elements, region, signal) {
  const center = { latitude: region.centerLatitude, longitude: region.centerLongitude };
  const radius = region.radiusKm * 1000;
  const nodes = new Map();
  const ways = new Map();
  const relations = [];
  let refs = 0;
  for (const element of elements) {
    signal?.throwIfAborted();
    if (!element || (element.type !== 'relation' && !Number.isSafeInteger(element.id))) continue;
    if (element.type === 'way' && Array.isArray(element.nodes)) {
      refs += element.nodes.length;
      ways.set(element.id, element);
    } else if (element.type === 'relation' && Array.isArray(element.members)) {
      refs += element.members.length;
      relations.push(element);
    } else if (element.type === 'node') {
      const { lat, lon } = element;
      const tags = element.tags || {};
      if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lon) || Math.abs(lon) > 180 ||
          !accessible(tags) || (tags.barrier && !['no', 'entrance', 'cattle_grid'].includes(tags.barrier))) continue;
      const point = { latitude: Math.round(lat * 1e6) / 1e6, longitude: Math.round(lon * 1e6) / 1e6 };
      if (meters(center, point) <= radius) {
        nodes.set(element.id, { id: element.id, point, out: [], turns: null });
      }
    }
    if (refs > MAX_REFERENCES) throw new Error('Too many road references for one search area');
  }
  const excluded = new Set();
  for (const relation of relations) addRestriction(relation, nodes, excluded);
  const edges = [];
  for (const way of ways.values()) {
    signal?.throwIfAborted();
    const tags = way.tags || {};
    const roadClass = drivingClass(tags);
    if (!roadClass || excluded.has(way.id)) continue;
    const direction = directionOf(tags);
    if (direction === null) continue;
    const forward = direction !== -1 && accessible(tags, 'forward');
    const backward = direction !== 1 && accessible(tags, 'backward');
    const add = (from, to, length) => {
      if (from.out.length >= 64) throw new Error('Too many driving links at one junction');
      const edge = { from, to, length, roadClass, way: way.id };
      from.out.push(edge);
      edges.push(edge);
    };
    // Only adjacent IDs on a way connect. Never bridge a missing, blocked or
    // out-of-bounds vertex, or join grade-separated roads by coordinates.
    for (let i = 1; i < way.nodes.length; i += 1) {
      const a = nodes.get(way.nodes[i - 1]);
      const b = nodes.get(way.nodes[i]);
      if (!a || !b || a === b) continue;
      const length = meters(a.point, b.point);
      if (length <= 0 || length > 2_000) continue;
      if (forward) add(a, b, length);
      if (backward) add(b, a, length);
    }
  }
  return edges;
}

// Search on directed edges, not just vertices. The permitted exits from a
// junction depend on which road led to it, even at the seam of a closed tour.
function closeTour(outbound, budget) {
  const first = outbound[0];
  const last = outbound.at(-1);
  const used = new Set(outbound.map((edge) => edge.to));
  const queue = [last];
  const parent = new Map([[last, null]]);
  for (let i = 0; i < queue.length && queue.length < MAX_RETURN_SEARCH; i += 1) {
    const edge = queue[i];
    for (const next of edge.to.out) {
      if (--budget.left <= 0) return null;
      if (parent.has(next) || used.has(next.to) || !canTurn(edge, next)) continue;
      if (next.to === first.from) {
        if (!canTurn(next, first)) continue;
        const back = [next];
        for (let step = edge; step !== last; step = parent.get(step)) back.push(step);
        if (outbound.length + back.length > MAX_LOOP_EDGES) return null;
        const tour = outbound.concat(back.reverse());
        if (new Set(tour.map((part) => part.from)).size === tour.length) return tour;
        continue;
      }
      parent.set(next, edge);
      queue.push(next);
    }
  }
  return null;
}

function findTour(first, random, budget) {
  const path = [first];
  const used = new Set([first.from, first.to]);
  const target = 300 + random() * 1_600;
  let length = first.length;
  while (length < target && path.length < MAX_LOOP_EDGES / 2) {
    const last = path.at(-1);
    const options = [];
    for (const next of last.to.out) {
      if (--budget.left <= 0) return null;
      if (used.has(next.to) || !canTurn(last, next)) continue;
      if (next.to.out.length === 0 ||
          (next.to.out.length === 1 && next.to.out[0].to === next.from)) continue;
      options.push(next);
    }
    if (!options.length) break;
    const next = options[Math.floor(random() * options.length)];
    path.push(next);
    used.add(next.to);
    length += next.length;
  }
  return closeTour(path, budget) || (path.length > 1 && closeTour([first], budget));
}

function describeTour(tour) {
  const points = [tour[0].from.point];
  const cumulativeMeters = [0];
  const classMeters = {};
  const classCounts = {};
  const parkedAnchors = [];
  let lengthMeters = 0;
  let localMeters = 0;
  for (const { roadClass, length, to } of tour) {
    if (LOCAL_CLASSES.has(roadClass)) {
      localMeters += length;
      if (!parkedAnchors.length || lengthMeters - cumulativeMeters[parkedAnchors.at(-1)] >= 52) {
        parkedAnchors.push(points.length - 1);
      }
    }
    classMeters[roadClass] = (classMeters[roadClass] || 0) + length;
    classCounts[roadClass] = (classCounts[roadClass] || 0) + 1;
    lengthMeters += length;
    cumulativeMeters.push(lengthMeters);
    points.push(to.point);
  }
  const legEndIndices = [Math.floor(tour.length / 3), Math.floor(tour.length * 2 / 3), tour.length];
  return { points, lengthMeters, cumulativeMeters, legEndIndices, parkedAnchors, closedLoop: true,
    roadClassSummary: { localShare: localMeters / lengthMeters, classMeters, classCounts } };
}

function generateDrivingLoops(elements, region, { seed = 'default', limit = 32, signal } = {}) {
  signal?.throwIfAborted();
  if (Array.isArray(elements) && elements.length > MAX_ELEMENTS) {
    throw new Error('Too many road features for one search. Try a smaller fleet or a less dense location.');
  }
  if (!Array.isArray(elements) ||
      !Number.isFinite(region?.centerLatitude) || Math.abs(region.centerLatitude) > 85 ||
      !Number.isFinite(region.centerLongitude) || Math.abs(region.centerLongitude) > 180 ||
      !Number.isFinite(region.radiusKm) || region.radiusKm <= 0 || region.radiusKm > 350 ||
      !Number.isInteger(limit) || limit < 0 || limit > 2500) throw new Error('Invalid driving loop search');
  if (!limit) return [];
  const starts = buildRoads(elements, region, signal);
  let state = fnv1a(String(seed));
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  const budget = { left: Math.min(2_000_000, Math.max(50_000, limit * 16_000)) };
  const seen = new Set();
  const results = [];
  const attempts = Math.min(starts.length, Math.max(64, limit * 12));
  for (let i = 0; i < attempts && budget.left > 0 && results.length < limit; i += 1) {
    signal?.throwIfAborted();
    const j = i + Math.floor(random() * (starts.length - i));
    [starts[i], starts[j]] = [starts[j], starts[i]];
    const tour = findTour(starts[i], random, budget);
    if (!tour || tour.length < 3) continue;
    // A change of starting node is not a new route.
    const ids = tour.map((edge) => edge.from.id);
    const at = ids.indexOf(Math.min(...ids));
    const key = ids.slice(at).concat(ids.slice(0, at)).join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    const loop = describeTour(tour);
    if (loop.lengthMeters >= 250 && loop.lengthMeters <= 30_000) results.push(loop);
  }
  return results.sort((a, b) => b.lengthMeters * b.roadClassSummary.localShare -
    a.lengthMeters * a.roadClassSummary.localShare);
}

module.exports = { generateDrivingLoops };
