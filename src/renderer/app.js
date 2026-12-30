'use strict';

const api = window.deviceFarm;
const MAX_TERMINAL_LINES = 500;

const elements = Object.fromEntries([
  'settingsButton', 'editTargetButton', 'settingsModal', 'settingsForm', 'saveSettingsButton', 'roadSaveHint',
  'roadRegionalOption', 'roadRegionalInput',
  'closeSettingsButton', 'cancelSettingsButton', 'hostInput', 'portInput',
  'latitudeInput', 'longitudeInput', 'connectionRateInput', 'logDetailInput',
  'movementModeInput', 'scenarioSeedInput', 'roadRadiusInput', 'roadRegionsInput', 'roadDiversityGateInput',
  'roadControls', 'roadMaintenanceDetails', 'roadInlineStatus', 'roadInlineStatusText',
  'roadReadiness', 'roadCoverage', 'routePackSelect', 'roadSetupHelp',
  'prepareRoadButton', 'cancelPreparationButton', 'useSavedRoutesButton', 'roadSourceNote',
  'roadPreparationPanel', 'roadPreparationBadge', 'roadRegionSummary', 'roadMapStep', 'roadGraphStep',
  'roadTargetProgress', 'roadTargetLabel',
  'roadRoutesStep', 'preparationProgress', 'roadStageProgress', 'roadStageProgressLabel',
  'roadStageProgressValue', 'roadStageTrack', 'roadStageBar', 'roadRouteCount',
  'roadRouteTrack', 'roadRouteBar', 'roadRoutePercent', 'roadFleetReadiness', 'roadAttemptCount',
  'roadAcceptedCount', 'roadSkippedCount', 'roadPreparationSearch',
  'roadPreparationMix', 'roadPreparationEta',
  'roadPreparationAdvice', 'roadPreparationSavedNote', 'roadPreparationActions',
  'pauseRoadButton', 'stopRoadButton', 'transferStats', 'downloadSpeedGroup', 'downloadSpeed', 'downloadElapsed',
  'downloadEtaGroup', 'downloadEta', 'transferHelp', 'routeDetails', 'lastPreparation',
  'manageRoadStorageButton', 'settingsStorageButton', 'roadStorageDialog', 'closeStorageButton',
  'storageUsed', 'storageFree', 'storageBar', 'storageCategories', 'storageNote',
  'storageDialogTotal', 'storageDialogFree', 'storageDialogBar', 'storageDialogCategories',
  'storageAreas', 'storageAreasLabel', 'storageFeedback', 'clearDownloadsButton',
  'clearMapsButton', 'clearAllRoadsButton',
  'deviceCount', 'movingCount', 'parkedCount', 'targetValue', 'startButton',
  'roadStartHelp', 'roadStartHelpText', 'openRoadSetupButton',
  'stopButton', 'exportButton', 'runtimeStatus', 'runtimeStatusText',
  'onlineMetric', 'onlineTotal', 'onlineProgress', 'onlinePercent',
  'connectedMetric', 'connectionSubtext', 'packetRateMetric', 'packetTotalMetric',
  'bandwidthMetric', 'bytesTotalMetric', 'reconnectMetric', 'backoffMetric',
  'errorMetric', 'malformedMetric', 'elapsedMetric', 'memoryMetric',
  'loginMetric', 'locationMetric', 'heartbeatMetric', 'ackMetric',
  'terminalPanel', 'terminalOutput', 'terminalLineCount', 'openLogButton',
  'clearTerminalButton', 'expandTerminalButton', 'collapseTerminalButton',
  'minimizeButton', 'maximizeButton', 'maximizeIcon', 'closeButton',
  'appVersion', 'toast'
].map((id) => [id, document.getElementById(id)]));

let settings = null;
let running = false;
let busy = false;
let terminalLines = 0;
let toastTimer = null;
let preparingRoads = false;
let preparingForFleet = false;
let roadPreparationEnabled = false;
let localRouterReady = false;
let roadPackInventory = null;
let roadCoverageResult = null;
let roadCoverageError = null;
let roadSelectionValid = false;
let roadCoverageRequest = 0;
let roadCoverageTimer = null;
let preparationStopRequested = false;
let useSavedRoutesAfterPause = false;
let roadRetryTimer = null;
let pausePending = false;
let progressUpdatedAt = 0;
let storageRequest = 0;
let roadStorage = null;
let readingStorage = false;
let clearingStorage = false;
let roadRadiusEdited = false;
const emptyRoadPreparation = { state: 'idle', status: null, stage: null, phase: null,
  routeCount: 0, targetRouteCount: 2000, attempts: 0, accepted: 0, rejected: 0,
  estimatedRemainingMs: null, composition: null };
let roadPreparation = { ...emptyRoadPreparation };

function calculateComposition() {
  const total = clampInteger(elements.deviceCount.value, 1, 50_000, 100);
  const moving = Math.ceil(total * 0.25);
  elements.movingCount.textContent = formatInteger(moving);
  elements.parkedCount.textContent = formatInteger(total - moving);
  elements.onlineTotal.textContent = `/ ${formatInteger(total)}`;
}

function updateRoadForm() {
  const realRoad = elements.movementModeInput.value === 'real-road';
  elements.settingsForm.dataset.realRoad = String(realRoad);
  elements.saveSettingsButton.textContent = realRoad ? 'Save and prepare roads' : 'Save settings';
  elements.roadSaveHint.hidden = !realRoad;
  const multiple = Boolean(elements.roadRegionsInput.value.trim());
  const compact = Number(elements.roadRadiusInput.value) <= 10;
  elements.roadRegionalOption.hidden = !realRoad || (!multiple && !compact);
  if (elements.roadRegionalOption.hidden) elements.roadRegionalInput.checked = false;
  if (!realRoad) return;
  const area = multiple ? 'The regions below override the base coordinates.' : 'The base coordinates center the map.';
  const source = elements.roadRegionalInput.checked
    ? 'This build uses a full Geofabrik regional map.'
    : !multiple && !compact
      ? 'Geofabrik regional maps can take several GB. Choose 10 km or less for a smaller download.'
      : 'Up to 10 km, the app sends approximate map bounds to Overpass for nearby roads. Larger regions use Geofabrik maps, which can take several GB.';
  elements.roadSaveHint.textContent = `${area} Saving reuses verified routes or downloads missing OpenStreetMap data. ${source}`;
}

function fillSettingsForm(value) {
  elements.hostInput.value = value.host;
  elements.portInput.value = value.port;
  elements.latitudeInput.value = value.baseLatitude;
  elements.longitudeInput.value = value.baseLongitude;
  elements.connectionRateInput.value = value.connectionRatePerSecond;
  elements.logDetailInput.value = value.logDetail;
  elements.movementModeInput.value = value.movementMode || 'synthetic';
  elements.scenarioSeedInput.value = value.scenarioSeed || 'default';
  elements.roadRadiusInput.value = value.road?.radiusKm ?? 5;
  roadRadiusEdited = false;
  elements.roadDiversityGateInput.checked = value.road?.requireEnterpriseDiversityGate !== false;
  elements.roadRegionsInput.value = value.road?.regionMode === 'multi'
    ? JSON.stringify(value.road.regions, null, 2) : '';
  elements.roadRegionalInput.checked = false;
  updateRoadForm();
}

function applySettings(value) {
  settings = value;
  fillSettingsForm(value);
  elements.deviceCount.value = value.deviceCount;
  elements.targetValue.textContent = `${value.host}:${value.port}`;
  calculateComposition();
  elements.roadMaintenanceDetails.hidden = true;
  elements.roadInlineStatus.hidden = value.movementMode !== 'real-road';
  if (value.movementMode === 'real-road' && !preparingRoads) void refreshRoadStorage();
  elements.roadRegionSummary.textContent = value.road?.regionMode === 'multi'
    ? `${value.road.regions.length} saved regions`
    : `${value.baseLatitude}, ${value.baseLongitude} · ${elements.roadRadiusInput.value} km radius`;
  resetRoadCoverage();
  if (!preparingRoads) roadPreparation = { ...emptyRoadPreparation };
  roadPackInventory = null;
  localRouterReady = false;
  setControls();
}

function readSettingsForm() {
  const regionsText = elements.roadRegionsInput.value.trim();
  let regions = [];
  if (regionsText) {
    try { regions = JSON.parse(regionsText); }
    catch { throw new Error('Multiple regions must be a valid JSON array'); }
  }
  return {
    host: elements.hostInput.value.trim(),
    port: Number(elements.portInput.value),
    baseLatitude: Number(elements.latitudeInput.value),
    baseLongitude: Number(elements.longitudeInput.value),
    connectionRatePerSecond: Number(elements.connectionRateInput.value),
    logDetail: elements.logDetailInput.value,
    deviceCount: clampInteger(elements.deviceCount.value, 1, 50_000, 100),
    movementMode: elements.movementModeInput.value,
    scenarioSeed: elements.scenarioSeedInput.value.trim(),
    road: {
      ...settings.road,
      regionMode: regionsText ? 'multi' : 'single',
      radiusKm: Number(elements.roadRadiusInput.value),
      regions,
      requireEnterpriseDiversityGate: elements.roadDiversityGateInput.checked
    }
  };
}

