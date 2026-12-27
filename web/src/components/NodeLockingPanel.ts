/**
 * Interactive node-locking panel for the poker solver web client.
 *
 * Accepts selected hand classes or specific combos from the heatmap/explorer,
 * lets the user adjust normalized per-action probabilities (auto-normalized to
 * 100%), posts `POST /solve/lock` with a flat
 * `action_idx * combos.length + combo_idx` strategy array plus a per-combo
 * boolean mask, supports clearing all locks via `{ clear_all: true }`, and can
 * trigger a re-solve via `/solve/start`.
 */

import {
  SolverClient,
  type ActionNodeResponse,
  type NodeAction,
  type SolveNodeResponse,
  type SolveStartRequest,
} from '../api/solverClient.ts';
import {
  cardDisplaySymbolColored,
  parseBoard,
  tryParseBoard,
  type Card,
} from '../lib/cards.ts';
import {
  enumerateCombos,
  getHandClassByCode,
  type Combo,
} from '../lib/ranges.ts';

export interface NodeLockingPanelOptions {
  client?: SolverClient;
  defaultSolveRequest?: SolveStartRequest;
  onLockChange?: (info: LockStatusInfo) => void;
  onSolveStart?: (request: SolveStartRequest) => void;
  onError?: (error: unknown) => void;
}

export interface LockStatusInfo {
  nodeId: string;
  activeLocks: number;
  lockedCombos: number;
}

export interface LockSelectionInput {
  nodeId?: string;
  handClasses?: string[];
  selectedHandClasses?: string[];
  combos?: string[];
}

type StatusKind = 'info' | 'success' | 'error' | 'busy';

const DEFAULT_SOLVE_REQUEST: SolveStartRequest = {
  engine: 'gpu_hip',
  precision: 'fp16',
  gpu_mode: 'auto',
  iterations: 500,
  accuracy: 0.5,
};

export class NodeLockingPanel {
  readonly element: HTMLElement;

  private readonly client: SolverClient;
  private readonly defaultSolveRequest: SolveStartRequest;
  private readonly onLockChange?: (info: LockStatusInfo) => void;
  private readonly onSolveStart?: (request: SolveStartRequest) => void;
  private readonly onError?: (error: unknown) => void;

  private node: ActionNodeResponse | null = null;
  private currentNodeId: string | null = null;
  private cards = '';
  private selectedHandClasses = new Set<string>();
  private selectedComboKeys = new Set<string>();
  private actionWeights: number[] = [];
  private lockedComboCount = 0;
  private activeLocks = 0;
  private busy = false;

  private readonly statusEl: HTMLElement;
  private readonly selectionEl: HTMLElement;
  private readonly actionsEl: HTMLElement;
  private readonly sliderListEl: HTMLElement;
  private readonly footerEl: HTMLElement;
  private readonly applyButton: HTMLButtonElement;
  private readonly clearButton: HTMLButtonElement;
  private readonly resolveButton: HTMLButtonElement;

  constructor(options: NodeLockingPanelOptions = {}) {
    this.client = options.client ?? new SolverClient();
    this.defaultSolveRequest = options.defaultSolveRequest ?? DEFAULT_SOLVE_REQUEST;
    this.onLockChange = options.onLockChange;
    this.onSolveStart = options.onSolveStart;
    this.onError = options.onError;

    this.element = document.createElement('section');
    this.element.className = 'locking';
    this.element.setAttribute('aria-label', 'Node locking panel');

    const header = document.createElement('header');
    header.className = 'locking__header';
    const title = document.createElement('h2');
    title.className = 'locking__title';
    title.textContent = 'Node Locking';
    header.append(title);

    this.statusEl = document.createElement('div');
    this.statusEl.className = 'locking__status';
    this.statusEl.setAttribute('role', 'status');
    this.statusEl.setAttribute('aria-live', 'polite');

    this.selectionEl = document.createElement('div');
    this.selectionEl.className = 'locking__selection';

    this.actionsEl = document.createElement('div');
    this.actionsEl.className = 'locking__actions';
    this.sliderListEl = document.createElement('div');
    this.sliderListEl.className = 'locking__sliders';

    this.footerEl = document.createElement('div');
    this.footerEl.className = 'locking__footer';

    this.applyButton = this.makeButton('Apply Locks', 'locking__button locking__button--primary', () => {
      void this.applyLocks();
    });
    this.clearButton = this.makeButton('Clear All Locks', 'locking__button', () => {
      void this.clearAllLocks();
    });
    this.resolveButton = this.makeButton('Re-Solve', 'locking__button locking__button--accent', () => {
      void this.reSolve();
    });
    this.footerEl.append(this.applyButton, this.clearButton, this.resolveButton);

    this.element.append(
      header,
      this.statusEl,
      this.selectionEl,
      this.actionsEl,
      this.sliderListEl,
      this.footerEl,
    );

    this.setStatus('Select hand classes or combos in the heatmap to lock.', 'info');
    this.render();
  }

