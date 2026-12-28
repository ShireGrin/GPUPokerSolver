/**
 * Strategy & Lock explorer view (Tab 3).
 *
 * Responsive 3-column desktop layout:
 *   - Left:   GameTreePanel (reused component)
 *   - Center: breadcrumb / street+pot bar / rough strategy cards / RangeMatrix
 *   - Right:  tabbed Combo Detail (reused component) and Node Lock
 */

import {
  SolverClient,
  type ActionNodeResponse,
  type ChanceNodeResponse,
  type NodeAction,
  type SolveNodeResponse,
  type TreeStructureNode,
  type TreeStructureResponse,
} from '../../api/solverClient';
import { CompanionClient } from '../../api/companionClient';
import { downloadNodeCsv } from '../../lib/csvExport';
import {
  SUIT_SYMBOLS,
  cardDisplaySymbolColored,
  getLiveCards,
  tryParseBoard,
  tryParseCard,
  type Card,
} from '../../lib/cards';
import { sharedSolverTelemetry, type SolverTelemetrySnapshot } from '../../lib/useSolverTelemetry';
import {
  createRangeMatrix,
  type RangeMatrixController,
  type RangeMatrixHeatData,
  type ActionColorKind,
  type StrategySlice,
} from '../../components/range-matrix/range-matrix';
import {
  createGameTreePanel,
  type GameTreePanelController,
} from '../../components/game-tree-panel/game-tree-panel';
import {
  createComboDetailPanel,
  type ComboDetailPanelController,
} from '../../components/combo-detail-panel/combo-detail-panel';
import {
  createNodeLockPanel,
  type NodeLockPanelController,
} from '../../components/node-lock-panel/node-lock-panel';
import { createSavedSolvesPanel, type SavedSolvesPanelController } from '../../components/saved-solves-panel/saved-solves-panel';
import templateHtml from './explorer.html?raw';
import './explorer.css';

type ShellView = 'tourneys' | 'setup' | 'strategy';

interface BreadcrumbEntry {
  nodeId: string;
  cards: string;
  label: string;
}

interface ActionInfo {
  index: number;
  action: NodeAction;
  label: string;
  childNodeId?: string;
  aggregateFrequency: number;
  aggregateFrequencyPct: string;
  isLocked: boolean;
}

const RANKS = ['A', 'K', 'Q', 'J', 'T', '9', '8', '7', '6', '5', '4', '3', '2'] as const;
const SUITS = ['s', 'h', 'd', 'c'] as const;
const ROOT_NODE_ID = 'root';

const ROUND_LABELS: Readonly<Record<number, string>> = { 1: 'Flop', 2: 'Turn', 3: 'River' };

const ACTION_COLORS: Record<ActionColorKind, string> = {
  fold: '#3b82f6',
  check: '#10b981',
  call: '#14b8a6',
  bet: '#f59e0b',
  raise: '#fb7185',
  allin: '#dc2626',
  other: '#94a3b8',
};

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

function formatPercent(freq: number): string {
  return `${(clamp01(freq) * 100).toFixed(1)}%`;
}

function playerLabel(player: 0 | 1): string {
  // In TexasSolver / GPUPokerSolver, player 1 is OOP (acts first) and player 0 is IP.
  return player === 1 ? 'OOP' : 'IP';
}

function actionKind(action: NodeAction): ActionColorKind {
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
  const kind = actionKind(action);
  switch (kind) {
    case 'fold': return 'Fold';
    case 'check': return 'Check';
    case 'call': return 'Call';
    case 'allin': return 'All-in';
    case 'bet': return `Bet ${formatPot(action.amount)}`;
    case 'raise': return `Raise ${formatPot(action.amount)}`;
    default: return action.action;
  }
}

function parseCards(value: string): Card[] {
  const trimmed = value.trim();
  if (!trimmed) return [];
  const parsed = tryParseBoard(trimmed);
  return parsed ?? [];
}

function normalizeBoardString(value: string): string {
  return parseCards(value).map((c) => c.code).join(',');
}

function appendCard(cards: string, code: string): string {
  const existing = parseCards(cards).map((c) => c.code);
  if (!existing.includes(code)) existing.push(code);
  return existing.join(',');
}

function breadcrumbLabel(node: SolveNodeResponse): string {
  if (node.type === 'action') return `${playerLabel(node.player)} · Pot ${formatPot(node.pot)}`;
  if (node.type === 'chance') return `Chance · Pot ${formatPot(node.pot)}`;
  return `${node.type} · Pot ${formatPot(node.pot)}`;
}

function parseComboCardInts(combo: string): [number, number] | null {
  const trimmed = combo.trim();
  if (trimmed.length < 4) return null;
  const c1 = tryParseCard(trimmed.slice(0, 2));
  const c2 = tryParseCard(trimmed.slice(2, 4));
  if (!c1 || !c2) return null;
  return [c1.index, c2.index];
}

function getComboActionVector(
  matrix: number[][][] | undefined,
  combo: string,
  actionCount: number,
): number[] | null {
  if (!matrix || matrix.length === 0) return null;
  const pair = parseComboCardInts(combo);
  if (!pair) return null;
  const [i, j] = pair;
  const direct = matrix[i]?.[j];
  if (Array.isArray(direct) && direct.length >= actionCount) return direct;
  const swapped = matrix[j]?.[i];
  if (Array.isArray(swapped) && swapped.length >= actionCount) return swapped;
  return null;
}

function computeAggregateFrequency(
  strategy: number[][][] | undefined,
  combos: readonly string[] | undefined,
  actionIndex: number,
  actionCount: number,
): number {
  if (!strategy || strategy.length === 0) return 0;
  let total = 0;
  let samples = 0;
  if (combos && combos.length > 0) {
    for (const combo of combos) {
      const vec = getComboActionVector(strategy, combo, actionCount);
      if (!vec) continue;
      const v = vec[actionIndex];
      if (typeof v === 'number' && Number.isFinite(v)) {
        total += clamp01(v);
        samples += 1;
      }
    }
    return samples === 0 ? 0 : clamp01(total / samples);
  }
  for (const row of strategy) {
    if (!row) continue;
    for (const vec of row) {
      if (!vec || vec.length < actionCount) continue;
      const v = vec[actionIndex];
      if (typeof v === 'number' && Number.isFinite(v)) {
        total += clamp01(v);
        samples += 1;
      }
    }
  }
  return samples === 0 ? 0 : clamp01(total / samples);
}