function showSettings() {
  if (!settings || running || busy || preparingRoads) return;
  elements.settingsModal.hidden = false;
  requestAnimationFrame(() => elements.hostInput.focus());
}

function hideSettings() {
  if (busy) return;
  elements.settingsModal.hidden = true;
  if (settings) fillSettingsForm(settings);
}

function showRoadMaintenance() {
  if (running || busy || preparingRoads) return;
  showSettings();
}

function setStatus(status, message) {
  elements.runtimeStatus.className = `runtime-status ${status}`;
  const labels = {
    idle: 'Ready',
    starting: 'Starting…',
    running: 'Transmitting',
    stopping: 'Stopping…'
  };
  elements.runtimeStatusText.textContent = message || labels[status] || status;
}

const roadStorageGroups = { downloads: 'Downloads', maps: 'Maps', routes: 'Routes', checkpoints: 'Positions' };

function updateStorageControls() {
  const locked = running || busy || preparingRoads || readingStorage || clearingStorage || !roadStorage;
  elements.clearDownloadsButton.disabled = locked || !roadStorage.downloads.files;
  elements.clearMapsButton.disabled = locked || !(roadStorage.maps.files + roadStorage.downloads.files);
  elements.clearAllRoadsButton.disabled = locked || !roadStorage.files;
  elements.closeStorageButton.disabled = clearingStorage;
}

function storageFeedback(message, error = false) {
  elements.storageFeedback.textContent = message;
  elements.storageFeedback.dataset.error = String(error);
}

function displayRoadStorage(inventory) {
  roadStorage = inventory;
  const { bytes, files, freeBytes, areas, areasTruncated, skipped } = inventory;
  const free = Number.isFinite(freeBytes) ? `${formatBytes(freeBytes)} free on disk` : 'Free space unavailable';
  elements.storageFree.textContent = elements.storageDialogFree.textContent = free;
  elements.storageUsed.textContent = elements.storageDialogTotal.textContent = formatBytes(bytes);
  elements.storageNote.textContent = skipped ? 'Some files could not be measured.'
    : preparingRoads ? 'Disk usage at last check. Open Manage to refresh.'
      : files ? `${formatInteger(files)} local file${files === 1 ? '' : 's'} · All areas` : 'No offline road data saved.';
  for (const [bar, legend] of [[elements.storageBar, elements.storageCategories],
    [elements.storageDialogBar, elements.storageDialogCategories]]) {
    bar.replaceChildren();
    legend.replaceChildren();
    for (const [key, label] of Object.entries(roadStorageGroups)) {
      const group = inventory[key];
      const segment = document.createElement('span');
      segment.dataset.group = key;
      segment.style.width = bytes > 0 ? `${100 * group.bytes / bytes}%` : '0%';
      bar.append(segment);
      const row = document.createElement('div');
      const dot = document.createElement('i');
      dot.dataset.group = key;
      const amount = document.createElement('strong');
      amount.textContent = formatBytes(group.bytes);
      row.title = `${formatInteger(group.files)} files · ${formatInteger(group.bytes)} bytes`;
      row.append(dot, label, amount);
      legend.append(row);
    }
  }
  elements.storageAreasLabel.textContent = areasTruncated ? 'Recent saved areas' : `Saved areas (${areas.length})`;
  elements.storageAreas.replaceChildren();
  for (const area of areas) {
    const row = document.createElement('li');
    const coords = `${area.centerLatitude.toFixed(4)}, ${area.centerLongitude.toFixed(4)}`;
    row.textContent = [coords, area.radiusKm ? `${area.radiusKm} km` : '',
      area.graphReady ? 'Map built' : '', area.routeCount ? `${formatInteger(area.routeCount)} routes` : '']
      .filter(Boolean).join(' · ');
    elements.storageAreas.append(row);
  }
  if (!areas.length) elements.storageAreas.textContent = 'No saved maps or routes found.';
  updateStorageControls();
}

async function refreshRoadStorage() {
  if (!api?.getRoadStorage || clearingStorage) return;
  const request = ++storageRequest;
  readingStorage = true;
  updateStorageControls();
  storageFeedback('Checking local files…');
  try {
    const inventory = await api.getRoadStorage();
    if (request !== storageRequest) return;
    displayRoadStorage(inventory);
    storageFeedback(running || preparingRoads
      ? 'Stop transmission and road preparation before clearing data.'
      : inventory.skipped ? 'Some files could not be measured. Totals may be incomplete.'
        : 'You’ll be asked to confirm before files are removed.');
  } catch {
    if (request !== storageRequest) return;
    roadStorage = null;
    elements.storageUsed.textContent = elements.storageDialogTotal.textContent = 'Unavailable';
    elements.storageFree.textContent = elements.storageDialogFree.textContent = '';
    elements.storageNote.textContent = 'Open Manage to retry.';
    for (const target of [elements.storageBar, elements.storageCategories, elements.storageDialogBar,
      elements.storageDialogCategories, elements.storageAreas]) target.replaceChildren();
    elements.storageAreasLabel.textContent = 'Saved areas';
    storageFeedback('Could not read offline storage. Reopen this window to retry.', true);
  } finally {
    if (request === storageRequest) {
      readingStorage = false;
      updateStorageControls();
    }
  }
}

async function clearRoadData(scope) {
  if (running || busy || preparingRoads || clearingStorage || readingStorage || !roadStorage) return;
  clearingStorage = true;
  busy = true;
  setControls();
  storageFeedback('Waiting for confirmation…');
  try {
    const result = await api.clearRoadStorage(scope);
    displayRoadStorage(result.storage);
    if (result.canceled) {
      storageFeedback('Your offline data was kept.');
      return;
    }
    settings = result.settings;
    if (scope === 'all') {
      roadPreparation = { ...emptyRoadPreparation };
      roadPackInventory = null;
    }
    await refreshRoadCoverage();
    storageFeedback(`Cleanup complete. ${formatBytes(result.storage.bytes)} of road data remains.`);
  } catch (error) {
    clearingStorage = false;
    await refreshRoadStorage();
    await refreshRoadCoverage();
    storageFeedback(error.message || 'Could not clear all requested files. Check the remaining data.', true);
  } finally {
    busy = false;
    clearingStorage = false;
    setControls();
  }
}

function openRoadStorage() {
  elements.roadStorageDialog.showModal();
  return refreshRoadStorage();
}

elements.manageRoadStorageButton.addEventListener('click', openRoadStorage);
elements.settingsStorageButton.addEventListener('click', openRoadStorage);
elements.closeStorageButton.addEventListener('click', () => elements.roadStorageDialog.close());
elements.roadStorageDialog.addEventListener('cancel', (event) => {
  if (clearingStorage) event.preventDefault();
});
elements.clearDownloadsButton.addEventListener('click', () => clearRoadData('downloads'));
elements.clearMapsButton.addEventListener('click', () => clearRoadData('maps'));
elements.clearAllRoadsButton.addEventListener('click', () => clearRoadData('all'));

function preparationStage(value) {
  const stage = value?.stage;
  if (['map', 'download', 'map-data'].includes(stage)) return 'map';
  if (['graph', 'road-graph'].includes(stage)) return 'graph';
  if (['routes', 'route', 'catalog', 'saving', 'complete'].includes(stage)) return 'routes';
  if (['map-index', 'map-select', 'download', 'downloaded'].includes(value?.phase)) return 'map';
  if (['clip', 'clipped', 'merge', 'merged', 'build', 'graph-ready'].includes(value?.phase)) return 'graph';
  if (['cache', 'request', 'rejected', 'accepted', 'saved', 'blocked'].includes(value?.phase)) return 'routes';
  return null;
}

