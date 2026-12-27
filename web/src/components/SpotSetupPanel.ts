import {
  SolverApiError,
  SolverClient,
  type BetSizes,
  type GpuEstimateResponse,
  type GpuMode,
  type SolveStartResponse,
  type SolveStopResponse,
  type SolverEngine,
  type SolverPrecision,
  type TreeBuildResponse,
  type TreeEstimateResponse,
} from '../api/solverClient';
import {
  getAllCards,
  getLiveCards,
  type Card,
  type SuitChar,
} from '../lib/cards';
import {
  countRangeCombos,
  formatRangeText,
  getHandClassGrid,
  getRangePresets,
  setRangeWeight,
  tryParseRangeText,
  type HandClass,
} from '../lib/ranges';
import {
  type SolverTelemetrySnapshot,
  type SolverTelemetryStore,
} from '../lib/useSolverTelemetry';

export interface SpotSetupPanelOptions {
  store: SolverTelemetryStore;
  client?: SolverClient;
  mount?: HTMLElement;
}

export interface LoadSpotPayload {
  board: string;
  pot: number;
  effective_stack: number;
  range_oop?: string;
  range_ip?: string;
  bet_sizes?: Partial<BetSizes>;
}

export interface SpotSetupPanelController {
  readonly element: HTMLElement;
  readonly client: SolverClient;
  render: (snapshot?: SolverTelemetrySnapshot) => void;
  loadSpot: (spot: LoadSpotPayload) => void;
  destroy: () => void;
}

type StreetKey = 'flop' | 'turn' | 'river';
type Role = 'ip' | 'oop';

interface RangeState {
  weights: Record<string, number>;
  text: string;
  textError: string | null;
  presetId: string;
  selectedHand: string | null;
}

interface EngineState {
  engine: SolverEngine;
  precision: SolverPrecision;
  gpuMode: GpuMode;
  iterations: number;
  exploitabilityTarget: number;
  threads: number;
  useIsomorphism: boolean;
}

interface ActionState {
  pending: 'build' | 'estimate' | 'start' | 'stop' | null;
  message: string | null;
  error: string | null;
  estimate: TreeEstimateResponse | null;
}

interface SpotState {
  board: (Card | null)[];
  pickerTarget: number;
  pot: number;
  effectiveStack: number;
  raiseLimit: number;
  allInThreshold: number;
  betSizes: BetSizes;
  engine: EngineState;
  action: ActionState;
  ip: RangeState;
  oop: RangeState;
  drawerOpen: boolean;
  drawerRole: Role;
}

const STREETS: readonly StreetKey[] = ['flop', 'turn', 'river'];
const SLOT_LABELS = ['Flop 1', 'Flop 2', 'Flop 3', 'Turn', 'River'];
const SUIT_ORDER: readonly SuitChar[] = ['s', 'h', 'd', 'c'];
const SUIT_COLOR: Record<SuitChar, string> = {
  s: '#e6edf3',
  h: '#ff7b72',
  d: '#58a6ff',
  c: '#56d364',
};
const SUIT_GLYPH: Record<SuitChar, string> = {
  s: '\u2660',
  h: '\u2665',
  d: '\u2666',
  c: '\u2663',
};
const RANK_DISPLAY_ORDER = ['A', 'K', 'Q', 'J', 'T', '9', '8', '7', '6', '5', '4', '3', '2'];
const VRAM_CAP_PCT = 95;
const ENGINE_OPTIONS: readonly { value: SolverEngine; label: string }[] = [
  { value: 'gpu_hip', label: 'GPU (HIP)' },
  { value: 'cpu_pcfr', label: 'CPU (PCFR)' },
];
const PRECISION_OPTIONS: readonly { value: SolverPrecision; label: string }[] = [
  { value: 'fp32', label: 'FP32' },
  { value: 'bf16', label: 'BF16' },
  { value: 'fp16', label: 'FP16' },
  { value: 'mixed_fp8', label: 'Mixed FP8' },
  { value: 'fp8', label: 'FP8' },
];
const GPU_MODE_OPTIONS: readonly { value: GpuMode; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'single', label: 'Single GPU' },
  { value: 'multi', label: 'Multi GPU' },
];

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatSizeList(sizes: readonly number[]): string {
  return sizes.join(', ');
}

function parseSizeList(raw: string): number[] {
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => Number(part))
    .filter((value) => Number.isFinite(value) && value > 0)
    .map((value) => Math.round(value * 100) / 100);
}

function defaultRangeState(presetId: string): RangeState {
  const preset = getRangePresets().find((item) => item.id === presetId);
  const weights = preset ? { ...preset.weights } : {};
  return {
    weights,
    text: formatRangeText(weights),
    textError: null,
    presetId: preset ? preset.id : '',
    selectedHand: null,
  };
}

