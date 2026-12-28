/**
 * Shared 13x13 Range Matrix component.
 *
 * Renders the canonical 169-hand grid from `lib/ranges.ts` (corrected
 * orientation: AA top-left -> 22 bottom-right, suited upper-right, offsuit
 * lower-left) with full readable labels (AKs / QQ / T9o, no truncation).
 *
 * Supports three display modes:
 *   - 'range'    : range-weight editing (click / drag-paint weights).
 *   - 'strategy' : stacked-bar action-frequency heatmap.
 *   - 'ev'       : EV heat gradient + numeric label.
 *   - 'both'     : strategy bars + EV bar/label together.
 *
 * Exposes a typed, event-driven controller API mirroring the board-picker
 * component conventions. DOM events are emitted on the root element as
 * `range-matrix:change` and `range-matrix:select`.
 */

import {
  countRangeCombos,
  formatRangeText,
  getHandClassGrid,
  getRangeWeight,
  normalizeHandClassCode,
  normalizeRangeWeights,
  setRangeWeight,
  type HandClass,
  type RangeWeights,
} from '../../lib/ranges.ts';
import templateHtml from './range-matrix.html?raw';
import './range-matrix.css';

export type RangeMatrixMode = 'range' | 'strategy' | 'ev' | 'both';

export type ActionColorKind =
  | 'fold'
  | 'check'
  | 'call'
  | 'bet'
  | 'raise'
  | 'allin'
  | 'other';

export interface ActionColorEntry {
  readonly kind: ActionColorKind;
  readonly color: string;
  readonly label: string;
}

/** Default action palette aligned with tokens.css --action-* colors. */
export const RANGE_MATRIX_ACTION_PALETTE: readonly ActionColorEntry[] = [
  { kind: 'fold', color: '#3b82f6', label: 'Fold' },
  { kind: 'check', color: '#10b981', label: 'Check' },
  { kind: 'call', color: '#14b8a6', label: 'Call' },
  { kind: 'bet', color: '#f59e0b', label: 'Bet' },
  { kind: 'raise', color: '#fb7185', label: 'Raise' },
  { kind: 'allin', color: '#dc2626', label: 'All-in' },
  { kind: 'other', color: '#94a3b8', label: 'Action' },
];

/** One action slice for a hand class in strategy mode. */
export interface StrategySlice {
  readonly label: string;
  readonly color: string;
  /** Frequency in 0..1; slices are normalized if they do not sum to 1. */
  readonly frequency: number;
}

/** Per-hand strategy/EV heat data. */
export interface HandHeatData {
  readonly strategy?: readonly StrategySlice[];
  readonly ev?: number;
  /** Optional sub-label rendered in the cell (e.g. "12/45" sample count). */
  readonly subLabel?: string;
}

/** Heat data keyed by canonical hand-class code (e.g. "AKs"). */
export type RangeMatrixHeatData = Readonly<Record<string, HandHeatData>>;

export interface RangeMatrixChangeDetail {
  readonly weights: RangeWeights;
  readonly rangeText: string;
  readonly comboCount: number;
  readonly mode: RangeMatrixMode;
}

export interface RangeMatrixSelectDetail {
  readonly handClass: string | null;
  readonly weight: number;
  readonly mode: RangeMatrixMode;
}

export interface RangeMatrixHoverDetail {
  readonly handClass: string | null;
}

export interface RangeMatrixPaintDetail {
  readonly handClass: string;
  readonly weight: number;
  readonly mode: RangeMatrixMode;
}

export const RANGE_MATRIX_CHANGE_EVENT = 'range-matrix:change' as const;
export const RANGE_MATRIX_SELECT_EVENT = 'range-matrix:select' as const;
export const RANGE_MATRIX_HOVER_EVENT = 'range-matrix:hover' as const;
export const RANGE_MATRIX_PAINT_EVENT = 'range-matrix:paint' as const;

