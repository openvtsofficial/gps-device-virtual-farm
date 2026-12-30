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
    dataset: {}, style: {}, className: '', children: [],
    listeners: {}, focused: false,
    previousElementSibling: { textContent: '' },
    addEventListener(type, callback) { this.listeners[type] = callback; },
    setAttribute() {}, removeAttribute() {},
    showModal() { this.open = true; }, close() { this.open = false; },
    querySelector() { return createElement(); },
    replaceChildren() { this.children = []; }, append(...items) { this.children.push(...items); }, focus() { this.focused = true; }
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
    onRoadPreparationProgress(callback) { this.progress = callback; },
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

function fleetCoverage({ movingCapacity = 750, parkedCapacity = 2250, ready = true } = {}) {
  return {
    packs: [{ regionId: 'default', digest: 'pack-a', routeCount: 32, integrity: 'verified' }],
    coverage: {
      ready, distinctRouteCount: 32, requestedMoving: 750, requestedParked: 2250,
      usableMovingCapacityEstimate: movingCapacity, parkedPositionCapacity: parkedCapacity,
      regions: [{ routeCount: 32, capacity: movingCapacity, requestedMoving: 750,
        parkedPositionCapacity: parkedCapacity, requestedParked: 2250 }],
      deficits: ready ? [] : ['More distinct routes required']
    },
    selectionValid: true, preparationEnabled: true,
    preparationStatus: { state: 'usable', phase: 'complete', routeCount: 32, savedRouteCount: 32 }
  };
}

test('first fleet-check progress reports ETA and keeps Start locked until verified capacity is available', async (t) => {
  const { context, api, element } = settingsHarness(t, { mode: 'real-road' });
  let finish;
  api.prepareRoadRoutes = () => new Promise((resolve) => { finish = resolve; });
  const job = vm.runInContext('prepareRoadRoutes()', context);
  api.progress({ phase: 'routing', routeCount: 6, targetRouteCount: 24, minimumUsableRouteCount: 12,
    savedRouteCount: 4, attempts: 8, rejected: 2, estimatedRemainingMs: 30000 });
  assert.equal(element('roadTargetProgress').hidden, false);
  assert.equal(element('roadRouteBar').style.width, '50%');
  assert.match(element('roadRoutePercent').textContent, /50%/);
  assert.match(element('roadPreparationEta').textContent, /30 sec/);
  assert.equal(element('roadSavedCount').textContent, '4');
  assert.equal(element('roadSkippedCount').textContent, '2');
  assert.equal(element('pauseRoadButton').disabled, true);
  api.progress({ phase: 'saved', routeCount: 15, savedRouteCount: 15 });
  assert.equal(element('roadRouteBar').style.width, '100%');
  assert.equal(element('roadRouteCount').textContent, '15 verified');
  assert.match(element('roadRoutePercent').textContent, /Additional routes/);
  assert.equal(element('roadPreparationEta').hidden, true);
  assert.equal(element('startButton').disabled, true);
  finish({ status: 'incomplete', routeCount: 15, savedRouteCount: 15, packDigests: [] });
  await job;
  assert.equal(element('startButton').disabled, true);
  assert.equal(element('prepareRoadButton').textContent, 'Continue preparation');
});

test('saved routes supporting the current fleet do not offer or start another preparation', async (t) => {
  const { context, element, builds } = settingsHarness(t, { mode: 'real-road', selected: ['pack-a'] });
  await vm.runInContext('refreshRoadCoverage()', context);
  assert.equal(element('startButton').disabled, false);
  assert.equal(element('roadPreparationBadge').textContent, 'Ready to transmit');
  assert.equal(element('prepareRoadButton').hidden, true);
  assert.equal(element('roadTargetProgress').hidden, true);
  assert.match(element('roadFleetReadiness').textContent, /750 moving and 2,250 parked/);
  await element('prepareRoadButton').listeners.click();
  await vm.runInContext('prepareRoadRoutes()', context);
  assert.equal(builds.length, 0);
});

