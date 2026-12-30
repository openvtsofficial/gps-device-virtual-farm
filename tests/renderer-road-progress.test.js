'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');

function rendererHarness() {
  const elements = new Map();
  let loadInitialSettings;
  const createElement = () => ({
    textContent: '', value: '', hidden: false, disabled: false,
    dataset: {}, style: {}, className: '', selectedOptions: [],
    listeners: {}, focused: false,
    previousElementSibling: { textContent: '' },
    addEventListener(type, callback) { this.listeners[type] = callback; },
    setAttribute() {}, removeAttribute() {},
    querySelector() { return createElement(); },
    replaceChildren() {}, append() {}, focus() { this.focused = true; }
  });
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, createElement());
      return elements.get(id);
    },
    addEventListener() {}, createElement
  };
  const api = {
    onMetrics() {}, onLog() {}, onState() {}, onWindowMaximized() {},
    onRoadPreparationProgress() {},
    getRoadCoverage: () => new Promise(() => {}),
    getSettings: () => new Promise((resolve) => { loadInitialSettings = resolve; }),
    getAppInfo: async () => ({ version: 'test' })
  };
  const context = vm.createContext({
    window: { deviceFarm: api }, document, console,
    setTimeout, clearTimeout, requestAnimationFrame() {}
  });
  vm.runInContext(source, context, { filename: 'app.js' });
  context.testSettings = {
    host: '127.0.0.1', port: 7510, baseLatitude: 28.6139,
    baseLongitude: 77.209, connectionRatePerSecond: 100,
    logDetail: 'summary', movementMode: 'real-road',
    scenarioSeed: 'test', deviceCount: 3000,
    road: { radiusKm: 50, regionMode: 'single', regions: [],
      selectedRoutePackDigests: [], requireEnterpriseDiversityGate: true }
  };
  vm.runInContext('applySettings(testSettings)', context);
  return { context, element: (id) => elements.get(id), loadInitialSettings };
}

test('restored exhausted catalog shows partial progress and region action', () => {
  const { context, element } = rendererHarness();
  vm.runInContext(`mergeRoadPreparation({ state: 'blocked', status: 'candidates-exhausted',
    resumeAvailable: false, stage: 'complete', routeCount: 169, targetRouteCount: 2000,
    attempts: 1282, accepted: 169, rejected: 1113, planningRound: 64,
    planningRoundLimit: 64, remainingCandidates: 0,
    composition: { cityRoutes: 122, regionalRoutes: 47, intercityRoutes: 24 } });
    setControls();`, context);
  assert.match(element('roadRouteCount').textContent, /^169 \/ 2,000$/);
  assert.equal(element('roadRouteBar').style.width, '8%');
  assert.equal(element('prepareRoadButton').textContent, 'Adjust road region');
  element('settingsModal').hidden = true;
  element('prepareRoadButton').listeners.click();
  assert.equal(element('settingsModal').hidden, false);
  assert.equal(element('roadRadiusInput').focused, true);
  assert.match(element('roadPreparationAdvice').textContent, /Change the base point or radius/);
  assert.match(element('roadPreparationMix').textContent, /City 122\/800/);
  assert.notEqual(element('roadPreparationBadge').textContent, 'Target complete');
});

test('active route progress shows measured ETA and resumable cancellation control', () => {
  const { context, element } = rendererHarness();
  vm.runInContext(`preparingRoads = true;
    mergeRoadPreparation({ state: 'running', stage: 'routes', phase: 'accepted',
      routeCount: 200, savedRouteCount: 175, targetRouteCount: 2000,
      attempts: 40, accepted: 8, rejected: 32, attemptBudget: 4000,
      estimatedRemainingMs: 30 * 60 * 1000 });
    setControls();`, context);
  assert.equal(element('roadRouteBar').style.width, '10%');
  assert.match(element('roadPreparationEta').textContent, /about 30 min/);
  assert.match(element('roadPreparationSearch').textContent, /175 saved locally/);
  assert.equal(element('cancelPreparationButton').hidden, false);
  assert.equal(element('prepareRoadButton').hidden, true);
  vm.runInContext('preparingRoads = false; scheduleRoadRetryTick();', context);
});

