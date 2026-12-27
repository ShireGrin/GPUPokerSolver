/**
 * Modular Combo Detail panel component.
 *
 * Displays every individual combo for a selected hand class (e.g. AsKs, AhKh,
 * AdKd, AcKc) with four-color suit glyphs, stacked color-coded strategy bars,
 * exact action percentages and EV. Shows whether the data reflects a live
 * Hovered hand class or a Pinned (clicked) one, falling back to the pinned
 * selection when hover ends.
 */

import {
  SUIT_SYMBOLS,
  getAllCards,
  type Card,
  type SuitChar,
} from '../../lib/cards.ts';
import {
  normalizeHandClassCode,
  type HandClass,
} from '../../lib/ranges.ts';
import {
  RANGE_MATRIX_ACTION_PALETTE,
  type ActionColorKind,
  type HandHeatData,
  type RangeMatrixHeatData,
  type StrategySlice,
} from '../range-matrix/range-matrix.ts';
import templateHtml from './combo-detail-panel.html?raw';
import './combo-detail-panel.css';

export type ComboDetailSource = 'hover' | 'pinned' | null;

export interface ComboDetailRow {
  readonly combo: string;
  readonly cards: readonly [Card, Card];
  readonly strategy: readonly StrategySlice[];
  readonly ev: number | null;
}

export interface ComboDetailPanelOptions {
  /** Heat data keyed by hand-class code, used to derive per-combo rows. */
  heatData?: RangeMatrixHeatData;
  /** Hand class currently pinned (clicked). */
  pinnedHandClass?: string | null;
  /** Hand class currently hovered. */
  hoveredHandClass?: string | null;
  mount?: HTMLElement;
}

export interface ComboDetailPanelController {
  readonly element: HTMLElement;
  setHeatData: (heatData: RangeMatrixHeatData) => void;
  setPinned: (handClass: string | null) => void;
  setHovered: (handClass: string | null) => void;
  /** Active hand class being displayed (hover wins over pinned). */
  getActiveHandClass: () => string | null;
  getSource: () => ComboDetailSource;
  destroy: () => void;
}

const ACTION_COLOR_BY_LABEL: ReadonlyMap<string, string> = new Map(
  RANGE_MATRIX_ACTION_PALETTE.map((entry) => [entry.label.toLowerCase(), entry.color]),
);

const SUIT_ORDER: readonly SuitChar[] = ['s', 'h', 'd', 'c'];

function fallbackActionColor(kind: ActionColorKind | string): string {
  const match = RANGE_MATRIX_ACTION_PALETTE.find((entry) => entry.kind === kind);
  return match?.color ?? '#94a3b8';
}

function inferActionColor(label: string): string {
  const lower = label.toLowerCase();
  const direct = ACTION_COLOR_BY_LABEL.get(lower);
  if (direct) return direct;
  if (lower.includes('all')) return fallbackActionColor('allin');
  if (lower.includes('raise') || lower.includes('bet')) return fallbackActionColor('bet');
  if (lower.includes('call')) return fallbackActionColor('call');
  if (lower.includes('check')) return fallbackActionColor('check');
  if (lower.includes('fold')) return fallbackActionColor('fold');
  return fallbackActionColor('other');
}

/** Expand a hand class (e.g. "AKs") into its concrete two-card combos. */
export function expandHandClassCombos(handClass: HandClass | string): ComboDetailRow[] {
  const code = normalizeHandClassCode(String(handClass));
  if (!code || code.length !== 3) return [];
  const rank1 = code[0];
  const rank2 = code[1];
  const kind = code[2].toLowerCase();
  const byCode = new Map(getAllCards().map((card) => [card.code, card]));
  const combos: ComboDetailRow[] = [];

  const pushCombo = (c1: string, c2: string): void => {
    const card1 = byCode.get(c1);
    const card2 = byCode.get(c2);
    if (!card1 || !card2) return;
    combos.push({ combo: `${c1}${c2}`, cards: [card1, card2], strategy: [], ev: null });
  };

  if (kind === 's') {
    for (const suit of SUIT_ORDER) {
      pushCombo(`${rank1}${suit}`, `${rank2}${suit}`);
    }
  } else if (kind === 'o') {
    for (const suit1 of SUIT_ORDER) {
      for (const suit2 of SUIT_ORDER) {
        if (suit1 === suit2) continue;
        pushCombo(`${rank1}${suit1}`, `${rank2}${suit2}`);
      }
    }
  } else {
    // Pocket pair: 6 combinations.
    for (let i = 0; i < SUIT_ORDER.length; i += 1) {
      for (let j = i + 1; j < SUIT_ORDER.length; j += 1) {
        pushCombo(`${rank1}${SUIT_ORDER[i]}`, `${rank2}${SUIT_ORDER[j]}`);
      }
    }
  }
  return combos;
}

function normalizeSlices(strategy: readonly StrategySlice[] | undefined): StrategySlice[] {
  if (!strategy || !strategy.length) return [];
  const total = strategy.reduce((sum, slice) => sum + Math.max(0, slice.frequency), 0);
  if (total <= 0) return [];
  return strategy
    .filter((slice) => slice.frequency > 0)
    .map((slice) => ({
      label: slice.label,
      color: slice.color || inferActionColor(slice.label),
      frequency: slice.frequency / total,
    }));
}