  /** Update the panel from a solver node response (clears prior selection). */
  setNode(node: SolveNodeResponse | null, cards = ''): void {
    this.cards = cards;
    if (!node || node.type !== 'action') {
      this.node = null;
      this.selectedHandClasses.clear();
      this.selectedComboKeys.clear();
      this.actionWeights = [];
      this.lockedComboCount = 0;
      this.render();
      return;
    }
    this.node = node;
    this.currentNodeId = node.node_id;
    this.selectedHandClasses.clear();
    this.selectedComboKeys.clear();
    this.actionWeights = this.defaultWeightsFor(node);
    this.lockedComboCount = 0;
    this.render();
  }

  /** Accept a heatmap selection (hand classes and/or combo keys). */
  setSelection(selection: LockSelectionInput): void {
    const handClasses = selection.selectedHandClasses ?? selection.handClasses ?? [];
    this.selectedHandClasses = new Set(handClasses.filter((code) => typeof code === 'string' && code.length > 0));
    this.selectedComboKeys = new Set((selection.combos ?? []).filter((key) => typeof key === 'string' && key.length > 0));
    if (selection.nodeId && this.currentNodeId && selection.nodeId !== this.currentNodeId) {
      return;
    }
    this.render();
  }

  getElement(): HTMLElement {
    return this.element;
  }

  destroy(): void {
    this.element.remove();
  }

