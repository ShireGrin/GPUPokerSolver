/**
 * Hero Stats & Played Ranges component.
 *
 * Filter bar backed by GET /config (default_players + pt4_databases), KPI cards
 * and compact Position/Stack breakdown tables from GET /stats/summary, and a
 * read-only 13x13 RangeMatrix from GET /stats/ranges with Played Freq / EV
 * Heatmap modes, hover inspector, and Send to OOP/IP buttons.
 */

import {
  CompanionClient,
  CompanionApiError,
  type CompanionConfig,
  type StatsFilterParams,
  type StatsHand,
  type StatsOverall,
  type StatsPositionBreakdown,
  type StatsRangeAction,
  type StatsRangesResponse,
  type StatsStackBreakdown,
} from '../../api/companionClient.ts';
import {
  createRangeMatrix,
  type HandHeatData,
  type RangeMatrixController,
  type RangeMatrixHeatData,
} from '../range-matrix/range-matrix.ts';
import templateHtml from './hero-stats-panel.html?raw';
import './hero-stats-panel.css';

export type HeroStatsApplySide = 'oop' | 'ip';
export type HeroStatsMatrixMode = 'freq' | 'ev';

export interface HeroStatsPanelOptions {
  mount?: HTMLElement;
  client?: CompanionClient;
  onApplyRange?: (side: HeroStatsApplySide, rangeText: string) => void;
}

export interface HeroStatsPanelController {
  readonly element: HTMLElement;
  refresh: () => Promise<void>;
  destroy: () => void;
}

interface HeroStatsFilterState {
  player: string;
  db: string;
  position: string;
  minStackBb: string;
  maxStackBb: string;
  minBuyin: string;
  maxBuyin: string;
  dateFrom: string;
  dateTo: string;
  action: StatsRangeAction;
}