function preparationLabel(value, stage) {
  if (preparationStopRequested && preparingRoads) return preparationStopRequested === 'stop'
    ? 'Stopping and saving verified work…' : 'Canceling preparation…';
  if (preparingRoads && value.state === 'paused') return 'Paused. Resume to continue from here.';
  if (preparingRoads && value.phase === 'download' && value.transfer?.resumedBytes > 0) {
    return `Resumed ${value.transfer.extractName || 'download'} from ${formatBytes(value.transfer.resumedBytes)}.`;
  }
  if (preparingRoads && retrySecondsRemaining(value) > 0) {
    return `A temporary road-engine error occurred. Retrying in ${retrySecondsRemaining(value)} seconds; saved routes remain available.`;
  }
  if (!preparingRoads) {
    if (value.state === 'ready') return 'The optional route-library goal is complete.';
    if (value.state === 'usable') return 'Verified routes are saved on this computer.';
    if (value.state === 'stopped') {
      if (value.transfer?.resumable && !value.transfer.complete) return 'Stopped. The partial map is saved. Resume will check the server copy first.';
      if (value.transfer && !value.transfer.complete) return 'Stopped. This map downloads from the beginning next time.';
      return 'Stopped. Completed maps and verified routes are saved locally.';
    }
    if (value.state === 'canceled') return value.resumeAvailable === false
      ? 'Canceled. Completed maps and verified routes are saved locally.' : 'Build paused. Verified routes are saved locally.';
    if (value.state === 'interrupted') return 'The previous build was interrupted. Continue from saved routes.';
    if (value.state === 'failed') return preparationReason(value) || 'The route build stopped after an error.';
    if (value.status === 'candidates-exhausted') return 'Search finished before reaching the optional library goal. Verified routes remain saved.';
    if (value.status === 'search-stalled') {
      return `Search paused after ${formatInteger(value.attemptsSinceAccepted || 500)} attempts without a new verified route.`;
    }
    if (value.status === 'request-limit') return 'This build pass reached its attempt limit.';
    if (value.state === 'blocked') return preparationReason(value) || 'The route build needs attention.';
    if (value.routeCount > 0) return 'Saved routes are available. Check fleet capacity, or continue expanding the library.';
    return 'Download roads for the saved region and build a local route library.';
  }
  if (value.phase === 'rejected') {
    return value.reason === 'overlapping-corridor'
      ? 'Skipped an overlapping route; searching for a distinct road path.'
      : 'Skipped an unusable route; searching for another path.';
  }
  if (value.phase === 'accepted') return 'Verified a distinct route on the local road graph.';
  if (value.phase === 'saved') return 'Saved newly verified routes to the local library.';
  if (value.phase === 'cache') return 'Checking saved routes before continuing.';
  if (value.phase === 'request') return 'Verifying a driving route against local road data.';
  if (value.phase === 'blocked') return preparationReason(value) || 'Waiting for the road engine to recover.';
  if (stage === 'map') return value.message || 'Finding and downloading the regional OpenStreetMap extract.';
  if (stage === 'graph') return value.message || 'Building a local routing graph for the saved region.';
  return value.message || 'Starting local route preparation…';
}