function emptyRangeState(): RangeState {
  return {
    weights: {},
    text: '',
    textError: null,
    presetId: '',
    selectedHand: null,
  };
}

function deadCardsFromBoard(board: readonly (Card | null)[]): string[] {
  return board.filter((card): card is Card => card !== null).map((card) => card.code);
}

function handClassKindLabel(handClass: HandClass): string {
  if (handClass.kind === 'pair') {
    return 'Pair';
  }
  return handClass.kind === 'suited' ? 'Suited' : 'Offsuit';
}

function renderCardButton(card: Card, disabled: boolean, selected: boolean): string {
  const color = SUIT_COLOR[card.suit];
  return `
    <button
      type="button"
      class="spot-card-button${selected ? ' is-selected' : ''}"
      data-card-index="${card.index}"
      style="color: ${color}"
      ${disabled ? 'disabled' : ''}
      aria-pressed="${selected}"
      aria-label="${card.rank} ${SUIT_GLYPH[card.suit]}"
    >
      <span class="spot-card-button__rank">${card.rank}</span>
      <span class="spot-card-button__suit" aria-hidden="true">${SUIT_GLYPH[card.suit]}</span>
    </button>
  `;
}

function renderBoardPicker(state: SpotState): string {
  const dead = deadCardsFromBoard(state.board);
  const liveCards = getLiveCards(dead);
  const allCards = getAllCards();
  const liveIndexes = new Set(liveCards.map((card) => card.index));

  const slots = SLOT_LABELS.map((label, index) => {
    const card = state.board[index];
    const active = state.pickerTarget === index;
    return `
      <button
        type="button"
        class="spot-board-slot${active ? ' is-active' : ''}${card ? ' is-filled' : ''}"
        data-board-slot="${index}"
        aria-label="${escapeHtml(label)}${card ? `: ${card.rank}${card.code[1]}` : ''}"
      >
        <span class="spot-board-slot__label">${escapeHtml(label)}</span>
        ${card
          ? `<span class="spot-board-slot__card" style="color: ${SUIT_COLOR[card.suit]}">${card.rank}${SUIT_GLYPH[card.suit]}</span>`
          : '<span class="spot-board-slot__empty">—</span>'}
      </button>
    `;
  }).join('');

  const deckRows = RANK_DISPLAY_ORDER.map((rank) => {
    const cards = SUIT_ORDER.map((suit) => {
      const card = allCards.find((item) => item.rank === rank && item.suit === suit);
      if (!card) {
        return '';
      }
      const disabled = !liveIndexes.has(card.index);
      const selected = dead.includes(card.code);
      return renderCardButton(card, disabled, selected);
    }).join('');
    return `
      <div class="spot-card-row">
        <span class="spot-card-row__rank">${rank}</span>
        <div class="spot-card-row__cards">${cards}</div>
      </div>
    `;
  }).join('');

  return `
    <div class="spot-board-picker">
      <div class="spot-board-slots">${slots}</div>
      <div class="spot-deck" aria-label="52-card deck picker">${deckRows}</div>
    </div>
  `;
}

function renderRangeSummary(role: Role, state: SpotState): string {
  const range = state[role];
  const dead = deadCardsFromBoard(state.board);
  const comboCount = countRangeCombos(range.weights, dead);
  const label = role === 'ip' ? 'IP range' : 'OOP range';
  return `
    <button type="button" class="spot-range-button" data-open-range="${role}">
      <span class="spot-range-button__title">${label}</span>
      <span class="spot-range-button__meta">${comboCount.toFixed(1)} combos</span>
      <span class="spot-range-button__text">${escapeHtml(range.text || 'No hands selected')}</span>
    </button>
  `;
}

function renderStreetInputs(street: StreetKey, sizes: readonly number[]): string {
  return `
    <div class="spot-street-row">
      <label class="spot-field">
        <span class="spot-field__label">${street.toUpperCase()} bet sizes (%)</span>
        <input
          class="spot-input"
          type="text"
          inputmode="decimal"
          data-bet-sizes="${street}"
          value="${escapeHtml(formatSizeList(sizes))}"
          placeholder="e.g. 33, 75"
        />
      </label>
    </div>
  `;
}