function formatIsoDate(date: Date): string {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function defaultDateRange(days = 30): { dateFrom: string; dateTo: string } {
  const today = new Date();
  const from = new Date(today.getTime() - days * 24 * 60 * 60 * 1000);
  return { dateFrom: formatIsoDate(from), dateTo: formatIsoDate(today) };
}

function createDefaultFilters(): HeroStatsFilterState {
  const { dateFrom, dateTo } = defaultDateRange(30);
  return {
    player: '',
    db: '',
    position: '',
    minStackBb: '',
    maxStackBb: '',
    minBuyin: '',
    maxBuyin: '',
    dateFrom,
    dateTo,
    action: 'vpip',
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatInt(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '0';
  return Math.round(Number(value)).toLocaleString('en-US');
}

function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  return `${Number(value).toFixed(1)}%`;
}

function formatBb(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  return Number(value).toFixed(digits);
}

function parseOptionalNumber(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : undefined;
}

function normalizeAction(value: string | null | undefined): StatsRangeAction {
  switch (value) {
    case 'all':
    case 'vpip':
    case 'pfr':
    case 'rfi':
    case 'call':
    case 'limp':
      return value;
    default:
      return 'vpip';
  }
}

function stackBucketToRange(bucket: string): { min?: number; max?: number } {
  const match = bucket.match(/(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)/);
  if (!match) return {};
  const min = Number(match[1]);
  const max = Number(match[2]);
  return {
    min: Number.isFinite(min) ? min : undefined,
    max: Number.isFinite(max) ? max : undefined,
  };
}

export function createHeroStatsPanel(
  options: HeroStatsPanelOptions = {},
): HeroStatsPanelController {
  const template = document.createElement('template');
  template.innerHTML = templateHtml.trim();
  const element = template.content.firstElementChild as HTMLElement | null;
  if (!element) throw new Error('Hero Stats Panel template is empty');

  const client = options.client ?? new CompanionClient();

  const statusEl = element.querySelector<HTMLElement>('[data-stats-status]');
  const errorEl = element.querySelector<HTMLElement>('[data-stats-error]');
  const refreshBtn = element.querySelector<HTMLButtonElement>('[data-stats-refresh]');
  const filtersForm = element.querySelector<HTMLFormElement>('[data-stats-filters]');
  const loadingEl = element.querySelector<HTMLElement>('[data-stats-loading]');
  const kpisEl = element.querySelector<HTMLElement>('[data-stats-kpis]');
  const byPositionBody = element.querySelector<HTMLElement>('[data-stats-by-position]');
  const byStackBody = element.querySelector<HTMLElement>('[data-stats-by-stack]');
  const matrixHost = element.querySelector<HTMLElement>('[data-stats-matrix-host]');
  const inspectorEl = element.querySelector<HTMLElement>('[data-stats-inspector]');
  const rangeTextEl = element.querySelector<HTMLElement>('[data-stats-range-text]');
  const sendOopBtn = element.querySelector<HTMLButtonElement>('[data-stats-send-oop]');
  const sendIpBtn = element.querySelector<HTMLButtonElement>('[data-stats-send-ip]');
  const saveMsgEl = element.querySelector<HTMLElement>('[data-stats-save-message]');

  const playerInput = element.querySelector<HTMLInputElement>('[data-filter-player]');
  const dbSelect = element.querySelector<HTMLSelectElement>('[data-filter-db]');
  const positionSelect = element.querySelector<HTMLSelectElement>('[data-filter-position]');
  const minStackInput = element.querySelector<HTMLInputElement>('[data-filter-min-stack]');
  const maxStackInput = element.querySelector<HTMLInputElement>('[data-filter-max-stack]');
  const minBuyinInput = element.querySelector<HTMLInputElement>('[data-filter-min-buyin]');
  const maxBuyinInput = element.querySelector<HTMLInputElement>('[data-filter-max-buyin]');
  const dateFromInput = element.querySelector<HTMLInputElement>('[data-filter-date-from]');
  const dateToInput = element.querySelector<HTMLInputElement>('[data-filter-date-to]');
  const actionSelect = element.querySelector<HTMLSelectElement>('[data-filter-action]');

  let matrix: RangeMatrixController | null = null;
  let matrixMode: HeroStatsMatrixMode = 'freq';
  let currentRanges: StatsRangesResponse | null = null;
  let appliedFilters: HeroStatsFilterState = createDefaultFilters();
  let requestToken = 0;
  let disposed = false;
  let messageTimer: number | null = null;
  let configLoaded = false;

  const setStatus = (text: string): void => {
    if (statusEl) statusEl.textContent = text;
  };

  const setError = (message: string | null): void => {
    if (!errorEl) return;
    errorEl.hidden = !message;
    errorEl.textContent = message ?? '';
  };

  const setLoading = (loading: boolean): void => {
    if (loadingEl) loadingEl.hidden = !loading;
    if (refreshBtn) refreshBtn.disabled = loading;
  };

  const setMessage = (message: string, isError = false): void => {
    if (!saveMsgEl) return;
    saveMsgEl.hidden = false;
    saveMsgEl.textContent = message;
    saveMsgEl.classList.toggle('is-error', isError);
    if (messageTimer !== null) window.clearTimeout(messageTimer);
    messageTimer = window.setTimeout(() => {
      if (!disposed && saveMsgEl) saveMsgEl.hidden = true;
      messageTimer = null;
    }, 4500);
  };

  const readFiltersFromDom = (): HeroStatsFilterState => ({
    player: playerInput?.value.trim() ?? '',
    db: dbSelect?.value ?? '',
    position: positionSelect?.value ?? '',
    minStackBb: minStackInput?.value.trim() ?? '',
    maxStackBb: maxStackInput?.value.trim() ?? '',
    minBuyin: minBuyinInput?.value.trim() ?? '',
    maxBuyin: maxBuyinInput?.value.trim() ?? '',
    dateFrom: dateFromInput?.value ?? '',
    dateTo: dateToInput?.value ?? '',
    action: normalizeAction(actionSelect?.value),
  });

  const writeFiltersToDom = (state: HeroStatsFilterState): void => {
    if (playerInput) playerInput.value = state.player;
    if (dbSelect) dbSelect.value = state.db;
    if (positionSelect) positionSelect.value = state.position;
    if (minStackInput) minStackInput.value = state.minStackBb;
    if (maxStackInput) maxStackInput.value = state.maxStackBb;
    if (minBuyinInput) minBuyinInput.value = state.minBuyin;
    if (maxBuyinInput) maxBuyinInput.value = state.maxBuyin;
    if (dateFromInput) dateFromInput.value = state.dateFrom;
    if (dateToInput) dateToInput.value = state.dateTo;
    if (actionSelect) actionSelect.value = state.action;
  };

  const toSummaryParams = (state: HeroStatsFilterState): StatsFilterParams => ({
    player: state.player || undefined,
    db: state.db || undefined,
    position: state.position || undefined,
    min_stack_bb: parseOptionalNumber(state.minStackBb),
    max_stack_bb: parseOptionalNumber(state.maxStackBb),
    min_buyin: parseOptionalNumber(state.minBuyin),
    max_buyin: parseOptionalNumber(state.maxBuyin),
    date_from: state.dateFrom || undefined,
    date_to: state.dateTo || undefined,
  });

  const populateConfig = (config: CompanionConfig): void => {
    if (dbSelect) {
      const databases = config.pt4_databases ?? [];
      dbSelect.innerHTML = [
        '<option value="">All databases</option>',
        ...databases.map((db) => `<option value="${escapeHtml(db)}">${escapeHtml(db)}</option>`),
      ].join('');
    }
    if (!configLoaded && playerInput) {
      const defaults = config.default_players ?? [];
      if (defaults.length > 0) {
        playerInput.value = defaults.join(',');
      }
      configLoaded = true;
    }
  };

  const renderKpis = (overall: StatsOverall): void => {
    if (!kpisEl) return;
    const cards: Array<{ label: string; value: string; hint?: string }> = [
      { label: 'Hands', value: formatInt(overall.hands) },
      { label: 'VPIP %', value: formatPercent(overall.vpip_pct) },
      { label: 'PFR %', value: formatPercent(overall.pfr_pct) },
      { label: '3-Bet %', value: formatPercent(overall.threebet_pct) },
      { label: 'Net BB', value: formatBb(overall.net_bb), hint: `${formatBb(overall.bb_per_100)} bb/100` },
      { label: 'EV BB', value: formatBb(overall.ev_bb), hint: `${formatBb(overall.ev_bb_per_100)} bb/100` },
      {
        label: 'GTO Decisions',
        value: formatInt(overall.gto_decisions),
        hint: `Total EV Loss ${formatBb(overall.total_ev_loss)}`,
      },
    ];
    kpisEl.innerHTML = cards
      .map((card) => `
        <div class="hero-stats__kpi">
          <span class="hero-stats__kpi-label">${escapeHtml(card.label)}</span>
          <span class="hero-stats__kpi-value">${escapeHtml(card.value)}</span>
          ${card.hint ? `<span class="hero-stats__kpi-hint">${escapeHtml(card.hint)}</span>` : ''}
        </div>`)
      .join('');
  };

  const renderPositionRows = (rows: StatsPositionBreakdown[]): void => {
    if (!byPositionBody) return;
    if (rows.length === 0) {
      byPositionBody.innerHTML = '<tr><td colspan="6" class="hero-stats__empty">No position data.</td></tr>';
      return;
    }
    byPositionBody.innerHTML = rows
      .map((row) => `
        <tr class="hero-stats__row" data-position-row="${escapeHtml(row.position)}" tabindex="0">
          <td>${escapeHtml(row.position)}</td>
          <td class="num">${escapeHtml(formatInt(row.hands))}</td>
          <td class="num">${escapeHtml(formatPercent(row.vpip_pct))}</td>
          <td class="num">${escapeHtml(formatPercent(row.pfr_pct))}</td>
          <td class="num">${escapeHtml(formatBb(row.net_bb))}</td>
          <td class="num">${escapeHtml(formatBb(row.ev_bb))}</td>
        </tr>`)
      .join('');
  };

  const renderStackRows = (rows: StatsStackBreakdown[]): void => {
    if (!byStackBody) return;
    if (rows.length === 0) {
      byStackBody.innerHTML = '<tr><td colspan="6" class="hero-stats__empty">No stack data.</td></tr>';
      return;
    }
    byStackBody.innerHTML = rows
      .map((row) => `
        <tr class="hero-stats__row" data-stack-row="${escapeHtml(row.bucket)}" tabindex="0">
          <td>${escapeHtml(row.bucket)}</td>
          <td class="num">${escapeHtml(formatInt(row.hands))}</td>
          <td class="num">${escapeHtml(formatPercent(row.vpip_pct))}</td>
          <td class="num">${escapeHtml(formatPercent(row.pfr_pct))}</td>
          <td class="num">${escapeHtml(formatBb(row.net_bb))}</td>
          <td class="num">${escapeHtml(formatBb(row.ev_bb))}</td>
        </tr>`)
      .join('');
  };

  const updateInspector = (handClass: string | null): void => {
    if (!inspectorEl) return;
    const scopeLabel = appliedFilters.action === 'all' ? 'all dealt hands' : `${appliedFilters.action.toUpperCase()} hands`;
    if (!handClass) {
      inspectorEl.textContent = `Hover a hand class to inspect played frequency and EV (${scopeLabel}).`;
      return;
    }
    const hand: StatsHand | undefined = currentRanges?.hands?.[handClass];
    if (!hand) {
      inspectorEl.innerHTML = `<strong>${escapeHtml(handClass)}</strong> · No sample`;
      return;
    }
    const freqPct = hand.freq > 1 ? hand.freq : hand.freq * 100;
    const evPart = appliedFilters.action !== 'all' && hand.played <= 0
      ? `Not played (${escapeHtml(appliedFilters.action.toUpperCase())})`
      : `Net BB ${escapeHtml(formatBb(hand.net_bb))} · EV BB ${escapeHtml(formatBb(hand.ev_bb))} · ` +
        `bb/100 ${escapeHtml(formatBb(hand.bb_per_100))} · EV bb/100 ${escapeHtml(formatBb(hand.ev_bb_per_100))}`;
    inspectorEl.innerHTML =
      `<strong>${escapeHtml(handClass)}</strong> · Played ${escapeHtml(formatInt(hand.played))}/${escapeHtml(formatInt(hand.dealt))} (${escapeHtml(formatPercent(freqPct))}) · ${evPart}`;
  };

  const buildHeatData = (ranges: StatsRangesResponse): RangeMatrixHeatData => {
    const heat: Record<string, HandHeatData> = {};
    const filterByPlayed = appliedFilters.action !== 'all';
    for (const [code, hand] of Object.entries(ranges.hands ?? {})) {
      // Display total EV in BB (naturally sample-size weighted). When filtered to a specific
      // action (VPIP/PFR/RFI/etc.), hide EV for unplayed hands so ante/blind folds stay blank.
      const ev = Number(hand?.ev_bb ?? NaN);
      const dealt = Number(hand?.dealt ?? 0);
      const played = Number(hand?.played ?? 0);
      const subLabel = dealt > 0 ? `${played}/${dealt}` : '';
      const showEv = Number.isFinite(ev) && (!filterByPlayed || played > 0);
      heat[code] = {
        ev: showEv ? ev : undefined,
        subLabel,
      };
    }
    return heat;
  };

  const applyRanges = (ranges: StatsRangesResponse): void => {
    currentRanges = ranges;
    const weights: Record<string, number> = {};
    for (const [code, hand] of Object.entries(ranges.hands ?? {})) {
      const freq = Number(hand?.freq ?? 0);
      if (Number.isFinite(freq) && freq > 0) {
        // Support either 0..1 ratios or 0..100 percentages.
        weights[code] = freq > 1 ? Math.min(1, freq / 100) : Math.min(1, freq);
      }
    }
    if (matrix) {
      matrix.setWeights(weights);
      matrix.setHeatData(buildHeatData(ranges));
      matrix.setMode(matrixMode === 'ev' ? 'ev' : 'range');
    }
    if (rangeTextEl) {
      rangeTextEl.textContent = ranges.range_text ? `${ranges.range_text}` : '';
      rangeTextEl.title = ranges.range_text ?? '';
    }
    const hasRange = Boolean(ranges.range_text && ranges.range_text.trim().length > 0);
    if (sendOopBtn) sendOopBtn.disabled = !hasRange;
    if (sendIpBtn) sendIpBtn.disabled = !hasRange;
    updateInspector(null);
  };

  const setActiveDatePreset = (preset: string | null): void => {
    for (const btn of element.querySelectorAll<HTMLButtonElement>('[data-date-preset]')) {
      btn.classList.toggle('is-active', btn.dataset.datePreset === preset);
    }
  };

  const loadData = async (forceRefresh = false): Promise<void> => {
    if (disposed) return;
    const token = ++requestToken;
    setError(null);
    setLoading(true);
    setStatus('Loading hero stats…');
    try {
      if (!configLoaded) {
        const config = await client.getConfig();
        if (disposed || token !== requestToken) return;
        populateConfig(config);
      }
      // Read filters AFTER populateConfig so initial load includes default Hero player & 30d window.
      appliedFilters = readFiltersFromDom();
      const params: StatsFilterParams = {
        ...toSummaryParams(appliedFilters),
        refresh: forceRefresh || undefined,
      };
      const [summary, ranges] = await Promise.all([
        client.getStatsSummary(params),
        client.getStatsRanges({ ...params, action: appliedFilters.action }),
      ]);
      if (disposed || token !== requestToken) return;
      renderKpis(summary.overall);
      renderPositionRows(summary.by_position ?? []);
      renderStackRows(summary.by_stack ?? []);
      applyRanges(ranges);
      const cacheTag = summary.cached && ranges.cached ? ' · cached' : '';
      setStatus(
        `Loaded ${formatInt(summary.overall.hands)} hands · ${formatInt(ranges.total_played)} played (${formatPercent(ranges.vpip_pct)} VPIP)${cacheTag}`,
      );
    } catch (err) {
      if (disposed || token !== requestToken) return;
      const message = err instanceof CompanionApiError
        ? `Failed to load hero stats (${err.status} ${err.statusText}).`
        : 'Failed to load hero stats.';
      setError(message);
      setStatus('Stats load failed');
    } finally {
      if (!disposed && token === requestToken) setLoading(false);
    }
  };

  const selectPosition = (position: string): void => {
    if (positionSelect) positionSelect.value = position;
    void loadData();
  };

  const selectStackBucket = (bucket: string): void => {
    const { min, max } = stackBucketToRange(bucket);
    if (minStackInput) minStackInput.value = min !== undefined ? String(min) : '';
    if (maxStackInput) maxStackInput.value = max !== undefined ? String(max) : '';
    void loadData();
  };

  const onFiltersSubmit = (event: Event): void => {
    event.preventDefault();
    void loadData();
  };

  const onRefresh = (): void => {
    configLoaded = false;
    void loadData(true);
  };

  const onModeClick = (event: MouseEvent): void => {
    const target = event.target as HTMLElement | null;
    const presetBtn = target?.closest<HTMLButtonElement>('[data-date-preset]');
    if (presetBtn && presetBtn.dataset.datePreset) {
      const preset = presetBtn.dataset.datePreset;
      if (preset === 'all') {
        if (dateFromInput) dateFromInput.value = '';
        if (dateToInput) dateToInput.value = '';
      } else {
        const days = Number(preset);
        if (Number.isFinite(days) && days > 0) {
          const { dateFrom, dateTo } = defaultDateRange(days);
          if (dateFromInput) dateFromInput.value = dateFrom;
          if (dateToInput) dateToInput.value = dateTo;
        }
      }
      setActiveDatePreset(preset);
      void loadData();
      return;
    }
    const btn = target?.closest<HTMLButtonElement>('[data-stats-mode]');
    if (!btn) return;
    const mode = btn.dataset.statsMode === 'ev' ? 'ev' : 'freq';
    if (mode === matrixMode) return;
    matrixMode = mode;
    for (const b of element.querySelectorAll<HTMLButtonElement>('[data-stats-mode]')) {
      const active = b.dataset.statsMode === matrixMode;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    if (matrix) {
      matrix.setMode(matrixMode === 'ev' ? 'ev' : 'range');
      if (currentRanges) matrix.setHeatData(buildHeatData(currentRanges));
    }
  };

  const onBreakdownClick = (event: MouseEvent): void => {
    const target = event.target as HTMLElement | null;
    const posRow = target?.closest<HTMLElement>('[data-position-row]');
    if (posRow?.dataset.positionRow) {
      selectPosition(posRow.dataset.positionRow);
      return;
    }
    const stackRow = target?.closest<HTMLElement>('[data-stack-row]');
    if (stackRow?.dataset.stackRow) {
      selectStackBucket(stackRow.dataset.stackRow);
    }
  };

  const onBreakdownKeydown = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const target = event.target as HTMLElement | null;
    const posRow = target?.closest<HTMLElement>('[data-position-row]');
    if (posRow?.dataset.positionRow) {
      event.preventDefault();
      selectPosition(posRow.dataset.positionRow);
      return;
    }
    const stackRow = target?.closest<HTMLElement>('[data-stack-row]');
    if (stackRow?.dataset.stackRow) {
      event.preventDefault();
      selectStackBucket(stackRow.dataset.stackRow);
    }
  };

  const sendRange = (side: HeroStatsApplySide): void => {
    const rangeText = currentRanges?.range_text?.trim() ?? '';
    if (!rangeText) {
      setMessage('No played range available to send.', true);
      return;
    }
    options.onApplyRange?.(side, rangeText);
    const label = side === 'oop' ? 'OOP' : 'IP';
    setMessage(`Sent played range to ${label}.`);
  };

  const onSendOop = (): void => sendRange('oop');
  const onSendIp = (): void => sendRange('ip');

  filtersForm?.addEventListener('submit', onFiltersSubmit);
  refreshBtn?.addEventListener('click', onRefresh);
  element.addEventListener('click', onModeClick);
  byPositionBody?.addEventListener('click', onBreakdownClick);
  byStackBody?.addEventListener('click', onBreakdownClick);
  byPositionBody?.addEventListener('keydown', onBreakdownKeydown);
  byStackBody?.addEventListener('keydown', onBreakdownKeydown);
  sendOopBtn?.addEventListener('click', onSendOop);
  sendIpBtn?.addEventListener('click', onSendIp);

  if (matrixHost) {
    matrix = createRangeMatrix({
      mount: matrixHost,
      readOnly: true,
      hideModeButtons: true,
      mode: 'range',
      onHover: (detail) => updateInspector(detail.handClass),
    });
  }

  writeFiltersToDom(appliedFilters);
  setActiveDatePreset('30');

  if (options.mount) {
    options.mount.appendChild(element);
  }

  return {
    element,
    refresh: loadData,
    destroy: () => {
      disposed = true;
      if (messageTimer !== null) window.clearTimeout(messageTimer);
      filtersForm?.removeEventListener('submit', onFiltersSubmit);
      refreshBtn?.removeEventListener('click', onRefresh);
      element.removeEventListener('click', onModeClick);
      byPositionBody?.removeEventListener('click', onBreakdownClick);
      byStackBody?.removeEventListener('click', onBreakdownClick);
      byPositionBody?.removeEventListener('keydown', onBreakdownKeydown);
      byStackBody?.removeEventListener('keydown', onBreakdownKeydown);
      sendOopBtn?.removeEventListener('click', onSendOop);
      sendIpBtn?.removeEventListener('click', onSendIp);
      matrix?.destroy();
      matrix = null;
      element.remove();
    },
  };
}

export default createHeroStatsPanel;
