/**
 * Modular Node Lock panel component.
 *
 * Provides linked 100%-normalized action sliders with proportional
 * rebalancing and click-to-100% labels, a hand category selector with
 * matching combo counts on the current board, a painter mode that locks
 * clicked/dragged matrix cells and combo rows, and lock/unlock/clear/re-solve
 * actions backed by POST /solver/solve/lock.
 */

import {
  HAND_CATEGORIES,
  getMatchingCombos,
  type HandCategory,
} from '../../lib/handCategories.ts';
import type {
  ActionNodeResponse,
  NodeAction,
  SolverClient,
} from '../../api/solverClient.ts';
import templateHtml from './node-lock-panel.html?raw';
import './node-lock-panel.css';

export interface NodeLockPanelOptions {
  mount?: HTMLElement;
  client?: SolverClient;
  onPainterChange?: (active: boolean) => void;
  onLocksChange?: (lockedCombos: ReadonlySet<string>) => void;
  onHighlightChange?: (handClasses: ReadonlySet<string>, combos: ReadonlySet<string>) => void;
  onResolve?: () => void;
}

export interface NodeLockPanelController {
  readonly element: HTMLElement;
  setNode: (node: ActionNodeResponse | null) => void;
  setSelectedHandClass: (handClass: string | null) => void;
  setBoard: (board: string) => void;
  setPainterMode: (active: boolean) => void;
  isPainterMode: () => boolean;
  getLockedCombos: () => ReadonlySet<string>;
  lockCombo: (combo: string) => Promise<void>;
  unlockCombo: (combo: string) => Promise<void>;
  destroy: () => void;
}

function normalizeComboToHandClass(combo: string): string | null {
  const trimmed = combo.trim();
  if (trimmed.length < 4) return null;
  const rank1 = trimmed[0]?.toUpperCase() ?? '';
  const rank2 = trimmed[1]?.toUpperCase() ?? '';
  if (!'AKQJT98765432'.includes(rank1) || !'AKQJT98765432'.includes(rank2)) return null;
  if (rank1 === rank2) return `${rank1}${rank2}`;
  const suit1 = trimmed[2]?.toLowerCase() ?? '';
  const suit2 = trimmed[3]?.toLowerCase() ?? '';
  return suit1 === suit2 ? `${rank1}${rank2}s` : `${rank1}${rank2}o`;
}

