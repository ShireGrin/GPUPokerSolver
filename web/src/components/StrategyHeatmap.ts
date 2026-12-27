/**
 * Strategy / EV heatmap and combo inspector for the poker solver web client.
 *
 * Renders all 169 hand classes in a 13x13 grid using the canonical grid from
 * `lib/ranges.ts`. Action frequencies and EVs are averaged across the unblocked
 * suit combos for each hand class. Strategy and EV payloads are indexed as
 * `strategy[c1][c2]` with a `strategy[c2][c1]` fallback, matching the solver's
 * action-node response.
 *
 * Selection events are emitted both through the typed `onSelectionChange`
 * callback and via DOM events (`strategy-heatmap:selection`) so the locking
 * panel can consume selected hand classes/combos.
 */

import {
  type ActionNodeResponse,
  type NodeAction,
  type SolveNodeResponse,
} from '../api/solverClient.ts';
import {
  cardDisplaySymbolColored,
  parseBoard,
  tryParseBoard,
  type Card,
} from '../lib/cards.ts';
import {
  enumerateCombos,
  getHandClassGrid,
  type Combo,
  type HandClass,
} from '../lib/ranges.ts';

const RANK_LABELS = ['A', 'K', 'Q', 'J', 'T', '9', '8', '7', '6', '5', '4', '3', '2'] as const;

export type HeatmapViewMode = 'strategy' | 'ev' | 'both';

export type ActionColorKind =
  | 'fold'
  | 'check'
  | 'call'
  | 'bet'
  | 'raise'
  | 'allin'
  | 'other';

export interface ActionPaletteEntry {
  kind: ActionColorKind;
  color: string;
  label: string;
}

export interface HeatmapAction {
  index: number;
  label: string;
  colorKind: ActionColorKind;
  color: string;
  aggregateFrequency: number;
  aggregateFrequencyPct: string;
  aggregateEv: number;
  isLocked: boolean;
}

export interface ComboActionDetail {
  index: number;
  label: string;
  color: string;
  probability: number;
  probabilityPct: string;
  ev: number;
  evLabel: string;
}

export interface ComboDetail {
  comboKey: string;
  card1Code: string;
  card2Code: string;
  card1Display: string;
  card2Display: string;
  card1IsRed: boolean;
  card2IsRed: boolean;
  actions: ComboActionDetail[];
  totalEv: number;
  totalEvLabel: string;
}

export interface HandClassHeatData {
  handClass: HandClass;
  code: string;
  comboCount: number;
  actions: HeatmapAction[];
  ev: number;
  evLabel: string;
  primaryAction: HeatmapAction | null;
  combos: ComboDetail[];
  hasData: boolean;
}

export interface HeatmapSelection {
  nodeId: string;
  handClass: string | null;
  combos: string[];
  handClasses: string[];
  selectedHandClasses: string[];
}

export interface StrategyHeatmapOptions {
  initialViewMode?: HeatmapViewMode;
  onSelectionChange?: (selection: HeatmapSelection) => void;
}

interface CellElements {
  cell: HTMLButtonElement;
  bars: HTMLElement;
  evFill: HTMLElement;
  evLabel: HTMLElement;
}

const ACTION_PALETTE: readonly ActionPaletteEntry[] = [
  { kind: 'fold', color: '#3b82f6', label: 'Fold' },
  { kind: 'check', color: '#10b981', label: 'Check' },
  { kind: 'call', color: '#14b8a6', label: 'Call' },
  { kind: 'bet', color: '#f59e0b', label: 'Bet' },
  { kind: 'raise', color: '#fb7185', label: 'Raise' },
  { kind: 'allin', color: '#dc2626', label: 'All-in' },
  { kind: 'other', color: '#94a3b8', label: 'Action' },
];

const COLOR_BY_KIND: Readonly<Record<ActionColorKind, string>> = {
  fold: '#3b82f6',
  check: '#10b981',
  call: '#14b8a6',
  bet: '#f59e0b',
  raise: '#fb7185',
  allin: '#dc2626',
  other: '#94a3b8',
};