function rankOrder(rank: string): number {
  const order = 'AKQJT98765432';
  const idx = order.indexOf(rank.toUpperCase());
  return idx < 0 ? 99 : idx;
}

function normalizeComboToHandClass(combo: string): string | null {
  const trimmed = combo.trim();
  if (trimmed.length < 4) return null;
  const rank1 = trimmed[0]?.toUpperCase() ?? '';
  const suit1 = trimmed[1]?.toLowerCase() ?? '';
  const rank2 = trimmed[2]?.toUpperCase() ?? '';
  const suit2 = trimmed[3]?.toLowerCase() ?? '';
  if (!rank1 || !rank2) return null;
  const hi = rankOrder(rank1) <= rankOrder(rank2) ? rank1 : rank2;
  const lo = hi === rank1 ? rank2 : rank1;
  if (hi === lo) return `${hi}${lo}`;
  if (!suit1 || !suit2) return `${hi}${lo}o`;
  return `${hi}${lo}${suit1 === suit2 ? 's' : 'o'}`;
}

function flattenStructureNodes(structure: TreeStructureResponse): TreeStructureNode[] {
  const collected: TreeStructureNode[] = [];
  const visit = (node: TreeStructureNode | undefined): void => {
    if (!node) return;
    collected.push(node);
    for (const action of node.actions ?? []) {
      if (action.child) visit(action.child);
      for (const child of action.children ?? []) visit(child);
    }
    if (node.child) visit(node.child);
    for (const child of node.children ?? []) visit(child);
  };
  if (structure.root) visit(structure.root);
  for (const node of structure.nodes ?? []) {
    if (node !== structure.root) visit(node);
  }
  return collected;
}

function findNodeById(nodes: readonly TreeStructureNode[], nodeId: string): TreeStructureNode | null {
  for (const node of nodes) {
    if (node.node_id === nodeId) return node;
  }
  return null;
}