export function createComboDetailPanel(options: ComboDetailPanelOptions = {}): ComboDetailPanelController {
  const template = document.createElement('template');
  template.innerHTML = templateHtml.trim();
  const element = template.content.firstElementChild as HTMLElement | null;
  if (!element) {
    throw new Error('Combo detail panel template is empty');
  }

  const handEl = element.querySelector<HTMLElement>('[data-combo-hand]');
  const stateEl = element.querySelector<HTMLElement>('[data-combo-state]');
  const legendEl = element.querySelector<HTMLElement>('[data-combo-legend]');
  const listEl = element.querySelector<HTMLElement>('[data-combo-list]');
  if (!handEl || !stateEl || !legendEl || !listEl) {
    throw new Error('Combo detail panel template is missing required regions');
  }

  let heatData: RangeMatrixHeatData = options.heatData ?? {};
  let pinned: string | null = options.pinnedHandClass ?? null;
  let hovered: string | null = options.hoveredHandClass ?? null;

  const getSource = (): ComboDetailSource => {
    if (hovered) return 'hover';
    if (pinned) return 'pinned';
    return null;
  };

  const getActiveHandClass = (): string | null => hovered ?? pinned;

  const renderLegend = (slices: readonly StrategySlice[]): void => {
    if (!slices.length) {
      legendEl.hidden = true;
      legendEl.replaceChildren();
      return;
    }
    legendEl.hidden = false;
    legendEl.replaceChildren();
    for (const slice of slices) {
      const item = document.createElement('span');
      item.className = 'combo-detail__legend-item';
      const swatch = document.createElement('span');
      swatch.className = 'combo-detail__swatch';
      swatch.style.background = slice.color;
      const text = document.createElement('span');
      text.textContent = slice.label;
      item.append(swatch, text);
      legendEl.append(item);
    }
  };

  const renderRow = (row: ComboDetailRow, slices: readonly StrategySlice[]): HTMLElement => {
    const wrap = document.createElement('div');
    wrap.className = 'combo-detail__row';

    const head = document.createElement('div');
    head.className = 'combo-detail__row-head';

    const cardsEl = document.createElement('span');
    cardsEl.className = 'combo-detail__cards';
    for (const card of row.cards) {
      const span = document.createElement('span');
      span.className = `combo-detail__card--${card.suit}`;
      span.textContent = `${card.rank}${SUIT_SYMBOLS[card.suit]}`;
      cardsEl.append(span);
    }

    const evEl = document.createElement('span');
    evEl.className = 'combo-detail__ev';
    evEl.textContent = row.ev !== null ? `EV ${row.ev.toFixed(3)}` : 'EV —';

    head.append(cardsEl, evEl);
    wrap.append(head);

    const bar = document.createElement('div');
    bar.className = 'combo-detail__bar';
    for (const slice of slices) {
      const seg = document.createElement('span');
      seg.className = 'combo-detail__seg';
      seg.style.width = `${(slice.frequency * 100).toFixed(2)}%`;
      seg.style.background = slice.color;
      seg.title = `${slice.label} ${(slice.frequency * 100).toFixed(1)}%`;
      bar.append(seg);
    }
    wrap.append(bar);

    if (slices.length) {
      const actions = document.createElement('div');
      actions.className = 'combo-detail__actions';
      for (const slice of slices) {
        const action = document.createElement('span');
        action.className = 'combo-detail__action';
        const swatch = document.createElement('span');
        swatch.className = 'combo-detail__action-swatch';
        swatch.style.background = slice.color;
        const label = document.createElement('span');
        label.textContent = slice.label;
        const pct = document.createElement('span');
        pct.className = 'combo-detail__action-pct';
        pct.textContent = `${(slice.frequency * 100).toFixed(1)}%`;
        action.append(swatch, label, pct);
        actions.append(action);
      }
      wrap.append(actions);
    }

    return wrap;
  };

  const render = (): void => {
    const source = getSource();
    const handClass = getActiveHandClass();

    stateEl.hidden = source === null;
    stateEl.classList.toggle('is-hover', source === 'hover');
    stateEl.classList.toggle('is-pinned', source === 'pinned');
    stateEl.textContent = source === 'hover' ? 'Hovered' : source === 'pinned' ? 'Pinned' : '';

    listEl.replaceChildren();

    if (!handClass) {
      handEl.textContent = 'Select a hand class';
      renderLegend([]);
      const empty = document.createElement('p');
      empty.className = 'combo-detail__empty';
      empty.textContent = 'Hover or pin a hand class in the matrix to inspect its combos.';
      listEl.append(empty);
      return;
    }

    handEl.textContent = handClass;

    const heat: HandHeatData | undefined = heatData[handClass];
    const slices = normalizeSlices(heat?.strategy);
    renderLegend(slices);

    const combos = expandHandClassCombos(handClass);
    if (!combos.length) {
      const empty = document.createElement('p');
      empty.className = 'combo-detail__empty';
      empty.textContent = `No combos found for ${handClass}.`;
      listEl.append(empty);
      return;
    }

    const ev = typeof heat?.ev === 'number' ? heat.ev : null;
    for (const combo of combos) {
      listEl.append(renderRow({ ...combo, strategy: slices, ev }, slices));
    }
  };

  render();

  if (options.mount) options.mount.append(element);

  return {
    element,
    setHeatData: (next) => {
      heatData = next;
      render();
    },
    setPinned: (handClass) => {
      pinned = handClass ? normalizeHandClassCode(handClass) : null;
      render();
    },
    setHovered: (handClass) => {
      hovered = handClass ? normalizeHandClassCode(handClass) : null;
      render();
    },
    getActiveHandClass,
    getSource,
    destroy: () => {
      element.remove();
    },
  };
}
