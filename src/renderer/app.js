'use strict';

const api = window.deviceFarm;
const MAX_TERMINAL_LINES = 500;

const elements = Object.fromEntries([
  'settingsButton', 'editTargetButton', 'settingsModal', 'settingsForm', 'saveSettingsButton', 'roadSaveHint',
  'closeSettingsButton', 'cancelSettingsButton', 'hostInput', 'portInput',
  'latitudeInput', 'longitudeInput', 'connectionRateInput', 'logDetailInput',
  'movementModeInput', 'scenarioSeedInput', 'roadRadiusInput', 'roadRegionsInput', 'roadDiversityGateInput',
  'roadInlineStatus', 'roadInlineStatusText', 'prepareRoadButton', 'cancelPreparationButton',
  'roadPreparationPanel', 'roadPreparationBadge', 'roadRegionSummary', 'roadSteps', 'roadDownloadStep',
  'roadTargetProgress', 'roadTargetLabel',
  'roadRoutesStep', 'preparationProgress', 'roadStageProgress', 'roadStageProgressLabel',
  'roadStageProgressValue', 'roadStageTrack', 'roadStageBar', 'roadRouteCount',
  'roadRouteTrack', 'roadRouteBar', 'roadRoutePercent', 'roadFleetReadiness', 'roadAttemptCount',
  'roadSavedCount', 'roadSkippedCount', 'roadPreparationEta',
  'roadPreparationAdvice', 'roadPreparationActions',
  'pauseRoadButton', 'stopRoadButton', 'transferStats', 'downloadSpeedGroup', 'downloadSpeed', 'downloadElapsed',
  'downloadEtaGroup', 'downloadEta', 'transferHelp', 'routeDetails', 'lastPreparation',
  'manageRoadStorageButton', 'settingsStorageButton', 'roadStorageDialog', 'closeStorageButton',
  'storageUsed', 'storageFree', 'storageBar', 'storageCategories', 'storageNote',
  'storageDialogTotal', 'storageDialogFree', 'storageDialogBar', 'storageDialogCategories',
  'storageAreas', 'storageAreasLabel', 'storageFeedback', 'legacyStorageOption',
  'clearLegacyButton', 'clearAllRoadsButton', 'routeHistory', 'savedRouteChoices', 'restoreRoadRoutesButton',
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
let roadPreparationEnabled = false;
let routeChoices = [];
let roadCoverageResult = null;
let roadCoverageError = null;
let roadSelectionValid = false;
let roadCoverageRequest = 0;
let roadCoverageTimer = null;
let preparationStopRequested = false;
let progressTimer = null;
let pausePending = false;
let progressUpdatedAt = 0;
let storageRequest = 0;
let roadStorage = null;
let readingStorage = false;
let clearingStorage = false;
let roadRadiusEdited = false;
const emptyRoadPreparation = { state: 'idle', phase: null, routeCount: 0,
  savedRouteCount: 0, attempts: 0, rejected: 0, canPause: false };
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
  if (!realRoad) return;
  const center = elements.roadRegionsInput.value.trim() ? 'region centers' : 'your base coordinates';
  elements.roadSaveHint.textContent = `Saved routes work offline. For new roads, the app sends locations around ${center} to OpenStreetMap’s Overpass API, rounded to three decimal places.`;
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
  updateRoadForm();
}

function applySettings(value) {
  settings = value;
  fillSettingsForm(value);
  elements.deviceCount.value = value.deviceCount;
  elements.targetValue.textContent = `${value.host}:${value.port}`;
  calculateComposition();
  elements.roadInlineStatus.hidden = value.movementMode !== 'real-road';
  if (value.movementMode === 'real-road' && !preparingRoads) void refreshRoadStorage();
  elements.roadRegionSummary.textContent = value.road?.regionMode === 'multi'
    ? `${value.road.regions.length} saved regions`
    : `${value.baseLatitude}, ${value.baseLongitude} · ${elements.roadRadiusInput.value} km radius`;
  resetRoadCoverage();
  if (!preparingRoads) roadPreparation = { ...emptyRoadPreparation };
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

function updateStorageControls() {
  const locked = running || busy || preparingRoads || readingStorage || clearingStorage || !roadStorage;
  elements.legacyStorageOption.hidden = !roadStorage || !(roadStorage.maps.files + roadStorage.downloads.files);
  elements.clearLegacyButton.disabled = locked || elements.legacyStorageOption.hidden;
  elements.clearAllRoadsButton.disabled = locked || !roadStorage.files;
  elements.restoreRoadRoutesButton.disabled = locked || !routeChoices.length ||
    routeChoices.every((select) => settings.road.selectedRoutePackDigests.includes(select.value));
  for (const select of routeChoices) select.disabled = locked;
  elements.closeStorageButton.disabled = clearingStorage;
}

function storageFeedback(message, error = false) {
  elements.storageFeedback.textContent = message;
  elements.storageFeedback.dataset.error = String(error);
}

function displayRoadStorage(inventory) {
  roadStorage = inventory;
  const { bytes, files, freeBytes, areasTruncated, skipped, maps, downloads } = inventory;
  const areas = inventory.areas.filter((area) => area.routeCount > 0);
  const groups = [
    ['routes', 'Routes', inventory.routes],
    ['checkpoints', 'Positions', inventory.checkpoints]
  ];
  if (downloads.files + maps.files) {
    groups.push(['legacy', 'Legacy files', { bytes: downloads.bytes + maps.bytes, files: downloads.files + maps.files }]);
  }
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
    for (const [key, label, group] of groups) {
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
      `${formatInteger(area.routeCount)} routes`]
      .filter(Boolean).join(' · ');
    elements.storageAreas.append(row);
  }
  if (!areas.length) elements.storageAreas.textContent = 'No saved routes found.';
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
  elements.routeHistory.open = false;
  elements.roadStorageDialog.showModal();
  return refreshRoadStorage();
}

elements.manageRoadStorageButton.addEventListener('click', openRoadStorage);
elements.settingsStorageButton.addEventListener('click', openRoadStorage);
elements.closeStorageButton.addEventListener('click', () => elements.roadStorageDialog.close());
elements.roadStorageDialog.addEventListener('cancel', (event) => {
  if (clearingStorage) event.preventDefault();
});
elements.clearLegacyButton.addEventListener('click', () => clearRoadData('maps'));
elements.clearAllRoadsButton.addEventListener('click', () => clearRoadData('all'));

function formatApproximateTime(milliseconds) {
  if (milliseconds < 60_000) return `${Math.max(1, Math.ceil(milliseconds / 1000))} sec`;
  const minutes = Math.round(milliseconds / 60_000);
  return minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} hr`;
}

function scheduleProgressTick() {
  clearTimeout(progressTimer);
  if (!preparingRoads || roadPreparation.state === 'paused') return;
  progressTimer = setTimeout(() => {
    renderTransfer(roadPreparation);
    scheduleProgressTick();
  }, 1000);
  progressTimer.unref?.();
}

function renderTransfer(value) {
  const file = value.transfer;
  const paused = value.state === 'paused';
  const downloading = preparingRoads && value.phase === 'download';
  const activeMs = preparingRoads && !paused && progressUpdatedAt ? Math.max(0, Date.now() - progressUpdatedAt) : 0;
  const current = !paused && activeMs < 15_000 && !preparationStopRequested;

  elements.lastPreparation.hidden = preparingRoads || !(value.elapsedMs > 0);
  if (!elements.lastPreparation.hidden) {
    elements.lastPreparation.textContent = `Last preparation took ${formatDuration(value.elapsedMs)}`;
  }
  elements.roadStageProgress.hidden = !downloading;
  if (downloading) {
    const bytes = file?.bytes || 0;
    const total = file?.totalBytes || file?.estimatedTotalBytes || 0;
    const approximate = !file?.totalBytes && total > 0;
    const exceeded = approximate && bytes >= total;
    const measured = total > 0 && !exceeded;
    const part = file?.sourceCount > 1 ? `Request ${file.sourceIndex} of ${file.sourceCount} · ` : '';
    const size = measured ? ` of ${approximate ? '≈' : ''}${formatBytes(total)}` : ' received';
    const label = `${part}${formatBytes(bytes)}${size}${file?.decoded ? ' · Uncompressed' : ''}`;
    const percent = measured ? Math.min(100, Math.floor(100 * bytes / total)) : null;
    const text = measured ? `${approximate ? '≈' : ''}${percent}%` : exceeded ? 'Estimate exceeded' : 'Size unknown';
    elements.roadStageProgress.dataset.indeterminate = String(!measured);
    elements.roadStageProgressLabel.textContent = label;
    elements.roadStageProgressValue.textContent = text;
    elements.roadStageBar.style.width = measured ? `${percent}%` : '';
    elements.roadStageTrack.setAttribute('aria-valuetext', `${label} · ${text}`);
    if (measured) {
      elements.roadStageTrack.setAttribute('aria-valuemax', '100');
      elements.roadStageTrack.setAttribute('aria-valuenow', String(percent));
    } else elements.roadStageTrack.removeAttribute('aria-valuenow');
    elements.downloadSpeed.textContent = current && file?.bytesPerSecond > 0 ? `${formatBytes(file.bytesPerSecond)}/s` : '—';
    elements.downloadEta.textContent = !current || !measured ? '—'
      : file?.etaMs > 0 ? `≈${formatApproximateTime(file.etaMs)}` : bytes >= total ? 'Finishing…' : 'Estimating…';
  }
  elements.transferStats.hidden = !preparingRoads;
  elements.downloadSpeedGroup.hidden = !downloading;
  elements.downloadEtaGroup.hidden = !downloading;
  elements.downloadElapsed.textContent = formatDuration((value.elapsedMs || 0) + activeMs);
  elements.transferHelp.hidden = !preparingRoads || Boolean(preparationStopRequested) || value.phase === 'complete';
  elements.transferHelp.textContent = (downloading && !value.canPause && !paused ? 'Pause is available once the server responds. ' : '') +
    'Stop saves verified routes for later. Cancel discards work in progress.';
}

function preparationLabel(value) {
  if (preparingRoads) {
    if (preparationStopRequested) return preparationStopRequested === 'stop'
      ? 'Stopping and saving verified routes…' : 'Canceling preparation…';
    if (value.state === 'paused') return 'Paused. Resume to continue in this session.';
    switch (value.phase) {
      case 'cache': return 'Checking saved routes for this fleet…';
      case 'request': return 'Requesting nearby driving roads…';
      case 'download': return value.transfer?.bytes > 0
        ? 'Receiving nearby driving roads…' : 'Waiting for nearby driving roads…';
      case 'downloaded': return 'Checking the roads received…';
      case 'routing': return 'Verifying driving routes for this fleet…';
      case 'saved': return 'Verified routes saved. Checking fleet capacity…';
      case 'complete': return 'Checking saved routes before transmission…';
      default: return 'Checking saved routes and choosing nearby roads…';
    }
  }
  if (roadCoverageError) return 'Could not check saved routes.';
  if (!roadCoverageResult) return 'Checking saved routes…';
  switch (value.state) {
    case 'stopped': return value.savedRouteCount > 0
      ? 'Stopped. Verified routes are saved for the next run.' : 'Stopped before any routes were saved.';
    case 'canceled': return 'Canceled. Previously saved routes are unchanged.';
    case 'interrupted': return 'The previous preparation was interrupted. Continue with saved routes.';
    case 'blocked':
    case 'failed':
    case 'error': return 'Road preparation could not finish.';
    case 'incomplete': return 'More roads are needed to support this fleet.';
    default: return 'Prepare verified routes for the current fleet.';
  }
}

function renderRoadPreparation() {
  const visible = settings?.movementMode === 'real-road';
  elements.roadPreparationPanel.hidden = !visible;
  if (!visible) return;

  const value = roadPreparation;
  const paused = preparingRoads && value.state === 'paused';
  const state = preparingRoads ? paused ? 'paused' : 'running' : value.state;
  const routing = ['routing', 'saved'].includes(value.phase);
  const checking = !roadCoverageResult && !roadCoverageError;
  const fleetReady = !preparingRoads && roadStartBlocker() === null;
  const verified = Math.max(0, Number(value.routeCount) || 0);
  const saved = Math.max(0, Number(value.savedRouteCount) || 0);
  const target = Math.max(0, Number(value.minimumUsableRouteCount || value.targetRouteCount) || 0);
  const coverage = roadCoverageResult;

  elements.roadPreparationPanel.dataset.state = fleetReady ? 'ready' : state;
  elements.roadPreparationPanel.dataset.compact = String(fleetReady);
  elements.roadPreparationBadge.textContent = fleetReady ? running ? 'Transmitting' : 'Ready to transmit'
    : preparingRoads ? preparationStopRequested === 'cancel' ? 'Canceling'
      : preparationStopRequested ? 'Stopping' : paused ? 'Paused' : routing ? 'Verifying routes'
        : value.phase === 'download' ? 'Downloading' : 'Preparing'
      : checking ? 'Checking fleet' : roadCoverageError ? 'Check failed'
        : ({ stopped: 'Stopped', canceled: 'Canceled', interrupted: 'Interrupted', failed: 'Error',
          error: 'Error', blocked: 'Needs attention' })[state] || (verified ? 'More coverage needed' : 'Not prepared');
  elements.roadSteps.hidden = !preparingRoads;
  elements.roadDownloadStep.dataset.state = routing || ['downloaded', 'complete'].includes(value.phase) ? 'done' : 'active';
  elements.roadRoutesStep.dataset.state = routing ? 'active' : value.phase === 'complete' ? 'done' : '';
  const detail = preparationLabel(value);
  if (elements.preparationProgress.textContent !== detail) elements.preparationProgress.textContent = detail;

  renderTransfer(value);
  // The first check is a milestone. Only measured coverage allows transmission.
  elements.roadTargetProgress.hidden = !preparingRoads || target === 0 || (!routing && verified === 0);
  const reached = target > 0 && verified >= target;
  const percent = target ? Math.min(100, Math.floor(100 * verified / target)) : 0;
  elements.roadTargetLabel.textContent = reached ? 'Fleet coverage' : 'First fleet check';
  elements.roadRouteCount.textContent = reached
    ? `${formatInteger(verified)} verified` : `${formatInteger(verified)} / ${formatInteger(target)} routes`;
  elements.roadRouteBar.style.width = `${percent}%`;
  elements.roadRouteTrack.setAttribute('aria-valuemax', String(target || 1));
  elements.roadRouteTrack.setAttribute('aria-valuenow', String(Math.min(verified, target)));
  elements.roadRoutePercent.textContent = reached
    ? 'First check reached. Additional routes may be needed for moving and parked vehicles.'
    : `${percent}% toward the first fleet check`;
  elements.roadPreparationEta.hidden = !preparingRoads || !routing || paused || reached || !(value.estimatedRemainingMs > 0);
  elements.roadPreparationEta.textContent = elements.roadPreparationEta.hidden ? ''
    : `First fleet check in about ${formatApproximateTime(value.estimatedRemainingMs)}.`;

  elements.roadFleetReadiness.hidden = preparingRoads || checking || !roadSelectionValid;
  if (fleetReady) {
    elements.roadFleetReadiness.textContent = `${formatInteger(coverage.requestedMoving)} moving and ${formatInteger(coverage.requestedParked)} parked vehicles · ${formatInteger(coverage.distinctRouteCount)} distinct routes saved locally`;
  } else if (coverage && roadSelectionValid) {
    elements.roadFleetReadiness.textContent = hasRoadCapacity(coverage)
      ? coverage.deficits?.[0] || 'More distinct driving routes are needed.'
      : `Saved routes support ${formatInteger(coverage.usableMovingCapacityEstimate)} / ${formatInteger(coverage.requestedMoving)} moving and ${formatInteger(coverage.parkedPositionCapacity)} / ${formatInteger(coverage.requestedParked)} parked vehicles.`;
  } else elements.roadFleetReadiness.textContent = '';
  elements.roadFleetReadiness.dataset.state = fleetReady ? 'ready' : 'pending';
  elements.routeDetails.hidden = !value.attempts && !saved;
  elements.roadAttemptCount.textContent = formatInteger(value.attempts);
  elements.roadSkippedCount.textContent = formatInteger(value.rejected);
  elements.roadSavedCount.textContent = formatInteger(saved);
  let advice = '';
  if (!preparingRoads && !fleetReady) {
    if (value.selectionError) advice = `Could not select saved routes. ${value.selectionError}`;
    else if (roadCoverageError) advice = roadCoverageError;
    else if (['blocked', 'failed', 'error', 'incomplete'].includes(state)) {
      advice = value.statusDetail || value.reason || 'Try again, reduce the fleet size or adjust the base coordinates and radius.';
    }
  }
  elements.roadPreparationAdvice.hidden = !advice;
  elements.roadPreparationAdvice.textContent = advice;
}

function mergeRoadPreparation(progress, { restore = false } = {}) {
  if (!progress || typeof progress !== 'object') return;
  const next = { ...(restore ? emptyRoadPreparation : roadPreparation), ...progress };
  if (restore && ['running', 'paused'].includes(next.state)) next.state = 'interrupted';
  if (Number.isFinite(progress.elapsedMs)) progressUpdatedAt = Date.now();
  if (next.state === 'canceled' || next.state === 'stopped') delete next.transfer;
  roadPreparation = next;
  scheduleProgressTick();
}

function setControls() {
  updateStorageControls();
  const locked = running || busy || preparingRoads;
  const roadBlocker = roadStartBlocker();
  const realRoad = settings?.movementMode === 'real-road';
  elements.deviceCount.disabled = locked;
  elements.settingsButton.disabled = locked;
  elements.editTargetButton.disabled = locked;
  elements.startButton.disabled = locked || Boolean(roadBlocker);
  elements.startButton.title = roadBlocker || '';
  elements.exportButton.disabled = busy;
  elements.stopButton.disabled = !running || busy;
  elements.prepareRoadButton.disabled = locked || (!roadCoverageError && !roadPreparationEnabled);
  elements.prepareRoadButton.hidden = preparingRoads || !roadBlocker || (!roadCoverageError && !roadCoverageResult);
  elements.roadPreparationActions.hidden = !preparingRoads;
  const stopping = Boolean(preparationStopRequested) || roadPreparation.phase === 'complete';
  const paused = roadPreparation.state === 'paused';
  elements.pauseRoadButton.disabled = stopping || pausePending || !roadPreparation.canPause;
  elements.pauseRoadButton.textContent = paused ? 'Resume' : 'Pause';
  elements.pauseRoadButton.title = !roadPreparation.canPause ? 'Pause is temporarily unavailable' : '';
  elements.cancelPreparationButton.disabled = stopping;
  elements.stopRoadButton.disabled = stopping;
  elements.saveSettingsButton.disabled = locked;
  elements.cancelSettingsButton.disabled = busy;
  elements.closeSettingsButton.disabled = busy;
  elements.roadStartHelp.hidden = !roadBlocker || preparingRoads || !realRoad;
  elements.roadStartHelpText.textContent = roadBlocker || '';
  elements.openRoadSetupButton.disabled = locked;
  elements.prepareRoadButton.textContent = roadCoverageError ? 'Retry road check'
    : ['failed', 'blocked', 'error'].includes(roadPreparation.state) ? 'Retry preparation'
      : ['stopped', 'interrupted', 'incomplete'].includes(roadPreparation.state) && roadPreparation.savedRouteCount
        ? 'Continue preparation' : 'Prepare routes for this fleet';
  if (realRoad) {
    const status = preparingRoads ? 'preparing' : roadCoverageError ? 'blocked'
      : !roadCoverageResult ? 'checking' : roadBlocker ? 'blocked' : 'ready';
    elements.roadInlineStatus.className = `road-inline-status ${status}`;
    if (!running && !busy) {
      setStatus(preparingRoads ? 'starting' : 'idle', {
        preparing: paused ? 'Preparation paused' : 'Preparing roads', checking: 'Checking roads', blocked: 'Road setup needed', ready: 'Ready'
      }[status]);
    }
    elements.roadInlineStatusText.textContent = roadBlocker || 'Routes are ready for this fleet.';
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
  if (roadCoverageError) return `Saved route check failed: ${roadCoverageError}`;
  if (!roadCoverageResult) return 'Checking saved road routes before starting…';
  if (!selected.length || !roadSelectionValid) {
    if (!roadPreparationEnabled) return elements.prepareRoadButton.title || 'Road preparation is unavailable.';
    return 'Prepare verified road routes for the saved area before starting.';
  }
  const coverage = roadCoverageResult;
  const requiredRegions = settings.road?.regions?.length || 1;
  if (selected.length !== requiredRegions || coverage.regions?.length !== requiredRegions ||
      !coverage.regions.every((region) => region.routeCount > 0)) {
    return 'Prepare verified road routes for every configured region.';
  }
  if (!hasRoadCapacity(coverage)) {
    return `Saved routes support ${formatInteger(coverage.usableMovingCapacityEstimate || 0)} / ${formatInteger(coverage.requestedMoving || 0)} moving and ${formatInteger(coverage.parkedPositionCapacity || 0)} / ${formatInteger(coverage.requestedParked || 0)} parked vehicles. Prepare routes or lower the device count.`;
  }
  if (settings.road?.requireEnterpriseDiversityGate && !coverage.ready) {
    return `Road diversity needs attention: ${coverage.deficits?.[0] || 'add more verified routes for this fleet'}`;
  }
  return null;
}

function updateRouteChoices(packs) {
  // Keep only compatible versions. The main process verifies the selected
  // geometry and its capacity again before allowing transmission.
  routeChoices = [];
  elements.savedRouteChoices.replaceChildren();
  elements.routeHistory.hidden = true;
  const regions = settings.road.regions;
  const selected = settings.road.selectedRoutePackDigests;
  const choices = regions.map((region) => packs.filter((pack) => pack.integrity !== 'corrupt' &&
    pack.routeCount > 0 && pack.region?.id === region.id &&
    pack.region.centerLatitude === region.centerLatitude &&
    pack.region.centerLongitude === region.centerLongitude &&
    pack.region.radiusKm === region.radiusKm && pack.region.fleetWeight === region.fleetWeight));
  if (choices.some((items) => !items.length) ||
      !choices.some((items) => items.some((pack) => !selected.includes(pack.digest)))) return;

  for (const [index, items] of choices.entries()) {
    const label = document.createElement('label');
    const select = document.createElement('select');
    const region = regions[index];
    const area = settings.road.regionMode === 'single' ? 'Base area' : region.id;
    label.textContent = `${area} · ${region.centerLatitude}, ${region.centerLongitude} · ${region.radiusKm} km`;
    for (const pack of items) {
      const option = document.createElement('option');
      option.value = pack.digest;
      option.selected = selected.includes(pack.digest);
      const date = new Date(pack.generatedAtUtc);
      option.textContent = [option.selected ? 'Current' : '', `${formatInteger(pack.routeCount)} routes`,
        Number.isFinite(date.getTime()) ? date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '',
        pack.digest.slice(0, 8)].filter(Boolean).join(' · ');
      select.append(option);
    }
    select.addEventListener('change', updateStorageControls);
    label.append(select);
    elements.savedRouteChoices.append(label);
    routeChoices.push(select);
  }
  elements.routeHistory.hidden = false;
}

function resetRoadCoverage() {
  clearTimeout(roadCoverageTimer);
  roadCoverageRequest += 1;
  roadCoverageResult = null;
  roadCoverageError = null;
  roadSelectionValid = false;
  roadPreparationEnabled = false;
  elements.routeHistory.hidden = true;
  routeChoices = [];
}

async function refreshRoadCoverage() {
  if (!api || settings?.movementMode !== 'real-road') return;
  resetRoadCoverage();
  const request = roadCoverageRequest;
  setControls();
  try {
    const result = await api.getRoadCoverage({ deviceCount: Number(elements.deviceCount.value) });
    if (request !== roadCoverageRequest) return;
    updateRouteChoices(result.packs || []);
    roadCoverageResult = result.coverage || {};
    roadSelectionValid = result.selectionValid === true;
    roadPreparationEnabled = result.preparationEnabled === true;
    elements.prepareRoadButton.title = result.preparationMessage || '';
    if (!preparingRoads) {
      const saved = roadSelectionValid ? roadCoverageResult.acceptedRouteCount ?? roadCoverageResult.distinctRouteCount : 0;
      mergeRoadPreparation(result.preparationStatus || { routeCount: saved, savedRouteCount: saved }, { restore: true });
    }
  } catch (error) {
    if (request !== roadCoverageRequest) return;
    roadCoverageError = error.message || 'Could not inspect saved routes';
    roadSelectionValid = false;
  }
  setControls();
}

async function selectRoadPacks() {
  if (!api || settings?.movementMode !== 'real-road' || elements.restoreRoadRoutesButton.disabled) return;
  const digests = routeChoices.map((select) => select.value);
  const changed = settings.road.selectedRoutePackDigests.length > 0;
  if (changed && !window.confirm('Switching routes starts fresh positions for the same IMEIs. Continue?')) return;
  busy = true;
  setControls();
  try {
    settings = await api.selectRoutePack(digests, { startFresh: changed });
    await refreshRoadCoverage();
    storageFeedback(roadStartBlocker() || 'Selected routes are ready for this fleet.');
  } catch (error) {
    storageFeedback(error.message || 'Unable to restore saved routes.', true);
  } finally {
    busy = false;
    setControls();
  }
}

async function prepareRoadRoutes() {
  if (!api || settings?.movementMode !== 'real-road' || running || busy || preparingRoads ||
      roadCoverageError || !roadStartBlocker()) return;
  const requestedDeviceCount = clampInteger(elements.deviceCount.value, 1, 50_000, 100);
  preparingRoads = true;
  preparationStopRequested = false;
  progressUpdatedAt = Date.now();
  if (roadStorage) elements.storageNote.textContent = 'Disk usage at last check. Open Manage to refresh.';
  roadPreparation = { ...emptyRoadPreparation, state: 'running', phase: 'starting' };
  setControls();
  try {
    if (requestedDeviceCount !== settings.deviceCount) {
      settings = await api.saveSettings({ deviceCount: requestedDeviceCount });
      if (preparationStopRequested) {
        mergeRoadPreparation({ state: preparationStopRequested === 'stop' ? 'stopped' : 'canceled' });
        return;
      }
    }
    const result = await api.prepareRoadRoutes({});
    const state = result.status || 'incomplete';
    mergeRoadPreparation({ ...result, state, phase: 'complete', canPause: false });
    setControls();
    settings = await api.getSettings();
    const packDigests = result.packDigests || [];
    const configuredRegions = settings.road.regions.length || 1;
    const previous = settings.road.selectedRoutePackDigests;
    if (preparationStopRequested !== 'cancel' && !['canceled', 'error', 'failed'].includes(state) &&
        packDigests.length === configuredRegions && previous.join('|') !== packDigests.join('|')) {
      try {
        settings = await api.selectRoutePack(packDigests, { startFresh: previous.length > 0 });
      } catch (error) {
        mergeRoadPreparation({ selectionError: error.message || 'Check saved routes under Manage.' });
      }
    }
    applySettings(settings);
    await refreshRoadCoverage();
    if (!preparationStopRequested && state !== 'canceled' && roadStartBlocker() === null) {
      showToast('Roads are ready. You can start transmission.');
    }
  } catch (error) {
    const message = (error.message || 'Route preparation failed')
      .replace(/^Error invoking remote method 'road:prepare': Error: /, '');
    if (preparationStopRequested || error.name === 'AbortError') {
      const state = preparationStopRequested === 'stop' ? 'stopped' : 'canceled';
      mergeRoadPreparation({ state, phase: 'complete' });
    } else {
      mergeRoadPreparation({ state: 'failed', reason: message });
      showToast(message, true);
    }
  } finally {
    preparingRoads = false;
    preparationStopRequested = false;
    progressUpdatedAt = 0;
    void refreshRoadStorage();
    scheduleProgressTick();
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
  try {
    const next = readSettingsForm();
    if (next.movementMode === 'real-road') {
      const changedArea = roadAreaChanged(next);
      if (settings.movementMode !== 'real-road') {
        if (!window.confirm('Use real roads? The app reuses saved routes or requests nearby roads for this fleet. Start transmission when you’re ready.')) return;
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
      roadStartBlocker()) {
    await prepareRoadRoutes();
  } else {
    showToast(settings.movementMode === 'real-road' && !roadStartBlocker()
      ? 'Settings saved. Local roads are ready for this fleet.' : 'Settings saved');
  }
});
elements.startButton.addEventListener('click', startSimulation);
elements.stopButton.addEventListener('click', stopSimulation);
elements.exportButton.addEventListener('click', exportImeis);
elements.restoreRoadRoutesButton.addEventListener('click', selectRoadPacks);
elements.prepareRoadButton.addEventListener('click', () => {
  if (elements.prepareRoadButton.disabled || elements.prepareRoadButton.hidden) return;
  if (roadCoverageError) return refreshRoadCoverage();
  return prepareRoadRoutes();
});
async function stopRoadPreparation(mode) {
  if (!api || !preparingRoads || preparationStopRequested || roadPreparation.phase === 'complete') return;
  preparationStopRequested = mode;
  setControls();
  try { await api.cancelPreparation(mode); }
  catch (error) {
    preparationStopRequested = false;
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