export function createExplorerView(options: {
  mount?: HTMLElement;
  client?: SolverClient;
  onNavigate?: (view: ShellView) => void;
} = {}): HTMLElement {
  const template = document.createElement('template');
  template.innerHTML = templateHtml.trim();
  const element = template.content.firstElementChild as HTMLElement | null;
  if (!element) throw new Error('Explorer view template is empty');

  const client = options.client ?? new SolverClient();
  const companionClient = new CompanionClient();

  const emptyState = element.querySelector<HTMLElement>('[data-empty-state]');
  const loadingState = element.querySelector<HTMLElement>('[data-loading-state]');
  const content = element.querySelector<HTMLElement>('[data-explorer-content]');
  const treeHost = element.querySelector<HTMLElement>('[data-tree-host]');
  const breadcrumbEl = element.querySelector<HTMLElement>('[data-breadcrumb]');
  const streetBar = element.querySelector<HTMLElement>('[data-street-bar]');
  const aggregateEl = element.querySelector<HTMLElement>('[data-aggregate-actions]');
  const treeSidebar = element.querySelector<HTMLElement>('[data-tree-sidebar]');
  const treeToggle = element.querySelector<HTMLButtonElement>('[data-tree-toggle]');
  const inlineRunout = element.querySelector<HTMLElement>('[data-inline-runout]');
  const inlineTurn = element.querySelector<HTMLSelectElement>('[data-inline-turn]');
  const inlineRiver = element.querySelector<HTMLSelectElement>('[data-inline-river]');
  const chanceStrip = element.querySelector<HTMLElement>('[data-chance-strip]');
  const chanceHint = element.querySelector<HTMLElement>('[data-chance-hint]');
  const chanceGrid = element.querySelector<HTMLElement>('[data-chance-grid]');
  const heatmapHost = element.querySelector<HTMLElement>('[data-heatmap-host]');
  const heatmapStatus = element.querySelector<HTMLElement>('[data-heatmap-status]');
  const comboDetailHost = element.querySelector<HTMLElement>('[data-combo-detail-host]');
  const nodeLockHost = element.querySelector<HTMLElement>('[data-node-lock-host]');
  const dumpCsvBtn = element.querySelector<HTMLButtonElement>('[data-dump-csv]');
  const liveStatePill = element.querySelector<HTMLElement>('[data-live-state-pill]');
  const toolbarSolveBtn = element.querySelector<HTMLButtonElement>('[data-toolbar-solve]');
  const toolbarStopBtn = element.querySelector<HTMLButtonElement>('[data-toolbar-stop]');
  const saveSolveBtns = Array.from(element.querySelectorAll<HTMLButtonElement>('[data-save-solve]'));
  const practiceSpotBtns = Array.from(element.querySelectorAll<HTMLButtonElement>('[data-practice-spot]'));
  const errorBanner = element.querySelector<HTMLElement>('[data-error-banner]');
  const tabButtons = Array.from(element.querySelectorAll<HTMLButtonElement>('[data-tab]'));
  const tabPanels = Array.from(element.querySelectorAll<HTMLElement>('[data-tabpanel]'));
  const drawerTriggers = Array.from(element.querySelectorAll<HTMLButtonElement>('[data-open-drawer]'));
  const drawerOpeners = drawerTriggers;
  const drawer = element.querySelector<HTMLElement>('[data-drawer]');
  const drawerBackdrop = element.querySelector<HTMLElement>('[data-drawer-backdrop]');
  const drawerTitle = element.querySelector<HTMLElement>('[data-drawer-title]');
  const drawerBody = element.querySelector<HTMLElement>('[data-drawer-body]');
  const drawerCloseBtn = element.querySelector<HTMLButtonElement>('[data-drawer-close]');
  let savedSolvesPanel: SavedSolvesPanelController | null = null;
  let drawerOpener: HTMLElement | null = null;
  let activeDrawer: string | null = null;
  let setupDrawerHost: HTMLElement | null = null;
  let importDrawerHost: HTMLElement | null = null;

  let matrix: RangeMatrixController | null = null;
  let treePanel: GameTreePanelController | null = null;
  let comboDetailPanel: ComboDetailPanelController | null = null;
  let nodeLockPanel: NodeLockPanelController | null = null;

  let hasTree = false;
  let initialBoard = '';
  let rootRound = 1;
  let cards = '';
  let currentNode: SolveNodeResponse | null = null;
  let currentNodeId = ROOT_NODE_ID;
  let breadcrumb: BreadcrumbEntry[] = [];
  let selectedHandClass: string | null = null;
  let pinnedHandClass: string | null = null;
  let hoveredHandClass: string | null = null;
  let loading = false;
  let requestToken = 0;
  let disposed = false;
  let pendingChance: { nodeId: string; cards: string; childNodeId?: string } | null = null;
  let structureNodes: TreeStructureNode[] = [];
  let preselectedTurn = '';
  let preselectedRiver = '';
  let painterMode = false;
  let lockedHandClasses: ReadonlySet<string> = new Set<string>();
  let highlightedHandClasses: ReadonlySet<string> = new Set<string>();
  let highlightedCombos: ReadonlySet<string> = new Set<string>();
  let saveStatusTimer: number | null = null;
  let treeCollapsed = false;
  let inlineRunoutPopulated = false;
  let liveRefreshInFlight = false;
  let lastLiveIteration = -1;
  let toolbarBusy = false;

  const setError = (message: string | null): void => {
    if (!errorBanner) return;
    errorBanner.hidden = !message;
    errorBanner.textContent = message ?? '';
  };

  const showLoading = (show: boolean): void => {
    loading = show;
    if (loadingState) loadingState.hidden = !show;
  };

  const formatCount = (value: number): string =>
    Number.isFinite(value) ? Math.max(0, Math.round(value)).toLocaleString('en-US') : '0';

  const renderLiveState = (snap: SolverTelemetrySnapshot): void => {
    const state = snap.state;
    const hasIterations = snap.maxIterations > 0;
    if (liveStatePill) {
      liveStatePill.dataset.state = state;
      if (state === 'solving') {
        liveStatePill.textContent = hasIterations
          ? `Solving ${formatCount(snap.iteration)}/${formatCount(snap.maxIterations)}`
          : `Solving ${formatCount(snap.iteration)}`;
      } else if (state === 'solved') {
        liveStatePill.textContent = 'Solved';
      } else if (state === 'error') {
        liveStatePill.textContent = 'Solver error';
      } else if (state === 'building') {
        liveStatePill.textContent = 'Building tree';
      } else {
        liveStatePill.textContent = 'Pre-solve';
      }
    }
    const busy = state === 'solving' || state === 'building';
    if (toolbarSolveBtn) {
      toolbarSolveBtn.disabled = toolbarBusy || busy || !hasTree;
      toolbarSolveBtn.textContent = state === 'solved' ? 'Re-solve' : 'Solve';
    }
    if (toolbarStopBtn) {
      toolbarStopBtn.hidden = !busy;
      toolbarStopBtn.disabled = toolbarBusy;
    }
  };

  const activateTab = (tab: string): void => {
    for (const btn of tabButtons) {
      const active = btn.dataset.tab === tab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    }
    for (const panel of tabPanels) {
      panel.hidden = panel.dataset.tabpanel !== tab;
    }
  };

  const setDrawerExpanded = (drawerName: string | null): void => {
    for (const btn of drawerOpeners) {
      btn.setAttribute('aria-expanded', String(drawerName !== null && btn.dataset.openDrawer === drawerName));
    }
  };

  const closeDrawer = (restoreFocus = true): void => {
    if (!drawer) return;
    drawer.hidden = true;
    if (drawerBackdrop) drawerBackdrop.hidden = true;
    drawer.classList.remove('is-open');
    drawerBackdrop?.classList.remove('is-open');
    activeDrawer = null;
    setDrawerExpanded(null);
    if (restoreFocus) drawerOpener?.focus();
    drawerOpener = null;
  };

  const openDrawer = (name: string, opener: HTMLElement | null): void => {
    if (!drawer || !drawerBody) return;
    activeDrawer = name;
    drawerOpener = opener;
    drawerTitle && (drawerTitle.textContent = name === 'setup' ? 'Spot Setup' : name === 'import' ? 'Import Hand' : name === 'saves' ? 'Saved Solves' : 'Strategy Studio');
    drawerBody.replaceChildren();
    drawer.hidden = false;
    if (drawerBackdrop) drawerBackdrop.hidden = false;
    drawer.classList.add('is-open');
    drawerBackdrop?.classList.add('is-open');
    setDrawerExpanded(name);

    if (name === 'saves') {
      if (!savedSolvesPanel) {
        savedSolvesPanel = createSavedSolvesPanel({
          mount: drawerBody,
          client: companionClient,
          telemetry: sharedSolverTelemetry,
          onLoadSolve: () => {
            closeDrawer(false);
            void loadHealthAndTree();
          },
        });
      } else {
        drawerBody.append(savedSolvesPanel.element);
        void savedSolvesPanel.refresh();
      }
    } else if (name === 'setup') {
      if (!setupDrawerHost) {
        setupDrawerHost = document.createElement('div');
        setupDrawerHost.className = 'explorer-drawer__embed';
        drawerBody.append(setupDrawerHost);
        window.dispatchEvent(new CustomEvent('strategy:mount-setup-drawer', { detail: { mount: setupDrawerHost } }));
      } else {
        drawerBody.append(setupDrawerHost);
      }
    } else if (name === 'import') {
      if (!importDrawerHost) {
        importDrawerHost = document.createElement('div');
        importDrawerHost.className = 'explorer-drawer__embed';
        drawerBody.append(importDrawerHost);
        window.dispatchEvent(new CustomEvent('strategy:mount-import-drawer', { detail: { mount: importDrawerHost } }));
      } else {
        drawerBody.append(importDrawerHost);
      }
    }
    requestAnimationFrame(() => drawer?.focus());
  };

  const toggleDrawer = (name: string, opener: HTMLElement | null): void => {
    if (activeDrawer === name) {
      closeDrawer();
      return;
    }
    openDrawer(name, opener);
  };

  for (const btn of drawerTriggers) {
    btn.addEventListener('click', () => toggleDrawer(btn.dataset.openDrawer ?? '', btn));
  }
  drawerCloseBtn?.addEventListener('click', () => closeDrawer());
  drawerBackdrop?.addEventListener('click', () => closeDrawer());

  const onDrawerKeydown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && activeDrawer !== null) {
      event.preventDefault();
      closeDrawer();
    }
  };
  window.addEventListener('keydown', onDrawerKeydown);

  const onSetupDrawerRequest = (): void => {
    const setupEl = setupDrawerHost as (HTMLElement & { destroy?: () => void }) | null;
    setupEl?.destroy?.();
  };
  window.addEventListener('strategy:close-setup-drawer', onSetupDrawerRequest);

  for (const btn of tabButtons) {
    btn.addEventListener('click', () => activateTab(btn.dataset.tab ?? 'detail'));
  }

  element.querySelector<HTMLButtonElement>('[data-go-tourneys]')?.addEventListener('click', () => {
    options.onNavigate?.('tourneys');
  });
  element.querySelector<HTMLButtonElement>('[data-go-setup]')?.addEventListener('click', () => {
    options.onNavigate?.('setup');
  });

  const cardsForRound = (targetRound: number, turn?: string | null, river?: string | null): string => {
    const needed = Math.max(0, targetRound - rootRound);
    if (needed === 0) return '';
    const t = normalizeBoardString(turn ?? '');
    const r = normalizeBoardString(river ?? '');
    if (needed === 1) return t;
    return [t, r].filter(Boolean).join(',');
  };

  const ensureTreePanel = (): GameTreePanelController | null => {
    if (!treeHost) return null;
    if (!treePanel) {
      treePanel = createGameTreePanel({
        mount: treeHost,
        board: initialBoard,
        onSelectNode: (nodeId) => {
          const node = findNodeById(structureNodes, nodeId);
          const runout = treePanel?.getRunout();
          const targetRound = node?.round ?? rootRound;
          const nodeCards = cardsForRound(
            targetRound,
            runout?.turn ?? (preselectedTurn || null),
            runout?.river ?? (preselectedRiver || null),
          );
          breadcrumb = [{ nodeId, cards: nodeCards, label: node?.label ?? nodeId }];
          cards = nodeCards;
          void navigate(nodeId, nodeCards, false);
        },
        turn: preselectedTurn || null,
        river: preselectedRiver || null,
        onRunoutChange: (turn, river) => {
          syncInlineRunout(turn ?? null, river ?? null);
          void handleRunoutChange(turn ?? undefined, river ?? undefined);
        },
      });
    }
    return treePanel;
  };

  const ensureComboDetailPanel = (): ComboDetailPanelController | null => {
    if (!comboDetailHost) return null;
    if (!comboDetailPanel) {
      comboDetailPanel = createComboDetailPanel({
        mount: comboDetailHost,
        heatData: {},
        pinnedHandClass: pinnedHandClass,
        hoveredHandClass: hoveredHandClass,
        painterMode,
        onPaintCombo: (combo) => {
          const panel = ensureNodeLockPanel();
          if (!panel) return;
          const locked = panel.getLockedCombos();
          if (locked.has(combo)) {
            void panel.unlockCombo(combo);
          } else {
            void panel.lockCombo(combo);
          }
        },
      });
    }
    return comboDetailPanel;
  };

  const ensureNodeLockPanel = (): NodeLockPanelController | null => {
    if (!nodeLockHost) return null;
    if (!nodeLockPanel) {
      nodeLockPanel = createNodeLockPanel({
        mount: nodeLockHost,
        client,
        onPainterChange: (active) => {
          painterMode = active;
          matrix?.setPainterMode(active);
          comboDetailPanel?.setPainterMode(active);
        },
        onLocksChange: (lockedCombos) => {
          const handClasses = new Set<string>();
          for (const combo of lockedCombos) {
            const handClass = normalizeComboToHandClass(combo);
            if (handClass) handClasses.add(handClass);
          }
          lockedHandClasses = handClasses;
          matrix?.setLockedClasses(lockedHandClasses);
        },
        onHighlightChange: (handClasses, combos) => {
          highlightedHandClasses = handClasses;
          highlightedCombos = combos;
          matrix?.setHighlightedClasses(highlightedHandClasses);
          comboDetailPanel?.setHighlightedCombos(highlightedCombos);
        },
        onResolve: () => {
          void reSolve();
        },
      });
    }
    return nodeLockPanel;
  };

  const syncComboDetailSelection = (): void => {
    const panel = ensureComboDetailPanel();
    if (!panel) return;
    panel.setHovered(hoveredHandClass);
    panel.setPinned(pinnedHandClass);
    ensureNodeLockPanel()?.setSelectedHandClass(selectedHandClass);
  };

  const buildHeatData = (node: ActionNodeResponse): RangeMatrixHeatData => {
    const accum = new Map<string, { freqSums: number[]; count: number; evSum: number; evCount: number }>();
    const combos = node.combos ?? [];
    const strategy = node.strategy;
    const evs = node.evs;
    const actionCount = node.actions.length;
    if (!strategy || combos.length === 0 || actionCount === 0) return {};

    for (const combo of combos) {
      if (!combo) continue;
      const handClass = normalizeComboToHandClass(combo);
      if (!handClass) continue;
      const stratVec = getComboActionVector(strategy, combo, actionCount);
      if (!stratVec) continue;

      let bucket = accum.get(handClass);
      if (!bucket) {
        bucket = { freqSums: new Array<number>(actionCount).fill(0), count: 0, evSum: 0, evCount: 0 };
        accum.set(handClass, bucket);
      }
      for (let aIdx = 0; aIdx < actionCount; aIdx += 1) {
        bucket.freqSums[aIdx] += clamp01(Number(stratVec[aIdx] ?? 0));
      }
      bucket.count += 1;

      const evVec = getComboActionVector(evs, combo, actionCount);
      if (evVec) {
        let weightedEv = 0;
        let weightSum = 0;
        for (let aIdx = 0; aIdx < actionCount; aIdx += 1) {
          const evVal = evVec[aIdx];
          const prob = clamp01(Number(stratVec[aIdx] ?? 0));
          if (typeof evVal === 'number' && Number.isFinite(evVal)) {
            weightedEv += prob * evVal;
            weightSum += prob;
          }
        }
        if (weightSum > 0) {
          bucket.evSum += weightedEv / weightSum;
          bucket.evCount += 1;
        }
      }
    }

    const data: Record<string, { strategy: StrategySlice[]; ev?: number }> = {};
    for (const [handClass, bucket] of accum) {
      const slices: StrategySlice[] = node.actions.map((action, aIdx) => ({
        label: actionLabel(action),
        color: ACTION_COLORS[actionKind(action)],
        frequency: bucket.count > 0 ? clamp01(bucket.freqSums[aIdx] / bucket.count) : 0,
      }));
      data[handClass] = {
        strategy: slices,
        ev: bucket.evCount > 0 ? bucket.evSum / bucket.evCount : undefined,
      };
    }
    return data;
  };

  const renderAggregateBars = (node: ActionNodeResponse): void => {
    if (!aggregateEl) return;
    const infos: ActionInfo[] = node.actions.map((action, index) => {
      const freq = computeAggregateFrequency(node.strategy, node.combos, index, node.actions.length);
      return {
        index,
        action,
        label: actionLabel(action),
        childNodeId: action.child_node_id,
        aggregateFrequency: freq,
        aggregateFrequencyPct: formatPercent(freq),
        isLocked: Boolean(action.is_locked),
      };
    });
    aggregateEl.replaceChildren();
    for (const info of infos) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'explorer-action';
      btn.disabled = !info.childNodeId || loading;
      const kind = actionKind(info.action);
      btn.innerHTML = `
        <span class="explorer-action__name">${escapeHtml(info.label)}${info.isLocked ? ' <span class="explorer-action__lock">Locked</span>' : ''}</span>
        <span class="explorer-action__pct">${escapeHtml(info.aggregateFrequencyPct)}</span>
        <span class="explorer-action__bar" aria-hidden="true"><span class="explorer-action__fill" style="width:${(info.aggregateFrequency * 100).toFixed(1)}%;background:${ACTION_COLORS[kind]}"></span></span>
        <span class="explorer-action__chips">${info.action.amount > 0 ? formatPot(info.action.amount) : ''}</span>
      `;
      btn.addEventListener('click', () => {
        if (info.childNodeId) void navigate(info.childNodeId, cards, true);
      });
      aggregateEl.append(btn);
    }
  };

  const renderBreadcrumb = (): void => {
    if (!breadcrumbEl) return;
    breadcrumbEl.replaceChildren();
    const entries = breadcrumb.length > 0 ? breadcrumb : [{ nodeId: ROOT_NODE_ID, cards, label: 'Root' }];
    entries.forEach((entry, index) => {
      const li = document.createElement('li');
      li.className = 'explorer-breadcrumb__item';
      if (index > 0) {
        const sep = document.createElement('span');
        sep.className = 'explorer-breadcrumb__sep';
        sep.setAttribute('aria-hidden', 'true');
        sep.textContent = '▸';
        li.append(sep);
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'explorer-crumb';
      btn.textContent = entry.label;
      if (index === entries.length - 1) {
        btn.classList.add('is-current');
        btn.setAttribute('aria-current', 'page');
        btn.disabled = true;
      } else {
        btn.title = `Go to ${entry.label}`;
        btn.addEventListener('click', () => {
          breadcrumb = breadcrumb.slice(0, index);
          cards = entry.cards;
          void navigate(entry.nodeId, entry.cards, false);
        });
      }
      li.append(btn);
      breadcrumbEl.append(li);
    });
  };

  const setTreeCollapsed = (collapsed: boolean): void => {
    treeCollapsed = collapsed;
    element.classList.toggle('is-tree-collapsed', collapsed);
    if (treeSidebar) treeSidebar.hidden = collapsed;
    if (treeToggle) {
      treeToggle.setAttribute('aria-pressed', String(!collapsed));
      treeToggle.textContent = collapsed ? 'Show Tree' : 'Tree';
    }
  };

  treeToggle?.addEventListener('click', () => {
    setTreeCollapsed(!treeCollapsed);
  });

  const renderInlineRunoutOptions = (): void => {
    if (!inlineTurn || !inlineRiver) return;
    const deadBase = new Set(parseCards(initialBoard).map((card) => card.code));
    const turnValue = inlineTurn.value;
    const riverValue = inlineRiver.value;
    const fill = (select: HTMLSelectElement, placeholder: string, exclude: Set<string>): void => {
      select.replaceChildren();
      const none = document.createElement('option');
      none.value = '';
      none.textContent = placeholder;
      select.append(none);
      for (const rank of RANKS) {
        for (const suit of SUITS) {
          const code = `${rank}${suit}`;
          if (exclude.has(code)) continue;
          const card = tryParseCard(code);
          const option = document.createElement('option');
          option.value = code;
          option.textContent = card ? `${card.rank}${SUIT_SYMBOLS[card.suit]} ${code}` : code;
          select.append(option);
        }
      }
    };
    const deadTurn = new Set(deadBase);
    if (riverValue) deadTurn.add(riverValue);
    const deadRiver = new Set(deadBase);
    if (turnValue) deadRiver.add(turnValue);
    fill(inlineTurn, 'Any turn', deadTurn);
    fill(inlineRiver, 'Any river', deadRiver);
    inlineTurn.value = deadTurn.has(turnValue) ? '' : turnValue;
    inlineRiver.value = deadRiver.has(riverValue) ? '' : riverValue;
    inlineRunoutPopulated = true;
  };

  const syncInlineRunout = (turn: string | null, river: string | null): void => {
    if (!inlineTurn || !inlineRiver) return;
    if (!inlineRunoutPopulated) renderInlineRunoutOptions();
    inlineTurn.value = turn ?? '';
    inlineRiver.value = river ?? '';
  };

  inlineTurn?.addEventListener('change', () => {
    const nextTurn = inlineTurn.value || null;
    let nextRiver = inlineRiver?.value || null;
    if (nextRiver && nextTurn && nextRiver === nextTurn) nextRiver = null;
    treePanel?.setPreselectedRunout(nextTurn, nextRiver);
    renderInlineRunoutOptions();
    if (inlineTurn) inlineTurn.value = nextTurn ?? '';
    if (inlineRiver) inlineRiver.value = nextRiver ?? '';
    void handleRunoutChange(nextTurn ?? undefined, nextRiver ?? undefined);
  });

  inlineRiver?.addEventListener('change', () => {
    const nextTurn = inlineTurn?.value || null;
    const nextRiver = inlineRiver.value || null;
    treePanel?.setPreselectedRunout(nextTurn, nextRiver);
    void handleRunoutChange(nextTurn ?? undefined, nextRiver ?? undefined);
  });

  const renderStreetBar = (node: SolveNodeResponse): void => {
    if (!streetBar) return;
    streetBar.replaceChildren();
    const rounds = [1, 2, 3];
    for (const round of rounds) {
      const pill = document.createElement('span');
      pill.className = 'explorer-street__pill';
      pill.textContent = ROUND_LABELS[round] ?? `Round ${round}`;
      if (node.round === round) pill.classList.add('is-active');
      streetBar.append(pill);
    }
    const potPill = document.createElement('span');
    potPill.className = 'explorer-street__pot';
    potPill.textContent = `Pot ${formatPot(node.pot)}`;
    streetBar.append(potPill);
  };

  const renderChanceStrip = (node: ChanceNodeResponse): void => {
    if (!chanceStrip || !chanceGrid) return;
    chanceStrip.hidden = false;
    const deadCards = [...parseCards(initialBoard), ...parseCards(cards)].map((c) => c.code);
    const live = new Map(getLiveCards(deadCards).map((c) => [c.code, c]));
    if (chanceHint) {
      chanceHint.textContent = `${ROUND_LABELS[node.round + 1] ?? 'Next street'} card · dead cards disabled`;
    }
    chanceGrid.replaceChildren();
    for (const rank of RANKS) {
      for (const suit of SUITS) {
        const code = `${rank}${suit}`;
        const card = live.get(code);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'explorer-chance__card';
        if (!card) {
          btn.classList.add('is-dead');
          btn.disabled = true;
          btn.textContent = `${rank}${suit.toUpperCase()}`;
          btn.setAttribute('aria-label', `${rank}${suit} dead card`);
        } else {
          const colored = cardDisplaySymbolColored(code);
          if (colored.isRed) btn.classList.add('is-red');
          btn.textContent = colored.text;
          btn.setAttribute('aria-label', `Add ${colored.text}`);
          btn.disabled = loading;
          btn.addEventListener('click', () => {
            const choice = pendingChance;
            if (!choice) return;
            const nextCards = appendCard(cards, card.code);
            cards = nextCards;
            const target = choice.childNodeId ?? choice.nodeId;
            void navigate(target, nextCards, true);
          });
        }
        chanceGrid.append(btn);
      }
    }
  };

  const renderLockPanel = (node: ActionNodeResponse | null, handClass: string | null): void => {
    const panel = ensureNodeLockPanel();
    if (!panel) return;
    panel.setBoard([...parseCards(initialBoard), ...parseCards(cards)].map((c) => c.code).join(','));
    panel.setSelectedHandClass(handClass);
    panel.setNode(node);
  };

  const buildNodeWeights = (node: ActionNodeResponse): Record<string, number> => {
    const counts = new Map<string, number>();
    for (const combo of node.combos ?? []) {
      if (!combo) continue;
      const handClass = normalizeComboToHandClass(combo);
      if (!handClass) continue;
      counts.set(handClass, (counts.get(handClass) ?? 0) + 1);
    }
    const weights: Record<string, number> = {};
    for (const [handClass, count] of counts) {
      const maxCombos = handClass.length === 2 ? 6 : handClass.endsWith('s') ? 4 : 12;
      weights[handClass] = Math.min(1, count / maxCombos);
    }
    return weights;
  };

  const renderHeatmap = (node: ActionNodeResponse | null): void => {
    if (!heatmapHost) return;
    if (!matrix) {
      matrix = createRangeMatrix({
        mount: heatmapHost,
        mode: 'strategy',
        readOnly: true,
        lockedHandClasses,
        painterMode,
        onHover: (detail) => {
          hoveredHandClass = detail?.handClass ?? null;
          syncComboDetailSelection();
        },
        onSelect: (detail) => {
          if (!detail) return;
          pinnedHandClass = pinnedHandClass === detail.handClass ? null : detail.handClass;
          selectedHandClass = pinnedHandClass;
          syncComboDetailSelection();
          renderLockPanel(currentNode?.type === 'action' ? currentNode : null, selectedHandClass);
        },
        onPaintCell: (detail) => {
          if (!painterMode) return;
          const panel = ensureNodeLockPanel();
          if (!panel) return;
          if (detail.weight > 0) {
            void panel.lockCombo(detail.handClass);
          } else {
            void panel.unlockCombo(detail.handClass);
          }
        },
      });
    }
    if (node) {
      matrix.setWeights(buildNodeWeights(node));
      matrix.setHeatData(buildHeatData(node));
      matrix.setLockedClasses(lockedHandClasses);
      matrix.setPainterMode(painterMode);
      if (heatmapStatus) heatmapStatus.textContent = `${node.actions.length} actions · ${(node.combos ?? []).length} combos`;
    } else {
      matrix.setWeights({});
      matrix.setHeatData(null);
      matrix.setLockedClasses(null);
      matrix.setPainterMode(painterMode);
      if (heatmapStatus) heatmapStatus.textContent = 'No action node';
    }
    if (dumpCsvBtn) dumpCsvBtn.disabled = !node;
    const detailPanel = ensureComboDetailPanel();
    if (detailPanel) {
      detailPanel.setNode(node);
      detailPanel.setHeatData(node ? buildHeatData(node) : {});
      detailPanel.setPainterMode(painterMode);
    }
    syncComboDetailSelection();
  };

  const renderNode = (node: SolveNodeResponse): void => {
    currentNode = node;
    currentNodeId = node.node_id;
    pendingChance = null;
    if (chanceStrip) chanceStrip.hidden = true;
    renderStreetBar(node);
    renderBreadcrumb();

    if (node.type === 'action') {
      renderAggregateBars(node);
      renderHeatmap(node);
      renderLockPanel(node, selectedHandClass);
    } else if (node.type === 'chance') {
      if (aggregateEl) aggregateEl.replaceChildren();
      pendingChance = { nodeId: node.node_id, cards, childNodeId: node.child_node_id };
      renderChanceStrip(node);
      renderHeatmap(null);
      renderLockPanel(null, selectedHandClass);
    } else {
      if (aggregateEl) aggregateEl.replaceChildren();
      renderHeatmap(null);
      renderLockPanel(null, selectedHandClass);
    }
  };

  const navigate = async (nodeId: string, nextCards: string, pushBreadcrumb: boolean): Promise<void> => {
    if (!hasTree) return;
    const token = ++requestToken;
    showLoading(true);
    setError(null);
    try {
      const node = await client.getSolveNode(nodeId, nextCards || undefined);
      if (disposed || token !== requestToken) return;
      cards = nextCards;
      if (pushBreadcrumb) {
        breadcrumb.push({ nodeId, cards: nextCards, label: breadcrumbLabel(node) });
      } else {
        breadcrumb = [{ nodeId, cards: nextCards, label: breadcrumbLabel(node) }];
      }
      renderNode(node);
      ensureTreePanel()?.setActiveNode(nodeId);
    } catch (error) {
      if (disposed || token !== requestToken) return;
      setError(error instanceof Error ? `Unable to load node: ${error.message}` : 'Unable to load node.');
    } finally {
      if (!disposed && token === requestToken) showLoading(false);
    }
  };

  const handleRunoutChange = async (turn?: string, river?: string): Promise<void> => {
    if (!hasTree) return;
    preselectedTurn = normalizeBoardString(turn ?? '');
    preselectedRiver = normalizeBoardString(river ?? '');
    const activeRound = currentNode?.round ?? rootRound;
    const nextCards = cardsForRound(activeRound, turn, river);
    cards = nextCards;
    if (activeRound > rootRound || currentNode?.type === 'chance') {
      await navigate(currentNodeId, nextCards, false);
    }
  };

  const loadStructure = async (): Promise<TreeStructureResponse | null> => {
    try {
      const structure = await client.getTreeStructure();
      structureNodes = flattenStructureNodes(structure);
      ensureTreePanel()?.setTree(structure);
      return structure;
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (status === 404) {
        structureNodes = [];
        ensureTreePanel()?.setTree(null);
        return null;
      }
      setError(error instanceof Error ? `Unable to load tree structure: ${error.message}` : 'Unable to load tree structure.');
      return null;
    }
  };

  const loadHealthAndTree = async (): Promise<void> => {
    showLoading(true);
    setError(null);
    try {
      const [health, structure] = await Promise.all([
        client.getHealth(),
        loadStructure().catch(() => null),
      ]);
      if (disposed) return;
      hasTree = Boolean(health.has_tree || structure);
      const structureBoard = (structure as { board?: string } | null)?.board;
      if (typeof structureBoard === 'string' && structureBoard) {
        initialBoard = normalizeBoardString(structureBoard);
      } else if (!initialBoard && health.board) {
        initialBoard = normalizeBoardString(health.board);
      }
      rootRound = structure?.round ?? structure?.root?.round ?? health.round ?? (parseCards(initialBoard).length >= 5 ? 3 : parseCards(initialBoard).length === 4 ? 2 : 1);
      ensureTreePanel()?.setBoard(initialBoard);
      if (inlineTurn && inlineRiver) {
        const runout = treePanel?.getRunout();
        syncInlineRunout(runout?.turn ?? (preselectedTurn || null), runout?.river ?? (preselectedRiver || null));
      }
      if (emptyState) emptyState.hidden = hasTree;
      if (content) content.hidden = !hasTree;
      if (hasTree) {
        await navigate(ROOT_NODE_ID, cards, false);
        const activeEl = document.activeElement as HTMLElement | null;
        const isEditing =
          activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'SELECT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable);
        if (!isEditing) treePanel?.focusTree();
      }
    } catch (error) {
      if (disposed) return;
      hasTree = false;
      if (emptyState) emptyState.hidden = false;
      if (content) content.hidden = true;
      setError(error instanceof Error ? `Unable to reach solver: ${error.message}` : 'Unable to reach solver.');
    } finally {
      if (!disposed) showLoading(false);
    }
  };

  const reSolve = async (): Promise<void> => {
    try {
      await client.startSolve({ engine: 'gpu_hip', precision: 'bf16', gpu_mode: 'auto', iterations: 4000, accuracy: 0.5, log_interval: 40 });
      setError(null);
    } catch (error) {
      setError(error instanceof Error ? `Re-solve failed: ${error.message}` : 'Re-solve failed.');
    }
  };

  const handleToolbarSolve = async (): Promise<void> => {
    if (toolbarBusy) return;
    toolbarBusy = true;
    renderLiveState(sharedSolverTelemetry.getSnapshot());
    try {
      await client.startSolve({ engine: 'gpu_hip', precision: 'bf16', gpu_mode: 'auto', iterations: 4000, accuracy: 0.5, log_interval: 40 });
      setError(null);
      await sharedSolverTelemetry.refresh();
    } catch (error) {
      setError(error instanceof Error ? `Solve failed: ${error.message}` : 'Solve failed.');
    } finally {
      toolbarBusy = false;
      if (!disposed) renderLiveState(sharedSolverTelemetry.getSnapshot());
    }
  };

  const handleToolbarStop = async (): Promise<void> => {
    if (toolbarBusy) return;
    toolbarBusy = true;
    renderLiveState(sharedSolverTelemetry.getSnapshot());
    try {
      await client.stopSolve();
      setError(null);
      await sharedSolverTelemetry.refresh();
    } catch (error) {
      setError(error instanceof Error ? `Stop failed: ${error.message}` : 'Stop failed.');
    } finally {
      toolbarBusy = false;
      if (!disposed) renderLiveState(sharedSolverTelemetry.getSnapshot());
    }
  };

  const refreshLiveNode = async (): Promise<void> => {
    if (disposed || liveRefreshInFlight || !hasTree) return;
    liveRefreshInFlight = true;
    const token = requestToken;
    try {
      const node = await client.getSolveNode(currentNodeId, cards || undefined);
      if (disposed || token !== requestToken) return;
      renderNode(node);
      ensureTreePanel()?.setActiveNode(node.node_id);
    } catch {
      // Transient 409s (e.g. tree mid-rebuild) and network blips are ignored while solving.
    } finally {
      liveRefreshInFlight = false;
    }
  };

  const handleDumpCsv = (): void => {
    if (!currentNode || currentNode.type !== 'action') {
      setError('Dump CSV requires an action node.');
      return;
    }
    try {
      downloadNodeCsv(currentNode);
    } catch (error) {
      setError(error instanceof Error ? `CSV export failed: ${error.message}` : 'CSV export failed.');
    }
  };

  const handleSaveSolve = async (): Promise<void> => {
    for (const btn of saveSolveBtns) btn.disabled = true;
    try {
      const saved = await companionClient.saveSolve({});
      setError(null);
      if (saveStatusTimer !== null) window.clearTimeout(saveStatusTimer);
      for (const btn of saveSolveBtns) {
        btn.textContent = `Saved #${saved.id_solve}`;
      }
      saveStatusTimer = window.setTimeout(() => {
        for (const btn of saveSolveBtns) {
          btn.disabled = false;
          btn.textContent = 'Save Solve';
        }
        saveStatusTimer = null;
      }, 2500);
    } catch (error) {
      setError(error instanceof Error ? `Save solve failed: ${error.message}` : 'Save solve failed.');
      for (const btn of saveSolveBtns) btn.disabled = false;
    }
  };

  const handlePracticeSpot = (): void => {
    const detail = { nodeId: currentNodeId, board: normalizeBoardString(cards) };
    window.dispatchEvent(new CustomEvent('explorer:practice-spot', { detail }));
  };
  for (const btn of practiceSpotBtns) {
    btn.addEventListener('click', handlePracticeSpot);
  }

  dumpCsvBtn?.addEventListener('click', handleDumpCsv);
  toolbarSolveBtn?.addEventListener('click', () => { void handleToolbarSolve(); });
  toolbarStopBtn?.addEventListener('click', () => { void handleToolbarStop(); });
  for (const btn of saveSolveBtns) {
    btn.addEventListener('click', () => { void handleSaveSolve(); });
  }

  const initialSnapshot = sharedSolverTelemetry.getSnapshot();
  let prevState = initialSnapshot.state;
  renderLiveState(initialSnapshot);
  const unsubscribeTelemetry = sharedSolverTelemetry.subscribe((snap) => {
    renderLiveState(snap);
    if ((prevState !== 'solved' && snap.state === 'solved') || (!hasTree && Boolean(snap.health?.has_tree))) {
      void loadHealthAndTree();
    }
    if (snap.state === 'solving' && snap.iteration !== lastLiveIteration) {
      lastLiveIteration = snap.iteration;
      void refreshLiveNode();
    }
    prevState = snap.state;
  });

  const onReloadEvent = (): void => {
    void loadHealthAndTree();
  };
  const onRunoutChanged = (event: Event): void => {
    const detail = (event as CustomEvent<{ board?: string; preselectedTurn?: string; preselectedRiver?: string }>).detail;
    if (detail && typeof detail.board === 'string') {
      initialBoard = normalizeBoardString(detail.board);
    }
    if (detail) {
      preselectedTurn = normalizeBoardString(detail.preselectedTurn ?? '');
      preselectedRiver = normalizeBoardString(detail.preselectedRiver ?? '');
      ensureTreePanel()?.setPreselectedRunout(preselectedTurn || null, preselectedRiver || null);
      syncInlineRunout(preselectedTurn || null, preselectedRiver || null);
    }
  };
  const onTreeBuilt = (event: Event): void => {
    const detail = (event as CustomEvent<{ board?: string; preselectedTurn?: string; preselectedRiver?: string }>).detail;
    if (detail && typeof detail.board === 'string') {
      initialBoard = normalizeBoardString(detail.board);
    }
    if (detail) {
      preselectedTurn = normalizeBoardString(detail.preselectedTurn ?? '');
      preselectedRiver = normalizeBoardString(detail.preselectedRiver ?? '');
      ensureTreePanel()?.setPreselectedRunout(preselectedTurn || null, preselectedRiver || null);
      syncInlineRunout(preselectedTurn || null, preselectedRiver || null);
    }
    cards = '';
    selectedHandClass = null;
    pinnedHandClass = null;
    hoveredHandClass = null;
    void loadHealthAndTree();
  };
  window.addEventListener('setup:explore-strategy', onReloadEvent);
  window.addEventListener('setup:tree-built', onTreeBuilt);
  window.addEventListener('setup:runout-changed', onRunoutChanged);
  window.addEventListener('strategy:open-drawer', (event: Event) => {
    const name = (event as CustomEvent<{ name?: string }>).detail?.name;
    if (name) openDrawer(name, null);
  });
  window.addEventListener('strategy:close-drawer', () => closeDrawer(false));

  (element as HTMLElement & { destroy?: () => void }).destroy = () => {
    disposed = true;
    unsubscribeTelemetry();
    window.removeEventListener('setup:explore-strategy', onReloadEvent);
    window.removeEventListener('setup:tree-built', onTreeBuilt);
    window.removeEventListener('setup:runout-changed', onRunoutChanged);
    window.removeEventListener('keydown', onDrawerKeydown);
    window.removeEventListener('strategy:close-setup-drawer', onSetupDrawerRequest);
    savedSolvesPanel?.destroy();
    if (saveStatusTimer !== null) window.clearTimeout(saveStatusTimer);
    matrix?.destroy();
    treePanel?.destroy?.();
    comboDetailPanel?.destroy?.();
    nodeLockPanel?.destroy?.();
    element.remove();
  };

  if (options.mount) options.mount.append(element);

  ensureTreePanel();
  ensureComboDetailPanel();
  ensureNodeLockPanel();
  renderInlineRunoutOptions();
  setTreeCollapsed(false);
  if (inlineRunout) inlineRunout.hidden = false;
  void loadHealthAndTree();

  return element;
}