function renderRangeGrid(role: Role, state: SpotState): string {
  const range = state[role];
  const grid = getHandClassGrid();
  const cells = grid.map((row) => row.map((handClass) => {
    const weight = range.weights[handClass.code] ?? 0;
    const pct = Math.round(weight * 100);
    const selected = range.selectedHand === handClass.code;
    return `
      <button
        type="button"
        class="spot-range-cell${selected ? ' is-selected' : ''}"
        data-range-cell="${handClass.code}"
        data-range-role="${role}"
        style="--weight: ${weight}"
        title="${handClass.code} · ${handClassKindLabel(handClass)} · ${pct}%"
        aria-label="${handClass.code}, weight ${pct} percent"
      >
        <span>${handClass.code}</span>
        ${weight > 0 ? `<small>${pct}%</small>` : ''}
      </button>
    `;
  }).join('')).join('');

  return `<div class="spot-range-grid" role="grid" aria-label="${role.toUpperCase()} 13 by 13 hand matrix">${cells}</div>`;
}

function renderRangeDrawer(state: SpotState): string {
  if (!state.drawerOpen) {
    return '';
  }
  const role = state.drawerRole;
  const range = state[role];
  const dead = deadCardsFromBoard(state.board);
  const comboCount = countRangeCombos(range.weights, dead);
  const presets = getRangePresets().map((preset) => `
    <button
      type="button"
      class="spot-preset${range.presetId === preset.id ? ' is-active' : ''}"
      data-preset="${preset.id}"
      data-range-role="${role}"
      title="${escapeHtml(preset.description)}"
    >${escapeHtml(preset.name)}</button>
  `).join('');
  const selectedHand = range.selectedHand ?? '';
  const selectedWeight = selectedHand ? range.weights[selectedHand] ?? 0 : 0;
  const selectedPct = Math.round(selectedWeight * 100);

  return `
    <div class="spot-drawer-backdrop" data-close-range></div>
    <aside class="spot-drawer" role="dialog" aria-modal="true" aria-label="${role.toUpperCase()} range selector">
      <div class="spot-drawer__header">
        <div>
          <h2>${role === 'ip' ? 'In Position' : 'Out of Position'} Range</h2>
          <p>${comboCount.toFixed(1)} weighted combos · 13×13 matrix</p>
        </div>
        <button type="button" class="spot-icon-button" data-close-range aria-label="Close range selector">✕</button>
      </div>

      <div class="spot-drawer__presets">${presets}</div>

      <div class="spot-drawer__body">
        ${renderRangeGrid(role, state)}
        <div class="spot-range-side">
          <label class="spot-field">
            <span class="spot-field__label">Selected hand</span>
            <input class="spot-input" type="text" readonly value="${escapeHtml(selectedHand || 'Select a cell')}" />
          </label>
          <label class="spot-field">
            <span class="spot-field__label">Weight <strong>${selectedPct}%</strong></span>
            <input
              type="range"
              class="spot-range-slider"
              data-weight-slider
              min="0"
              max="100"
              step="1"
              value="${selectedPct}"
              ${selectedHand ? '' : 'disabled'}
            />
          </label>
          <label class="spot-field">
            <span class="spot-field__label">TexasSolver range text</span>
            <textarea
              class="spot-textarea"
              rows="7"
              data-range-text
              data-range-role="${role}"
              spellcheck="false"
            >${escapeHtml(range.text)}</textarea>
            ${range.textError ? `<span class="spot-error">${escapeHtml(range.textError)}</span>` : '<span class="spot-hint">Comma-separated tokens, e.g. AA:0.5,AKs,KQo</span>'}
          </label>
          <div class="spot-drawer__actions">
            <button type="button" class="spot-button spot-button--ghost" data-clear-range="${role}">Clear range</button>
            <button type="button" class="spot-button" data-close-range>Done</button>
          </div>
        </div>
      </div>
    </aside>
  `;
}

