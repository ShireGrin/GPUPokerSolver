/**
 * MDA Profile Cluster Explorer component.
 *
 * Left column: 13x13 RangeMatrix fed by GET /mda/range with hover readout
 * (hand class, weight %, sample count) and editing/clean/save/apply controls.
 * Right column: four tile-grid selectors populated from GET /mda/filters.
 */

import {
  CompanionClient,
  CompanionApiError,
  type MdaCluster,
  type MdaFiltersResponse,
  type MdaHand,
  type MdaPosition,
  type MdaRangeResponse,
  type MdaScenario,
  type MdaStackCluster,
} from '../../api/companionClient.ts';
import {
  createRangeMatrix,
  type RangeMatrixController,
  type RangeMatrixMode,
} from '../range-matrix/range-matrix.ts';
import templateHtml from './mda-profile-explorer.html?raw';
import './mda-profile-explorer.css';

export type MdaApplySide = 'oop' | 'ip';

export interface MdaProfileExplorerOptions {
  mount?: HTMLElement;
  client?: CompanionClient;
  onApplyRange?: (side: MdaApplySide, rangeText: string) => void;
}

export interface MdaProfileExplorerController {
  readonly element: HTMLElement;
  refresh: () => Promise<void>;
  destroy: () => void;
}

interface MdaSelection {
  clusterId: number;
  scenarioId: number;
  positionId: number;
  stackId: number;
}