  private makeButton(label: string, className: string, onClick: () => void): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = label;
    button.addEventListener('click', onClick);
    return button;
  }

  private defaultWeightsFor(node: ActionNodeResponse): number[] {
    const count = node.actions.length;
    if (count === 0) {
      return [];
    }
    const weights = new Array<number>(count).fill(0);
    const strategy = node.strategy;
    if (strategy && strategy.length > 0) {
      let total = 0;
      let samples = 0;
      for (const handClass of strategy) {
        if (!handClass) continue;
        for (const combo of handClass) {
          if (!combo) continue;
          for (let a = 0; a < count; a += 1) {
            const value = combo[a];
            if (typeof value === 'number' && Number.isFinite(value)) {
              weights[a] += value;
            }
          }
          samples += 1;
        }
      }
      if (samples > 0) {
        for (let a = 0; a < count; a += 1) {
          weights[a] /= samples;
        }
        total = weights.reduce((sum, w) => sum + w, 0);
      }
      if (total > 0) {
        return weights.map((w) => w / total);
      }
    }
    // Fallback: uniform distribution across actions.
    return new Array<number>(count).fill(1 / count);
  }

  private normalizeWeights(weights: number[]): number[] {
    const sanitized = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
    const total = sanitized.reduce((sum, w) => sum + w, 0);
    if (total <= 0) {
      const count = sanitized.length;
      return count > 0 ? new Array<number>(count).fill(1 / count) : [];
    }
    return sanitized.map((w) => w / total);
  }

  private resolveSelectedCombos(): Combo[] {
    if (!this.node) {
      return [];
    }
    const dead = parseCardsSafe(this.cards).map((card) => card.code);
    const result: Combo[] = [];
    const seen = new Set<string>();

    // Explicit combo keys take precedence.
    for (const rawKey of this.selectedComboKeys) {
      const parsed = parseComboKey(rawKey);
      if (!parsed) continue;
      const combo = makeComboFromKey(parsed);
      const comboKey = comboKeyFromCards(combo.card1, combo.card2);
      if (!seen.has(comboKey)) {
        seen.add(comboKey);
        result.push(combo);
      }
    }

    // Hand-class selections expand to all unblocked combos.
    for (const code of this.selectedHandClasses) {
      if (!getHandClassByCode(code)) continue;
      for (const combo of enumerateCombos(code, dead)) {
        const key = comboKeyFromCards(combo.card1, combo.card2);
        if (!seen.has(key)) {
          seen.add(key);
          result.push(combo);
        }
      }
    }
    return result;
  }

  private async applyLocks(): Promise<void> {
    if (this.busy) return;
    if (!this.node) {
      this.setStatus('No action node loaded. Navigate to an action node first.', 'error');
      return;
    }
    const combos = this.node.combos ?? [];
    if (combos.length === 0) {
      this.setStatus('This node has no combos to lock.', 'error');
      return;
    }
    const selected = this.resolveSelectedCombos();
    if (selected.length === 0) {
      this.setStatus('Select at least one hand class or combo to lock.', 'error');
      return;
    }

    const actionCount = this.node.actions.length;
    if (actionCount === 0) {
      this.setStatus('This node has no actions to lock.', 'error');
      return;
    }

    const normalized = this.normalizeWeights(this.actionWeights);
    const comboIndexByKey = new Map<string, number>();
    for (let i = 0; i < combos.length; i += 1) {
      comboIndexByKey.set(normalizeComboKey(combos[i]), i);
    }

    const mask = new Array<boolean>(combos.length).fill(false);
    const strategy = new Array<number>(actionCount * combos.length).fill(0);
    let lockedCount = 0;

    for (const combo of selected) {
      const idx = comboIndexByKey.get(normalizeComboKey(comboKeyFromCards(combo.card1, combo.card2)));
      if (idx === undefined) continue;
      mask[idx] = true;
      lockedCount += 1;
      for (let a = 0; a < actionCount; a += 1) {
        strategy[a * combos.length + idx] = normalized[a] ?? 0;
      }
    }

    if (lockedCount === 0) {
      this.setStatus('Selected combos are not present in the current node range.', 'error');
      return;
    }

    this.setBusy(true);
    this.setStatus('Applying locks...', 'busy');
    try {
      const response = await this.client.lockNode({
        node_id: this.node.node_id,
        strategy,
        mask,
      });
      this.activeLocks = response.active_locks;
      this.lockedComboCount = lockedCount;
      this.setStatus(`Locked ${lockedCount} combo(s). Active locks: ${response.active_locks}.`, 'success');
      this.onLockChange?.({ nodeId: this.node.node_id, activeLocks: response.active_locks, lockedCombos: lockedCount });
    } catch (error) {
      this.setStatus(formatError('Unable to apply locks', error), 'error');
      this.onError?.(error);
    } finally {
      this.setBusy(false);
    }
  }

  private async clearAllLocks(): Promise<void> {
    if (this.busy) return;
    this.setBusy(true);
    this.setStatus('Clearing all locks...', 'busy');
    try {
      const response = await this.client.clearLocks();
      this.activeLocks = response.active_locks;
      this.lockedComboCount = 0;
      this.setStatus(`Cleared all locks. Active locks: ${response.active_locks}.`, 'success');
      if (this.node) {
        this.onLockChange?.({ nodeId: this.node.node_id, activeLocks: response.active_locks, lockedCombos: 0 });
      }
    } catch (error) {
      this.setStatus(formatError('Unable to clear locks', error), 'error');
      this.onError?.(error);
    } finally {
      this.setBusy(false);
    }
  }

  private async reSolve(): Promise<void> {
    if (this.busy) return;
    this.setBusy(true);
    this.setStatus('Starting re-solve...', 'busy');
    try {
      const request = { ...this.defaultSolveRequest };
      const response = await this.client.startSolve(request);
      this.setStatus(`Re-solve started (job ${response.job_id}).`, 'success');
      this.onSolveStart?.(request);
    } catch (error) {
      this.setStatus(formatError('Unable to start solve', error), 'error');
      this.onError?.(error);
    } finally {
      this.setBusy(false);
    }
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    this.applyButton.disabled = busy;
    this.clearButton.disabled = busy;
    this.resolveButton.disabled = busy;
  }

  private setStatus(message: string, kind: StatusKind): void {
    this.statusEl.textContent = message;
    this.statusEl.dataset.kind = kind;
  }

  private render(): void {
    this.renderSelection();
    this.renderActions();
    this.renderSliders();
  }

  private renderSelection(): void {
    this.selectionEl.replaceChildren();
    const combos = this.resolveSelectedCombos();
    const summary = document.createElement('div');
    summary.className = 'locking__selection-summary';
    const lockInfo = this.lockedComboCount > 0 || this.activeLocks > 0
      ? ` \u00b7 ${this.lockedComboCount} combo(s) locked \u00b7 ${this.activeLocks} active lock(s)`
      : '';
    summary.textContent = this.node
      ? `Node ${this.node.node_id} \u00b7 ${combos.length} combo(s) selected${this.selectedHandClasses.size > 0 ? ` (${this.selectedHandClasses.size} hand class(es))` : ''}${lockInfo}`
      : 'No node loaded.';
    this.selectionEl.append(summary);

    if (combos.length === 0) {
      return;
    }
    const chips = document.createElement('div');
    chips.className = 'locking__selection-chips';
    const limit = Math.min(combos.length, 48);
    for (let i = 0; i < limit; i += 1) {
      const combo = combos[i];
      const chip = document.createElement('span');
      chip.className = 'locking__chip';
      chip.textContent = comboKeyFromCards(combo.card1, combo.card2);
      chips.append(chip);
    }
    if (combos.length > limit) {
      const more = document.createElement('span');
      more.className = 'locking__chip locking__chip--more';
      more.textContent = `+${combos.length - limit} more`;
      chips.append(more);
    }
    this.selectionEl.append(chips);
  }

  private renderActions(): void {
    this.actionsEl.replaceChildren();
    if (!this.node) {
      return;
    }
    const title = document.createElement('div');
    title.className = 'locking__subtitle';
    title.textContent = 'Action Probabilities (auto-normalized to 100%)';
    this.actionsEl.append(title);
  }

  private renderSliders(): void {
    this.sliderListEl.replaceChildren();
    if (!this.node || this.node.actions.length === 0) {
      return;
    }
    const normalized = this.normalizeWeights(this.actionWeights);
    this.actionWeights = normalized;

    this.node.actions.forEach((action, index) => {
      const row = document.createElement('div');
      row.className = 'locking__slider-row';

      const label = document.createElement('label');
      label.className = 'locking__slider-label';
      label.textContent = actionLabel(action);

      const input = document.createElement('input');
      input.type = 'range';
      input.min = '0';
      input.max = '100';
      input.step = '1';
      input.value = String(Math.round(normalized[index] * 100));
      input.className = 'locking__slider';
      input.setAttribute('aria-label', `${actionLabel(action)} probability`);
      input.addEventListener('input', () => {
        this.onSliderInput(index, Number(input.value));
      });

      const value = document.createElement('span');
      value.className = 'locking__slider-value';
      value.textContent = `${(normalized[index] * 100).toFixed(0)}%`;

      row.append(label, input, value);
      this.sliderListEl.append(row);
    });
  }

  private onSliderInput(index: number, percent: number): void {
    if (!this.node) return;
    const count = this.node.actions.length;
    const clamped = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) / 100 : 0;
    const next = this.actionWeights.slice();
    next[index] = clamped;
    const others = next.reduce((sum, w, i) => (i === index ? sum : sum + (Number.isFinite(w) ? w : 0)), 0);
    const remaining = Math.max(0, 1 - clamped);
    if (count > 1) {
      if (others > 0) {
        for (let i = 0; i < count; i += 1) {
          if (i !== index) {
            next[i] = ((Number.isFinite(next[i]) ? next[i] : 0) / others) * remaining;
          }
        }
      } else if (remaining > 0) {
        for (let i = 0; i < count; i += 1) {
          if (i !== index) {
            next[i] = remaining / (count - 1);
          }
        }
      }
    }
    this.actionWeights = this.normalizeWeights(next);
    this.renderSliders();
  }
}