test('missing moving or parked capacity keeps transmission blocked', async (t) => {
  const { context, element, api } = settingsHarness(t, { mode: 'real-road', selected: ['pack-a'] });
  api.getRoadCoverage = async () => fleetCoverage({ movingCapacity: 200, parkedCapacity: 800, ready: false });
  await vm.runInContext('refreshRoadCoverage()', context);
  assert.equal(element('startButton').disabled, true);
  assert.equal(element('roadPreparationBadge').textContent, 'More coverage needed');
  assert.match(element('roadFleetReadiness').textContent, /200 \/ 750 moving and 800 \/ 2,250 parked/);
  assert.match(element('roadStartHelpText').textContent, /Prepare routes or lower the device count/);
  assert.equal(element('prepareRoadButton').hidden, false);
});

test('Stop selects verified work and checks capacity before enabling transmission', async (t) => {
  const { context, api, element } = settingsHarness(t, { mode: 'real-road' });
  let finish;
  api.prepareRoadRoutes = () => new Promise((resolve) => { finish = resolve; });
  api.cancelPreparation = async (mode) => {
    assert.equal(mode, 'stop');
    finish({ status: 'stopped', routeCount: 32, savedRouteCount: 32, packDigests: ['pack-a'] });
  };
  const job = vm.runInContext('prepareRoadRoutes()', context);
  api.progress({ phase: 'routing', routeCount: 32, savedRouteCount: 32 });
  await element('stopRoadButton').listeners.click();
  await job;
  assert.deepEqual((await api.getSettings()).road.selectedRoutePackDigests, ['pack-a']);
  assert.equal(element('startButton').disabled, false);
  assert.equal(element('roadPreparationBadge').textContent, 'Ready to transmit');
});