const DEFAULT_SELECTION: MdaSelection = {
  clusterId: 0,
  scenarioId: 0,
  positionId: 0,
  stackId: 0,
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatInt(value: number): string {
  if (!Number.isFinite(value)) return '0';
  return Math.round(value).toLocaleString('en-US');
}

function formatPercentFromRatio(value: number | string | null | undefined): string {
  const numeric = Number(value);
  if (value === null || value === undefined || !Number.isFinite(numeric)) return '0.0%';
  return `${numeric.toFixed(1)}%`;
}

function formatWeightPercent(weight: number): string {
  if (!Number.isFinite(weight)) return '0%';
  const pct = Math.round(Math.min(1, Math.max(0, weight)) * 100);
  return `${pct}%`;
}

/** Strip an optional `:count` third segment from a range token list. */
export function stripRangeCounts(rangeText: string): string {
  const tokens = rangeText
    .split(',')
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  const cleaned = tokens.map((token) => {
    const parts = token.split(':');
    if (parts.length >= 3) return parts.slice(0, 2).join(':');
    if (parts.length === 2 && !Number.isFinite(Number(parts[1]))) {
      return parts[0];
    }
    return token;
  });
  return cleaned.filter((token) => token.length > 0).join(',');
}

export function createMdaProfileExplorer(
  options: MdaProfileExplorerOptions = {},
): MdaProfileExplorerController {
  const template = document.createElement('template');
  template.innerHTML = templateHtml.trim();
  const element = template.content.firstElementChild as HTMLElement | null;
  if (!element) throw new Error('MDA Profile Explorer template is empty');

  const client = options.client ?? new CompanionClient();

  const statusEl = element.querySelector<HTMLElement>('[data-mda-status]');
  const errorEl = element.querySelector<HTMLElement>('[data-mda-error]');
  const refreshBtn = element.querySelector<HTMLButtonElement>('[data-mda-refresh]');
  const matrixHost = element.querySelector<HTMLElement>('[data-mda-matrix-host]');
  const hoverReadout = element.querySelector<HTMLElement>('[data-mda-hover-readout]');
  const editToggle = element.querySelector<HTMLInputElement>('[data-mda-edit-toggle]');
  const weightSlider = element.querySelector<HTMLInputElement>('[data-mda-weight-slider]');
  const weightOutput = element.querySelector<HTMLOutputElement>('[data-mda-weight-output]');
  const cleanToggle = element.querySelector<HTMLInputElement>('[data-mda-clean-toggle]');
  const totalHandsEl = element.querySelector<HTMLElement>('[data-mda-total-hands]');
  const combosEl = element.querySelector<HTMLElement>('[data-mda-combos]');
  const saveBtn = element.querySelector<HTMLButtonElement>('[data-mda-save]');
  const saveMsgEl = element.querySelector<HTMLElement>('[data-mda-save-message]');
  const sendOopBtn = element.querySelector<HTMLButtonElement>('[data-mda-send-oop]');
  const sendIpBtn = element.querySelector<HTMLButtonElement>('[data-mda-send-ip]');
  const clusterTiles = element.querySelector<HTMLElement>('[data-mda-cluster-tiles]');
  const scenarioTiles = element.querySelector<HTMLElement>('[data-mda-scenario-tiles]');
  const positionTiles = element.querySelector<HTMLElement>('[data-mda-position-tiles]');
  const stackTiles = element.querySelector<HTMLElement>('[data-mda-stack-tiles]');

  let matrix: RangeMatrixController | null = null;
  let currentRange: MdaRangeResponse | null = null;
  let selection: MdaSelection = { ...DEFAULT_SELECTION };
  let requestToken = 0;
  let disposed = false;
  let saveMessageTimer: number | null = null;

  const setStatus = (text: string): void => {
    if (statusEl) statusEl.textContent = text;
  };

  const setError = (message: string | null): void => {
    if (!errorEl) return;
    errorEl.hidden = !message;
    errorEl.textContent = message ?? '';
  };

  const setSaveMessage = (message: string, isError = false): void => {
    if (!saveMsgEl) return;
    saveMsgEl.hidden = false;
    saveMsgEl.textContent = message;
    saveMsgEl.classList.toggle('is-error', isError);
    if (saveMessageTimer !== null) window.clearTimeout(saveMessageTimer);
    saveMessageTimer = window.setTimeout(() => {
      if (!disposed && saveMsgEl) saveMsgEl.hidden = true;
      saveMessageTimer = null;
    }, 4500);
  };

  const isEditable = (): boolean => Boolean(currentRange?.editable) && selection.clusterId > 0 && selection.scenarioId > 0 && selection.positionId > 0 && selection.stackId > 0;

  const updateHoverReadout = (handClass: string | null): void => {
    if (!hoverReadout) return;
    if (!handClass) {
      hoverReadout.textContent = 'Hover a hand class to inspect weight and sample count.';
      return;
    }
    const hand: MdaHand | undefined = currentRange?.hands?.[handClass];
    const weight = hand?.weight ?? 0;
    const count = hand?.count ?? 0;
    hoverReadout.innerHTML = `<strong>${escapeHtml(handClass)}</strong> \u00b7 Weight ${escapeHtml(formatWeightPercent(weight))} \u00b7 Count ${escapeHtml(formatInt(count))}`;
  };

  const updateTotals = (): void => {
    if (totalHandsEl) {
      totalHandsEl.textContent = formatInt(currentRange?.total_hands ?? 0);
    }
    if (combosEl) {
      combosEl.textContent = matrix ? formatInt(matrix.getComboCount()) : '0';
    }
  };

  const updateActionButtons = (): void => {
    const editable = isEditable();
    const hasRange = Boolean(currentRange && currentRange.range_text.trim().length > 0);
    if (saveBtn) {
      saveBtn.disabled = !editable;
      saveBtn.title = editable
        ? 'Save the current range to the MDA database'
        : 'Select a specific cluster, scenario, position and stack to save (All wildcards are read-only).';
    }
    if (sendOopBtn) sendOopBtn.disabled = !hasRange;
    if (sendIpBtn) sendIpBtn.disabled = !hasRange;
    if (editToggle) {
      if (!editable && editToggle.checked) {
        editToggle.checked = false;
        if (matrix) matrix.setPainterMode(false);
      }
      editToggle.disabled = !editable;
      editToggle.title = editable
        ? 'Enable click/drag editing of hand weights'
        : 'Range editing is only available for a specific cluster, scenario, position and stack.';
    }
    if (weightSlider) {
      weightSlider.disabled = !editable || !(editToggle?.checked ?? false);
    }
  };

  const applyRangeToMatrix = (response: MdaRangeResponse): void => {
    currentRange = response;
    const weights: Record<string, number> = {};
    for (const [code, hand] of Object.entries(response.hands ?? {})) {
      const weight = Number(hand?.weight ?? 0);
      if (Number.isFinite(weight) && weight > 0) weights[code] = Math.min(1, Math.max(0, weight));
    }
    if (matrix) {
      matrix.setWeights(weights);
      matrix.setPainterMode(false);
    }
    updateTotals();
    updateActionButtons();
    updateHoverReadout(null);
  };

  const loadRange = async (): Promise<void> => {
    if (disposed) return;
    const token = ++requestToken;
    setStatus('Loading range\u2026');
    try {
      const clean = cleanToggle?.checked ?? true;
      const response = await client.getMdaRange({
        cluster_id: selection.clusterId || undefined,
        scenario_id: selection.scenarioId || undefined,
        position_id: selection.positionId || undefined,
        stack_id: selection.stackId || undefined,
        clean,
      });
      if (disposed || token !== requestToken) return;
      applyRangeToMatrix(response);
      setError(null);
      setStatus(
        `Loaded ${formatInt(response.total_hands)} hands \u00b7 ${formatInt(response.rows_matched)} rows matched${response.editable ? '' : ' \u00b7 read-only (All wildcard)'}`,
      );
    } catch (err) {
      if (disposed || token !== requestToken) return;
      const message = err instanceof CompanionApiError
        ? `Failed to load MDA range (${err.status} ${err.statusText}).`
        : 'Failed to load MDA range.';
      setError(message);
      setStatus('Range load failed');
    }
  };

  const markSelectedTile = (container: HTMLElement | null, attr: 'data-cluster-id' | 'data-scenario-id' | 'data-position-id' | 'data-stack-id', id: number): void => {
    if (!container) return;
    for (const tile of container.querySelectorAll<HTMLButtonElement>('button[data-tile]')) {
      const value = Number(tile.getAttribute(attr) ?? '0');
      const active = value === id;
      tile.classList.toggle('is-active', active);
      tile.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  };

  const syncSelectedTiles = (): void => {
    markSelectedTile(clusterTiles, 'data-cluster-id', selection.clusterId);
    markSelectedTile(scenarioTiles, 'data-scenario-id', selection.scenarioId);
    markSelectedTile(positionTiles, 'data-position-id', selection.positionId);
    markSelectedTile(stackTiles, 'data-stack-id', selection.stackId);
  };

  const renderClusterTiles = (clusters: MdaCluster[]): void => {
    if (!clusterTiles) return;
    const tiles = [
      `<button type="button" class="mda-tile" data-tile data-cluster-id="0" aria-pressed="false">
        <span class="mda-tile__title">All Clusters</span>
        <span class="mda-tile__meta">Wildcard</span>
      </button>`,
      ...clusters.map((cluster) => `
        <button type="button" class="mda-tile" data-tile data-cluster-id="${cluster.id_cluster}" aria-pressed="false" title="${escapeHtml(cluster.cluster_name)}">
          <span class="mda-tile__title">${escapeHtml(cluster.cluster_name)}</span>
          <span class="mda-tile__meta">VPIP ${escapeHtml(formatPercentFromRatio(cluster.vpip_mean))} / PFR ${escapeHtml(formatPercentFromRatio(cluster.pfr_mean))}</span>
        </button>`),
    ];
    clusterTiles.innerHTML = tiles.join('');
  };

  const renderScenarioTiles = (scenarios: MdaScenario[]): void => {
    if (!scenarioTiles) return;
    const tiles = [
      `<button type="button" class="mda-tile" data-tile data-scenario-id="0" aria-pressed="false">
        <span class="mda-tile__title">All Scenarios</span>
      </button>`,
      ...scenarios.map((scenario) => `
        <button type="button" class="mda-tile" data-tile data-scenario-id="${scenario.id_scenario}" aria-pressed="false" title="${escapeHtml(scenario.description || scenario.name)}">
          <span class="mda-tile__title">${escapeHtml(scenario.name)}</span>
        </button>`),
    ];
    scenarioTiles.innerHTML = tiles.join('');
  };

  const renderPositionTiles = (positions: MdaPosition[]): void => {
    if (!positionTiles) return;
    const tiles = [
      `<button type="button" class="mda-tile" data-tile data-position-id="0" aria-pressed="false">
        <span class="mda-tile__title">All Positions</span>
      </button>`,
      ...positions.map((position) => `
        <button type="button" class="mda-tile" data-tile data-position-id="${position.id_position}" aria-pressed="false">
          <span class="mda-tile__title">${escapeHtml(position.name)}</span>
        </button>`),
    ];
    positionTiles.innerHTML = tiles.join('');
  };

  const renderStackTiles = (stacks: MdaStackCluster[]): void => {
    if (!stackTiles) return;
    const tiles = [
      `<button type="button" class="mda-tile" data-tile data-stack-id="0" aria-pressed="false">
        <span class="mda-tile__title">All Stacks</span>
        <span class="mda-tile__meta">Wildcard</span>
      </button>`,
      ...stacks.map((stack) => `
        <button type="button" class="mda-tile" data-tile data-stack-id="${stack.id_stack_cluster}" aria-pressed="false" title="${escapeHtml(stack.cluster_name)}">
          <span class="mda-tile__title">${escapeHtml(stack.cluster_name)}</span>
          <span class="mda-tile__meta">${escapeHtml(String(stack.bb_min))}\u2013${escapeHtml(String(stack.bb_max))} bb</span>
        </button>`),
    ];
    stackTiles.innerHTML = tiles.join('');
  };

  const renderFilters = (data: MdaFiltersResponse): void => {
    renderClusterTiles(data.clusters ?? []);
    renderScenarioTiles(data.scenarios ?? []);
    renderPositionTiles(data.positions ?? []);
    renderStackTiles(data.stack_clusters ?? []);
    syncSelectedTiles();
  };

  const loadFilters = async (): Promise<void> => {
    if (disposed) return;
    setStatus('Loading MDA filters\u2026');
    try {
      const data = await client.getMdaFilters();
      if (disposed) return;
      renderFilters(data);
      setError(null);
    } catch (err) {
      if (disposed) return;
      const message = err instanceof CompanionApiError
        ? `Failed to load MDA filters (${err.status} ${err.statusText}).`
        : 'Failed to load MDA filters.';
      setError(message);
      setStatus('Filter load failed');
    }
  };

  const refresh = async (): Promise<void> => {
    await loadFilters();
    await loadRange();
  };

  const handleTileClick = (event: Event): void => {
    const target = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-tile]');
    if (!target) return;
    if (clusterTiles?.contains(target)) {
      selection.clusterId = Number(target.getAttribute('data-cluster-id') ?? '0');
    } else if (scenarioTiles?.contains(target)) {
      selection.scenarioId = Number(target.getAttribute('data-scenario-id') ?? '0');
    } else if (positionTiles?.contains(target)) {
      selection.positionId = Number(target.getAttribute('data-position-id') ?? '0');
    } else if (stackTiles?.contains(target)) {
      selection.stackId = Number(target.getAttribute('data-stack-id') ?? '0');
    }
    syncSelectedTiles();
    void loadRange();
  };

  const buildSendText = (): string => {
    const source = currentRange?.range_text?.trim() || matrix?.getRangeText() || '';
    return stripRangeCounts(source);
  };

  const handleSend = (side: MdaApplySide): void => {
    const text = buildSendText();
    if (!text) {
      setSaveMessage('No range available to send.', true);
      return;
    }
    options.onApplyRange?.(side, text);
    setSaveMessage(`Sent range to ${side.toUpperCase()} player.`);
  };

  const handleSave = async (): Promise<void> => {
    if (!isEditable()) return;
    if (!currentRange || !matrix) return;
    const rangeText = matrix.getRangeText();
    if (saveBtn) saveBtn.disabled = true;
    setStatus('Saving range\u2026');
    try {
      await client.saveMdaRange({
        cluster_id: selection.clusterId,
        scenario_id: selection.scenarioId,
        position_id: selection.positionId,
        stack_id: selection.stackId,
        range_text: rangeText,
      });
      if (disposed) return;
      setError(null);
      setStatus('Range saved');
      setSaveMessage('Range saved to database.');
      await loadRange();
    } catch (err) {
      if (disposed) return;
      const message = err instanceof CompanionApiError
        ? `Failed to save range (${err.status} ${err.statusText}).`
        : 'Failed to save range.';
      setError(message);
      setStatus('Save failed');
      setSaveMessage(message, true);
    } finally {
      if (!disposed) updateActionButtons();
    }
  };

  // Build the range matrix.
  if (matrixHost) {
    matrix = createRangeMatrix({
      mount: matrixHost,
      mode: 'range' as RangeMatrixMode,
      readOnly: true,
      onChange: () => {
        updateTotals();
      },
      onHover: (detail) => {
        updateHoverReadout(detail.handClass);
      },
    });
    // The shared matrix currently exposes painter mode; hide its internal mode buttons
    // so the explorer keeps a single 'range' display mode.
    if (matrix.modesElement) matrix.modesElement.hidden = true;
  }

  editToggle?.addEventListener('change', () => {
    const enabled = Boolean(editToggle.checked) && isEditable();
    matrix?.setPainterMode(enabled);
    if (weightSlider) weightSlider.disabled = !enabled;
    if (matrix) matrix.element.classList.toggle('is-editing', enabled);
  });

  weightSlider?.addEventListener('input', () => {
    const pct = Math.min(100, Math.max(0, Number(weightSlider.value) || 0));
    if (weightOutput) weightOutput.textContent = `${pct}%`;
    matrix?.setPaintWeight(pct / 100);
  });

  cleanToggle?.addEventListener('change', () => {
    void loadRange();
  });

  refreshBtn?.addEventListener('click', () => {
    void refresh();
  });

  saveBtn?.addEventListener('click', () => {
    void handleSave();
  });

  sendOopBtn?.addEventListener('click', () => handleSend('oop'));
  sendIpBtn?.addEventListener('click', () => handleSend('ip'));

  clusterTiles?.addEventListener('click', handleTileClick);
  scenarioTiles?.addEventListener('click', handleTileClick);
  positionTiles?.addEventListener('click', handleTileClick);
  stackTiles?.addEventListener('click', handleTileClick);

  if (options.mount) {
    options.mount.replaceChildren(element);
  }

  void refresh();

  return {
    element,
    refresh,
    destroy: () => {
      disposed = true;
      if (saveMessageTimer !== null) window.clearTimeout(saveMessageTimer);
      matrix?.destroy();
      matrix = null;
      element.remove();
    },
  };
}