test('canceled preparation offers continuation without a completion estimate', () => {
  const { context, element } = rendererHarness();
  vm.runInContext(`mergeRoadPreparation({ state: 'canceled', status: 'canceled',
    stage: 'complete', routeCount: 169, targetRouteCount: 2000,
    estimatedRemainingMs: null, resumeAvailable: true });
    setControls();`, context);
  assert.equal(element('prepareRoadButton').textContent, 'Continue route build');
  assert.match(element('roadPreparationEta').textContent, /unavailable while the build is stopped/);
  assert.match(element('preparationProgress').textContent, /saved locally/);
});

test('coverage refresh restores terminal recovery guidance after restart', async () => {
  const { context, element } = rendererHarness();
  context.window.deviceFarm.getRoadCoverage = async () => ({
    packs: [], coverage: { status: 'not-ready' }, selectionValid: false,
    preparationEnabled: true, localRouterReady: true,
    preparationStatus: { state: 'blocked', status: 'search-stalled',
      resumeAvailable: false, stage: 'complete', routeCount: 169,
      targetRouteCount: 2000, attempts: 500, accepted: 0, rejected: 500 }
  });
  await vm.runInContext('refreshRoadCoverage()', context);
  assert.equal(element('prepareRoadButton').textContent, 'Adjust road region');
  assert.match(element('roadPreparationAdvice').textContent, /Change the base point or radius/);
  assert.match(element('roadRouteCount').textContent, /^169 \/ 2,000$/);
});

function partialCoverage({ movingCapacity = 750, parkedCapacity = 2250, ready = true } = {}) {
  return {
    packs: [{ regionId: 'default', digest: 'pack-a', routeCount: 500, integrity: 'verified' }],
    coverage: {
      status: ready ? 'ready' : 'reduced-diversity', ready,
      distinctRouteCount: 500, coveredZoneCount: 3, requiredZoneCount: 3,
      requestedMoving: 750, requestedParked: 2250,
      usableMovingCapacityEstimate: movingCapacity,
      parkedPositionCapacity: parkedCapacity,
      regions: [{ routeCount: 500, capacity: movingCapacity, requestedMoving: 750,
        parkedPositionCapacity: parkedCapacity, requestedParked: 2250 }],
      deficits: ready ? [] : ['default: needs more moving and parked positions']
    },
    selectionValid: true, preparationEnabled: true, localRouterReady: true,
    preparationStatus: { state: 'usable', status: 'usable', stage: 'complete',
      routeCount: 500, savedRouteCount: 500, targetRouteCount: 2000,
      resumeAvailable: true }
  };
}

test('500-route pack can start when actual fleet capacity and diversity are ready', async () => {
  const { context, element } = rendererHarness();
  vm.runInContext("settings.road.selectedRoutePackDigests = ['pack-a']", context);
  context.window.deviceFarm.getRoadCoverage = async () => partialCoverage();
  await vm.runInContext('refreshRoadCoverage()', context);
  assert.equal(element('startButton').disabled, false);
  assert.equal(element('roadPreparationBadge').textContent, 'Ready to transmit');
  assert.equal(element('prepareRoadButton').textContent, 'Add more routes (optional)');
  assert.equal(element('roadRouteBar').style.width, '25%');
  assert.match(element('roadFleetReadiness').textContent, /Ready for this fleet: 750 moving and 2,250 parked/);
  let prepareOptions;
  context.window.deviceFarm.prepareRoadRoutes = (options) => {
    prepareOptions = options;
    return new Promise(() => {});
  };
  vm.runInContext('prepareRoadRoutes()', context);
  assert.equal(prepareOptions.stopAtUsableRouteCount, false);
});

test('500 routes stay blocked when moving or parked capacity is short', async () => {
  const { context, element } = rendererHarness();
  vm.runInContext("settings.road.selectedRoutePackDigests = ['pack-a']", context);
  context.window.deviceFarm.getRoadCoverage = async () =>
    partialCoverage({ movingCapacity: 200, parkedCapacity: 800, ready: false });
  await vm.runInContext('refreshRoadCoverage()', context);
  assert.equal(element('startButton').disabled, true);
  assert.equal(element('roadPreparationBadge').textContent, 'More coverage needed');
  assert.match(element('roadFleetReadiness').textContent, /200 \/ 750 moving and 800 \/ 2,250 parked/);
  assert.match(element('roadStartHelpText').textContent, /Add routes or lower the device count/);
  assert.equal(element('prepareRoadButton').textContent, 'Prepare routes for this fleet');
});