function actionLabel(action: NodeAction): string {
  const normalized = action.action.toLowerCase();
  if (normalized.includes('fold')) return 'Fold';
  if (normalized.includes('check')) return 'Check';
  if (normalized.includes('call')) return 'Call';
  if (normalized.includes('allin') || normalized.includes('all-in') || normalized.includes('all_in')) return 'All-in';
  if (normalized.includes('bet')) return `Bet ${formatAmount(action.amount)}`;
  if (normalized.includes('raise')) return `Raise ${formatAmount(action.amount)}`;
  return action.action;
}

function formatAmount(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
}

function formatError(prefix: string, error: unknown): string {
  if (error instanceof Error) {
    return `${prefix}: ${error.message}`;
  }
  return `${prefix}.`;
}

function parseCardsSafe(value: string): Card[] {
  const trimmed = value.trim();
  if (!trimmed) return [];
  const parsed = tryParseBoard(trimmed);
  if (parsed) return parsed;
  try {
    return parseBoard(trimmed);
  } catch {
    return [];
  }
}

function normalizeComboKey(key: string): string {
  return key.replace(/[,\s-]+/g, '').toLowerCase();
}

interface ParsedComboKey {
  card1: number;
  card2: number;
}

function parseComboKey(key: string): ParsedComboKey | null {
  const cleaned = key.replace(/[^0-9a-zA-Z]/g, '');
  if (cleaned.length !== 4) return null;
  const c1 = cardCodeToInt(cleaned.slice(0, 2));
  const c2 = cardCodeToInt(cleaned.slice(2, 4));
  if (c1 < 0 || c2 < 0 || c1 === c2) return null;
  return { card1: Math.min(c1, c2), card2: Math.max(c1, c2) };
}