function renderEstimateResult(estimate: TreeEstimateResponse | null): string {
  if (!estimate) {
    return '';
  }
  if (estimate.engine === 'cpu_pcfr') {
    const badge = estimate.fits ? 'FITS' : 'OVER CAP';
    const pct = estimate.system_ram_gb > 0
      ? Math.min(100, (estimate.cpu_gb / estimate.system_ram_gb) * 100)
      : 0;
    return `
      <div class="spot-estimate" role="status" aria-live="polite">
        <div class="spot-estimate__head">
          <span>CPU estimate: ${estimate.cpu_gb.toFixed(2)} GB of ${estimate.system_ram_gb.toFixed(1)} GB RAM</span>
          <span class="spot-fit-badge ${estimate.fits ? 'is-fit' : 'is-over'}">${badge}</span>
        </div>
        <div class="spot-fit-row">
          <span class="spot-fit-row__label">System RAM</span>
          <progress max="100" value="${pct.toFixed(1)}" aria-label="Estimated system RAM usage">${pct.toFixed(1)}%</progress>
          <span class="spot-fit-row__value">${pct.toFixed(1)}%</span>
        </div>
      </div>
    `;
  }

  const gpuEstimate = estimate as GpuEstimateResponse;
  const badge = gpuEstimate.fits ? 'FITS' : 'OVER CAP';
  const rows = gpuEstimate.devices.map((device) => {
    const capGb = (device.free_gb !== undefined && device.free_gb > 0)
      ? device.free_gb
      : (gpuEstimate.per_device_gb > 0 ? gpuEstimate.per_device_gb / 0.95 : 0);
    const pct = capGb > 0 ? Math.min(100, (device.slice_gb / capGb) * 100) : 0;
    const deviceFits = device.fits ?? device.slice_gb <= capGb * (VRAM_CAP_PCT / 100);
    return `
      <div class="spot-fit-row">
        <span class="spot-fit-row__label">GPU ${device.device_id}</span>
        <progress max="100" value="${pct.toFixed(1)}" aria-label="GPU ${device.device_id} estimated VRAM fit">${pct.toFixed(1)}%</progress>
        <span class="spot-fit-row__value">${device.slice_gb.toFixed(2)} GB${device.free_gb !== undefined ? ` / ${device.free_gb.toFixed(1)} GB free` : ''} · ${deviceFits ? 'fits' : 'over 95% cap'}</span>
      </div>
    `;
  }).join('');
  const alternatives = gpuEstimate.alternatives.length > 0
    ? `<div class="spot-estimate__alternatives"><span>Alternatives:</span> ${gpuEstimate.alternatives.map((item) => `<code>${escapeHtml(item)}</code>`).join(' ')}</div>`
    : '';
  return `
    <div class="spot-estimate" role="status" aria-live="polite">
      <div class="spot-estimate__head">
        <span>GPU estimate (${escapeHtml(gpuEstimate.precision)}): ${gpuEstimate.total_gb.toFixed(2)} GB total, ${gpuEstimate.per_device_gb.toFixed(2)} GB/device across ${gpuEstimate.gpu_count} GPU(s)</span>
        <span class="spot-fit-badge ${gpuEstimate.fits ? 'is-fit' : 'is-over'}">${badge}</span>
      </div>
      <div class="spot-fit-bars">${rows}</div>
      ${alternatives}
    </div>
  `;
}

function renderEngineControls(state: SpotState, snapshot: SolverTelemetrySnapshot, disabledAttr: string): string {
  const engine = state.engine;
  const gpuDisabled = engine.engine === 'cpu_pcfr' ? 'disabled' : disabledAttr;
  const option = (value: string, label: string, current: string) =>
    `<option value="${value}"${value === current ? ' selected' : ''}>${escapeHtml(label)}</option>`;
  const busy = snapshot.state === 'building' || snapshot.state === 'solving';
  const solving = snapshot.state === 'solving' || snapshot.state === 'building';
  const pending = state.action.pending;
  const canStart = !busy && pending === null && snapshot.connection === 'online';

  return `
    <section class="spot-card-section spot-engine-section">
      <h3>Engine &amp; solve</h3>
      <div class="spot-parameter-grid">
        <label class="spot-field">
          <span class="spot-field__label">Engine</span>
          <select class="spot-input" data-engine-select="engine" ${disabledAttr}>
            ${ENGINE_OPTIONS.map((item) => option(item.value, item.label, engine.engine)).join('')}
          </select>
        </label>
        <label class="spot-field">
          <span class="spot-field__label">Precision</span>
          <select class="spot-input" data-engine-select="precision" ${disabledAttr}>
            ${PRECISION_OPTIONS.map((item) => option(item.value, item.label, engine.precision)).join('')}
          </select>
        </label>
        <label class="spot-field">
          <span class="spot-field__label">GPU mode</span>
          <select class="spot-input" data-engine-select="gpuMode" ${gpuDisabled}>
            ${GPU_MODE_OPTIONS.map((item) => option(item.value, item.label, engine.gpuMode)).join('')}
          </select>
        </label>
        <label class="spot-field">
          <span class="spot-field__label">Iterations</span>
          <input class="spot-input" type="number" min="1" step="1" data-engine-number="iterations" value="${engine.iterations}" ${disabledAttr} />
        </label>
        <label class="spot-field">
          <span class="spot-field__label">Exploitability target (%)</span>
          <input class="spot-input" type="number" min="0" step="0.01" data-engine-number="exploitabilityTarget" value="${engine.exploitabilityTarget}" ${disabledAttr} />
        </label>
        <label class="spot-field">
          <span class="spot-field__label">Threads</span>
          <input class="spot-input" type="number" min="1" step="1" data-engine-number="threads" value="${engine.threads}" ${disabledAttr} />
        </label>
        <label class="spot-checkbox">
          <input type="checkbox" data-engine-checkbox="useIsomorphism" ${engine.useIsomorphism ? 'checked' : ''} ${disabledAttr} />
          <span>Use isomorphism</span>
        </label>
      </div>

      <div class="spot-actions">
        <button type="button" class="spot-button spot-button--ghost" data-action="build" ${disabledAttr}>${pending === 'build' ? 'Building…' : 'Build Tree'}</button>
        <button type="button" class="spot-button spot-button--ghost" data-action="estimate" ${disabledAttr}>${pending === 'estimate' ? 'Estimating…' : 'Estimate Memory'}</button>
        <button type="button" class="spot-button" data-action="start" ${canStart ? '' : 'disabled'}>${pending === 'start' ? 'Starting…' : 'Start Solve'}</button>
        <button type="button" class="spot-button spot-button--danger" data-action="stop" ${solving && pending !== 'stop' ? '' : 'disabled'}>${pending === 'stop' ? 'Stopping…' : 'Stop Solve'}</button>
      </div>

      ${state.action.error ? `<div class="spot-action-error" role="alert">${escapeHtml(state.action.error)}</div>` : ''}
      ${state.action.message ? `<div class="spot-action-message" role="status" aria-live="polite">${escapeHtml(state.action.message)}</div>` : ''}
      ${renderEstimateResult(state.action.estimate)}
    </section>
  `;
}