export class StrategyHeatmap {
  readonly element: HTMLElement;

  private readonly onSelectionChange?: (selection: HeatmapSelection) => void;

  private viewMode: HeatmapViewMode;
  private node: ActionNodeResponse | null = null;
  private handDataByCode: ReadonlyMap<string, HandClassHeatData> = new Map();
  private selectedHandClass: string | null = null;
  private selectedComboKey: string | null = null;
  private selectedHandClasses = new Set<string>();
  private selectedComboKeys = new Set<string>();

  private readonly gridEl: HTMLElement;
  private readonly legendEl: HTMLElement;
  private readonly inspectorEl: HTMLElement;
  private readonly inspectorTitleEl: HTMLElement;
  private readonly inspectorBodyEl: HTMLElement;
  private readonly statusEl: HTMLElement;
  private readonly viewButtons = new Map<HeatmapViewMode, HTMLButtonElement>();
  private readonly cellElements = new Map<string, CellElements>();

  constructor(options: StrategyHeatmapOptions = {}) {
    this.viewMode = options.initialViewMode ?? 'strategy';
    this.onSelectionChange = options.onSelectionChange;

    this.element = document.createElement('section');
    this.element.className = 'heatmap';
    this.element.setAttribute('aria-label', 'Strategy and EV heatmap');

    const header = document.createElement('header');
    header.className = 'heatmap__header';

    const title = document.createElement('h2');
    title.className = 'heatmap__title';
    title.textContent = 'Strategy Heatmap';

    const toggle = document.createElement('div');
    toggle.className = 'heatmap__toggle';
    toggle.setAttribute('role', 'group');
    toggle.setAttribute('aria-label', 'Heatmap view mode');
    const modes: readonly { mode: HeatmapViewMode; label: string }[] = [
      { mode: 'strategy', label: 'Strategy' },
      { mode: 'ev', label: 'EV' },
      { mode: 'both', label: 'Strategy + EV' },
    ];
    for (const entry of modes) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'heatmap__toggle-button';
      button.textContent = entry.label;
      button.dataset.viewMode = entry.mode;
      button.addEventListener('click', () => this.setViewMode(entry.mode));
      this.viewButtons.set(entry.mode, button);
      toggle.append(button);
    }

    header.append(title, toggle);

    this.statusEl = document.createElement('div');
    this.statusEl.className = 'heatmap__status';
    this.statusEl.setAttribute('role', 'status');
    this.statusEl.setAttribute('aria-live', 'polite');

    const layout = document.createElement('div');
    layout.className = 'heatmap__layout';

    const gridColumn = document.createElement('div');
    gridColumn.className = 'heatmap__grid-column';

    this.gridEl = document.createElement('div');
    this.gridEl.className = 'heatmap__grid';
    this.gridEl.setAttribute('role', 'grid');
    this.gridEl.setAttribute('aria-label', '13 by 13 hand class grid');

    this.legendEl = document.createElement('div');
    this.legendEl.className = 'heatmap__legend';

    gridColumn.append(this.gridEl, this.legendEl);

    this.inspectorEl = document.createElement('aside');
    this.inspectorEl.className = 'heatmap__inspector';
    this.inspectorEl.setAttribute('aria-label', 'Combo detail inspector');

    this.inspectorTitleEl = document.createElement('h3');
    this.inspectorTitleEl.className = 'heatmap__inspector-title';
    this.inspectorTitleEl.textContent = 'Combo Detail';

    this.inspectorBodyEl = document.createElement('div');
    this.inspectorBodyEl.className = 'heatmap__inspector-body';

    this.inspectorEl.append(this.inspectorTitleEl, this.inspectorBodyEl);

    layout.append(gridColumn, this.inspectorEl);
    this.element.append(header, this.statusEl, layout);