test('initial build requests the early-use milestone and exposes saved-route pause', () => {
  const { context, element } = rendererHarness();
  let prepareOptions;
  context.window.deviceFarm.prepareRoadRoutes = (options) => {
    prepareOptions = options;
    return new Promise(() => {});
  };
  context.window.deviceFarm.cancelPreparation = async () => true;
  vm.runInContext('prepareRoadRoutes()', context);
  assert.equal(prepareOptions.stopAtUsableRouteCount, true);
  assert.equal(element('useSavedRoutesButton').hidden, true);
  vm.runInContext("mergeRoadPreparation({ stage: 'routes', routeCount: 120, savedRouteCount: 100 }); setControls();", context);
  assert.equal(element('useSavedRoutesButton').hidden, false);
  assert.match(element('roadFleetReadiness').textContent, /100 routes saved locally/);
  element('useSavedRoutesButton').listeners.click();
  assert.equal(element('useSavedRoutesButton').disabled, true);
  assert.equal(vm.runInContext('useSavedRoutesAfterPause', context), true);
});

test('pause and check saves result, selects its pack, then enables transmission', async () => {
  const { context, element } = rendererHarness();
  let finishPreparation;
  let selected;
  context.window.deviceFarm.prepareRoadRoutes = () => new Promise((resolve) => {
    finishPreparation = resolve;
  });
  context.window.deviceFarm.getSettings = async () => context.testSettings;
  context.window.deviceFarm.selectRoutePack = async (digests, options) => {
    selected = { digests, options };
    return { ...context.testSettings, road: {
      ...context.testSettings.road, selectedRoutePackDigests: digests
    } };
  };
  context.window.deviceFarm.getRoadCoverage = async () => partialCoverage();
  context.window.deviceFarm.cancelPreparation = async () => {
    finishPreparation({ status: 'canceled', routeCount: 500, savedRouteCount: 500,
      targetRouteCount: 2000, packDigests: ['pack-a'] });
    return true;
  };
  const preparation = vm.runInContext('prepareRoadRoutes()', context);
  vm.runInContext("mergeRoadPreparation({ stage: 'routes', routeCount: 500, savedRouteCount: 500 }); setControls();", context);
  element('useSavedRoutesButton').listeners.click();
  await preparation;
  assert.deepEqual(Array.from(selected.digests), ['pack-a']);
  assert.equal(selected.options.startFresh, false);
  assert.equal(element('startButton').disabled, false);
  assert.match(element('toast').textContent, /Saved routes are ready/);
  vm.runInContext('clearTimeout(toastTimer)', context);
});

function settingsHarness(t, { mode = 'synthetic', selected = [] } = {}) {
  const { context, element, loadInitialSettings } = rendererHarness();
  const api = context.window.deviceFarm;
  const saves = [];
  const builds = [];
  let current = context.testSettings;
  current.movementMode = mode;
  current.road.radiusKm = 5;
  current.road.selectedRoutePackDigests = selected;
  vm.runInContext('applySettings(testSettings)', context);
  t.after(() => vm.runInContext('clearTimeout(toastTimer); clearTimeout(roadCoverageTimer)', context));
  context.window.confirm = () => true;
  api.saveSettings = async (next) => {
    saves.push(next);
    current = { ...current, ...next };
    return current;
  };
  api.getSettings = async () => current;
  api.getRoadCoverage = async () => current.road.selectedRoutePackDigests.includes('pack-a')
    ? partialCoverage() : { packs: [], coverage: { ready: false }, selectionValid: false, preparationEnabled: true };
  api.prepareRoadRoutes = async (options) => {
    builds.push(options);
    return { status: 'usable', routeCount: 500, savedRouteCount: 500, packDigests: ['pack-a'] };
  };
  api.selectRoutePack = async (digests) => {
    current = { ...current, road: { ...current.road, selectedRoutePackDigests: digests } };
    return current;
  };
  const submit = () => element('settingsForm').listeners.submit({ preventDefault() {} });
  const selectRealRoads = () => {
    element('movementModeInput').value = 'real-road';
    element('movementModeInput').listeners.change();
  };
  return { context, element, api, saves, builds, submit, selectRealRoads, loadInitialSettings };
}