export function renderSpotSetupPanelHtml(snapshot: SolverTelemetrySnapshot, state: SpotState): string {
  const busy = snapshot.state === 'building' || snapshot.state === 'solving';
  const disabledAttr = busy ? 'disabled' : '';
  const rangeDead = deadCardsFromBoard(state.board);
  const ipCombos = countRangeCombos(state.ip.weights, rangeDead);
  const oopCombos = countRangeCombos(state.oop.weights, rangeDead);

  return `
    <section class="spot-panel" aria-label="Spot setup and tree builder">
      <div class="spot-panel__header">
        <div>
          <h2>Spot Setup</h2>
          <p>Configure board, ranges, and tree constraints.</p>
        </div>
        <div class="spot-panel__summary">
          <span>IP ${ipCombos.toFixed(1)} combos</span>
          <span>OOP ${oopCombos.toFixed(1)} combos</span>
        </div>
      </div>

      <div class="spot-panel__grid">
        <section class="spot-card-section">
          <h3>Board</h3>
          ${renderBoardPicker(state)}
        </section>

        <section class="spot-card-section">
          <h3>Ranges</h3>
          <div class="spot-ranges">
            ${renderRangeSummary('ip', state)}
            ${renderRangeSummary('oop', state)}
          </div>
        </section>

        <section class="spot-card-section">
          <h3>Tree parameters</h3>
          <div class="spot-parameter-grid">
            <label class="spot-field">
              <span class="spot-field__label">Pot</span>
              <input class="spot-input" type="number" min="0" step="0.5" data-number-field="pot" value="${state.pot}" ${disabledAttr} />
            </label>
            <label class="spot-field">
              <span class="spot-field__label">Effective stack</span>
              <input class="spot-input" type="number" min="0" step="0.5" data-number-field="effectiveStack" value="${state.effectiveStack}" ${disabledAttr} />
            </label>
            <label class="spot-field">
              <span class="spot-field__label">Raise limit</span>
              <input class="spot-input" type="number" min="0" step="1" data-number-field="raiseLimit" value="${state.raiseLimit}" ${disabledAttr} />
            </label>
            <label class="spot-field">
              <span class="spot-field__label">All-in threshold</span>
              <input class="spot-input" type="number" min="0" step="0.01" data-number-field="allInThreshold" value="${state.allInThreshold}" ${disabledAttr} />
            </label>
          </div>
          <div class="spot-streets">
            ${STREETS.map((street) => renderStreetInputs(street, state.betSizes[street])).join('')}
          </div>
        </section>
      </div>

      ${renderEngineControls(state, snapshot, disabledAttr)}

      ${renderRangeDrawer(state)}
    </section>
  `;
}