function parseBoardCards(board: string): string[] {
  const trimmed = board.trim();
  if (!trimmed) return [];
  return trimmed.split(/[\s,]+/).filter(Boolean);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

function formatPot(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
}

function actionKind(action: NodeAction): string {
  const s = action.action.toLowerCase();
  if (s.includes('fold')) return 'fold';
  if (s.includes('check')) return 'check';
  if (s.includes('call')) return 'call';
  if (s.includes('allin') || s.includes('all-in') || s.includes('all_in')) return 'allin';
  if (s.includes('bet')) return 'bet';
  if (s.includes('raise')) return 'raise';
  return 'other';
}

function actionLabel(action: NodeAction): string {
  switch (actionKind(action)) {
    case 'fold': return 'Fold';
    case 'check': return 'Check';
    case 'call': return 'Call';
    case 'allin': return 'All-in';
    case 'bet': return `Bet ${formatPot(action.amount)}`;
    case 'raise': return `Raise ${formatPot(action.amount)}`;
    default: return action.action;
  }
}

/** Rebalance a list of 0..1 weights so they sum to 1, keeping ratios. */
function rebalanceWeights(weights: number[], changedIndex: number, nextValue: number): number[] {
  const count = weights.length;
  if (count === 0) return [];
  if (count === 1) return [1];
  const target = clamp01(nextValue);
  const result = weights.slice();
  const others = result.map((w, i) => (i === changedIndex ? 0 : Math.max(0, w)));
  const otherSum = others.reduce((sum, w) => sum + w, 0);
  const remaining = 1 - target;
  if (otherSum <= 1e-9) {
    // No existing mass among others: distribute the remainder evenly.
    const each = remaining / (count - 1);
    for (let i = 0; i < count; i += 1) result[i] = i === changedIndex ? target : each;
    return result;
  }
  const scale = remaining / otherSum;
  for (let i = 0; i < count; i += 1) {
    result[i] = i === changedIndex ? target : others[i] * scale;
  }
  return result;
}

export function createNodeLockPanel(options: NodeLockPanelOptions = {}): NodeLockPanelController {
  const template = document.createElement('template');
  template.innerHTML = templateHtml.trim();
  const element = template.content.firstElementChild as HTMLElement | null;
  if (!element) throw new Error('NodeLock panel template is empty');

  const summaryEl = element.querySelector<HTMLElement>('[data-lock-summary]');
  const lockedBadgeEl = element.querySelector<HTMLElement>('[data-locked-badge]');
  const painterToggleEl = element.querySelector<HTMLButtonElement>('[data-painter-toggle]');
  const painterHintEl = element.querySelector<HTMLElement>('[data-painter-hint]');
  const slidersEl = element.querySelector<HTMLElement>('[data-lock-sliders]');
  const categorySelectEl = element.querySelector<HTMLSelectElement>('[data-category-select]');
  const categoryCountEl = element.querySelector<HTMLElement>('[data-category-count]');
  const lockCategoryBtn = element.querySelector<HTMLButtonElement>('[data-lock-category]');
  const unlockCategoryBtn = element.querySelector<HTMLButtonElement>('[data-unlock-category]');
  const lockSelectedBtn = element.querySelector<HTMLButtonElement>('[data-lock-selected]');
  const unlockSelectedBtn = element.querySelector<HTMLButtonElement>('[data-unlock-selected]');
  const clearLocksBtn = element.querySelector<HTMLButtonElement>('[data-clear-locks]');
  const resolveBtn = element.querySelector<HTMLButtonElement>('[data-resolve]');
  const statusEl = element.querySelector<HTMLElement>('[data-lock-status]');

  const client = options.client;
  let currentNode: ActionNodeResponse | null = null;
  let selectedHandClass: string | null = null;
  let board = '';
  let painterMode = false;
  let sliderWeights: number[] = [];
  const lockedCombosByNode = new Map<string, Set<string>>();
  let activeDragTarget: string | null = null;
  let dragLockedSet: Set<string> | null = null;

  const setStatus = (message: string): void => {
    if (statusEl) statusEl.textContent = message;
  };

  const getLockedSet = (nodeId: string | null): Set<string> => {
    if (!nodeId) return new Set<string>();
    let set = lockedCombosByNode.get(nodeId);
    if (!set) {
      set = new Set<string>();
      lockedCombosByNode.set(nodeId, set);
    }
    return set;
  };

  const getCurrentLockedSet = (): Set<string> =>
    getLockedSet(currentNode ? currentNode.node_id : null);

  const updateLockedBadge = (): void => {
    if (!lockedBadgeEl) return;
    const count = getCurrentLockedSet().size;
    lockedBadgeEl.hidden = count === 0;
    lockedBadgeEl.textContent = `${count} locked`;
  };

  const renderCategoryOptions = (): void => {
    if (!categorySelectEl) return;
    const current = categorySelectEl.value;
    const categories: readonly HandCategory[] = HAND_CATEGORIES;
    const optionsHtml = categories
      .map((cat) => `<option value="${escapeHtml(cat)}">${escapeHtml(cat)}</option>`)
      .join('');
    categorySelectEl.innerHTML = optionsHtml;
    if (current && Array.from(categorySelectEl.options).some((o) => o.value === current)) {
      categorySelectEl.value = current;
    }
  };

  const combosForCategory = (categoryId: string): string[] => {
    const node = currentNode;
    if (!node) return [];
    const combos = node.combos ?? [];
    if (!HAND_CATEGORIES.includes(categoryId as HandCategory)) return [];
    return getMatchingCombos(combos, parseBoardCards(board), categoryId);
  };

  const updateCategoryCount = (): void => {
    if (!categoryCountEl || !categorySelectEl) return;
    const count = combosForCategory(categorySelectEl.value).length;
    categoryCountEl.textContent = `${count} combo${count === 1 ? '' : 's'}`;
  };

  const emitHighlightChange = (): void => {
    if (!options.onHighlightChange || !categorySelectEl) return;
    const category = categorySelectEl.value;
    const combos = new Set(combosForCategory(category));
    const handClasses = new Set<string>();
    for (const combo of combos) {
      const handClass = normalizeComboToHandClass(combo);
      if (handClass) handClasses.add(handClass);
    }
    options.onHighlightChange(handClasses, combos);
  };

  const handleCategoryChange = (): void => {
    updateCategoryCount();
    emitHighlightChange();
  };

  const renderSliders = (): void => {
    if (!slidersEl) return;
    slidersEl.replaceChildren();
    const node = currentNode;
    if (!node || !node.actions.length) {
      const empty = document.createElement('p');
      empty.className = 'node-lock__empty';
      empty.textContent = 'Select an action node to edit locks.';
      slidersEl.append(empty);
      return;
    }
    if (sliderWeights.length !== node.actions.length) {
      const even = node.actions.length > 0 ? 1 / node.actions.length : 0;
      sliderWeights = node.actions.map(() => even);
    }
    node.actions.forEach((action, index) => {
      const row = document.createElement('div');
      row.className = 'node-lock__slider-row';

      const labelBtn = document.createElement('button');
      labelBtn.type = 'button';
      labelBtn.className = 'node-lock__slider-label';
      labelBtn.textContent = actionLabel(action);
      labelBtn.title = 'Click to set this action to 100%';
      labelBtn.addEventListener('click', () => {
        sliderWeights = rebalanceWeights(sliderWeights, index, 1);
        renderSliders();
      });

      const input = document.createElement('input');
      input.type = 'range';
      input.min = '0';
      input.max = '100';
      input.step = '1';
      input.className = 'node-lock__slider';
      input.dataset.lockSlider = String(index);
      input.value = String(Math.round(clamp01(sliderWeights[index] ?? 0) * 100));
      input.setAttribute('aria-label', `${actionLabel(action)} weight`);
      input.addEventListener('input', () => {
        const next = Number(input.value) / 100;
        sliderWeights = rebalanceWeights(sliderWeights, index, next);
        renderSliders();
      });

      const value = document.createElement('output');
      value.className = 'node-lock__slider-value';
      value.textContent = `${Math.round(clamp01(sliderWeights[index] ?? 0) * 100)}%`;

      row.append(labelBtn, input, value);
      slidersEl.append(row);
    });
  };

  const updateButtonStates = (): void => {
    const hasNode = Boolean(currentNode);
    const hasSelection = Boolean(selectedHandClass);
    if (lockSelectedBtn) lockSelectedBtn.disabled = !hasNode || !hasSelection;
    if (unlockSelectedBtn) unlockSelectedBtn.disabled = !hasNode || !hasSelection;
    if (lockCategoryBtn) lockCategoryBtn.disabled = !hasNode;
    if (unlockCategoryBtn) unlockCategoryBtn.disabled = !hasNode;
    if (clearLocksBtn) clearLocksBtn.disabled = !client;
    if (resolveBtn) resolveBtn.disabled = !client;
  };

  const buildStrategyPayload = (combos: readonly string[], node: ActionNodeResponse): { strategy: number[]; mask: boolean[] } => {
    const actionCount = node.actions.length;
    const strategy: number[] = [];
    const mask: boolean[] = [];
    const comboSet = new Set(combos);
    for (let aIdx = 0; aIdx < actionCount; aIdx += 1) {
      const weight = clamp01(sliderWeights[aIdx] ?? 0);
      for (let cIdx = 0; cIdx < (node.combos ?? []).length; cIdx += 1) {
        const combo = (node.combos ?? [])[cIdx] ?? '';
        const locked = comboSet.has(combo);
        strategy.push(locked ? weight : 0);
        mask.push(locked);
      }
    }
    return { strategy, mask };
  };

  const sendLock = async (combos: string[], lock: boolean): Promise<void> => {
    const node = currentNode;
    if (!node || !client || combos.length === 0) return;
    const lockedSet = getCurrentLockedSet();
    for (const combo of combos) {
      if (lock) lockedSet.add(combo);
      else lockedSet.delete(combo);
    }
    const payload = buildStrategyPayload(Array.from(lockedSet), node);
    if (!lock) {
      // For unlock, mask only the affected combos as false while keeping others locked.
      const unlockedSet = new Set(combos);
      payload.strategy = [];
      payload.mask = [];
      for (let aIdx = 0; aIdx < node.actions.length; aIdx += 1) {
        const weight = clamp01(sliderWeights[aIdx] ?? 0);
        for (let cIdx = 0; cIdx < (node.combos ?? []).length; cIdx += 1) {
          const combo = (node.combos ?? [])[cIdx] ?? '';
          const isUnlocked = unlockedSet.has(combo);
          const isStillLocked = lockedSet.has(combo);
          payload.strategy.push(isStillLocked ? weight : 0);
          payload.mask.push(isUnlocked ? false : isStillLocked);
        }
      }
    }
    try {
      const res = await client.lockNode({ node_id: node.node_id, strategy: payload.strategy, mask: payload.mask });
      setStatus(`${lock ? 'Locked' : 'Unlocked'} ${combos.length} combo${combos.length === 1 ? '' : 's'} (${res.active_locks} active locks).`);
      updateLockedBadge();
      options.onLocksChange?.(lockedSet);
    } catch (error) {
      setStatus(error instanceof Error ? `Lock failed: ${error.message}` : 'Lock failed.');
    }
  };

  const lockSelected = async (): Promise<void> => {
    if (!currentNode || !selectedHandClass) return;
    const combos = (currentNode.combos ?? []).filter((c) => normalizeComboToHandClass(c) === selectedHandClass);
    await sendLock(combos, true);
  };

  const unlockSelected = async (): Promise<void> => {
    if (!currentNode || !selectedHandClass) return;
    const combos = (currentNode.combos ?? []).filter((c) => normalizeComboToHandClass(c) === selectedHandClass);
    await sendLock(combos, false);
  };

  const lockCategory = async (): Promise<void> => {
    if (!categorySelectEl) return;
    const combos = combosForCategory(categorySelectEl.value);
    await sendLock(combos, true);
  };

  const unlockCategory = async (): Promise<void> => {
    if (!categorySelectEl) return;
    const combos = combosForCategory(categorySelectEl.value);
    await sendLock(combos, false);
  };

  const clearAllLocks = async (): Promise<void> => {
    if (!client) return;
    try {
      const res = await client.clearLocks();
      lockedCombosByNode.clear();
      setStatus(`All locks cleared (${res.active_locks} active).`);
      updateLockedBadge();
      options.onLocksChange?.(getCurrentLockedSet());
    } catch (error) {
      setStatus(error instanceof Error ? `Clear failed: ${error.message}` : 'Clear failed.');
    }
  };

  const reSolve = async (): Promise<void> => {
    if (!client) return;
    try {
      await client.startSolve({ engine: 'gpu_hip', precision: 'bf16', gpu_mode: 'auto', iterations: 4000, accuracy: 0.5, log_interval: 40 });
      setStatus('Re-solve started.');
      options.onResolve?.();
    } catch (error) {
      setStatus(error instanceof Error ? `Re-solve failed: ${error.message}` : 'Re-solve failed.');
    }
  };

  const lockCombo = async (combo: string): Promise<void> => {
    await sendLock([combo], true);
  };

  const unlockCombo = async (combo: string): Promise<void> => {
    await sendLock([combo], false);
  };

  const setPainterMode = (active: boolean): void => {
    painterMode = active;
    if (painterToggleEl) {
      painterToggleEl.classList.toggle('is-active', active);
      painterToggleEl.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    if (painterHintEl) painterHintEl.hidden = !active;
    element.classList.toggle('is-painter-mode', active);
    options.onPainterChange?.(active);
  };

  const handleMatrixPaint = (event: Event): void => {
    if (!painterMode) return;
    const detail = (event as CustomEvent<{ handClass?: string }>).detail;
    const handClass = detail?.handClass;
    if (!handClass || !currentNode) return;
    const combos = (currentNode.combos ?? []).filter((c) => normalizeComboToHandClass(c) === handClass);
    if (!combos.length) return;
    void sendLock(combos, true);
  };

  const handleComboPointerDown = (event: PointerEvent): void => {
    if (!painterMode) return;
    const target = event.target as HTMLElement | null;
    const row = target?.closest<HTMLElement>('[data-combo]');
    if (!row) return;
    const combo = row.dataset.combo;
    if (!combo || !currentNode) return;
    event.preventDefault();
    activeDragTarget = combo;
    dragLockedSet = getCurrentLockedSet();
    void sendLock([combo], true);
  };

  const handleComboPointerEnter = (event: PointerEvent): void => {
    if (!painterMode || !activeDragTarget || !currentNode) return;
    const target = event.target as HTMLElement | null;
    const row = target?.closest<HTMLElement>('[data-combo]');
    if (!row) return;
    const combo = row.dataset.combo;
    if (!combo || combo === activeDragTarget) return;
    if (dragLockedSet?.has(combo)) return;
    dragLockedSet?.add(combo);
    void sendLock([combo], true);
  };

  const handlePointerUp = (): void => {
    activeDragTarget = null;
    dragLockedSet = null;
  };

  element.addEventListener('range-matrix:paint', handleMatrixPaint as EventListener);
  element.addEventListener('pointerdown', handleComboPointerDown);
  element.addEventListener('pointerover', handleComboPointerEnter);
  window.addEventListener('pointerup', handlePointerUp);

  painterToggleEl?.addEventListener('click', () => setPainterMode(!painterMode));
  categorySelectEl?.addEventListener('change', handleCategoryChange);
  lockCategoryBtn?.addEventListener('click', () => { void lockCategory(); });
  unlockCategoryBtn?.addEventListener('click', () => { void unlockCategory(); });
  lockSelectedBtn?.addEventListener('click', () => { void lockSelected(); });
  unlockSelectedBtn?.addEventListener('click', () => { void unlockSelected(); });
  clearLocksBtn?.addEventListener('click', () => { void clearAllLocks(); });
  resolveBtn?.addEventListener('click', () => { void reSolve(); });

  renderCategoryOptions();
  updateButtonStates();

  const controller: NodeLockPanelController = {
    element,
    setNode: (node) => {
      currentNode = node;
      if (node) {
        if (sliderWeights.length !== node.actions.length) {
          const even = node.actions.length > 0 ? 1 / node.actions.length : 0;
          sliderWeights = node.actions.map(() => even);
        }
      } else {
        sliderWeights = [];
      }
      renderSliders();
      updateCategoryCount();
      updateLockedBadge();
      updateButtonStates();
      const locked = getCurrentLockedSet();
      options.onLocksChange?.(locked);
      emitHighlightChange();
    },
    setSelectedHandClass: (handClass) => {
      selectedHandClass = handClass ? handClass.toUpperCase() : null;
      if (summaryEl) {
        summaryEl.textContent = selectedHandClass ? `Selected: ${selectedHandClass}` : 'No hand class selected.';
      }
      updateButtonStates();
    },
    setBoard: (nextBoard) => {
      board = nextBoard;
      updateCategoryCount();
      emitHighlightChange();
    },
    setPainterMode,
    isPainterMode: () => painterMode,
    getLockedCombos: () => new Set(getCurrentLockedSet()),
    lockCombo,
    unlockCombo,
    destroy: () => {
      element.removeEventListener('range-matrix:paint', handleMatrixPaint as EventListener);
      element.removeEventListener('pointerdown', handleComboPointerDown);
      element.removeEventListener('pointerover', handleComboPointerEnter);
      window.removeEventListener('pointerup', handlePointerUp);
      element.remove();
    },
  };

  if (options.mount) options.mount.append(element);
  return controller;
}