    this.buildGrid();
    this.buildLegend();
    this.applyViewMode();
    this.renderInspector();
  }

  /** Update the heatmap from a solver node response. */
  setNode(node: SolveNodeResponse | null): void {
    if (!node || node.type !== 'action') {
      this.node = null;
      this.handDataByCode = new Map();
      this.selectedHandClass = null;
      this.selectedComboKey = null;
      this.selectedHandClasses.clear();
      this.selectedComboKeys.clear();
      this.updateStatus(node);
      this.renderCells();
      this.renderInspector();
      this.emitSelection();
      return;
    }

    this.node = node;
    this.selectedComboKey = null;
    this.selectedHandClasses.clear();
    this.selectedComboKeys.clear();
    if (this.selectedHandClass && !node.combos?.includes(this.selectedHandClass)) {
      this.selectedHandClass = null;
    }
    this.handDataByCode = buildHandData(node);
    this.updateStatus(node);
    this.renderCells();
    this.renderInspector();
  }

  setViewMode(mode: HeatmapViewMode): void {
    if (this.viewMode === mode) {
      return;
    }
    this.viewMode = mode;
    this.applyViewMode();
    this.renderCells();
  }

  getViewMode(): HeatmapViewMode {
    return this.viewMode;
  }

  getSelection(): HeatmapSelection {
    const selectedCombos = [...this.selectedComboKeys];
    return {
      nodeId: this.node?.node_id ?? '',
      handClass: this.selectedHandClass,
      combos: selectedCombos,
      handClasses: [...this.selectedHandClasses],
      selectedHandClasses: [...this.selectedHandClasses],
    };
  }

  destroy(): void {
    this.element.remove();
  }

  private buildGrid(): void {
    this.gridEl.replaceChildren();
    this.cellElements.clear();
    const grid = getHandClassGrid();

    const corner = document.createElement('div');
    corner.className = 'heatmap__corner';
    corner.setAttribute('aria-hidden', 'true');
    this.gridEl.append(corner);

    for (const rank of RANK_LABELS) {
      const label = document.createElement('div');
      label.className = 'heatmap__axis-label';
      label.textContent = rank;
      this.gridEl.append(label);
    }

    for (let rowIndex = 0; rowIndex < grid.length; rowIndex += 1) {
      const rowLabel = document.createElement('div');
      rowLabel.className = 'heatmap__axis-label';
      rowLabel.textContent = RANK_LABELS[rowIndex];
      this.gridEl.append(rowLabel);

      for (const handClass of grid[rowIndex]) {
        const cell = document.createElement('button');
        cell.type = 'button';
        cell.className = 'heatmap__cell';
        cell.dataset.handClass = handClass.code;
        cell.setAttribute('role', 'gridcell');

        const label = document.createElement('span');
        label.className = 'heatmap__cell-label';
        label.textContent = handClass.code;

        const bars = document.createElement('span');
        bars.className = 'heatmap__bars';
        bars.setAttribute('aria-hidden', 'true');

        const evWrap = document.createElement('span');
        evWrap.className = 'heatmap__ev';
        evWrap.setAttribute('aria-hidden', 'true');
        const evFill = document.createElement('span');
        evFill.className = 'heatmap__ev-fill';
        evWrap.append(evFill);

        const evLabel = document.createElement('span');
        evLabel.className = 'heatmap__cell-ev';

        cell.append(label, bars, evWrap, evLabel);

        cell.addEventListener('click', (event) => {
          if (event.shiftKey) {
            this.toggleHandClassSelection(handClass.code);
          } else {
            this.selectHandClass(handClass.code);
          }
        });
        cell.addEventListener('mouseenter', () => this.previewHandClass(handClass.code));
        cell.addEventListener('focus', () => this.previewHandClass(handClass.code));

        this.cellElements.set(handClass.code, { cell, bars, evFill, evLabel });
        this.gridEl.append(cell);
      }
    }
  }

  private buildLegend(): void {
    this.legendEl.replaceChildren();
    for (const entry of ACTION_PALETTE) {
      const item = document.createElement('span');
      item.className = 'heatmap__legend-item';
      const swatch = document.createElement('span');
      swatch.className = 'heatmap__legend-swatch';
      swatch.style.background = entry.color;
      const text = document.createElement('span');
      text.textContent = entry.label;
      item.append(swatch, text);
      this.legendEl.append(item);
    }
  }

  private applyViewMode(): void {
    this.element.dataset.viewMode = this.viewMode;
    for (const [mode, button] of this.viewButtons) {
      const active = mode === this.viewMode;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    this.legendEl.classList.toggle('is-hidden', this.viewMode === 'ev');
  }

  private updateStatus(node: SolveNodeResponse | null): void {
    this.statusEl.replaceChildren();
    if (!node) {
      this.statusEl.textContent = 'No node loaded.';
      return;
    }
    if (node.type !== 'action') {
      this.statusEl.textContent = 'Heatmap is available at action nodes only.';
      return;
    }
    const total = node.combos?.length ?? 0;
    this.statusEl.textContent = `Node ${node.node_id} \u00b7 ${total} hand classes in range`;
  }

  private renderCells(): void {
    const grid = getHandClassGrid();
    for (const row of grid) {
      for (const handClass of row) {
        const elements = this.cellElements.get(handClass.code);
        if (!elements) {
          continue;
        }
        this.renderCell(handClass, elements);
      }
    }
  }

  private renderCell(handClass: HandClass, elements: CellElements): void {
    const data = this.handDataByCode.get(handClass.code) ?? null;
    const { cell, bars, evFill, evLabel } = elements;

    cell.classList.toggle('is-empty', !data || !data.hasData);
    cell.classList.toggle('is-selected', this.selectedHandClass === handClass.code);
    cell.classList.toggle('is-multi-selected', this.selectedHandClasses.has(handClass.code));
    cell.classList.toggle('is-locked', Boolean(data?.actions.some((action) => action.isLocked)));
    cell.classList.toggle('is-pair', handClass.kind === 'pair');
    cell.classList.toggle('is-suited', handClass.kind === 'suited');
    cell.classList.toggle('is-offsuit', handClass.kind === 'offsuit');

    cell.setAttribute(
      'aria-label',
      data
        ? `${handClass.code}, ${data.comboCount} combos, EV ${data.evLabel}`
        : `${handClass.code}, no data`,
    );

    bars.replaceChildren();
    if (data && data.hasData && this.viewMode !== 'ev') {
      const actions = data.actions;
      const hasPositive = actions.some((action) => action.aggregateFrequency > 0);
      if (hasPositive) {
        for (const action of actions) {
          if (action.aggregateFrequency <= 0) {
            continue;
          }
          const segment = document.createElement('span');
          segment.className = 'heatmap__bar-segment';
          segment.style.width = `${(action.aggregateFrequency * 100).toFixed(2)}%`;
          segment.style.background = action.color;
          segment.title = `${action.label}: ${action.aggregateFrequencyPct}`;
          bars.append(segment);
        }
      } else {
        const segment = document.createElement('span');
        segment.className = 'heatmap__bar-segment heatmap__bar-segment--empty';
        segment.style.width = '100%';
        bars.append(segment);
      }
    }

    const evActive = Boolean(data && data.hasData) && this.viewMode !== 'strategy';
    evFill.style.width = evActive && data ? `${evFillWidth(data)}%` : '0%';
    evLabel.textContent = evActive && data ? data.evLabel : '';
  }

  private previewHandClass(code: string): void {
    const data = this.handDataByCode.get(code);
    if (!data) {
      return;
    }
    if (this.selectedHandClass !== null && this.selectedHandClass !== code) {
      return;
    }
    this.selectedComboKey = null;
    this.renderInspector(data);
  }

  private selectHandClass(code: string): void {
    if (this.selectedHandClass === code) {
      this.selectedHandClass = null;
      this.selectedComboKey = null;
    } else {
      this.selectedHandClass = code;
      this.selectedComboKey = null;
    }
    this.renderCells();
    this.renderInspector();
    this.emitSelection();
  }

  private toggleHandClassSelection(code: string): void {
    if (this.selectedHandClasses.has(code)) {
      this.selectedHandClasses.delete(code);
    } else {
      this.selectedHandClasses.add(code);
    }
    this.selectedHandClass = this.selectedHandClasses.has(code) ? code : this.selectedHandClass;
    this.renderCells();
    this.renderInspector();
    this.emitSelection();
  }

  private toggleComboSelection(comboKey: string): void {
    if (this.selectedComboKeys.has(comboKey)) {
      this.selectedComboKeys.delete(comboKey);
    } else {
      this.selectedComboKeys.add(comboKey);
    }
    this.selectedComboKey = comboKey;
    this.renderInspector();
    this.emitSelection();
  }

  private renderInspector(data?: HandClassHeatData): void {
    const handCode = this.selectedHandClass;
    const handData = handCode ? this.handDataByCode.get(handCode) : data;
    this.inspectorBodyEl.replaceChildren();

    if (!handData) {
      this.inspectorTitleEl.textContent = 'Combo Detail';
      const empty = document.createElement('p');
      empty.className = 'heatmap__inspector-empty';
      empty.textContent = 'Select or hover a hand class to inspect its combos.';
      this.inspectorBodyEl.append(empty);
      return;
    }

    this.inspectorTitleEl.textContent = `${handData.code} \u00b7 ${handData.comboCount} combos`;

    const summary = document.createElement('div');
    summary.className = 'heatmap__inspector-summary';
    const evChip = document.createElement('span');
    evChip.className = 'heatmap__chip';
    evChip.textContent = `EV ${handData.evLabel}`;
    summary.append(evChip);
    this.inspectorBodyEl.append(summary);

    if (handData.combos.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'heatmap__inspector-empty';
      empty.textContent = 'No unblocked combos for this hand class.';
      this.inspectorBodyEl.append(empty);
      return;
    }

    for (const combo of handData.combos) {
      const card = document.createElement('article');
      card.className = 'heatmap__combo';
      const isSelected = this.selectedComboKey === combo.comboKey;
      card.classList.toggle('is-selected', isSelected);
      card.classList.toggle('is-multi-selected', this.selectedComboKeys.has(combo.comboKey));
      card.tabIndex = 0;
      card.setAttribute('role', 'button');
      card.setAttribute('aria-pressed', this.selectedComboKeys.has(combo.comboKey) ? 'true' : 'false');

      const header = document.createElement('div');
      header.className = 'heatmap__combo-header';

      const cards = document.createElement('span');
      cards.className = 'heatmap__combo-cards';
      const card1 = document.createElement('span');
      card1.textContent = combo.card1Display;
      card1.classList.toggle('is-red', combo.card1IsRed);
      const card2 = document.createElement('span');
      card2.textContent = combo.card2Display;
      card2.classList.toggle('is-red', combo.card2IsRed);
      cards.append(card1, card2);

      const ev = document.createElement('span');
      ev.className = 'heatmap__combo-ev';
      ev.textContent = `EV ${combo.totalEvLabel}`;

      header.append(cards, ev);
      card.append(header);

      const list = document.createElement('ul');
      list.className = 'heatmap__combo-actions';
      for (const action of combo.actions) {
        const row = document.createElement('li');
        row.className = 'heatmap__combo-action';
        const swatch = document.createElement('span');
        swatch.className = 'heatmap__combo-swatch';
        swatch.style.background = action.color;
        const name = document.createElement('span');
        name.className = 'heatmap__combo-action-name';
        name.textContent = action.label;
        const prob = document.createElement('span');
        prob.className = 'heatmap__combo-prob';
        prob.textContent = action.probabilityPct;
        const evValue = document.createElement('span');
        evValue.className = 'heatmap__combo-action-ev';
        evValue.textContent = action.evLabel;
        row.append(swatch, name, prob, evValue);
        list.append(row);
      }
      card.append(list);

      const activate = () => this.toggleComboSelection(combo.comboKey);
      card.addEventListener('click', activate);
      card.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          activate();
        }
      });

      this.inspectorBodyEl.append(card);
    }
  }

  private emitSelection(): void {
    const selection = this.getSelection();
    this.onSelectionChange?.(selection);
    this.element.dispatchEvent(
      new CustomEvent<HeatmapSelection>('strategy-heatmap:selection', {
        bubbles: true,
        detail: selection,
      }),
    );
  }
}