export function createSpotSetupPanel(options: SpotSetupPanelOptions): SpotSetupPanelController {
  const client = options.client ?? new SolverClient({ baseUrl: options.store.getSnapshot().baseUrl });
  const element = document.createElement('div');
  element.className = 'spot-panel-host';

  const defaultPreset = getRangePresets()[0];
  const state: SpotState = {
    board: [null, null, null, null, null],
    pickerTarget: 0,
    pot: 100,
    effectiveStack: 100,
    raiseLimit: 3,
    allInThreshold: 0.67,
    betSizes: {
      flop: [33, 75],
      turn: [50, 100],
      river: [50, 100],
    },
    engine: {
      engine: 'gpu_hip',
      precision: 'fp16',
      gpuMode: 'auto',
      iterations: 500,
      exploitabilityTarget: 0.5,
      threads: Math.max(1, navigator.hardwareConcurrency || 32),
      useIsomorphism: true,
    },
    action: {
      pending: null,
      message: null,
      error: null,
      estimate: null,
    },
    ip: defaultPreset ? defaultRangeState(defaultPreset.id) : emptyRangeState(),
    oop: defaultPreset ? defaultRangeState(defaultPreset.id) : emptyRangeState(),
    drawerOpen: false,
    drawerRole: 'ip',
  };

  let snapshot = options.store.getSnapshot();

  const render = (next: SolverTelemetrySnapshot = options.store.getSnapshot()) => {
    snapshot = next;
    element.innerHTML = renderSpotSetupPanelHtml(snapshot, state);
  };

  const syncRangeText = (role: Role) => {
    state[role].text = formatRangeText(state[role].weights);
    state[role].textError = null;
  };

  const updateRangeFromText = (role: Role, raw: string) => {
    const range = state[role];
    range.text = raw;
    const parsed = tryParseRangeText(raw, { keepZeroWeights: false });
    if (parsed === null) {
      range.textError = 'Invalid TexasSolver range text.';
      return;
    }
    range.textError = null;
    range.weights = { ...parsed };
    range.presetId = '';
  };

  const getBoardString = (): string => {
    return state.board
      .filter((card): card is Card => card !== null)
      .map((card) => card.code)
      .join('');
  };

  const describeError = (error: unknown): string => {
    if (error instanceof SolverApiError) {
      const body = error.body;
      if (body && typeof body === 'object') {
        const detail = (body as { detail?: unknown }).detail;
        if (typeof detail === 'string' && detail.trim()) {
          return detail;
        }
      }
      return `${error.status} ${error.statusText}`.trim();
    }
    if (error instanceof Error && error.message) {
      return error.message;
    }
    return String(error);
  };

  const runAction = async (
    kind: 'build' | 'estimate' | 'start' | 'stop',
  ): Promise<void> => {
    if (state.action.pending !== null) {
      return;
    }
    state.action = { ...state.action, pending: kind, error: null, message: null };
    render();
    try {
      if (kind === 'build') {
        const board = getBoardString();
        if (board.length < 6) {
          throw new Error('Select at least a 3-card flop before building the tree.');
        }
        if (state.ip.textError || state.oop.textError) {
          throw new Error('Fix invalid range text before building the tree.');
        }
        const payload = {
          pot: state.pot,
          effective_stack: state.effectiveStack,
          board,
          range_oop: formatRangeText(state.oop.weights),
          range_ip: formatRangeText(state.ip.weights),
          raise_limit: state.raiseLimit,
          allin_threshold: state.allInThreshold,
          bet_sizes: state.betSizes,
        };
        const response: TreeBuildResponse = await client.buildTree(payload);
        options.store.patch({
          connection: 'online',
          state: 'idle',
          lastError: null,
        });
        state.action = {
          ...state.action,
          pending: null,
          message: `Tree built (${response.range_ip_combos.toFixed(0)} IP / ${response.range_oop_combos.toFixed(0)} OOP combos, ${response.elapsed_ms.toFixed(0)} ms)`,
        };
        await options.store.refresh();
        return;
      }

      if (kind === 'estimate') {
        const board = getBoardString();
        const estimate = await client.estimateTree({
          engine: state.engine.engine,
          precision: state.engine.precision,
          gpu_mode: state.engine.gpuMode,
          board: board.length >= 6 ? board : undefined,
          range_oop: Object.keys(state.oop.weights).length > 0 ? formatRangeText(state.oop.weights) : undefined,
          range_ip: Object.keys(state.ip.weights).length > 0 ? formatRangeText(state.ip.weights) : undefined,
        });
        state.action = {
          ...state.action,
          pending: null,
          estimate,
          message: null,
        };
        render();
        return;
      }

      if (kind === 'start') {
        const response: SolveStartResponse = await client.startSolve({
          engine: state.engine.engine,
          precision: state.engine.precision,
          gpu_mode: state.engine.gpuMode,
          iterations: Math.max(1, Math.round(state.engine.iterations)),
          accuracy: Math.max(0, state.engine.exploitabilityTarget),
          threads: Math.max(1, Math.round(state.engine.threads)),
          use_isomorphism: state.engine.useIsomorphism,
        });
        options.store.patch({
          connection: 'online',
          state: 'solving',
          iteration: 0,
          maxIterations: Math.max(1, Math.round(state.engine.iterations)),
          exploitability: null,
          elapsedMs: 0,
          lastError: null,
        });
        state.action = {
          ...state.action,
          pending: null,
          message: `Solve started (job ${response.job_id})`,
        };
        await options.store.refresh();
        return;
      }

      const response: SolveStopResponse = await client.stopSolve();
      options.store.patch({
        connection: 'online',
        state: response.status === 'idle' ? 'idle' : 'solved',
        lastError: null,
      });
      state.action = {
        ...state.action,
        pending: null,
        message: response.status === 'idle' ? 'Solver is idle' : 'Stopping solve…',
      };
      await options.store.refresh();
    } catch (error) {
      const message = describeError(error);
      state.action = {
        ...state.action,
        pending: null,
        error: message,
      };
      options.store.patch({ lastError: message });
    } finally {
      if (state.action.pending === kind) {
        state.action = { ...state.action, pending: null };
      }
      render();
    }
  };

  const applyPreset = (role: Role, presetId: string) => {
    const preset = getRangePresets().find((item) => item.id === presetId);
    if (!preset) {
      return;
    }
    const weights = role === 'ip' ? { ...preset.weights } : { ...(preset.secondaryWeights ?? preset.weights) };
    state[role].weights = weights;
    state[role].presetId = preset.id;
    syncRangeText(role);
    render();
  };

  const onClick = (event: MouseEvent) => {
    const target = event.target as HTMLElement | null;
    if (!target) {
      return;
    }

    const actionButton = target.closest<HTMLButtonElement>('[data-action]');
    if (actionButton && !actionButton.disabled) {
      const kind = actionButton.dataset.action as 'build' | 'estimate' | 'start' | 'stop';
      void runAction(kind);
      return;
    }

    const close = target.closest('[data-close-range]');
    if (close) {
      state.drawerOpen = false;
      render();
      return;
    }

    const openRange = target.closest<HTMLElement>('[data-open-range]');
    if (openRange) {
      const role = openRange.dataset.openRange as Role;
      state.drawerRole = role;
      state.drawerOpen = true;
      render();
      return;
    }

    const slot = target.closest<HTMLElement>('[data-board-slot]');
    if (slot) {
      state.pickerTarget = Number(slot.dataset.boardSlot ?? 0);
      render();
      return;
    }

    const cardButton = target.closest<HTMLButtonElement>('[data-card-index]');
    if (cardButton && !cardButton.disabled) {
      const cardIndex = Number(cardButton.dataset.cardIndex);
      const card = getAllCards()[cardIndex];
      if (!card) {
        return;
      }
      const existing = state.board.findIndex((item) => item?.index === card.index);
      if (existing >= 0) {
        state.board[existing] = null;
      }
      state.board[state.pickerTarget] = card;
      const nextEmpty = state.board.findIndex((item) => item === null);
      state.pickerTarget = nextEmpty >= 0 ? nextEmpty : Math.min(4, state.pickerTarget);
      render();
      return;
    }

    const preset = target.closest<HTMLElement>('[data-preset]');
    if (preset) {
      const role = preset.dataset.rangeRole as Role;
      applyPreset(role, preset.dataset.preset ?? '');
      return;
    }

    const rangeCell = target.closest<HTMLElement>('[data-range-cell]');
    if (rangeCell) {
      const role = rangeCell.dataset.rangeRole as Role;
      const handCode = rangeCell.dataset.rangeCell ?? '';
      state[role].selectedHand = handCode;
      render();
      return;
    }

    const clearRange = target.closest<HTMLElement>('[data-clear-range]');
    if (clearRange) {
      const role = clearRange.dataset.clearRange as Role;
      state[role].weights = {};
      state[role].presetId = '';
      state[role].selectedHand = null;
      syncRangeText(role);
      render();
      return;
    }
  };

  const onInput = (event: Event) => {
    const target = event.target as HTMLElement | null;
    if (!target) {
      return;
    }

    const numberField = target.closest<HTMLInputElement>('[data-number-field]');
    if (numberField) {
      const field = numberField.dataset.numberField as keyof Pick<SpotState, 'pot' | 'effectiveStack' | 'raiseLimit' | 'allInThreshold'>;
      const value = Number(numberField.value);
      if (Number.isFinite(value)) {
        state[field] = value;
      }
      return;
    }

    const betSizes = target.closest<HTMLInputElement>('[data-bet-sizes]');
    if (betSizes) {
      const street = betSizes.dataset.betSizes as StreetKey;
      state.betSizes[street] = parseSizeList(betSizes.value);
      return;
    }

    const engineNumber = target.closest<HTMLInputElement>('[data-engine-number]');
    if (engineNumber) {
      const field = engineNumber.dataset.engineNumber as 'iterations' | 'exploitabilityTarget' | 'threads';
      const value = Number(engineNumber.value);
      if (Number.isFinite(value)) {
        state.engine[field] = value;
      }
      return;
    }

    const engineSelect = target.closest<HTMLSelectElement>('[data-engine-select]');
    if (engineSelect) {
      const field = engineSelect.dataset.engineSelect as 'engine' | 'precision' | 'gpuMode';
      if (field === 'engine') {
        state.engine.engine = engineSelect.value as SolverEngine;
      } else if (field === 'precision') {
        state.engine.precision = engineSelect.value as SolverPrecision;
      } else if (field === 'gpuMode') {
        state.engine.gpuMode = engineSelect.value as GpuMode;
      }
      render();
      return;
    }

    const engineCheckbox = target.closest<HTMLInputElement>('[data-engine-checkbox]');
    if (engineCheckbox) {
      state.engine.useIsomorphism = engineCheckbox.checked;
      return;
    }

    const rangeText = target.closest<HTMLTextAreaElement>('[data-range-text]');
    if (rangeText) {
      const role = rangeText.dataset.rangeRole as Role;
      updateRangeFromText(role, rangeText.value);
      render();
      return;
    }

    const slider = target.closest<HTMLInputElement>('[data-weight-slider]');
    if (slider) {
      const role = state.drawerRole;
      const handCode = state[role].selectedHand;
      if (!handCode) {
        return;
      }
      const weight = Math.max(0, Math.min(1, Number(slider.value) / 100));
      state[role].weights = setRangeWeight(state[role].weights, handCode, weight);
      state[role].presetId = '';
      syncRangeText(role);
      render();
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && state.drawerOpen) {
      state.drawerOpen = false;
      render();
    }
  };

  render();
  const unsubscribe = options.store.subscribe(render);
  element.addEventListener('click', onClick);
  element.addEventListener('input', onInput);
  element.addEventListener('change', onInput);
  document.addEventListener('keydown', onKeyDown);

  if (options.mount) {
    options.mount.appendChild(element);
  }

  const loadSpot = (spot: LoadSpotPayload): void => {
    const codes = spot.board
      .split(/[\s,]+/)
      .map((part) => part.trim())
      .filter((part) => part.length === 2);
    const nextBoard: (Card | null)[] = [null, null, null, null, null];
    for (let i = 0; i < Math.min(codes.length, 5); i += 1) {
      const found = getAllCards().find((card) => card.code.toLowerCase() === codes[i].toLowerCase());
      if (found) {
        nextBoard[i] = found;
      }
    }
    state.board = nextBoard;
    state.pickerTarget = nextBoard.findIndex((item) => item === null);
    if (state.pickerTarget < 0) {
      state.pickerTarget = 4;
    }
    if (Number.isFinite(spot.pot) && spot.pot > 0) {
      state.pot = spot.pot;
    }
    if (Number.isFinite(spot.effective_stack) && spot.effective_stack > 0) {
      state.effectiveStack = spot.effective_stack;
    }
    if (spot.bet_sizes) {
      if (spot.bet_sizes.flop?.length) state.betSizes.flop = [...spot.bet_sizes.flop];
      if (spot.bet_sizes.turn?.length) state.betSizes.turn = [...spot.bet_sizes.turn];
      if (spot.bet_sizes.river?.length) state.betSizes.river = [...spot.bet_sizes.river];
    }
    const applyRange = (role: Role, text?: string): void => {
      if (!text) return;
      const parsed = tryParseRangeText(text, { keepZeroWeights: false });
      if (parsed === null) return;
      state[role].weights = { ...parsed };
      state[role].presetId = '';
      state[role].selectedHand = null;
      syncRangeText(role);
    };
    applyRange('oop', spot.range_oop);
    applyRange('ip', spot.range_ip);
    state.drawerOpen = false;
    state.action = { ...state.action, error: null, message: 'Spot loaded from Tourney Review.' };
    render();
  };

  return {
    element,
    client,
    render,
    loadSpot,
    destroy: () => {
      unsubscribe();
      element.removeEventListener('click', onClick);
      element.removeEventListener('input', onInput);
      element.removeEventListener('change', onInput);
      document.removeEventListener('keydown', onKeyDown);
      element.remove();
    },
  };
}