const RANK_ORDER = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'];
const SUIT_ORDER = ['c', 'd', 'h', 's'];

function cardCodeToInt(code: string): number {
  const rankChar = code[0]?.toUpperCase() ?? '';
  const suitChar = code[1]?.toLowerCase() ?? '';
  const rank = RANK_ORDER.indexOf(rankChar);
  const suit = SUIT_ORDER.indexOf(suitChar);
  if (rank < 0 || suit < 0) return -1;
  return rank * 4 + suit;
}

function intToCardCode(value: number): string {
  const rank = RANK_ORDER[Math.floor(value / 4)] ?? '2';
  const suit = SUIT_ORDER[value % 4] ?? 'c';
  return `${rank}${suit}`;
}

function comboKeyFromCards(card1: number, card2: number): string {
  const a = Math.min(card1, card2);
  const b = Math.max(card1, card2);
  return `${intToCardCode(a)}${intToCardCode(b)}`;
}

function makeComboFromKey(parsed: ParsedComboKey): Combo {
  const code1 = intToCardCode(parsed.card1);
  const code2 = intToCardCode(parsed.card2);
  const display1 = cardDisplaySymbolColored(code1);
  const display2 = cardDisplaySymbolColored(code2);
  return {
    handClass: `${display1.text}${display2.text}`,
    card1: parsed.card1,
    card2: parsed.card2,
    card1Code: code1,
    card2Code: code2,
  };
}