test('saving real roads prepares the confirmed area once and gates start until pack verification', async (t) => {
  const { context, element, api, saves, builds, submit, selectRealRoads } = settingsHarness(t);
  selectRealRoads();
  element('latitudeInput').value = '19.076';
  element('longitudeInput').value = '72.8777';
  assert.match(element('roadSaveHint').textContent, /Overpass/);
  assert.equal(element('saveSettingsButton').textContent, 'Save and prepare roads');
  assert.equal(builds.length, 0);
  const prepare = api.prepareRoadRoutes;
  let release;
  api.prepareRoadRoutes = async (input) => {
    const result = await prepare(input);
    await new Promise((resolve) => { release = resolve; });
    return result;
  };
  const first = submit();
  await submit();
  await new Promise((resolve) => setImmediate(resolve));
  await submit();
  assert.equal(saves.length, 1);
  assert.equal(saves[0].baseLatitude, 19.076);
  assert.equal(saves[0].baseLongitude, 72.8777);
  assert.match(element('roadRegionSummary').textContent, /19.076, 72.8777 · 5 km/);
  assert.equal(builds.length, 1);
  assert.deepEqual({ ...builds[0] }, { source: 'local', targetRouteCount: 2000, stopAtUsableRouteCount: true });
  assert.equal(element('startButton').disabled, true);
  assert.equal(element('settingsButton').disabled, true);
  vm.runInContext("mergeRoadPreparation({ stage: 'routes', routeCount: 12, minimumUsableRouteCount: 24 })", context);
  assert.equal(element('roadTargetLabel').textContent, 'First fleet check');
  assert.equal(element('roadRouteBar').style.width, '50%');
  release();
  await first;
  assert.equal(element('startButton').disabled, false);
  assert.equal(element('roadPreparationPanel').dataset.compact, 'true');
  assert.equal(vm.runInContext('running', context), false);
});

test('first use on an older synthetic profile offers 5 km without overwriting a chosen radius', (t) => {
  const { context, element, selectRealRoads } = settingsHarness(t);
  context.testSettings.road.radiusKm = 50;
  vm.runInContext('applySettings(testSettings)', context);
  selectRealRoads();
  assert.equal(Number(element('roadRadiusInput').value), 5);
  assert.equal(context.testSettings.road.radiusKm, 50);
  element('roadRadiusInput').value = '50';
  element('roadRadiusInput').listeners.input();
  selectRealRoads();
  assert.equal(Number(element('roadRadiusInput').value), 50);
  context.testSettings.road.selectedRoutePackDigests = ['pack-a'];
  vm.runInContext('applySettings(testSettings)', context);
  selectRealRoads();
  assert.equal(Number(element('roadRadiusInput').value), 50);
});

test('synthetic startup, saves and declined road changes make no road requests', async (t) => {
  const { context, element, api, submit, selectRealRoads, builds, saves, loadInitialSettings } = settingsHarness(t);
  let checks = 0;
  api.getRoadCoverage = async () => { checks += 1; return partialCoverage(); };
  loadInitialSettings(context.testSettings);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(element('appVersion').textContent, 'vtest');
  await submit();
  assert.equal(element('startButton').disabled, false);
  assert.equal(element('roadPreparationPanel').hidden, true);
  assert.equal(element('roadSaveHint').hidden, true);
  selectRealRoads();
  context.window.confirm = () => false;
  await submit();
  element('cancelSettingsButton').listeners.click();
  assert.equal(element('movementModeInput').value, 'synthetic');
  assert.equal(saves.length, 1);
  assert.equal(checks, 0);
  assert.equal(builds.length, 0);
});

test('ready cached roads skip preparation and a region change clears the previous selection', async (t) => {
  const { element, submit, selectRealRoads, builds, saves } = settingsHarness(t, { selected: ['pack-a'] });
  selectRealRoads();
  await submit();
  assert.equal(builds.length, 0);
  assert.equal(element('startButton').disabled, false);
  element('roadRadiusInput').value = '7';
  await submit();
  assert.equal(saves[1].road.selectedRoutePackDigests.length, 0);
  assert.equal(builds.length, 1);
  assert.equal(element('startButton').disabled, false);
});

test('failed compact preparation stays blocked and a full regional build requires an explicit choice', async (t) => {
  const { element, api, submit, builds } = settingsHarness(t, { mode: 'real-road' });
  const prepare = api.prepareRoadRoutes;
  api.prepareRoadRoutes = async (input) => {
    if (input.preferRegional) return prepare(input);
    builds.push(input);
    throw new Error('Compact download timed out');
  };
  await submit();
  assert.equal(builds.length, 1);
  assert.equal(element('startButton').disabled, true);
  assert.equal(element('prepareRoadButton').textContent, 'Retry route build');
  assert.match(element('roadPreparationAdvice').textContent, /timed out/);
  element('settingsButton').listeners.click();
  assert.equal(element('roadRegionalOption').hidden, false);
  element('roadRegionalInput').checked = true;
  element('roadRegionalInput').listeners.change();
  await submit();
  assert.equal(builds.length, 2);
  assert.equal(builds[1].preferRegional, true);
  assert.equal(element('roadRegionalInput').checked, false);
  assert.equal(element('startButton').disabled, false);
});