test('a previous pause can resume from stored routes, never from a stale transfer', async (t) => {
  const { context, api, element } = settingsHarness(t, { mode: 'real-road' });
  api.getRoadCoverage = async () => ({ preparationEnabled: true, selectionValid: false,
    coverage: { ready: false }, preparationStatus: { state: 'paused', phase: 'download',
      transfer: { bytes: 72, totalBytes: 90 }, savedRouteCount: 3 } });
  await vm.runInContext('refreshRoadCoverage()', context);
  assert.equal(element('roadPreparationBadge').textContent, 'Interrupted');
  assert.equal(element('prepareRoadButton').textContent, 'Continue preparation');
  assert.equal(element('roadStageProgress').hidden, true);
  assert.equal(element('roadPreparationActions').hidden, true);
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
  t.after(() => vm.runInContext('clearTimeout(toastTimer); clearTimeout(roadCoverageTimer); clearTimeout(progressTimer)', context));
  context.window.confirm = () => true;
  api.saveSettings = async (next) => {
    saves.push(next);
    current = { ...current, ...next };
    return current;
  };
  api.getSettings = async () => current;
  api.getRoadCoverage = async () => current.road.selectedRoutePackDigests.includes('pack-a')
    ? fleetCoverage() : { packs: [], coverage: { ready: false }, selectionValid: false, preparationEnabled: true };
  api.prepareRoadRoutes = async (options) => {
    builds.push(options);
    return { status: 'usable', routeCount: 32, savedRouteCount: 32, packDigests: ['pack-a'] };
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
  assert.match(element('roadSaveHint').textContent, /base coordinates/);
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
  assert.deepEqual({ ...builds[0] }, {});
  assert.equal(element('startButton').disabled, true);
  assert.equal(element('settingsButton').disabled, true);
  api.progress({ phase: 'routing', routeCount: 12, minimumUsableRouteCount: 24 });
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
  api.getRoadCoverage = async () => { checks += 1; return fleetCoverage(); };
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

test('failed requests stay blocked and retry uses only saved area and fleet settings', async (t) => {
  const { element, api, submit, builds } = settingsHarness(t, { mode: 'real-road' });
  const prepare = api.prepareRoadRoutes;
  api.prepareRoadRoutes = async (input) => {
    builds.push(input);
    throw new Error('Road request timed out');
  };
  element('roadRadiusInput').value = '150';
  await submit();
  assert.equal(builds.length, 1);
  assert.equal(element('startButton').disabled, true);
  assert.equal(element('prepareRoadButton').textContent, 'Retry preparation');
  assert.match(element('roadPreparationAdvice').textContent, /timed out/);
  api.prepareRoadRoutes = prepare;
  await element('prepareRoadButton').listeners.click();
  assert.deepEqual(builds.map((input) => ({ ...input })), [{}, {}]);
  assert.equal(element('startButton').disabled, false);
});

test('a delayed capacity response cannot unlock a changed fleet or bypass a failed road check', async (t) => {
  const { context, element, api } = settingsHarness(t, { mode: 'real-road', selected: ['pack-a'] });
  let complete;
  api.getRoadCoverage = () => new Promise((resolve) => { complete = resolve; });
  const pending = vm.runInContext('refreshRoadCoverage()', context);
  element('deviceCount').value = '4000';
  element('deviceCount').listeners.input();
  complete(fleetCoverage());
  await pending;
  assert.equal(element('startButton').disabled, true);
  api.getRoadCoverage = async () => { throw new Error('Inventory unavailable'); };
  await vm.runInContext('refreshRoadCoverage()', context);
  assert.equal(element('startButton').disabled, true);
  assert.equal(element('prepareRoadButton').textContent, 'Retry road check');
  element('deviceCount').value = '3000';
  api.getRoadCoverage = async () => fleetCoverage();
  await element('prepareRoadButton').listeners.click();
  assert.equal(element('startButton').disabled, false);
});

test('real-road Start uses the selection returned from the save and releases controls on failure', async (t) => {
  const { context, element, api } = settingsHarness(t, { mode: 'real-road', selected: ['pack-a'] });
  await vm.runInContext('refreshRoadCoverage()', context);
  let checked = false;
  api.getRoadCoverage = async () => {
    checked = true;
    return fleetCoverage();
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
  api.getRoadCoverage = async () => fleetCoverage({ movingCapacity: 100, ready: false });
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

test('the transfer panel labels estimates, hides stale speed and supports pause, resume and stop', async (t) => {
  const { context, element, api } = settingsHarness(t, { mode: 'real-road' });
  let finish;
  const event = { state: 'running', stage: 'download', phase: 'download', canPause: true,
    elapsedMs: 12000, transfer: { bytes: 2500, totalBytes: 10000,
      bytesPerSecond: 250, etaMs: 30000, resumable: true } };
  api.prepareRoadRoutes = () => new Promise((resolve) => { finish = resolve; });
  api.pausePreparation = async () => api.progress({ ...event, state: 'paused' });
  api.resumePreparation = async () => api.progress(event);
  api.cancelPreparation = async (mode) => {
    assert.equal(mode, 'stop');
    finish({ status: 'stopped', packDigests: [] });
  };
  const job = vm.runInContext('prepareRoadRoutes()', context);
  api.progress({ phase: 'cache' });
  assert.match(element('preparationProgress').textContent, /Checking saved routes/);
  api.progress({ phase: 'request' });
  assert.match(element('preparationProgress').textContent, /Requesting nearby driving roads/);
  api.progress({ phase: 'download', canPause: false, transfer: { bytes: 0, estimatedTotalBytes: 10000 } });
  assert.equal(element('pauseRoadButton').disabled, true);
  assert.match(element('transferHelp').textContent, /once the server responds/);
  api.progress(event);
  assert.equal(element('pauseRoadButton').disabled, false);
  assert.equal(element('roadStageProgressValue').textContent, '25%');
  assert.equal(element('roadStageBar').style.width, '25%');
  assert.equal(element('downloadElapsed').textContent, '00:00:12');
  assert.equal(element('downloadEta').textContent, '≈30 sec');
  assert.equal(element('downloadSpeed').textContent, '250 B/s');
  await element('pauseRoadButton').listeners.click();
  assert.equal(element('pauseRoadButton').textContent, 'Resume');
  assert.equal(element('downloadSpeed').textContent, '—');
  assert.equal(element('downloadEta').textContent, '—');
  await element('pauseRoadButton').listeners.click();
  assert.equal(element('pauseRoadButton').textContent, 'Pause');
  vm.runInContext('progressUpdatedAt -= 16000; renderRoadPreparation()', context);
  assert.equal(element('downloadEta').textContent, '—');
  assert.equal(element('downloadSpeed').textContent, '—');
  await element('stopRoadButton').listeners.click();
  await job;
  assert.equal(element('prepareRoadButton').textContent, 'Prepare routes for this fleet');
  assert.equal(element('roadStageProgress').hidden, true);
  assert.match(element('preparationProgress').textContent, /Stopped before any routes/);
  let options;
  api.prepareRoadRoutes = async (value) => {
    options = value;
    return { status: 'canceled' };
  };
  await element('prepareRoadButton').listeners.click();
  assert.deepEqual({ ...options }, {});
  assert.equal(element('prepareRoadButton').textContent, 'Prepare routes for this fleet');
});

test('an unknown or exceeded size never invents 100% and Cancel preserves the selected pack', async (t) => {
  const { context, element, api } = settingsHarness(t, { mode: 'real-road', selected: ['pack-a'] });
  let finish;
  api.prepareRoadRoutes = () => new Promise((resolve) => { finish = resolve; });
  api.selectRoutePack = () => assert.fail('Cancel replaced an active pack');
  api.cancelPreparation = async (mode) => {
    assert.equal(mode, 'cancel');
    finish({ status: 'canceled', resumeAvailable: false, packDigests: ['pack-b'] });
  };
  const job = vm.runInContext('prepareRoadRoutes()', context);
  const progress = (transfer) => api.progress({ phase: 'download', stage: 'download', transfer });
  progress({ bytes: 20 });
  assert.equal(element('roadStageProgressValue').textContent, 'Size unknown');
  progress({ bytes: 2500, estimatedTotalBytes: 10000, decoded: true });
  assert.equal(element('roadStageProgressValue').textContent, '≈25%');
  assert.match(element('roadStageProgressLabel').textContent, /Uncompressed/);
  progress({ bytes: 11000, estimatedTotalBytes: 10000, decoded: true });
  assert.equal(element('roadStageProgressValue').textContent, 'Estimate exceeded');
  assert.equal(element('roadStageProgress').dataset.indeterminate, 'true');
  await element('cancelPreparationButton').listeners.click();
  await job;
  assert.equal(element('startButton').disabled, false);
  assert.equal(vm.runInContext('roadPreparation.transfer', context), undefined);
});

function sampleRoadStorage() {
  return { bytes: 10240, files: 4, freeBytes: 1024 ** 3, areas: [
    { centerLatitude: 28.6, centerLongitude: 77.2, radiusKm: 5, routeCount: 41, graphReady: true }
  ], downloads: { bytes: 4096, files: 1 }, maps: { bytes: 4096, files: 1 },
  routes: { bytes: 1024, files: 1 }, checkpoints: { bytes: 1024, files: 1 } };
}

test('storage is on demand in synthetic mode, honors Keep data and stays locked while active', async (t) => {
  const { context, element, api } = settingsHarness(t);
  let reads = 0;
  let clears = 0;
  api.getRoadStorage = async () => { reads++; return sampleRoadStorage(); };
  api.clearRoadStorage = async (scope) => {
    assert.equal(scope, 'maps');
    clears++;
    return { canceled: true, storage: sampleRoadStorage() };
  };
  vm.runInContext('applySettings(testSettings)', context);
  assert.equal(reads, 0);
  await element('settingsStorageButton').listeners.click();
  assert.equal(element('roadStorageDialog').open, true);
  assert.equal(element('storageUsed').textContent, '10.0 KB');
  assert.equal(element('storageFree').textContent, '1.00 GB free on disk');
  assert.equal(element('clearLegacyButton').disabled, false);
  await element('clearLegacyButton').listeners.click();
  assert.match(element('storageFeedback').textContent, /kept/);
  for (const active of ['running', 'preparingRoads']) {
    vm.runInContext(`${active} = true; setControls()`, context);
    assert.equal(element('clearAllRoadsButton').disabled, true);
    await element('clearLegacyButton').listeners.click();
    assert.equal(clears, 1);
    vm.runInContext(`${active} = false; setControls()`, context);
  }
  element('closeStorageButton').listeners.click();
  assert.equal(element('roadStorageDialog').open, false);
});

test('clear all refreshes readiness, preserves unsaved input and never triggers a download', async (t) => {
  const { context, element, api, builds } = settingsHarness(t, { mode: 'real-road', selected: ['pack-a'] });
  api.getRoadStorage = async () => sampleRoadStorage();
  await vm.runInContext('refreshRoadCoverage()', context);
  assert.equal(element('startButton').disabled, false);
  element('roadRadiusInput').value = '37';
  await element('manageRoadStorageButton').listeners.click();
  api.clearRoadStorage = async (scope) => {
    assert.equal(scope, 'all');
    const storage = { ...sampleRoadStorage(), files: 0, bytes: 0, areas: [] };
    for (const key of ['maps', 'downloads', 'routes', 'checkpoints']) storage[key] = { bytes: 0, files: 0 };
    context.testSettings.road.selectedRoutePackDigests = [];
    return { storage, settings: context.testSettings };
  };
  await element('clearAllRoadsButton').listeners.click();
  assert.equal(element('storageUsed').textContent, '0 B');
  assert.equal(element('clearAllRoadsButton').disabled, true);
  assert.equal(element('startButton').disabled, true);
  assert.equal(element('roadRadiusInput').value, '37');
  assert.equal(builds.length, 0);
});

test('legacy cleanup appears only for older data and preserves ready routes and positions', async (t) => {
  const { context, api, element, builds } = settingsHarness(t, { mode: 'real-road', selected: ['pack-a'] });
  const inventory = sampleRoadStorage();
  inventory.areas.push({ centerLatitude: 0, centerLongitude: 0, routeCount: 0, graphReady: true });
  api.getRoadStorage = async () => inventory;
  await vm.runInContext('refreshRoadCoverage()', context);
  await element('manageRoadStorageButton').listeners.click();
  assert.equal(element('legacyStorageOption').hidden, false);
  assert.equal(element('storageAreas').children.length, 1);
  assert.equal(element('storageDialogCategories').children.length, 3);
  assert.equal(element('storageDialogCategories').children[2].children[1], 'Legacy files');
  assert.equal(element('storageDialogCategories').children[2].children[2].textContent, '8.0 KB');
  api.clearRoadStorage = async (scope) => {
    assert.equal(scope, 'maps');
    return { settings: await api.getSettings(), storage: { ...inventory, bytes: 2048, files: 2,
      downloads: { bytes: 0, files: 0 }, maps: { bytes: 0, files: 0 } } };
  };
  await element('clearLegacyButton').listeners.click();
  assert.equal(element('legacyStorageOption').hidden, true);
  assert.equal(element('clearLegacyButton').disabled, true);
  assert.equal(element('storageCategories').children.length, 2);
  assert.equal(element('storageUsed').textContent, '2.0 KB');
  assert.equal(element('startButton').disabled, false);
  assert.equal(builds.length, 0);
});

test('manual recovery offers only compatible versions, requires confirmation and rechecks coverage', async (t) => {
  const { context, api, element, builds } = settingsHarness(t, { mode: 'real-road', selected: ['pack-a'] });
  const region = { id: 'default', centerLatitude: 28.6139, centerLongitude: 77.209, radiusKm: 5, fleetWeight: 1 };
  context.testSettings.road.regions = [region];
  const version = { integrity: 'manifest-verified', routeCount: 40, region };
  let selection;
  let checks = 0;
  api.getRoadStorage = async () => sampleRoadStorage();
  api.getRoadCoverage = async () => {
    checks += 1;
    return { ...fleetCoverage(), packs: [
      { ...version, digest: 'pack-a' }, { ...version, digest: 'pack-b' },
      { ...version, digest: 'wrong-area', region: { ...region, centerLatitude: 30 } },
      { ...version, digest: 'other-radius', region: { ...region, radiusKm: 50 } },
      { ...version, digest: 'broken', integrity: 'corrupt' }
    ] };
  };
  const select = api.selectRoutePack;
  api.selectRoutePack = async (digests, options) => {
    selection = { digests: Array.from(digests), startFresh: options.startFresh };
    return select(digests);
  };
  await vm.runInContext('refreshRoadCoverage()', context);
  await element('manageRoadStorageButton').listeners.click();
  assert.equal(element('routeHistory').hidden, false);
  const choices = element('savedRouteChoices').children[0].children[0];
  assert.deepEqual(choices.children.map((option) => option.value), ['pack-a', 'pack-b']);
  choices.value = 'pack-b';
  choices.listeners.change();
  context.window.confirm = () => false;
  await element('restoreRoadRoutesButton').listeners.click();
  assert.equal(selection, undefined);
  context.window.confirm = () => true;
  await element('restoreRoadRoutesButton').listeners.click();
  assert.deepEqual(selection, { digests: ['pack-b'], startFresh: true });
  assert.equal(checks, 2);
  assert.equal(element('startButton').disabled, false);
  assert.equal(builds.length, 0);
});