function formatApproximateTime(milliseconds) {
  if (milliseconds < 60_000) return `${Math.max(1, Math.ceil(milliseconds / 1000))} sec`;
  const minutes = Math.max(1, Math.round(milliseconds / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hr`;
  return `${Math.round(hours / 24)} days`;
}

function retrySecondsRemaining(value) {
  if (!value?.retryAt) return 0;
  const retryAt = typeof value.retryAt === 'number' ? value.retryAt : Date.parse(value.retryAt);
  return Number.isFinite(retryAt) ? Math.max(0, Math.ceil((retryAt - Date.now()) / 1000)) : 0;
}

function preparationReason(value) {
  const reason = value?.reason;
  return ({ 'provider-unavailable': 'The local road engine is temporarily unavailable.',
    'road-attributes-unavailable': 'Road-class verification is temporarily unavailable.',
    'graph-changed': 'The road graph changed during preparation. Continue using the current graph.',
    'rate-limited': 'The routing source has asked the app to slow down.',
    'BUDGET_EXHAUSTED': 'The request budget for this pass was reached.' })[reason] || reason || '';
}

function scheduleRoadRetryTick() {
  clearTimeout(roadRetryTimer);
  if (!preparingRoads || roadPreparation.state === 'paused') return;
  roadRetryTimer = setTimeout(() => {
    renderRoadPreparation();
    scheduleRoadRetryTick();
  }, 1000);
  roadRetryTimer.unref?.();
}

function catalogRouteCount(packs, selectedDigests) {
  const selected = new Set(selectedDigests || []);
  const latestByRegion = new Map();
  for (const pack of packs || []) {
    if (pack.integrity === 'corrupt' || !selected.has(pack.digest)) continue;
    const current = latestByRegion.get(pack.regionId);
    if (!current || pack.routeCount > current.routeCount) latestByRegion.set(pack.regionId, pack);
  }
  return [...latestByRegion.values()].reduce((total, pack) => total + (pack.routeCount || 0), 0);
}

function renderTransfer(value, stage, paused) {
  const file = value.transfer;
  const downloading = preparingRoads && stage === 'map' && file && value.phase === 'download';
  const stopped = !preparingRoads && value.state === 'stopped' && file?.resumable && !file.complete;
  const showFile = downloading || stopped || (stage === 'map' && file?.complete);
  const activeMs = preparingRoads && !paused && progressUpdatedAt ? Math.max(0, Date.now() - progressUpdatedAt) : 0;
  const total = file?.totalBytes || file?.estimatedTotalBytes || 0;
  const approximate = !file?.totalBytes && total > 0;
  const exceeded = approximate && file.bytes >= total;
  const measured = showFile && total > 0 && !exceeded;
  elements.roadStageProgress.hidden = !stopped && (!preparingRoads || stage === 'routes' || !stage);
  elements.lastPreparation.hidden = preparingRoads || !(value.elapsedMs > 0);
  if (!elements.lastPreparation.hidden) {
    const received = file?.complete ? ` · Last file ${formatBytes(file.bytes)}${file.decoded ? ' uncompressed' : ''}` : '';
    elements.lastPreparation.textContent = `Last run ${formatDuration(value.elapsedMs)}${received}`;
  }
  if (!elements.roadStageProgress.hidden) {
    let label = stage === 'graph' ? 'Building routing graph' : 'Looking for map data';
    let text = 'Working…';
    let percent = null;
    if (showFile) {
      const part = file.sourceCount > 1 ? `File ${file.sourceIndex} of ${file.sourceCount} · ` : '';
      const size = measured ? ` of ${approximate ? '≈' : ''}${formatBytes(total)}` : ' received';
      label = `${part}${formatBytes(file.bytes)}${size}${file.decoded ? ' · Uncompressed' : ''}`;
      if (measured) {
        percent = Math.min(100, Math.floor(100 * file.bytes / total));
        text = `${approximate ? '≈' : ''}${percent}%`;
      } else text = exceeded ? 'Estimate exceeded' : 'Size unknown';
    }
    elements.roadStageProgress.dataset.indeterminate = String(!measured && !stopped);
    elements.roadStageProgressLabel.textContent = label;
    elements.roadStageProgressValue.textContent = text;
    elements.roadStageBar.style.width = measured ? `${percent}%` : '';
    elements.roadStageTrack.setAttribute('aria-valuetext', `${label} · ${text}`);
    if (measured) {
      elements.roadStageTrack.setAttribute('aria-valuemax', '100');
      elements.roadStageTrack.setAttribute('aria-valuenow', String(percent));
    } else elements.roadStageTrack.removeAttribute('aria-valuenow');
  }
  elements.transferStats.hidden = !preparingRoads;
  elements.downloadSpeedGroup.hidden = !downloading;
  elements.downloadEtaGroup.hidden = !downloading;
  elements.downloadElapsed.textContent = formatDuration((value.elapsedMs || 0) + activeMs);
  const current = !paused && activeMs < 15000 && !preparationStopRequested;
  elements.downloadSpeed.textContent = current && file?.bytesPerSecond > 0 ? `${formatBytes(file.bytesPerSecond)}/s` : '—';
  elements.downloadEta.textContent = !current || exceeded || !total ? '—'
    : file?.etaMs > 0 ? `≈${formatApproximateTime(file.etaMs)}` : file?.bytes >= total ? 'Finishing…' : 'Estimating…';
  elements.transferHelp.hidden = !preparingRoads || Boolean(preparationStopRequested);
  elements.transferHelp.textContent = downloading
    ? (file.resumable ? 'Stop keeps this file for resume if the server copy matches. Cancel discards the partial file.'
      : 'Pause keeps your place in this session. Stop or Cancel discards the unfinished file.')
    : 'Stop keeps verified work for later. Cancel ends the job. Completed maps and verified routes stay saved.';
  if (downloading && !file.resumable && !value.canPause) {
    elements.transferHelp.textContent = 'Pause becomes available when the server starts sending roads.';
  }
}

function renderRoadPreparation() {
  const visible = settings?.movementMode === 'real-road';
  elements.roadPreparationPanel.hidden = !visible;
  if (!visible) return;
  const value = roadPreparation;
  const paused = preparingRoads && value.state === 'paused';
  const state = preparingRoads ? paused ? 'paused' : 'running' : value.state || 'idle';
  const stage = !preparingRoads && value.transfer && !value.transfer.complete
    ? 'map' : preparationStage(value);
  const routeCount = Math.max(0, Number(value.routeCount) || 0);
  const savedRouteCount = Math.max(0, Number(value.savedRouteCount ?? (preparingRoads ? 0 : routeCount)) || 0);
  const fleetCheck = preparingForFleet && value.minimumUsableRouteCount > 0;
  const target = fleetCheck ? value.minimumUsableRouteCount : Math.max(1, Number(value.targetRouteCount) || 2000);
  const percent = Math.min(100, Math.floor(routeCount / target * 100));
  const selectedPacks = settings.road?.selectedRoutePackDigests || [];
  const fleetReady = !preparingRoads && selectedPacks.length > 0 && roadStartBlocker() === null;
  const fleetChecked = !preparingRoads && selectedPacks.length > 0 &&
    roadCoverageResult && roadSelectionValid;
  elements.roadPreparationPanel.dataset.state = fleetReady ? 'ready' : state;
  elements.roadPreparationPanel.dataset.compact = String(fleetReady && !value.selectionError &&
    !['failed', 'blocked', 'interrupted', 'canceled', 'stopped'].includes(state));
  elements.roadPreparationBadge.textContent = fleetReady ? 'Ready to transmit' : preparingRoads
    ? preparationStopRequested ? 'Stopping' : paused ? 'Paused'
      : retrySecondsRemaining(value) > 0 ? 'Retrying'
        : ({ map: 'Downloading', graph: 'Building graph', routes: 'Verifying routes' })[stage] || 'Starting'
    : ({ ready: 'Goal reached', usable: fleetChecked ? 'More coverage needed' : 'Checking fleet', stopped: 'Stopped', canceled: value.resumeAvailable === false ? 'Canceled' : 'Paused',
      interrupted: 'Interrupted', blocked: 'Needs attention', failed: 'Error',
      incomplete: 'Routes saved' })[state] || (routeCount ? 'Routes saved' : 'Not started');
  const stageOrder = ['map', 'graph', 'routes'];
  for (const [index, element] of [elements.roadMapStep, elements.roadGraphStep, elements.roadRoutesStep].entries()) {
    const currentIndex = stageOrder.indexOf(stage);
    element.dataset.state = fleetReady || state === 'ready' ? 'done' : currentIndex < 0 ? '' : index < currentIndex
      ? 'done' : index === currentIndex && preparingRoads ? 'active' : '';
  }
  const detail = preparationLabel(value, stage);
  if (elements.preparationProgress.textContent !== detail) elements.preparationProgress.textContent = detail;
  elements.roadTargetProgress.hidden = stage !== 'routes' || (preparingForFleet && !fleetCheck);
  elements.roadFleetReadiness.hidden = preparingRoads && stage !== 'routes';
  elements.routeDetails.hidden = preparingRoads ? stage !== 'routes' : !value.attempts;
  renderTransfer(value, stage, paused);
  elements.roadTargetLabel.textContent = fleetCheck ? 'First fleet check' : 'Optional library goal';
  elements.roadRouteCount.textContent = fleetCheck && routeCount > target
    ? `${formatInteger(routeCount)} verified` : `${formatInteger(routeCount)} / ${formatInteger(target)}`;
  elements.roadRouteBar.style.width = `${percent}%`;
  elements.roadRouteTrack.setAttribute('aria-valuemax', String(target));
  elements.roadRouteTrack.setAttribute('aria-valuenow', String(Math.min(routeCount, target)));
  elements.roadRoutePercent.textContent = fleetCheck
    ? routeCount >= target ? 'Checking coverage and adding routes as needed.' : `${percent}% toward the first fleet check`
    : `${percent}% of optional goal · transmission can start sooner when saved routes support this fleet`;
  const coverage = roadCoverageResult;
  if (preparingRoads) {
    const saved = savedRouteCount > 0 ? `${formatInteger(savedRouteCount)} routes saved locally. ` : '';
    elements.roadFleetReadiness.textContent = saved + (preparingForFleet
      ? 'Preparation stops automatically once verified routes support this fleet.'
      : 'Stop and check routes to test the saved fleet capacity.');
  } else if (fleetReady && coverage) {
    elements.roadFleetReadiness.textContent = `Ready for this fleet: ${formatInteger(coverage.requestedMoving || 0)} moving and ${formatInteger(coverage.requestedParked || 0)} parked vehicles. ${formatInteger(coverage.distinctRouteCount || 0)} distinct routes available locally.`;
  } else if (selectedPacks.length > 0 && coverage && roadSelectionValid) {
    elements.roadFleetReadiness.textContent = `Selected routes support ${formatInteger(coverage.usableMovingCapacityEstimate || 0)} / ${formatInteger(coverage.requestedMoving || 0)} moving and ${formatInteger(coverage.parkedPositionCapacity || 0)} / ${formatInteger(coverage.requestedParked || 0)} parked vehicles. ` +
      (!hasRoadCapacity(coverage) ? 'Add routes or lower the device count to start.'
        : `Route diversity still needs work: ${coverage.deficits?.[0] || 'add more distinct routes'}.`);
  } else if (routeCount > 0) {
    elements.roadFleetReadiness.textContent = !coverage
      ? 'Checking selected routes against this fleet…'
      : 'Prepare routes to verify the saved library for this area and fleet.';
  } else {
    elements.roadFleetReadiness.textContent = 'Transmission becomes available once verified routes support every vehicle.';
  }
  elements.roadFleetReadiness.dataset.state = fleetReady ? 'ready' : 'pending';
  elements.roadAttemptCount.textContent = formatInteger(value.attempts || 0) +
    (Number.isInteger(value.attemptBudget) && value.attemptBudget > 0 ? ` / ${formatInteger(value.attemptBudget)}` : '');
  elements.roadAcceptedCount.textContent = formatInteger(value.accepted || 0);
  elements.roadSkippedCount.textContent = formatInteger(value.rejected || 0);
  const metricsQualifier = preparingRoads ? 'this run' : 'last run';
  for (const [element, label] of [
    [elements.roadAttemptCount, 'Attempts'], [elements.roadAcceptedCount, 'Verified'],
    [elements.roadSkippedCount, 'Skipped']]) {
    element.previousElementSibling.textContent = `${label} ${metricsQualifier}`;
  }
  const searchDetails = [];
  if (Number.isInteger(value.planningRound) && value.planningRound > 0) {
    searchDetails.push(`Search round ${formatInteger(value.planningRound)}` +
      (Number.isInteger(value.planningRoundLimit) && value.planningRoundLimit > 0
        ? ` of ${formatInteger(value.planningRoundLimit)}` : ''));
  }
  if (Number.isInteger(value.remainingCandidates) && value.remainingCandidates >= 0) {
    searchDetails.push(`${formatInteger(value.remainingCandidates)} unused combinations remain in this round`);
  } else if (Number.isInteger(value.candidateCount) && value.candidateCount > 0) {
    searchDetails.push(`${formatInteger(value.candidateCount)} combinations planned`);
  }
  if (Number.isInteger(value.savedRouteCount) && value.savedRouteCount < routeCount) {
    searchDetails.push(`${formatInteger(value.savedRouteCount)} saved locally; new routes save at the next checkpoint`);
  }
  if (preparingRoads && Number.isInteger(value.attemptsSinceAccepted) &&
      value.attemptsSinceAccepted >= 50) {
    searchDetails.push(`${formatInteger(value.attemptsSinceAccepted)} attempts since the last new route`);
  }
  elements.roadPreparationSearch.hidden = searchDetails.length === 0;
  elements.roadPreparationSearch.textContent = searchDetails.join(' · ');

  const composition = value.composition;
  const largestRadius = settings.road.regionMode === 'multi'
    ? Math.max(...settings.road.regions.map((region) => region.radiusKm)) : settings.road.radiusKm;
  elements.roadPreparationMix.hidden = preparingForFleet || !composition || target < 100;
  if (composition && target >= 100) {
    elements.roadPreparationMix.textContent = `Optional library mix · City ${formatInteger(composition.cityRoutes || 0)}/${formatInteger(Math.ceil(target * .4))}` +
      (largestRadius > 10 ? ` · Suburban/regional ${formatInteger(composition.regionalRoutes || 0)}/${formatInteger(Math.ceil(target * .15))}` : '') +
      (largestRadius >= 50 ? ` · Intercity ${formatInteger(composition.intercityRoutes || 0)}/${formatInteger(Math.ceil(target * .05))}` : '');
  }

  elements.roadPreparationEta.hidden = !preparingRoads || stage !== 'routes' || paused;
  const estimate = Number(value.estimatedRemainingMs);
  if (preparingRoads && retrySecondsRemaining(value) > 0) {
    elements.roadPreparationEta.textContent = `Automatic retry in ${retrySecondsRemaining(value)} seconds` +
      (Number.isInteger(value.retryAttempt) && Number.isInteger(value.maxRetryAttempts)
        ? ` · attempt ${value.retryAttempt} of ${value.maxRetryAttempts}` : '') + '.';
  } else if (preparingForFleet && stage === 'routes') {
    elements.roadPreparationEta.textContent = 'The number of routes needed depends on road coverage and available parking positions.';
  } else if (preparingRoads && routeCount >= target) {
    elements.roadPreparationEta.textContent = 'Optional route count met. Time to complete its road mix cannot be estimated yet.';
  } else if (preparingRoads && stage === 'routes' && Number.isFinite(estimate) && estimate > 0) {
    elements.roadPreparationEta.textContent = `Estimated time to optional library goal: about ${formatApproximateTime(estimate)} at the current verified-route rate. This can change.`;
  } else if (preparingRoads && stage === 'routes') {
    elements.roadPreparationEta.textContent = (value.attempts || 0) >= 50 && (value.accepted || 0) < 3
      ? 'Time remaining: cannot estimate from the current route yield.'
      : 'Time remaining: estimating after more routes are verified…';
  } else if (preparingForFleet) {
    elements.roadPreparationEta.textContent = 'After preparation, transmission uses the saved routes offline.';
  } else if (preparingRoads) {
    elements.roadPreparationEta.textContent = 'Route estimate will appear after map and graph preparation.';
  } else {
    elements.roadPreparationEta.textContent = state === 'ready' ? 'Optional library goal completed.'
      : ['candidates-exhausted', 'search-stalled'].includes(value.status)
        ? 'Time remaining: no reliable estimate for this road region.'
        : 'Time remaining: unavailable while the build is stopped.';
  }

  let advice = '';
  if (!preparingRoads && value.selectionError) {
    advice = `Could not select saved routes. ${value.selectionError}. Retry preparation or check your road settings.`;
  } else if (!preparingRoads && value.status === 'candidates-exhausted') {
    advice = `${value.statusDetail || 'All available combinations for this road graph were checked.'} ${fleetReady ? 'Current saved routes remain ready for transmission. ' : ''}Change the base point or radius in Settings to search a different road area.`;
  } else if (!preparingRoads && value.status === 'search-stalled') {
    advice = `${value.statusDetail || 'The last search found no new distinct route after many attempts.'} ${fleetReady ? 'Current saved routes remain ready for transmission. ' : ''}Change the base point or radius in Settings before rebuilding.`;
  } else if (!preparingRoads && value.status === 'request-limit') {
    advice = 'This pass stopped at its attempt limit. Continue to search unused combinations; saved routes will not be rebuilt.';
  } else if (!preparingRoads && ['route-limit', 'geometry-limit'].includes(value.status)) {
    advice = 'The local catalog reached its storage limit. Review the saved region and route target before continuing.';
  } else if (!preparingRoads && ['failed', 'blocked', 'interrupted'].includes(state)) {
    advice = preparationReason(value) || 'Check the connection and available disk space, then retry. Routes already saved remain available.';
  } else if (!preparingRoads && routeCount >= target && state !== 'ready') {
    advice = 'The optional route count is met. Some route types still need more coverage. Check fleet readiness above.';
  }
  elements.roadPreparationAdvice.hidden = !advice;
  elements.roadPreparationAdvice.textContent = advice;
  elements.roadPreparationSavedNote.textContent = preparingRoads
    ? 'Route checks pause after the current operation finishes.'
    : 'Add routes later when needed. Selecting a newer pack assigns fresh road positions for the same IMEIs on the next run.';
}

function mergeRoadPreparation(progress, { restore = false } = {}) {
  if (!progress || typeof progress !== 'object') return;
  const next = { ...(restore ? emptyRoadPreparation : roadPreparation) };
  for (const [key, value] of Object.entries(progress)) {
    if (value !== undefined) next[key] = value;
  }
  if (progress.phase && progress.stage === undefined) {
    const inferredStage = preparationStage({ phase: progress.phase });
    if (inferredStage) next.stage = inferredStage;
  }
  if (restore && ['running', 'paused'].includes(next.state)) next.state = 'interrupted';
  if (Number.isFinite(progress.elapsedMs)) progressUpdatedAt = Date.now();
  if (next.state === 'canceled' && next.resumeAvailable === false) delete next.transfer;
  roadPreparation = next;
  renderRoadPreparation();
  scheduleRoadRetryTick();
}

function preparationResultState(status) {
  if (status === 'ready') return 'ready';
  if (status === 'usable') return 'usable';
  if (status === 'canceled' || status === 'stopped') return status;
  if (['candidates-exhausted', 'search-stalled', 'request-limit', 'incomplete'].includes(status)) return 'incomplete';
  if (['rate-limited', 'provider-unavailable', 'road-attributes-unavailable',
    'graph-changed', 'BUDGET_EXHAUSTED', 'PROVIDER_DISABLED', 'PROVIDER_COOLDOWN'].includes(status)) return 'blocked';
  return status ? 'blocked' : 'incomplete';
}

function needsRoadRegionChange() {
  return roadPreparation.resumeAvailable === false &&
    ['candidates-exhausted', 'search-stalled', 'route-limit', 'geometry-limit'].includes(roadPreparation.status);
}

function setControls() {
  updateStorageControls();
  const locked = running || busy || preparingRoads;
  const roadBlocker = roadStartBlocker();
  const fleetReady = settings?.movementMode === 'real-road' && roadBlocker === null;
  const needsRegionChange = needsRoadRegionChange();
  elements.deviceCount.disabled = locked;
  elements.settingsButton.disabled = locked;
  elements.editTargetButton.disabled = locked;
  elements.startButton.disabled = locked || Boolean(roadBlocker);
  elements.startButton.title = roadBlocker || '';
  elements.exportButton.disabled = busy;
  elements.stopButton.disabled = !running || busy;
  elements.routePackSelect.disabled = locked;
  elements.prepareRoadButton.disabled = locked || (!roadCoverageError && !roadPreparationEnabled && !needsRegionChange);
  elements.prepareRoadButton.hidden = preparingRoads;
  elements.roadPreparationActions.hidden = !preparingRoads;
  elements.cancelPreparationButton.hidden = !preparingRoads;
  const stopping = Boolean(preparationStopRequested) || roadPreparation.phase === 'complete';
  const paused = roadPreparation.state === 'paused';
  elements.pauseRoadButton.disabled = stopping || pausePending || !roadPreparation.canPause;
  elements.pauseRoadButton.textContent = paused ? 'Resume' : 'Pause';
  elements.pauseRoadButton.title = !roadPreparation.canPause ? 'Available during download and route checks' : '';
  elements.cancelPreparationButton.disabled = stopping;
  elements.stopRoadButton.disabled = stopping;
  elements.useSavedRoutesButton.hidden = !preparingRoads || preparationStage(roadPreparation) !== 'routes' ||
    Math.max(0, Number(roadPreparation.savedRouteCount) || 0) === 0;
  elements.useSavedRoutesButton.disabled = stopping;
  elements.stopRoadButton.hidden = !elements.useSavedRoutesButton.hidden;
  elements.saveSettingsButton.disabled = locked;
  elements.cancelSettingsButton.disabled = busy;
  elements.closeSettingsButton.disabled = busy;
  elements.roadStartHelp.hidden = !roadBlocker || preparingRoads || settings?.movementMode !== 'real-road';
  elements.roadStartHelpText.textContent = roadBlocker || '';
  elements.openRoadSetupButton.disabled = locked;
  elements.roadSetupHelp.textContent = roadSetupInstructions();
  let preparationAction = 'Build local routes';
  if (roadCoverageError) preparationAction = 'Retry road check';
  else if (needsRegionChange) preparationAction = 'Adjust road region';
  else if (roadPreparation.state === 'stopped') preparationAction = roadPreparation.transfer &&
    !roadPreparation.transfer.complete && !roadPreparation.transfer.resumable ? 'Restart download' : 'Resume preparation';
  else if (roadPreparation.state === 'canceled' && roadPreparation.resumeAvailable === false) preparationAction = 'Start preparation';
  else if (fleetReady && (roadPreparation.routeCount || 0) < (roadPreparation.targetRouteCount || 2000)) {
    preparationAction = 'Add more routes (optional)';
  } else if (['blocked', 'failed'].includes(roadPreparation.state)) preparationAction = 'Retry route build';
  else if (['canceled', 'interrupted'].includes(roadPreparation.state)) {
    preparationAction = (roadPreparation.routeCount || 0) > 0
      ? 'Continue route build' : 'Resume road preparation';
  } else if (roadPreparation.state === 'ready') preparationAction = 'Recheck route library';
  else if (!localRouterReady && (roadPreparation.routeCount || 0) === 0) {
    preparationAction = 'Download roads and build routes';
  } else if ((roadPreparation.routeCount || 0) > 0) preparationAction = 'Prepare routes for this fleet';
  elements.prepareRoadButton.textContent = preparationAction;
  if (settings?.movementMode === 'real-road') {
    const status = preparingRoads ? 'preparing'
      : roadCoverageError ? 'blocked'
        : !roadCoverageResult ? 'checking' : roadBlocker ? 'blocked' : 'ready';
    elements.roadInlineStatus.className = `road-inline-status ${status}`;
    if (!running && !busy) {
      setStatus(preparingRoads ? 'starting' : 'idle', {
        preparing: paused ? 'Preparation paused' : 'Preparing roads', checking: 'Checking roads', blocked: 'Road setup needed', ready: 'Ready'
      }[status]);
    }
    elements.roadInlineStatusText.textContent = {
      preparing: stopping ? 'Stopping preparation…' : 'Preparing local road routes…',
      checking: 'Checking local roads…',
      blocked: roadCoverageError ? 'Road data check failed' : 'Road routes need attention',
      ready: 'Ready to transmit with saved routes'
    }[status];
  }
  renderRoadPreparation();
}

function hasRoadCapacity(coverage) {
  return coverage.usableMovingCapacityEstimate >= coverage.requestedMoving &&
    coverage.parkedPositionCapacity >= coverage.requestedParked &&
    coverage.regions?.every((region) => region.capacity >= region.requestedMoving &&
      region.parkedPositionCapacity >= region.requestedParked);
}

function roadStartBlocker() {
  if (settings?.movementMode !== 'real-road') return null;
  const selected = settings.road?.selectedRoutePackDigests || [];
  if (roadCoverageError) return `Route library check failed: ${roadCoverageError}`;
  if (!roadCoverageResult) return 'Checking saved road routes before starting…';
  if (!selected.length || !roadSelectionValid) {
    if (!roadPreparationEnabled) return elements.roadSourceNote.textContent || 'The local road engine is unavailable.';
    return 'Prepare verified road routes for the saved area before starting.';
  }
  const coverage = roadCoverageResult;
  const requiredRegions = settings.road?.regions?.length || 1;
  if (selected.length !== requiredRegions || coverage.regions?.length !== requiredRegions ||
      !coverage.regions.every((region) => region.routeCount > 0)) {
    return 'Prepare verified road routes for every configured region.';
  }
  if (!hasRoadCapacity(coverage)) {
    return `Saved routes support ${formatInteger(coverage.usableMovingCapacityEstimate || 0)} / ${formatInteger(coverage.requestedMoving || 0)} moving and ${formatInteger(coverage.parkedPositionCapacity || 0)} / ${formatInteger(coverage.requestedParked || 0)} parked vehicles. Add routes or lower the device count.`;
  }
  if (settings.road?.requireEnterpriseDiversityGate && !coverage.ready) {
    return `Road diversity needs attention: ${coverage.deficits?.[0] || 'add more verified routes for this fleet'}`;
  }
  return null;
}

function roadSetupInstructions() {
  if (settings?.movementMode !== 'real-road') return '';
  const selected = settings.road?.selectedRoutePackDigests || [];
  if (selected.length > 0) return roadStartBlocker() || 'Verified route packs selected. Ready to transmit; you can add routes later.';
  if (roadPackInventory === null) return 'Checking the local route library…';
  if (roadPackInventory.some((pack) => pack.integrity !== 'corrupt')) {
    return 'Select one verified pack for each configured region. Routes stay pinned until you change the selection.';
  }
  if (roadPreparationEnabled) {
    if (localRouterReady) return 'Build a verified local road catalog from the saved region settings.';
    return 'No verified road routes are installed. Press Prepare road routes, then review the coverage result.';
  }
  return 'The bundled road engine is unavailable. Reinstall the Windows desktop app.';
}

function resetRoadCoverage() {
  clearTimeout(roadCoverageTimer);
  roadCoverageRequest += 1;
  roadCoverageResult = null;
  roadCoverageError = null;
  roadSelectionValid = false;
  roadPreparationEnabled = false;
}

async function refreshRoadCoverage() {
  if (!api || settings?.movementMode !== 'real-road') return;
  resetRoadCoverage();
  const request = roadCoverageRequest;
  setControls();
  try {
    const result = await api.getRoadCoverage({ deviceCount: Number(elements.deviceCount.value) });
    if (request !== roadCoverageRequest) return;
    roadPackInventory = result.packs || [];
    const selected = new Set(settings.road?.selectedRoutePackDigests || []);
    elements.routePackSelect.replaceChildren();
    if (roadPackInventory.length === 0) {
      const empty = document.createElement('option');
      empty.textContent = 'No prepared route packs';
      empty.disabled = true;
      elements.routePackSelect.append(empty);
    }
    for (const pack of roadPackInventory) {
      const option = document.createElement('option');
      option.value = pack.digest;
      option.textContent = pack.integrity === 'corrupt'
        ? `${pack.regionId} · corrupt pack · ${pack.digest.slice(0, 10)}`
        : `${pack.regionId} · ${pack.routeCount} routes · ${pack.digest.slice(0, 10)}`;
      option.disabled = pack.integrity === 'corrupt';
      option.selected = selected.has(pack.digest);
      elements.routePackSelect.append(option);
    }
    const coverage = result.coverage || {};
    roadCoverageResult = coverage;
    roadSelectionValid = result.selectionValid === true;
    elements.roadCoverage.textContent =
      `${coverage.distinctRouteCount || 0} distinct routes selected · moving capacity ${coverage.usableMovingCapacityEstimate || 0}/${coverage.requestedMoving || 0} · parked positions ≥50 m apart ${coverage.parkedPositionCapacity || 0}/${coverage.requestedParked || 0} · ${coverage.coveredZoneCount || 0}/${coverage.requiredZoneCount || 0} zones` +
      (coverage.deficits?.length ? ` · ${coverage.deficits[0]}` : '');
    elements.prepareRoadButton.title = result.preparationMessage || '';
    elements.roadSourceNote.textContent = result.preparationMessage || '';
    roadPreparationEnabled = result.preparationEnabled === true;
    localRouterReady = result.localRouterReady === true;
    elements.roadReadiness.textContent = roadStartBlocker() === null
      ? 'Ready for this fleet'
      : selected.size > 0 ? 'Fleet needs more coverage' : 'Select saved routes';
    if (!preparingRoads) {
      if (result.preparationStatus) {
        mergeRoadPreparation(result.preparationStatus, { restore: true });
      } else {
        const routeCount = catalogRouteCount(roadPackInventory,
          settings.road?.selectedRoutePackDigests);
        roadPreparation = { ...emptyRoadPreparation, state: routeCount ? 'incomplete' : 'idle', routeCount };
      }
    }
    setControls();
  } catch (error) {
    if (request !== roadCoverageRequest) return;
    roadPreparationEnabled = false;
    localRouterReady = false;
    roadCoverageError = error.message || 'Could not inspect route packs';
    roadSelectionValid = false;
    elements.roadReadiness.textContent = 'Coverage unavailable';
    elements.roadCoverage.textContent = roadCoverageError;
    elements.roadSourceNote.textContent = '';
    setControls();
  }
}

async function selectRoadPacks() {
  if (!api || !settings || running || busy || preparingRoads) return;
  busy = true;
  setControls();
  try {
    const digests = Array.from(elements.routePackSelect.selectedOptions, (option) => option.value);
    const previous = settings.road?.selectedRoutePackDigests || [];
    const changed = previous.length > 0 && previous.join('|') !== digests.join('|');
    if (changed && !window.confirm('Changing route packs starts fresh road positions for the same IMEIs. Continue?')) {
      await refreshRoadCoverage();
      return;
    }
    settings = await api.selectRoutePack(digests, { startFresh: changed });
    await refreshRoadCoverage();
  } catch (error) {
    showToast(error.message || 'Route pack selection failed', true);
    await refreshRoadCoverage();
  } finally {
    busy = false;
    setControls();
  }
}

async function prepareRoadRoutes({ preferRegional = false, stopAtUsableRouteCount } = {}) {
  if (!api || settings?.movementMode !== 'real-road' || running || busy || preparingRoads) return;
  const requestedDeviceCount = clampInteger(elements.deviceCount.value, 1, 50_000, 100);
  preparingForFleet = stopAtUsableRouteCount ?? (roadStartBlocker() !== null);
  preparingRoads = true;
  preparationStopRequested = false;
  useSavedRoutesAfterPause = false;
  progressUpdatedAt = Date.now();
  if (roadStorage) elements.storageNote.textContent = 'Disk usage at last check. Open Manage to refresh.';
  roadPreparation = { ...emptyRoadPreparation, state: 'running',
    preferRegional, stopAtUsableRouteCount: preparingForFleet,
    routeCount: roadPreparation.routeCount, savedRouteCount: roadPreparation.savedRouteCount,
    stage: 'map', phase: 'map-index', message: 'Finding map data for your saved region…',
    bytes: null, totalBytes: null };
  setControls();
  try {
    if (requestedDeviceCount !== settings.deviceCount) {
      settings = await api.saveSettings({ deviceCount: requestedDeviceCount });
      if (preparationStopRequested) {
        const status = preparationStopRequested === 'stop' ? 'stopped' : 'canceled';
        mergeRoadPreparation({ state: status, status, resumeAvailable: status === 'stopped' });
        return;
      }
    }
    const result = await api.prepareRoadRoutes({ source: 'local', targetRouteCount: 2000,
      stopAtUsableRouteCount: preparingForFleet, ...(preferRegional ? { preferRegional: true } : {}) });
    mergeRoadPreparation({ ...result, state: preparationResultState(result.status),
      stage: 'routes', phase: result.status, estimatedRemainingMs: null,
      bytes: null, totalBytes: null });
    settings = await api.getSettings();
    const packDigests = result.packDigests || [];
    const configuredRegions = settings.road?.regions?.length || 1;
    let selectionError = null;
    let newPackSelected = false;
    if (preparationStopRequested !== 'cancel' && packDigests.length === configuredRegions &&
        (settings.road?.selectedRoutePackDigests || []).join('|') !== packDigests.join('|')) {
      try {
        const replacesSelectedPack = (settings.road?.selectedRoutePackDigests || []).length > 0;
        settings = await api.selectRoutePack(packDigests, {
          startFresh: replacesSelectedPack
        });
        newPackSelected = replacesSelectedPack;
      } catch (error) {
        selectionError = error.message || 'Automatic route pack selection failed';
      }
    }
    applySettings(settings);
    await refreshRoadCoverage();
    if (selectionError) mergeRoadPreparation({ selectionError });
    if (useSavedRoutesAfterPause && !selectionError) {
      showToast(roadStartBlocker() === null
        ? 'Saved routes are ready. You can start transmission now.'
        : 'Saved routes were checked. Add routes or lower the device count to support this fleet.');
    } else if (newPackSelected && !selectionError) {
      showToast('More routes selected. Vehicle road positions will be reassigned on the next transmission.');
    } else if (!preparationStopRequested && !selectionError && roadStartBlocker() === null) {
      showToast('Roads are ready. You can start transmission.');
    }
  } catch (error) {
    const message = (error.message || 'Route preparation failed')
      .replace(/^Error invoking remote method 'road:prepare': Error: /, '');
    if (preparationStopRequested || error.name === 'AbortError' || /\babort(ed)?\b/i.test(message)) {
      const status = preparationStopRequested === 'stop' ? 'stopped' : 'canceled';
      mergeRoadPreparation({ state: status, status, reason: null, resumeAvailable: status === 'stopped',
        estimatedRemainingMs: null });
    } else {
      mergeRoadPreparation({ state: 'failed', status: 'failed', reason: message,
        estimatedRemainingMs: null });
      showToast(message, true);
    }
  } finally {
    preparingRoads = false;
    preparingForFleet = false;
    preparationStopRequested = false;
    useSavedRoutesAfterPause = false;
    progressUpdatedAt = 0;
    void refreshRoadStorage();
    scheduleRoadRetryTick();
    setControls();
  }
}

async function startSimulation() {
  if (!api || running || busy || preparingRoads) return;
  const roadBlocker = roadStartBlocker();
  if (roadBlocker) {
    showRoadMaintenance();
    showToast(roadBlocker, true);
    return;
  }
  busy = true;
  setStatus('starting');
  setControls();
  try {
    const config = {
      ...settings,
      deviceCount: clampInteger(elements.deviceCount.value, 1, 50_000, 100)
    };
    settings = await api.saveSettings(config);
    if (config.movementMode === 'real-road' && config.road.selectedRoutePackDigests.join('|') !==
        settings.road.selectedRoutePackDigests.join('|')) {
      await refreshRoadCoverage();
      const blocker = roadStartBlocker();
      if (blocker) throw new Error(blocker);
    }
    const metrics = await api.start(config.movementMode === 'real-road' ? settings : config);
    running = true;
    setStatus('running');
    updateMetrics(metrics);
  } catch (error) {
    setStatus('idle');
    showToast(error.message || 'Unable to start transmission', true);
  } finally {
    busy = false;
    setControls();
  }
}

async function stopSimulation() {
  if (!api || !running || busy) return;
  busy = true;
  setStatus('stopping');
  setControls();
  try {
    const metrics = await api.stop();
    if (metrics) updateMetrics(metrics);
  } catch (error) {
    showToast(error.message || 'Unable to stop transmission', true);
  } finally {
    running = false;
    busy = false;
    if (settings?.movementMode === 'real-road') void refreshRoadStorage();
    setStatus('idle');
    setControls();
  }
}

async function exportImeis() {
  if (!api || busy) return;
  try {
    const result = await api.exportImeis({
      ...settings,
      deviceCount: clampInteger(elements.deviceCount.value, 1, 50_000, 100)
    });
    if (!result.canceled) showToast('IMEI list exported successfully');
  } catch (error) {
    showToast(error.message || 'IMEI export failed', true);
  }
}

function updateMetrics(metrics) {
  if (!metrics) return;
  const total = metrics.totalDevices || clampInteger(elements.deviceCount.value, 1, 50_000, 100);
  elements.onlineMetric.textContent = formatInteger(metrics.online || 0);
  elements.onlineTotal.textContent = `/ ${formatInteger(total)}`;
  elements.onlineProgress.style.width = `${Math.min(100, metrics.onlinePercent || 0)}%`;
  elements.onlinePercent.textContent = `${metrics.onlinePercent || 0}% login acknowledged`;
  elements.connectedMetric.textContent = formatInteger(metrics.tcpConnected || 0);
  elements.connectionSubtext.textContent = `${formatInteger(metrics.waitingForLoginAck || 0)} awaiting login ACK`;
  elements.packetRateMetric.textContent = formatDecimal(metrics.packetsPerSecond || 0);
  elements.packetTotalMetric.textContent = `${formatInteger(metrics.packetsSent || 0)} packets sent`;
  elements.bandwidthMetric.textContent = `${formatBytes(metrics.bytesPerSecond || 0)}/s`;
  elements.bytesTotalMetric.textContent = `${formatBytes(metrics.bytesSent || 0)} total`;
  elements.reconnectMetric.textContent = formatInteger(metrics.reconnects || 0);
  elements.backoffMetric.textContent = `${formatInteger(metrics.backoff || 0)} waiting`;
  elements.errorMetric.textContent = formatInteger(metrics.errors || 0);
  elements.malformedMetric.textContent = `${formatInteger(metrics.malformedFrames || 0)} malformed frames`;
  elements.elapsedMetric.textContent = formatDuration(metrics.elapsedMs || 0);
  elements.memoryMetric.textContent = formatBytes(metrics.memoryRssBytes || 0);
  elements.loginMetric.textContent = formatInteger(metrics.loginPackets || 0);
  elements.locationMetric.textContent = formatInteger(metrics.locationPackets || 0);
  elements.heartbeatMetric.textContent = formatInteger(metrics.heartbeatPackets || 0);
  elements.ackMetric.textContent = formatInteger(metrics.acknowledgements || 0);
}

function appendLog(entry) {
  const empty = elements.terminalOutput.querySelector('.terminal-empty');
  if (empty) empty.remove();
  const line = document.createElement('div');
  line.className = 'log-line';
  const time = new Date(entry.timestamp || Date.now()).toLocaleTimeString([], { hour12: false });
  const details = entry.details ? ` ${safeStringify(entry.details)}` : '';
  line.innerHTML = '';
  line.append(
    makeSpan('log-time', time),
    makeSpan(`log-level ${entry.level || 'info'}`, String(entry.level || 'info').toUpperCase()),
    makeSpan('log-source', entry.source || 'Application'),
    makeSpan('log-message', `${entry.message || ''}${details}`)
  );
  elements.terminalOutput.append(line);
  terminalLines += 1;
  while (elements.terminalOutput.children.length > MAX_TERMINAL_LINES) {
    elements.terminalOutput.firstElementChild.remove();
    terminalLines -= 1;
  }
  elements.terminalLineCount.textContent = `${terminalLines} ${terminalLines === 1 ? 'line' : 'lines'}`;
  elements.terminalOutput.scrollTop = elements.terminalOutput.scrollHeight;
}

function clearTerminal() {
  elements.terminalOutput.replaceChildren();
  const empty = document.createElement('div');
  empty.className = 'terminal-empty';
  empty.textContent = 'Terminal cleared. New events will appear here.';
  elements.terminalOutput.append(empty);
  terminalLines = 0;
  elements.terminalLineCount.textContent = '0 lines';
}

function toggleTerminalExpanded() {
  elements.terminalPanel.classList.remove('collapsed');
  elements.terminalPanel.classList.toggle('expanded');
}

function toggleTerminalCollapsed() {
  elements.terminalPanel.classList.remove('expanded');
  elements.terminalPanel.classList.toggle('collapsed');
}

function showToast(message, isError = false) {
  clearTimeout(toastTimer);
  elements.toast.textContent = message;
  elements.toast.className = `toast${isError ? ' error' : ''}`;
  elements.toast.hidden = false;
  toastTimer = setTimeout(() => { elements.toast.hidden = true; }, 4_000);
}

function makeSpan(className, text) {
  const span = document.createElement('span');
  span.className = className;
  span.textContent = text;
  return span;
}

function safeStringify(value) {
  try { return JSON.stringify(value); } catch { return '[unserializable details]'; }
}

function formatInteger(value) {
  return new Intl.NumberFormat().format(Math.round(Number(value) || 0));
}

function formatDecimal(value) {
  const number = Number(value) || 0;
  return number >= 100 ? formatInteger(number) : number.toFixed(number < 10 ? 1 : 0);
}

function formatBytes(value) {
  const bytes = Math.max(0, Number(value) || 0);
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function formatDuration(milliseconds) {
  const totalSeconds = Math.floor(milliseconds / 1000);
  const hours = String(Math.floor(totalSeconds / 3600)).padStart(2, '0');
  const minutes = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, '0');
  const seconds = String(totalSeconds % 60).padStart(2, '0');
  return `${hours}:${minutes}:${seconds}`;
}

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isInteger(number)) return fallback;
  return Math.max(minimum, Math.min(maximum, number));
}

elements.deviceCount.addEventListener('input', () => {
  calculateComposition();
  if (settings?.movementMode === 'real-road') {
    resetRoadCoverage();
    setControls();
    roadCoverageTimer = setTimeout(refreshRoadCoverage, 350);
  }
});
elements.movementModeInput.addEventListener('change', () => {
  // Older synthetic profiles stored 50 km before any roads were used.
  // Suggest the compact radius in the form, leaving saved road profiles alone.
  if (!roadRadiusEdited && settings?.movementMode === 'synthetic' &&
      settings.road.regionMode === 'single' && settings.road.radiusKm === 50 &&
      !settings.road.selectedRoutePackDigests.length && !elements.roadRegionsInput.value.trim()) {
    elements.roadRadiusInput.value = elements.movementModeInput.value === 'real-road' ? 5 : 50;
  }
  updateRoadForm();
});
elements.roadRegionsInput.addEventListener('input', updateRoadForm);
elements.roadRadiusInput.addEventListener('input', () => {
  roadRadiusEdited = true;
  updateRoadForm();
});
elements.roadRegionalInput.addEventListener('change', updateRoadForm);
elements.settingsButton.addEventListener('click', showSettings);
elements.editTargetButton.addEventListener('click', showSettings);
elements.closeSettingsButton.addEventListener('click', hideSettings);
elements.cancelSettingsButton.addEventListener('click', hideSettings);
elements.settingsModal.addEventListener('click', (event) => {
  if (event.target === elements.settingsModal) hideSettings();
});
function roadAreaChanged(next) {
  if (next.road.regionMode !== settings.road.regionMode) return true;
  if (next.road.regionMode === 'single') {
    return next.baseLatitude !== settings.baseLatitude || next.baseLongitude !== settings.baseLongitude ||
      next.road.radiusKm !== settings.road.radiusKm;
  }
  const previous = settings.road.regions;
  return !Array.isArray(next.road.regions) || next.road.regions.length !== previous.length ||
    next.road.regions.some((region, index) =>
      ['id', 'centerLatitude', 'centerLongitude', 'radiusKm', 'fleetWeight'].some((key) =>
        region?.[key] !== previous[index][key]));
}

elements.settingsForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!settings || preparingRoads || running || busy) return;
  const preferRegional = !elements.roadRegionalOption.hidden && elements.roadRegionalInput.checked;
  try {
    const next = readSettingsForm();
    if (next.movementMode === 'real-road') {
      const changedArea = roadAreaChanged(next);
      if (settings.movementMode !== 'real-road') {
        if (!window.confirm('Use real roads? The app will reuse saved routes or download road data for your area. Vehicles will start on verified roads when you start transmission.')) return;
      } else if ((changedArea || settings.scenarioSeed !== next.scenarioSeed) &&
          !window.confirm('Changing the road area or seed starts fresh road positions for the same IMEIs. Continue?')) return;
      if (changedArea) next.road.selectedRoutePackDigests = [];
    }
    busy = true;
    setControls();
    applySettings(await api.saveSettings(next));
    if (settings.movementMode !== 'real-road') setStatus('idle');
    elements.settingsModal.hidden = true;
    await refreshRoadCoverage();
  } catch (error) {
    showToast(error.message || 'Settings could not be saved', true);
    return;
  } finally {
    busy = false;
    setControls();
  }
  if (settings.movementMode === 'real-road' && roadPreparationEnabled &&
      roadStartBlocker() && (preferRegional || !needsRoadRegionChange())) {
    await prepareRoadRoutes({ preferRegional });
  } else {
    showToast(settings.movementMode === 'real-road' && !roadStartBlocker()
      ? 'Settings saved. Local roads are ready for this fleet.' : 'Settings saved');
  }
});
elements.startButton.addEventListener('click', startSimulation);
elements.stopButton.addEventListener('click', stopSimulation);
elements.exportButton.addEventListener('click', exportImeis);
elements.routePackSelect.addEventListener('change', selectRoadPacks);
elements.prepareRoadButton.addEventListener('click', () => {
  if (elements.prepareRoadButton.disabled) return;
  if (roadCoverageError) return refreshRoadCoverage();
  if (needsRoadRegionChange()) {
    showSettings();
    (settings.road?.regionMode === 'multi' ? elements.roadRegionsInput : elements.roadRadiusInput).focus();
    return;
  }
  if (['stopped', 'interrupted'].includes(roadPreparation.state)) {
    return prepareRoadRoutes({ preferRegional: roadPreparation.preferRegional,
      stopAtUsableRouteCount: roadPreparation.stopAtUsableRouteCount });
  }
  return prepareRoadRoutes();
});
async function stopRoadPreparation(mode, checkSavedRoutes = false) {
  if (!api || !preparingRoads || preparationStopRequested) return;
  useSavedRoutesAfterPause = checkSavedRoutes;
  preparationStopRequested = mode;
  setControls();
  try { await api.cancelPreparation(mode); }
  catch (error) {
    preparationStopRequested = false;
    useSavedRoutesAfterPause = false;
    setControls();
    showToast(error.message || 'Could not stop route preparation', true);
  }
}
elements.pauseRoadButton.addEventListener('click', async () => {
  if (!preparingRoads || preparationStopRequested || pausePending || !roadPreparation.canPause) return;
  pausePending = true;
  setControls();
  try {
    if (roadPreparation.state === 'paused') await api.resumePreparation();
    else await api.pausePreparation();
  } catch (error) {
    showToast(error.message || 'Could not change pause state', true);
  } finally {
    pausePending = false;
    setControls();
  }
});
elements.stopRoadButton.addEventListener('click', () => stopRoadPreparation('stop'));
elements.cancelPreparationButton.addEventListener('click', () => stopRoadPreparation('cancel'));
elements.useSavedRoutesButton.addEventListener('click', () => stopRoadPreparation('stop', true));
elements.openRoadSetupButton.addEventListener('click', () => {
  showRoadMaintenance();
});
elements.clearTerminalButton.addEventListener('click', clearTerminal);
elements.expandTerminalButton.addEventListener('click', toggleTerminalExpanded);
elements.collapseTerminalButton.addEventListener('click', toggleTerminalCollapsed);
elements.openLogButton.addEventListener('click', () => api?.showLogFile());
elements.minimizeButton.addEventListener('click', () => api?.minimizeWindow());
elements.maximizeButton.addEventListener('click', () => api?.toggleMaximizeWindow());
elements.closeButton.addEventListener('click', () => api?.closeWindow());
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !elements.roadStorageDialog.open && !elements.settingsModal.hidden) hideSettings();
});
document.addEventListener('click', (event) => {
  if (event.target.tagName === 'A' && event.target.href) {
    event.preventDefault();
    api?.openExternal(event.target.href);
  }
});

if (api) {
  api.onMetrics(updateMetrics);
  api.onLog(appendLog);
  api.onState((state) => {
    if (state.status === 'idle' && running && state.error) running = false;
    setStatus(state.status || 'idle');
    if (state.error) showToast(state.error, true);
    setControls();
  });
  api.onWindowMaximized((maximized) => {
    elements.maximizeButton.title = maximized ? 'Restore' : 'Maximize';
    elements.maximizeButton.setAttribute('aria-label', maximized ? 'Restore window' : 'Maximize window');
  });
  api.onRoadPreparationProgress((progress) => {
    if (!preparingRoads) return;
    const refresh = progress.state === 'paused' && roadPreparation.state !== 'paused';
    mergeRoadPreparation({ ...progress, state: progress.state || 'running' });
    if (refresh) void refreshRoadStorage();
    setControls();
  });

  Promise.all([api.getSettings(), api.getAppInfo()])
    .then(([savedSettings, appInfo]) => {
      applySettings(savedSettings);
      refreshRoadCoverage();
      elements.appVersion.textContent = `v${appInfo.version}`;
      setControls();
    })
    .catch((error) => showToast(error.message || 'Application initialization failed', true));
} else {
  setStatus('idle', 'Desktop bridge unavailable');
  elements.startButton.disabled = true;
  appendLog({
    level: 'error',
    source: 'Renderer',
    message: 'Electron preload bridge was not found'
  });
}