export interface RangeMatrixOptions {
  /** Initial range weights (sparse map, defaults to empty). */
  weights?: RangeWeights;
  /** Initial display mode (default 'range'). */
  mode?: RangeMatrixMode;
  /** Strategy/EV heat data by hand-class code. */
  heatData?: RangeMatrixHeatData;
  /** Weight painted per cell on click/drag when editing range mode (0..1). */
  paintWeight?: number;
  /** Disable drag-painting in range mode (selection-only for Explorer view). */
  readOnly?: boolean;
  /** Hide the built-in mode toolbar when the host provides its own mode switcher. */
  hideModeButtons?: boolean;
  /** Optional set of hand-class codes rendered with a lock badge. */
  lockedHandClasses?: ReadonlySet<string>;
  /** Enable painter mode (click/drag emits paint events instead of range edits). */
  painterMode?: boolean;
  /** Called on every range edit. */
  onChange?: (detail: RangeMatrixChangeDetail) => void;
  /** Called when the selected hand class changes. */
  onSelect?: (detail: RangeMatrixSelectDetail) => void;
  /** Called on cell hover (mouseenter) and grid leave (null). */
  onHover?: (detail: RangeMatrixHoverDetail) => void;
  /** Called when a cell is painted in painter mode. */
  onPaintCell?: (detail: RangeMatrixPaintDetail) => void;
  /** Optional host to mount into immediately. */
  mount?: HTMLElement;
}

export interface RangeMatrixController {
  readonly element: HTMLElement;
  readonly gridElement: HTMLElement;
  readonly legendElement: HTMLElement;
  readonly modesElement: HTMLElement;
  readonly readoutElement: HTMLElement;
  getWeights: () => RangeWeights;
  getRangeText: () => string;
  getComboCount: () => number;
  getMode: () => RangeMatrixMode;
  setMode: (mode: RangeMatrixMode) => void;
  setWeights: (weights: RangeWeights) => void;
  setHeatData: (heatData: RangeMatrixHeatData | null) => void;
  setLockedClasses: (locked: ReadonlySet<string> | null) => void;
  getLockedClasses: () => ReadonlySet<string>;
  setHighlightedClasses: (highlighted: ReadonlySet<string> | null) => void;
  getHighlightedClasses: () => ReadonlySet<string>;
  setPainterMode: (enabled: boolean) => void;
  getPainterMode: () => boolean;
  setWeight: (handClassCode: string, weight: number) => void;
  setPaintWeight: (weight: number) => void;
  clear: () => void;
  render: () => void;
  destroy: () => void;
}

const MODE_LABELS: readonly { mode: RangeMatrixMode; label: string }[] = [
  { mode: 'range', label: 'Range' },
  { mode: 'strategy', label: 'Strategy' },
  { mode: 'ev', label: 'EV' },
  { mode: 'both', label: 'Strategy + EV' },
];