function buildHandData(node: ActionNodeResponse): ReadonlyMap<string, HandClassHeatData> {
  const result = new Map<string, HandClassHeatData>();
  const grid = getHandClassGrid();
  const actions = node.actions ?? [];
  const deadCards = parseCardsSafe(node.combos ?? []).map((card) => card.code);
  const strategy = node.strategy ?? [];
  const evs = node.evs ?? [];
  const allHandClasses: HandClass[] = [];
  for (const row of grid) {
    for (const handClass of row) {
      allHandClasses.push(handClass);
    }
  }

  for (const handClass of allHandClasses) {
    const comboInfos = enumerateCombos(handClass.code, deadCards);
    const comboDetails: ComboDetail[] = [];
    const actionTotals = actions.map(() => ({ freq: 0, ev: 0, samples: 0 }));
    let evTotal = 0;
    let evSamples = 0;

    for (const combo of comboInfos) {
      const { c1, c2 } = comboIndexes(combo);
      const strategyEntry = lookupEntry(strategy, c1, c2);
      const evEntry = lookupEntry(evs, c1, c2);
      const detailActions: ComboActionDetail[] = [];
      let comboEvTotal = 0;
      let comboEvSamples = 0;

      actions.forEach((action, actionIndex) => {
        const probability = clamp01(strategyEntry[actionIndex] ?? 0);
        const ev = finiteOrZero(evEntry[actionIndex]);
        const color = actionColor(action, actionIndex);
        const label = actionLabel(action);
        actionTotals[actionIndex].freq += probability;
        actionTotals[actionIndex].ev += ev;
        actionTotals[actionIndex].samples += 1;
        comboEvTotal += ev;
        comboEvSamples += 1;
        detailActions.push({
          index: actionIndex,
          label,
          color,
          probability,
          probabilityPct: formatPercent(probability),
          ev,
          evLabel: formatEv(ev),
        });
      });

      const totalEv = comboEvSamples > 0 ? comboEvTotal / comboEvSamples : 0;
      evTotal += totalEv;
      evSamples += 1;
      comboDetails.push({
        comboKey: `${combo.card1Code}-${combo.card2Code}`,
        card1Code: combo.card1Code,
        card2Code: combo.card2Code,
        card1Display: cardDisplaySymbolColored(combo.card1Code).text,
        card2Display: cardDisplaySymbolColored(combo.card2Code).text,
        card1IsRed: cardDisplaySymbolColored(combo.card1Code).isRed,
        card2IsRed: cardDisplaySymbolColored(combo.card2Code).isRed,
        actions: detailActions,
        totalEv,
        totalEvLabel: formatEv(totalEv),
      });
    }

    const heatActions: HeatmapAction[] = actions.map((action, actionIndex) => {
      const totals = actionTotals[actionIndex];
      const aggregateFrequency = totals.samples > 0 ? clamp01(totals.freq / totals.samples) : 0;
      const aggregateEv = totals.samples > 0 ? totals.ev / totals.samples : 0;
      return {
        index: actionIndex,
        label: actionLabel(action),
        colorKind: classifyAction(action, actionIndex),
        color: actionColor(action, actionIndex),
        aggregateFrequency,
        aggregateFrequencyPct: formatPercent(aggregateFrequency),
        aggregateEv,
        isLocked: Boolean(action.is_locked),
      };
    });

    const ev = evSamples > 0 ? evTotal / evSamples : 0;
    const primaryAction = heatActions.reduce<HeatmapAction | null>((best, action) => {
      if (!best || action.aggregateFrequency > best.aggregateFrequency) {
        return action;
      }
      return best;
    }, null);

    const hasData = actions.length > 0 && comboDetails.length > 0;
    result.set(handClass.code, {
      handClass,
      code: handClass.code,
      comboCount: comboDetails.length,
      actions: heatActions,
      ev,
      evLabel: formatEv(ev),
      primaryAction,
      combos: comboDetails,
      hasData,
    });
  }

  return result;
}