test('a delayed capacity response cannot unlock a changed fleet or bypass a failed road check', async (t) => {
  const { context, element, api } = settingsHarness(t, { mode: 'real-road', selected: ['pack-a'] });
  let complete;
  api.getRoadCoverage = () => new Promise((resolve) => { complete = resolve; });
  const pending = vm.runInContext('refreshRoadCoverage()', context);
  element('deviceCount').value = '4000';
  element('deviceCount').listeners.input();
  complete(partialCoverage());
  await pending;
  assert.equal(element('startButton').disabled, true);
  api.getRoadCoverage = async () => { throw new Error('Inventory unavailable'); };
  await vm.runInContext('refreshRoadCoverage()', context);
  assert.equal(element('startButton').disabled, true);
  assert.equal(element('prepareRoadButton').textContent, 'Retry road check');
  element('deviceCount').value = '3000';
  api.getRoadCoverage = async () => partialCoverage();
  await element('prepareRoadButton').listeners.click();
  assert.equal(element('startButton').disabled, false);
});

test('real-road Start uses the selection returned from the save and releases controls on failure', async (t) => {
  const { context, element, api } = settingsHarness(t, { mode: 'real-road', selected: ['pack-a'] });
  await vm.runInContext('refreshRoadCoverage()', context);
  let checked = false;
  api.getRoadCoverage = async () => {
    checked = true;
    return partialCoverage();
  };
  api.saveSettings = async (input) => ({
    ...input, road: { ...input.road, selectedRoutePackDigests: ['restored'] }
  });
  let started;
  api.start = async (input) => {
    started = input;
    throw new Error('Receiver unavailable');
  };
  await element('startButton').listeners.click();
  assert.equal(checked, true);
  assert.deepEqual(started.road.selectedRoutePackDigests, ['restored']);
  assert.equal(element('settingsButton').disabled, false);
  assert.equal(element('saveSettingsButton').disabled, false);
  assert.match(element('toast').textContent, /Receiver unavailable/);
});

test('a restored selection with insufficient capacity never reaches transmission', async (t) => {
  const { context, element, api } = settingsHarness(t, { mode: 'real-road', selected: ['pack-a'] });
  await vm.runInContext('refreshRoadCoverage()', context);
  api.saveSettings = async (input) => ({
    ...input, road: { ...input.road, selectedRoutePackDigests: ['smaller'] }
  });
  api.getRoadCoverage = async () => partialCoverage({ movingCapacity: 100, ready: false });
  let called = false;
  api.start = async () => { called = true; };
  await element('startButton').listeners.click();
  assert.equal(called, false);
  assert.equal(element('startButton').disabled, true);
  assert.equal(element('prepareRoadButton').disabled, false);
});

test('invalid saves leave settings editable and a corrected submission can start preparation', async (t) => {
  const { element, api, builds, submit } = settingsHarness(t, { mode: 'real-road' });
  const save = api.saveSettings;
  api.saveSettings = async () => { throw new Error('Invalid radius'); };
  await submit();
  assert.equal(builds.length, 0);
  assert.equal(element('settingsModal').hidden, false);
  assert.equal(element('saveSettingsButton').disabled, false);
  assert.equal(element('cancelSettingsButton').disabled, false);
  api.saveSettings = save;
  await submit();
  assert.equal(builds.length, 1);
  assert.equal(element('startButton').disabled, false);
});

test('optional route mix requires regional trips only when at least one radius exceeds 10 km', () => {
  const { context, element } = rendererHarness();
  vm.runInContext(`settings.road.radiusKm = 10;
    mergeRoadPreparation({ composition: { cityRoutes: 2, regionalRoutes: 0, intercityRoutes: 0 } });`, context);
  assert.equal(element('roadPreparationMix').textContent, 'Optional library mix · City 2/800');
  vm.runInContext(`settings.road.regionMode = 'multi';
    settings.road.regions = [{radiusKm: 5}, {radiusKm: 15}]; renderRoadPreparation();`, context);
  assert.match(element('roadPreparationMix').textContent, /regional 0\/300/);
  assert.doesNotMatch(element('roadPreparationMix').textContent, /Intercity/);
});