function clampWeight(weight: number): number {
  if (!Number.isFinite(weight) || weight <= 0) return 0;
  if (weight >= 1) return 1;
  return weight;
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatWeight(weight: number): string {
  if (weight <= 0) return '';
  const rounded = Math.round(weight * 100) / 100;
  return `${rounded}`;
}

function formatEv(ev: number): string {
  if (!Number.isFinite(ev)) return '';
  const rounded = Math.round(ev * 100) / 100;
  return rounded > 0 ? `+${rounded}` : `${rounded}`;
}

export function createRangeMatrix(options: RangeMatrixOptions = {}): RangeMatrixController {
  const template = document.createElement('template');
  template.innerHTML = templateHtml.trim();
  const element = template.content.firstElementChild as HTMLElement | null;
  if (!element) {
    throw new Error('Range matrix template is empty');
  }

  const gridElement = element.querySelector<HTMLElement>('[data-range-grid]');
  const legendElement = element.querySelector<HTMLElement>('[data-range-legend]');
  const modesElement = element.querySelector<HTMLElement>('[data-range-modes]');
  const readoutElement = element.querySelector<HTMLElement>('[data-range-readout]');
  const painterToggleElement = element.querySelector<HTMLButtonElement>('[data-painter-toggle]');
  if (!gridElement || !legendElement || !modesElement || !readoutElement) {
    throw new Error('Range matrix template is missing required regions');
  }

  const grid = getHandClassGrid();
  const rankLabels = grid.map((row, idx) => row[idx].highRank);

  let weights: Record<string, number> = normalizeRangeWeights(options.weights ?? {});
  let mode: RangeMatrixMode = options.mode ?? 'range';
  let heatData: RangeMatrixHeatData = options.heatData ?? {};
  let paintWeight = clampWeight(options.paintWeight ?? 1);
  let lockedHandClasses: ReadonlySet<string> = options.lockedHandClasses ?? new Set<string>();
  let highlightedHandClasses: ReadonlySet<string> = new Set<string>();
  let painterMode = options.painterMode ?? false;
  let selectedHandClass: string | null = null;
  let hoveredHandClass: string | null = null;
  let dragging = false;
  let dragErase = false;
  let dragPainted = new Set<string>();

  const cellElements = new Map<string, HTMLButtonElement>();

  const getWeights = (): RangeWeights => ({ ...weights });
  const getRangeText = (): string => formatRangeText(weights);
  const getComboCount = (): number => countRangeCombos(weights);

  const emitChange = (): void => {
    const detail: RangeMatrixChangeDetail = {
      weights: getWeights(),
      rangeText: getRangeText(),
      comboCount: getComboCount(),
      mode,
    };
    element.dispatchEvent(
      new CustomEvent<RangeMatrixChangeDetail>(RANGE_MATRIX_CHANGE_EVENT, {
        detail,
        bubbles: true,
        composed: true,
      }),
    );
    options.onChange?.(detail);
  };

  const emitSelect = (): void => {
    const detail: RangeMatrixSelectDetail = {
      handClass: selectedHandClass,
      weight: selectedHandClass ? getRangeWeight(weights, selectedHandClass) : 0,
      mode,
    };
    element.dispatchEvent(
      new CustomEvent<RangeMatrixSelectDetail>(RANGE_MATRIX_SELECT_EVENT, {
        detail,
        bubbles: true,
        composed: true,
      }),
    );
    options.onSelect?.(detail);
  };

  const emitHover = (handClass: string | null): void => {
    const detail: RangeMatrixHoverDetail = { handClass };
    element.dispatchEvent(
      new CustomEvent<RangeMatrixHoverDetail>(RANGE_MATRIX_HOVER_EVENT, {
        detail,
        bubbles: true,
        composed: true,
      }),
    );
    options.onHover?.(detail);
  };

  const emitPaint = (handClass: string, weight: number): void => {
    const detail: RangeMatrixPaintDetail = { handClass, weight, mode };
    element.dispatchEvent(
      new CustomEvent<RangeMatrixPaintDetail>(RANGE_MATRIX_PAINT_EVENT, {
        detail,
        bubbles: true,
        composed: true,
      }),
    );
    options.onPaintCell?.(detail);
  };

  const buildGrid = (): void => {
    const parts: string[] = [];
    parts.push('<span class="range-matrix__corner" aria-hidden="true"></span>');
    for (const rank of rankLabels) {
      parts.push(`<span class="range-matrix__axis" role="columnheader">${rank}</span>`);
    }
    for (let rowIndex = 0; rowIndex < grid.length; rowIndex += 1) {
      parts.push(`<span class="range-matrix__axis" role="rowheader">${rankLabels[rowIndex]}</span>`);
      for (const handClass of grid[rowIndex]) {
        parts.push(`
          <button
            type="button"
            class="range-matrix__cell is-${handClass.kind}"
            data-hand-class="${escapeAttr(handClass.code)}"
            role="gridcell"
            aria-label="${escapeAttr(handClass.code)}"
            aria-pressed="false"
          >
            <span class="range-matrix__weight-fill" aria-hidden="true"></span>
            <span class="range-matrix__heat-fill" aria-hidden="true"></span>
            <span class="range-matrix__ev-bg" aria-hidden="true"></span>
            <span class="range-matrix__label">${escapeAttr(handClass.code)}</span>
            <span class="range-matrix__weight-label" aria-hidden="true"></span>
            <span class="range-matrix__bars" aria-hidden="true"></span>
            <span class="range-matrix__ev" aria-hidden="true"><span class="range-matrix__ev-fill"></span></span>
            <span class="range-matrix__ev-label"></span>
            <span class="range-matrix__lock" aria-hidden="true">\u{1F512}</span>
          </button>
        `);
      }
    }
    gridElement.innerHTML = parts.join('');
    cellElements.clear();
    for (const cell of gridElement.querySelectorAll<HTMLButtonElement>('[data-hand-class]')) {
      const code = cell.dataset.handClass;
      if (code) cellElements.set(code, cell);
    }
  };

  const buildModeButtons = (): void => {
    if (options.hideModeButtons) {
      modesElement.hidden = true;
      modesElement.innerHTML = '';
      return;
    }
    modesElement.hidden = false;
    modesElement.innerHTML = MODE_LABELS.map(
      (entry) => `
        <button
          type="button"
          class="range-matrix__mode-button"
          data-mode="${entry.mode}"
          aria-pressed="false"
        >${entry.label}</button>
      `,
    ).join('');
  };

  const renderLegend = (): void => {
    if (mode === 'range') {
      legendElement.innerHTML = `
        <span class="range-matrix__legend-item"><span class="range-matrix__legend-swatch" style="background: rgba(245, 158, 11, 0.85)"></span>In range (opacity = frequency / weight)</span>
      `;
      return;
    }
    if (mode === 'ev') {
      legendElement.innerHTML = `
        <span class="range-matrix__legend-item"><span class="range-matrix__legend-swatch" style="background: rgba(239, 68, 68, 0.78)"></span>Negative EV</span>
        <span class="range-matrix__legend-item"><span class="range-matrix__legend-swatch" style="background: rgba(100, 116, 139, 0.35)"></span>Neutral</span>
        <span class="range-matrix__legend-item"><span class="range-matrix__legend-swatch" style="background: rgba(16, 185, 129, 0.80)"></span>Positive EV</span>
        <span class="range-matrix__legend-item">Opacity = range weight</span>
      `;
      return;
    }
    const items = RANGE_MATRIX_ACTION_PALETTE.map(
      (entry) => `
        <span class="range-matrix__legend-item">
          <span class="range-matrix__legend-swatch" style="background: ${entry.color}"></span>${entry.label}
        </span>
      `,
    ).join('');
    legendElement.innerHTML = items;
  };

  let cachedMaxWeight = 1;
  let cachedEvScale = 1;
  let cachedEvBounds = { min: 0, max: 0 };

  const recomputeScales = (): void => {
    let maxW = 0;
    const absEvs: number[] = [];
    let min = Infinity;
    let max = -Infinity;
    for (const row of grid) {
      for (const handClass of row) {
        const w = getRangeWeight(weights, handClass.code);
        if (w > maxW) maxW = w;
        const data = heatData[handClass.code];
        if (!data || data.ev === undefined || !Number.isFinite(data.ev)) continue;
        if (data.ev < min) min = data.ev;
        if (data.ev > max) max = data.ev;
        if (Math.abs(data.ev) > 1e-6) absEvs.push(Math.abs(data.ev));
      }
    }
    cachedMaxWeight = maxW > 1e-4 ? maxW : 0;
    if (absEvs.length > 0) {
      absEvs.sort((a, b) => a - b);
      // 85th percentile |EV| prevents a single small-sample outlier from washing out the grid.
      const idx = Math.min(absEvs.length - 1, Math.floor(absEvs.length * 0.85));
      cachedEvScale = Math.max(absEvs[idx], 1e-3);
    } else {
      cachedEvScale = 1;
    }
    if (!Number.isFinite(min) || !Number.isFinite(max)) {
      cachedEvBounds = { min: 0, max: 0 };
    } else if (min === max) {
      cachedEvBounds = { min: min - 1, max: max + 1 };
    } else {
      cachedEvBounds = { min, max };
    }
  };

  const evSquareColor = (ev: number, normalizedWeight: number, hasAnyWeights: boolean): string => {
    // Smooth Qt-style tanh saturation around 0: red (<0) -> neutral (0) -> green (>0).
    const t = Math.tanh(ev / cachedEvScale); // -1 .. +1
    const mag = Math.abs(t);
    const weightFactor = hasAnyWeights
      ? (normalizedWeight > 0 ? 0.28 + 0.72 * normalizedWeight : 0.24)
      : 1;
    const alpha = Math.min(0.88, Math.max(0.08, (0.14 + 0.72 * mag) * weightFactor));
    if (mag < 0.04) {
      return `rgba(100, 116, 139, ${(0.18 * weightFactor).toFixed(3)})`;
    }
    if (t > 0) {
      // Emerald green (#10b981 -> #22c55e)
      return `rgba(16, 185, 129, ${alpha.toFixed(3)})`;
    }
    // Red (#ef4444)
    return `rgba(239, 68, 68, ${alpha.toFixed(3)})`;
  };

  const renderCell = (handClass: HandClass): void => {
    const cell = cellElements.get(handClass.code);
    if (!cell) return;
    const weight = getRangeWeight(weights, handClass.code);
    const hasAnyWeights = cachedMaxWeight > 0;
    const normalizedWeight = hasAnyWeights ? Math.min(1, weight / cachedMaxWeight) : 0;
    const data = heatData[handClass.code];

    cell.classList.toggle('is-selected', selectedHandClass === handClass.code);
    cell.classList.toggle('is-dimmed', mode !== 'range' && weight <= 0 && !data);
    const isLocked = lockedHandClasses.has(handClass.code);
    cell.classList.toggle('is-locked', isLocked);
    cell.classList.toggle('is-highlighted', highlightedHandClasses.has(handClass.code));
    cell.setAttribute('aria-pressed', selectedHandClass === handClass.code ? 'true' : 'false');
    cell.dataset.locked = isLocked ? 'true' : 'false';

    // Qt StrategyItemDelegate::paint_range style: full-square warm amber fill with opacity = normalized weight.
    const fill = cell.querySelector<HTMLElement>('.range-matrix__weight-fill');
    if (fill) {
      if (weight > 0) {
        const alpha = 0.16 + 0.72 * normalizedWeight;
        fill.style.height = '100%';
        fill.style.background = `rgba(245, 158, 11, ${alpha.toFixed(3)})`;
      } else {
        fill.style.height = '0%';
        fill.style.background = 'transparent';
      }
    }

    const weightLabel = cell.querySelector<HTMLElement>('.range-matrix__weight-label');
    if (weightLabel) {
      weightLabel.textContent = data?.subLabel ?? formatWeight(weight);
    }

    // Full-cell proportional action-color heatmap (Qt StrategyItemDelegate::paint_strategy style),
    // modulated by range-weight opacity when weights are present.
    const heatFill = cell.querySelector<HTMLElement>('.range-matrix__heat-fill');
    const slices = data?.strategy ?? [];
    const total = slices.reduce((sum, slice) => sum + Math.max(0, slice.frequency), 0);
    if (heatFill) {
      heatFill.replaceChildren();
      if (total > 0) {
        cell.classList.add('has-heat');
        const strategyOpacity = hasAnyWeights
          ? (weight > 0 ? 0.22 + 0.78 * normalizedWeight : 0.14)
          : 1;
        heatFill.style.opacity = strategyOpacity.toFixed(3);
        for (const slice of slices) {
          if (slice.frequency <= 0) continue;
          const block = document.createElement('span');
          block.className = 'range-matrix__heat-block';
          const pct = (slice.frequency / total) * 100;
          block.style.height = `${pct.toFixed(2)}%`;
          block.style.background = slice.color;
          block.title = `${slice.label}: ${Math.round(pct)}%`;
          heatFill.append(block);
        }
      } else {
        cell.classList.remove('has-heat');
        heatFill.style.opacity = '1';
      }
    }

    const bars = cell.querySelector<HTMLElement>('.range-matrix__bars');
    if (bars) {
      bars.replaceChildren();
      if (total > 0) {
        for (const slice of slices) {
          if (slice.frequency <= 0) continue;
          const segment = document.createElement('span');
          segment.className = 'range-matrix__bar-segment';
          segment.style.width = `${((slice.frequency / total) * 100).toFixed(2)}%`;
          segment.style.background = slice.color;
          segment.title = `${slice.label}: ${Math.round((slice.frequency / total) * 100)}%`;
          bars.append(segment);
        }
      } else {
        const segment = document.createElement('span');
        segment.className = 'range-matrix__bar-segment range-matrix__bar-segment--empty';
        segment.style.width = '100%';
        bars.append(segment);
      }
    }

    // Full-square EV color wash (Qt paint_evs style: red <-> neutral <-> green, opacity scaled by range weight).
    const evBg = cell.querySelector<HTMLElement>('.range-matrix__ev-bg');
    const evFill = cell.querySelector<HTMLElement>('.range-matrix__ev-fill');
    const evLabel = cell.querySelector<HTMLElement>('.range-matrix__ev-label');
    const ev = data?.ev;
    if (evBg) {
      if (ev !== undefined && Number.isFinite(ev)) {
        evBg.style.background = evSquareColor(ev, normalizedWeight, hasAnyWeights);
      } else {
        evBg.style.background = 'transparent';
      }
    }
    if (evFill) {
      if (ev !== undefined && Number.isFinite(ev)) {
        const span = cachedEvBounds.max - cachedEvBounds.min;
        const pct = span > 0 ? ((ev - cachedEvBounds.min) / span) * 100 : 50;
        evFill.style.width = `${Math.max(0, Math.min(100, pct)).toFixed(1)}%`;
      } else {
        evFill.style.width = '0%';
      }
    }
    if (evLabel) evLabel.textContent = ev !== undefined ? formatEv(ev) : '';

    // Compose an accessible label with weight and EV context.
    const labelParts = [handClass.code];
    if (isLocked) labelParts.push('locked');
    if (weight > 0) labelParts.push(`weight ${formatWeight(weight)}`);
    if (ev !== undefined) labelParts.push(`EV ${formatEv(ev)}`);
    cell.setAttribute('aria-label', labelParts.join(', '));
  };

  const renderReadout = (): void => {
    const count = getComboCount();
    const pct = (count / 1326) * 100;
    readoutElement.textContent = `${count.toFixed(1)} combos \u00b7 ${pct.toFixed(1)}%`;
  };

  const applyMode = (): void => {
    element.dataset.mode = mode;
    for (const button of modesElement.querySelectorAll<HTMLButtonElement>('[data-mode]')) {
      const active = button.dataset.mode === mode;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  };

  const render = (): void => {
    applyMode();
    recomputeScales();
    for (const row of grid) {
      for (const handClass of row) {
        renderCell(handClass);
      }
    }
    renderReadout();
    renderLegend();
  };

  const applyWeightToCell = (code: string, weight: number): void => {
    const normalized = normalizeHandClassCode(code);
    weights = setRangeWeight(weights, normalized, weight);
    recomputeScales();
    const handClass = grid.flat().find((item) => item.code === normalized);
    if (handClass) renderCell(handClass);
  };

  const handlePointerDown = (event: PointerEvent): void => {
    if (painterMode) {
      if (event.button !== 0) return;
      const target = event.target as HTMLElement | null;
      const cell = target?.closest<HTMLButtonElement>('[data-hand-class]');
      if (!cell) return;
      const code = cell.dataset.handClass;
      if (!code) return;
      event.preventDefault();
      dragging = true;
      dragPainted = new Set();
      dragErase = event.altKey;
      dragPainted.add(code);
      const nextWeight = dragErase ? 0 : paintWeight;
      emitPaint(code, nextWeight);
      return;
    }
    if (mode !== 'range' || options.readOnly) return;
    const target = event.target as HTMLElement | null;
    const cell = target?.closest<HTMLButtonElement>('[data-hand-class]');
    if (!cell) return;
    const code = cell.dataset.handClass;
    if (!code) return;
    event.preventDefault();
    dragging = true;
    dragPainted = new Set();
    // Right-click or clicking a fully-weighted cell erases; otherwise paint.
    const current = getRangeWeight(weights, code);
    dragErase = event.button === 2 || current >= paintWeight;
    const nextWeight = dragErase ? 0 : paintWeight;
    dragPainted.add(code);
    applyWeightToCell(code, nextWeight);
    selectedHandClass = code;
    renderReadout();
    emitChange();
    emitSelect();
  };

  const handlePointerMove = (event: PointerEvent): void => {
    if (!dragging) return;
    const target = event.target as HTMLElement | null;
    const cell = target?.closest<HTMLButtonElement>('[data-hand-class]');
    if (!cell) return;
    const code = cell.dataset.handClass;
    if (!code || dragPainted.has(code)) return;
    if (painterMode) {
      dragPainted.add(code);
      const nextWeight = dragErase ? 0 : paintWeight;
      emitPaint(code, nextWeight);
      return;
    }
    if (mode !== 'range') return;
    dragPainted.add(code);
    const nextWeight = dragErase ? 0 : paintWeight;
    applyWeightToCell(code, nextWeight);
    renderReadout();
    emitChange();
  };

  const handlePointerUp = (): void => {
    if (!dragging) return;
    dragging = false;
    dragPainted = new Set();
  };

  const handleGridClick = (event: MouseEvent): void => {
    if (!painterMode && mode === 'range' && !options.readOnly) return;
    const target = event.target as HTMLElement | null;
    const cell = target?.closest<HTMLButtonElement>('[data-hand-class]');
    if (!cell) return;
    const code = cell.dataset.handClass;
    if (!code) return;
    selectedHandClass = selectedHandClass === code ? null : code;
    render();
    emitSelect();
  };

  const handleGridMouseOver = (event: MouseEvent): void => {
    const target = event.target as HTMLElement | null;
    const cell = target?.closest<HTMLButtonElement>('[data-hand-class]');
    if (!cell) return;
    const code = cell.dataset.handClass ?? null;
    if (code !== hoveredHandClass) {
      hoveredHandClass = code;
      emitHover(code);
    }
  };

  const handleGridMouseLeave = (): void => {
    if (hoveredHandClass === null) return;
    hoveredHandClass = null;
    emitHover(null);
  };

  const handleModeClick = (event: MouseEvent): void => {
    const target = event.target as HTMLElement | null;
    const button = target?.closest<HTMLButtonElement>('[data-mode]');
    if (!button) return;
    const next = button.dataset.mode as RangeMatrixMode | undefined;
    if (!next) return;
    setMode(next);
  };

  const setMode = (nextMode: RangeMatrixMode): void => {
    if (mode === nextMode) return;
    mode = nextMode;
    render();
  };

  const setWeights = (nextWeights: RangeWeights): void => {
    weights = normalizeRangeWeights(nextWeights);
    render();
  };

  const setHeatData = (nextHeatData: RangeMatrixHeatData | null): void => {
    heatData = nextHeatData ?? {};
    render();
  };

  const setLockedClasses = (locked: ReadonlySet<string> | null): void => {
    lockedHandClasses = locked ?? new Set<string>();
    render();
  };

  const getLockedClasses = (): ReadonlySet<string> => lockedHandClasses;

  const setHighlightedClasses = (highlighted: ReadonlySet<string> | null): void => {
    highlightedHandClasses = highlighted ?? new Set<string>();
    render();
  };

  const getHighlightedClasses = (): ReadonlySet<string> => highlightedHandClasses;

  const applyPainterMode = (): void => {
    element.classList.toggle('is-painter-mode', painterMode);
    if (painterToggleElement) {
      painterToggleElement.hidden = !options.onPaintCell && !options.painterMode;
      painterToggleElement.classList.toggle('is-active', painterMode);
      painterToggleElement.setAttribute('aria-pressed', painterMode ? 'true' : 'false');
    }
  };

  const setPainterMode = (enabled: boolean): void => {
    painterMode = Boolean(enabled);
    applyPainterMode();
  };

  const handlePainterToggle = (): void => {
    setPainterMode(!painterMode);
  };

  const setWeight = (handClassCode: string, weight: number): void => {
    applyWeightToCell(handClassCode, clampWeight(weight));
    renderReadout();
    emitChange();
  };

  const setPaintWeight = (weight: number): void => {
    paintWeight = clampWeight(weight);
  };

  const clear = (): void => {
    weights = normalizeRangeWeights({});
    selectedHandClass = null;
    render();
    emitChange();
  };

  const handleContextMenu = (event: MouseEvent): void => {
    if (mode === 'range' || painterMode) event.preventDefault();
  };

  buildModeButtons();
  buildGrid();
  applyPainterMode();
  render();

  gridElement.addEventListener('pointerdown', handlePointerDown);
  gridElement.addEventListener('pointermove', handlePointerMove);
  window.addEventListener('pointerup', handlePointerUp);
  gridElement.addEventListener('click', handleGridClick);
  gridElement.addEventListener('mouseover', handleGridMouseOver);
  gridElement.addEventListener('mouseleave', handleGridMouseLeave);
  gridElement.addEventListener('contextmenu', handleContextMenu);
  modesElement.addEventListener('click', handleModeClick);
  painterToggleElement?.addEventListener('click', handlePainterToggle);

  if (options.mount) {
    options.mount.appendChild(element);
  }

  return {
    element,
    gridElement,
    legendElement,
    modesElement,
    readoutElement,
    getWeights,
    getRangeText,
    getComboCount,
    getMode: () => mode,
    setMode,
    setWeights,
    setHeatData,
    setLockedClasses,
    getLockedClasses,
    setHighlightedClasses,
    getHighlightedClasses,
    setPainterMode,
    getPainterMode: () => painterMode,
    setWeight,
    setPaintWeight,
    clear,
    render,
    destroy: () => {
      gridElement.removeEventListener('pointerdown', handlePointerDown);
      gridElement.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      gridElement.removeEventListener('click', handleGridClick);
      gridElement.removeEventListener('mouseover', handleGridMouseOver);
      gridElement.removeEventListener('mouseleave', handleGridMouseLeave);
      gridElement.removeEventListener('contextmenu', handleContextMenu);
      modesElement.removeEventListener('click', handleModeClick);
      painterToggleElement?.removeEventListener('click', handlePainterToggle);
      element.remove();
    },
  };
}

export default createRangeMatrix;