function comboIndexes(combo: Combo): { c1: number; c2: number } {
  return { c1: combo.card1, c2: combo.card2 };
}

function lookupEntry(
  table: number[][][],
  c1: number,
  c2: number,
): readonly number[] {
  const direct = table[c1]?.[c2];
  if (Array.isArray(direct)) {
    return direct;
  }
  const fallback = table[c2]?.[c1];
  if (Array.isArray(fallback)) {
    return fallback;
  }
  return [];
}

function actionLabel(action: NodeAction): string {
  const amount = formatPot(action.amount);
  const normalized = action.action.toLowerCase();
  if (normalized.includes('fold')) {
    return 'Fold';
  }
  if (normalized.includes('check')) {
    return 'Check';
  }
  if (normalized.includes('call')) {
    return 'Call';
  }
  if (normalized.includes('allin') || normalized.includes('all-in') || normalized.includes('all_in')) {
    return 'All-in';
  }
  if (normalized.includes('bet')) {
    return `Bet ${amount}`;
  }
  if (normalized.includes('raise')) {
    return `Raise ${amount}`;
  }
  return action.action;
}

function classifyAction(action: NodeAction, _actionIndex: number): ActionColorKind {
  const normalized = action.action.toLowerCase();
  if (normalized.includes('fold')) {
    return 'fold';
  }
  if (normalized.includes('check')) {
    return 'check';
  }
  if (normalized.includes('call')) {
    return 'call';
  }
  if (normalized.includes('allin') || normalized.includes('all-in') || normalized.includes('all_in')) {
    return 'allin';
  }
  if (normalized.includes('bet')) {
    return 'bet';
  }
  if (normalized.includes('raise')) {
    return 'raise';
  }
  return 'other';
}

function actionColor(action: NodeAction, actionIndex: number): string {
  const kind = classifyAction(action, actionIndex);
  return COLOR_BY_KIND[kind] ?? COLOR_BY_KIND.other;
}

function evFillWidth(data: HandClassHeatData): number {
  const evs = data.actions.map((action) => action.aggregateEv).filter((value) => Number.isFinite(value));
  if (evs.length === 0) {
    return 0;
  }
  const maxAbs = Math.max(1, ...evs.map((value) => Math.abs(value)));
  const intensity = clamp01(Math.abs(data.ev) / maxAbs);
  return Math.max(4, intensity * 100);
}

function parseCardsSafe(values: readonly string[]): Card[] {
  const cards: Card[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    const parsed = tryParseBoard(trimmed, { maxCards: 5, rejectDuplicates: false });
    if (parsed && parsed.length === 1) {
      cards.push(parsed[0]);
      seen.add(trimmed);
      continue;
    }
    try {
      const board = parseBoard(trimmed, { maxCards: 5, rejectDuplicates: false });
      for (const card of board) {
        if (!seen.has(card.code)) {
          cards.push(card);
          seen.add(card.code);
        }
      }
    } catch {
      // Ignore malformed entries; combos are matched by card indexes.
    }
  }
  return cards;
}

function finiteOrZero(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

function formatPercent(value: number): string {
  return `${(clamp01(value) * 100).toFixed(1)}%`;
}

function formatPot(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
}

function formatEv(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
}

// Keep the palette referenced for consumers that need the canonical colors.
export const HEATMAP_ACTION_PALETTE = ACTION_PALETTE;
