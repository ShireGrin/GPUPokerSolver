/**
 * GTO Trainer view (Tab 5).
 *
 * Practice mode on top of the solved game tree using the pure trainerEngine
 * and the shared poker-table component:
 *   - Top control bar: Role, Opponent Profile, Start Spot, Range Challenge, Start/Stop
 *   - Unsolved-tree callout with jump actions
 *   - Main play stage: poker table, dynamic action buttons (keys 1-9, Space/Enter),
 *     GTO feedback banner, Next Hand at terminal/showdown
 *   - Right tabbed sidebar: Stats & Log and Solution Peek (13x13 range matrix)
 */

import {
  SolverClient,
  type ActionNodeResponse,
  type ChanceNodeResponse,
  type SolveNodeResponse,
  type TreeStructureResponse,
} from '../../api/solverClient.ts';
import { sharedSolverTelemetry } from '../../lib/useSolverTelemetry.ts';
import {
  advanceChanceNode,
  buildRangeChallengeCombos,
  buildTrainerHandState,
  computeRangeChallenge,
  formatActionName,
  getComboEvs,
  getComboStrategy,
  gradeHeroAction,
  isActionNode,
  isChanceNode,
  isShowdownNode,
  isTerminalNode,
  loadStartNode,
  parseBoardInts,
  resolveActionChildId,
  resolveActiveRole,
  sampleHandComboPair,
  sampleOpponentAction,
  type ActiveRole,
  type HeroGrade,
  type OpponentProfile,
  type RangeChallengeResult,
  type ServerPlayer,
  type TrainerHandState,
  type TrainerRole,
} from '../../lib/trainerEngine.ts';
import { intToCard } from '../../lib/cards.ts';
import { getHandClassGrid } from '../../lib/ranges.ts';
import {
  createPokerTable,
  type BreadcrumbEntry,
  type PokerTableController,
} from '../../components/poker-table/poker-table.ts';
import {
  createRangeMatrix,
  type RangeMatrixController,
  type StrategySlice,
} from '../../components/range-matrix/range-matrix.ts';
import templateHtml from './trainer.html?raw';
import './trainer.css';

export interface TrainerViewOptions {
  client?: SolverClient;
  mount?: HTMLElement;
  onNavigate?: (view: 'setup' | 'strategy') => void;
}

export interface PracticeSpotDetail {
  nodeId?: string;
  board?: string;
}

interface LogEntry {
  hand: number;
  street: string;
  label: string;
  evLossBB: number;
  level: 'correct' | 'inaccuracy' | 'blunder' | 'info';
}

const STREET_LABELS: Readonly<Record<string, string>> = {
  preflop: 'Preflop',
  flop: 'Flop',
  turn: 'Turn',
  river: 'River',
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatPct(freq: number): string {
  const safe = Number.isFinite(freq) ? Math.max(0, Math.min(1, freq)) : 0;
  return `${(safe * 100).toFixed(1)}%`;
}

function formatBB(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  return `${safe.toFixed(2)} BB`;
}

function heroHandClassCode(card1: number, card2: number): string {
  const a = intToCard(card1);
  const b = intToCard(card2);
  const order = 'AKQJT98765432';
  const ia = order.indexOf(a.rank);
  const ib = order.indexOf(b.rank);
  const high = ia <= ib ? a : b;
  const low = ia <= ib ? b : a;
  if (high.rank === low.rank) return `${high.rank}${low.rank}`;
  return `${high.rank}${low.rank}${high.suit === low.suit ? 's' : 'o'}`;
}

function actionColor(action: string): string {
  const s = action.toLowerCase();
  if (s.includes('fold')) return '#3b82f6';
  if (s.includes('check')) return '#10b981';
  if (s.includes('call')) return '#14b8a6';
  if (s.includes('allin') || s.includes('all-in') || s.includes('all_in')) return '#dc2626';
  if (s.includes('bet')) return '#f59e0b';
  if (s.includes('raise')) return '#fb7185';
  return '#94a3b8';
}

export function createTrainerView(options: TrainerViewOptions = {}): HTMLElement {
  const template = document.createElement('template');
  template.innerHTML = templateHtml.trim();
  const element = template.content.firstElementChild as HTMLElement | null;
  if (!element) {
    throw new Error('Trainer view template is empty');
  }

  const client = options.client ?? new SolverClient({ baseUrl: sharedSolverTelemetry.getSnapshot().baseUrl });

  // DOM regions
  const roleButtons = Array.from(element.querySelectorAll<HTMLButtonElement>('[data-role]'));
  const profileSelect = element.querySelector<HTMLSelectElement>('[data-profile-select]');
  const startSelect = element.querySelector<HTMLSelectElement>('[data-start-select]');
  const rangeChallengeToggle = element.querySelector<HTMLInputElement>('[data-range-challenge-toggle]');
  const sessionToggleBtn = element.querySelector<HTMLButtonElement>('[data-session-toggle]');
  const callout = element.querySelector<HTMLElement>('[data-tree-callout]');
  const jumpSetupBtn = element.querySelector<HTMLButtonElement>('[data-jump-setup]');
  const jumpStrategyBtn = element.querySelector<HTMLButtonElement>('[data-jump-strategy]');
  const tableHost = element.querySelector<HTMLElement>('[data-table-host]');
  const feedbackBanner = element.querySelector<HTMLElement>('[data-feedback-banner]');
  const actionBar = element.querySelector<HTMLElement>('[data-action-bar]');
  const tabButtons = Array.from(element.querySelectorAll<HTMLButtonElement>('[data-trainer-tab]'));
  const tabPanels = Array.from(element.querySelectorAll<HTMLElement>('[data-trainer-panel]'));
  const statHands = element.querySelector<HTMLElement>('[data-stat-hands]');
  const statCorrect = element.querySelector<HTMLElement>('[data-stat-correct]');
  const statEvTotal = element.querySelector<HTMLElement>('[data-stat-ev-total]');
  const statEvAvg = element.querySelector<HTMLElement>('[data-stat-ev-avg]');
  const statRange = element.querySelector<HTMLElement>('[data-stat-range]');
  const actionLog = element.querySelector<HTMLElement>('[data-action-log]');
  const peekModeButtons = Array.from(element.querySelectorAll<HTMLButtonElement>('[data-peek-mode]'));
  const peekHidden = element.querySelector<HTMLElement>('[data-peek-hidden]');
  const peekMatrixHost = element.querySelector<HTMLElement>('[data-peek-matrix]');

  // Session state
  let roleSetting: TrainerRole = 'both';
  let opponentProfile: OpponentProfile = 'gto';
  let startSpotMode: 'root' | 'selected' = 'root';
  let rangeChallengeEnabled = false;
  let sessionActive = false;
  let sessionToken = 0;

  let selectedSpot: PracticeSpotDetail = {};
  let treeStructure: TreeStructureResponse | null = null;
  let rootNodeId = '';
  let startNodeId = '';
  let startBoard = '';

  let handNumber = 0;
  let currentHand: TrainerHandState | null = null;
  let currentNode: SolveNodeResponse | null = null;
  let currentPotBB = 0;
  let breadcrumb: BreadcrumbEntry[] = [];
  let waitingForNextHand = false;
  let heroActedThisHand = false;
  let peekMode: 'strategy' | 'ev' = 'strategy';

  // Stats
  let totalHands = 0;
  let totalHeroActions = 0;
  let correctHeroActions = 0;
  let totalEvLoss = 0;
  let rangeAccuracySum = 0;
  let rangeAccuracyCount = 0;
  const logEntries: LogEntry[] = [];

  // Components
  let table: PokerTableController | null = null;
  let matrix: RangeMatrixController | null = null;

  const ensureTable = (): PokerTableController => {
    if (!table) {
      table = createPokerTable({ mount: tableHost ?? undefined });
    }
    return table;
  };

  const ensureMatrix = (): RangeMatrixController => {
    if (!matrix) {
      matrix = createRangeMatrix({ mount: peekMatrixHost ?? undefined, mode: peekMode, readOnly: true });
    }
    return matrix;
  };

  // -------------------------------------------------------------------------
  // Rendering helpers
  // -------------------------------------------------------------------------

  const setCallout = (visible: boolean, message?: string): void => {
    if (!callout) return;
    callout.hidden = !visible;
    if (visible && message) {
      const textEl = callout.querySelector<HTMLElement>('.trainer-callout__text span');
      if (textEl) textEl.textContent = message;
    }
  };

  const renderStats = (): void => {
    if (statHands) statHands.textContent = String(totalHands);
    if (statCorrect) {
      statCorrect.textContent =
        totalHeroActions > 0 ? `${((correctHeroActions / totalHeroActions) * 100).toFixed(1)}%` : '—';
    }
    if (statEvTotal) statEvTotal.textContent = formatBB(totalEvLoss);
    if (statEvAvg) {
      statEvAvg.textContent = totalHeroActions > 0 ? formatBB(totalEvLoss / totalHeroActions) : '0.00 BB';
    }
    if (statRange) {
      statRange.textContent = rangeAccuracyCount > 0 ? `${(rangeAccuracySum / rangeAccuracyCount).toFixed(1)}%` : '—';
    }
  };

  const renderLog = (): void => {
    if (!actionLog) return;
    if (logEntries.length === 0) {
      actionLog.innerHTML = '<p class="trainer-log__empty">No actions logged yet.</p>';
      return;
    }
    const items = logEntries
      .slice()
      .reverse()
      .map((entry) => {
        const levelClass =
          entry.level === 'correct'
            ? 'trainer-log__item--correct'
            : entry.level === 'blunder'
              ? 'trainer-log__item--blunder'
              : entry.level === 'inaccuracy'
                ? 'trainer-log__item--inaccuracy'
                : '';
        const evText = entry.level === 'info' ? '' : `<span class="trainer-log__ev">${escapeHtml(formatBB(entry.evLossBB))}</span>`;
        return `<div class="trainer-log__item ${levelClass}"><span class="trainer-log__meta">#${entry.hand} · ${escapeHtml(entry.street)}</span><span class="trainer-log__label">${escapeHtml(entry.label)}</span>${evText}</div>`;
      })
      .join('');
    actionLog.innerHTML = items;
    actionLog.scrollTop = 0;
  };

  const renderActionBar = (): void => {
    if (!actionBar) return;
    if (waitingForNextHand) {
      actionBar.innerHTML =
        '<button type="button" class="trainer-action trainer-action--next" data-next-hand><span class="trainer-action__key">Space</span><span class="trainer-action__label">Next Hand</span></button>';
      return;
    }
    if (!currentHand || !currentNode || !isActionNode(currentNode)) {
      actionBar.innerHTML = '<span class="trainer-actions__hint">Start a session to deal your first hand.</span>';
      return;
    }
    const isHeroTurn = currentNode.player === currentHand.heroPlayer;
    if (!isHeroTurn) {
      actionBar.innerHTML = '<span class="trainer-actions__hint">Villain is acting…</span>';
      return;
    }
    const actions = currentNode.actions ?? [];
    actionBar.innerHTML = actions
      .map((action, index) => {
        const key = index + 1;
        const label = formatActionName(action);
        return `<button type="button" class="trainer-action" data-action-index="${index}"><span class="trainer-action__key">${key}</span><span class="trainer-action__label">${escapeHtml(label)}</span></button>`;
      })
      .join('');
  };

  const renderFeedback = (grade: HeroGrade | null, rangeResult: RangeChallengeResult | null): void => {
    if (!feedbackBanner) return;
    if (!grade) {
      feedbackBanner.hidden = true;
      feedbackBanner.innerHTML = '';
      return;
    }
    feedbackBanner.hidden = false;
    const levelLabel =
      grade.level === 'correct' ? 'Optimal' : grade.level === 'inaccuracy' ? 'Mixed' : 'Blunder';
    const actions = currentNode && isActionNode(currentNode) ? currentNode.actions ?? [] : [];
    const breakdown = actions
      .map((action, index) => {
        const freq = index === grade.chosenActionIndex ? grade.chosenFrequency : index === grade.bestActionIndex ? grade.bestFrequency : 0;
        const isChosen = index === grade.chosenActionIndex;
        const isBest = index === grade.bestActionIndex;
        return `<span class="trainer-feedback__freq${isBest ? ' is-best' : ''}${isChosen ? ' is-chosen' : ''}">${escapeHtml(formatActionName(action))}: ${formatPct(freq)}</span>`;
      })
      .join('');
    const rangeHtml = rangeResult
      ? `<span class="trainer-feedback__range">Range Challenge: ${rangeResult.accuracy.toFixed(1)}% accuracy</span>`
      : '';
    feedbackBanner.dataset.level = grade.level;
    feedbackBanner.innerHTML = `
      <div class="trainer-feedback__head">
        <strong class="trainer-feedback__level">${levelLabel}</strong>
        <span class="trainer-feedback__ev">EV Loss: ${escapeHtml(formatBB(grade.evLossBB))}</span>
      </div>
      <div class="trainer-feedback__breakdown">${breakdown}</div>
      ${rangeHtml}
    `;
  };

  const renderPeek = (reveal: boolean): void => {
    if (peekHidden) peekHidden.hidden = reveal;
    if (peekMatrixHost) peekMatrixHost.hidden = !reveal;
    if (!reveal || !currentNode || !isActionNode(currentNode) || !currentHand) {
      return;
    }
    const ctrl = ensureMatrix();
    ctrl.setMode(peekMode);
    const heatData: Record<string, { strategy?: StrategySlice[]; ev?: number }> = {};
    const grid = getHandClassGrid();
    const actions = currentNode.actions ?? [];
    // Build heat data by hand class using any combo found in the grid.
    for (const row of grid) {
      for (const cell of row) {
        const code = cell.code;
        // Find a combo for this hand class from the node combos if possible.
        const sample = findComboForHandClass(currentNode, code);
        if (!sample) continue;
        const strat = getComboStrategy(currentNode, sample[0], sample[1]);
        const evs = getComboEvs(currentNode, sample[0], sample[1]);
        const slices: StrategySlice[] = actions.map((action, index) => ({
          label: formatActionName(action),
          color: actionColor(action.action),
          frequency: strat[index] ?? 0,
        }));
        const ev = evs.length > 0 ? evs.reduce((acc, v) => acc + v, 0) / evs.length : undefined;
        heatData[code] = { strategy: slices, ev };
      }
    }
    ctrl.setHeatData(heatData);
    const heroCode = heroHandClassCode(currentHand.heroCards[0], currentHand.heroCards[1]);
    ctrl.setHighlightedClasses(new Set([heroCode]));
  };

  const findComboForHandClass = (
    node: ActionNodeResponse,
    handClass: string,
  ): [number, number] | null => {
    const combos = node.combos ?? [];
    for (const combo of combos) {
      const parts = combo.trim().split(/[:\s-]+/).filter(Boolean);
      if (parts.length !== 2) continue;
      const a = parts[0];
      const b = parts[1];
      if (a.length < 2 || b.length < 2) continue;
      const ra = a[0];
      const sa = a[1];
      const rb = b[0];
      const sb = b[1];
      const order = 'AKQJT98765432';
      const ia = order.indexOf(ra);
      const ib = order.indexOf(rb);
      if (ia < 0 || ib < 0) continue;
      const highRank = ia <= ib ? ra : rb;
      const lowRank = ia <= ib ? rb : ra;
      const suited = ia <= ib ? sa === sb : sa === sb;
      const code = highRank === lowRank ? `${highRank}${lowRank}` : `${highRank}${lowRank}${suited ? 's' : 'o'}`;
      if (code === handClass) {
        const cardA = tryParseCardIndex(a);
        const cardB = tryParseCardIndex(b);
        if (cardA !== null && cardB !== null) return [cardA, cardB];
      }
    }
    return null;
  };

  const tryParseCardIndex = (code: string): number | null => {
    const ranks = '23456789TJQKA';
    const suits = 'cdhs';
    if (code.length < 2) return null;
    const r = ranks.indexOf(code[0].toUpperCase());
    const s = suits.indexOf(code[1].toLowerCase());
    if (r < 0 || s < 0) return null;
    return r * 4 + s;
  };

  const renderHand = (): void => {
    if (!currentHand) return;
    const ctrl = ensureTable();
    const board = currentHand.board;
    ctrl.setHandState(currentHand, {
      potBB: currentPotBB,
      revealVillain: waitingForNextHand && (currentNode ? isShowdownNode(currentNode) || isTerminalNode(currentNode) : false),
      breadcrumb,
    });
    ctrl.setState({
      street: board.length >= 5 ? 'river' : board.length === 4 ? 'turn' : board.length === 3 ? 'flop' : 'preflop',
      board,
    });
  };

  // -------------------------------------------------------------------------
  // Game flow
  // -------------------------------------------------------------------------

  const recordHeroGrade = (grade: HeroGrade, rangeResult: RangeChallengeResult | null): void => {
    totalHeroActions += 1;
    if (grade.level === 'correct') correctHeroActions += 1;
    totalEvLoss += grade.evLossBB;
    if (rangeResult) {
      rangeAccuracySum += rangeResult.accuracy;
      rangeAccuracyCount += 1;
    }
    logEntries.push({
      hand: handNumber,
      street: STREET_LABELS[currentHand ? streetOfBoard(currentHand.board.length) : 'preflop'] ?? 'Preflop',
      label: currentNode && isActionNode(currentNode)
        ? formatActionName(currentNode.actions?.[grade.chosenActionIndex] ?? `Action ${grade.chosenActionIndex + 1}`)
        : 'Action',
      evLossBB: grade.evLossBB,
      level: grade.level,
    });
    renderStats();
    renderLog();
  };

  const streetOfBoard = (count: number): string => {
    if (count >= 5) return 'river';
    if (count === 4) return 'turn';
    if (count === 3) return 'flop';
    return 'preflop';
  };

  const endHand = (message: string): void => {
    waitingForNextHand = true;
    logEntries.push({
      hand: handNumber,
      street: currentHand ? (STREET_LABELS[streetOfBoard(currentHand.board.length)] ?? 'Preflop') : 'Preflop',
      label: message,
      evLossBB: 0,
      level: 'info',
    });
    renderLog();
    renderActionBar();
    renderHand();
  };

  const advanceNode = async (nodeId: string, token: number): Promise<void> => {
    if (!currentHand || token !== sessionToken) return;
    try {
      let node = await client.getSolveNode(nodeId, currentHand.board.map((c) => intToCard(c).code).join(','));
      if (token !== sessionToken) return;
      // Auto-advance CHANCE nodes
      let guard = 0;
      while (isChanceNode(node) && guard < 5) {
        guard += 1;
        const used = [...currentHand.heroCards, ...currentHand.villainCards];
        const advance = advanceChanceNode(
          node as ChanceNodeResponse,
          currentHand.board,
          used,
          treeStructure ?? undefined,
        );
        currentHand.board = advance.board;
        breadcrumb.push({ actor: 'board', label: advance.cardCode });
        renderHand();
        node = await client.getSolveNode(advance.childNodeId, currentHand.board.map((c) => intToCard(c).code).join(','));
        if (token !== sessionToken) return;
      }
      currentNode = node;
      currentPotBB = 'pot' in node && typeof node.pot === 'number' ? node.pot : currentPotBB;
      renderHand();

      if (isTerminalNode(node) || isShowdownNode(node)) {
        endHand(isShowdownNode(node) ? 'Showdown' : 'Hand ended');
        return;
      }

      if (isActionNode(node)) {
        const isHeroTurn = currentHand.heroPlayer === node.player;
        if (isHeroTurn) {
          renderActionBar();
          // Reveal Solution Peek only after hero acts
          renderPeek(heroActedThisHand);
          return;
        }
        // Villain acts automatically
        await villainAct(node, token);
        return;
      }
      renderActionBar();
    } catch (error) {
      if (token !== sessionToken) return;
      endHand(error instanceof Error ? error.message : 'Unable to advance node');
    }
  };

  const villainAct = async (node: ActionNodeResponse, token: number): Promise<void> => {
    if (!currentHand) return;
    const actions = node.actions ?? [];
    if (actions.length === 0) {
      endHand('No actions available');
      return;
    }
    const villainCombo = currentHand.villainCards;
    const strategy = getComboStrategy(node, villainCombo[0], villainCombo[1]);
    const actionIndex = strategy.length > 0
      ? sampleOpponentAction(strategy, actions, opponentProfile)
      : Math.floor(Math.random() * actions.length);
    const action = actions[Math.min(actionIndex, actions.length - 1)];
    breadcrumb.push({ actor: 'villain', label: formatActionName(action) });
    renderHand();
    const childId = resolveActionChildId(node.node_id, node.player, action, actionIndex);
    await advanceNode(childId, token);
  };

  const handleHeroAction = async (actionIndex: number): Promise<void> => {
    if (!currentHand || !currentNode || !isActionNode(currentNode) || waitingForNextHand) return;
    if (currentNode.player !== currentHand.heroPlayer) return;
    const actions = currentNode.actions ?? [];
    const action = actions[actionIndex];
    if (!action) return;
    const token = sessionToken;
    heroActedThisHand = true;

    const heroCombo = currentHand.heroCards;
    const strategy = getComboStrategy(currentNode, heroCombo[0], heroCombo[1]);
    const evs = getComboEvs(currentNode, heroCombo[0], heroCombo[1]);
    const grade = gradeHeroAction(strategy, evs, actionIndex);

    let rangeResult: RangeChallengeResult | null = null;
    if (rangeChallengeEnabled) {
      const combos = buildRangeChallengeCombos(currentNode, currentNode.combos, undefined);
      rangeResult = computeRangeChallenge(combos, actions, actionIndex);
    }

    recordHeroGrade(grade, rangeResult);
    renderFeedback(grade, rangeResult);
    renderPeek(true);

    breadcrumb.push({ actor: 'hero', label: formatActionName(action) });
    renderHand();

    const childId = resolveActionChildId(currentNode.node_id, currentNode.player, action, actionIndex);
    await advanceNode(childId, token);
  };

  const startHand = async (token: number): Promise<void> => {
    if (token !== sessionToken) return;
    handNumber += 1;
    totalHands += 1;
    waitingForNextHand = false;
    heroActedThisHand = false;
    breadcrumb = [];
    if (feedbackBanner) feedbackBanner.hidden = true;
    renderPeek(false);
    renderStats();

    try {
      const startNode = startSpotMode === 'selected' && selectedSpot.nodeId ? selectedSpot.nodeId : undefined;
      const boardOverride = startSpotMode === 'selected' && selectedSpot.board ? selectedSpot.board : undefined;
      const lookup = await loadStartNode(client, { startNodeId: startNode, board: boardOverride });
      if (token !== sessionToken) return;
      rootNodeId = lookup.rootNodeId;
      startNodeId = lookup.startNodeId;
      startBoard = lookup.board;
      treeStructure = await client.getTreeStructure();

      const role: ActiveRole = resolveActiveRole(roleSetting);
      const heroPlayer: ServerPlayer = role === 'ip' ? 1 : 0;
      const villainPlayer: ServerPlayer = role === 'ip' ? 0 : 1;
      const boardCards = parseBoardInts(startBoard);

      const node = lookup.node;
      const heroCombos = isActionNode(node) && node.player === heroPlayer ? node.combos : undefined;
      const villainCombos = isActionNode(node) && node.player === villainPlayer ? node.combos : undefined;

      const pair = sampleHandComboPair({
        heroCombos,
        villainCombos,
        boardCards,
      });

      currentHand = buildTrainerHandState(role, pair.hero, pair.villain, boardCards, startNodeId, rootNodeId);
      currentNode = node;
      currentPotBB = 'pot' in node && typeof node.pot === 'number' ? node.pot : 0;
      renderHand();
      renderActionBar();
      renderPeek(false);

      // If first node is chance, advance; if villain, let them act.
      if (isChanceNode(node)) {
        await advanceNode(node.node_id, token);
      } else if (isActionNode(node) && node.player === villainPlayer) {
        await villainAct(node, token);
      }
    } catch (error) {
      if (token !== sessionToken) return;
      setCallout(true, error instanceof Error ? error.message : 'No solved tree available. Build and solve a spot before starting.');
      sessionActive = false;
      updateSessionButton();
    }
  };

  const updateSessionButton = (): void => {
    if (!sessionToggleBtn) return;
    sessionToggleBtn.textContent = sessionActive ? 'Stop Session' : 'Start Session';
    sessionToggleBtn.classList.toggle('btn--primary', !sessionActive);
    sessionToggleBtn.classList.toggle('btn--ghost', sessionActive);
  };

  const toggleSession = (): void => {
    if (sessionActive) {
      sessionActive = false;
      sessionToken += 1;
      waitingForNextHand = false;
      if (feedbackBanner) feedbackBanner.hidden = true;
      renderActionBar();
      renderPeek(false);
      updateSessionButton();
      return;
    }
    sessionActive = true;
    sessionToken += 1;
    setCallout(false);
    updateSessionButton();
    void startHand(sessionToken);
  };

  // -------------------------------------------------------------------------
  // Event wiring
  // -------------------------------------------------------------------------

  for (const btn of roleButtons) {
    btn.addEventListener('click', () => {
      const value = btn.dataset.role as TrainerRole | undefined;
      if (!value) return;
      roleSetting = value;
      for (const b of roleButtons) {
        const active = b.dataset.role === value;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', String(active));
      }
    });
  }

  profileSelect?.addEventListener('change', () => {
    opponentProfile = (profileSelect.value as OpponentProfile) || 'gto';
  });

  startSelect?.addEventListener('change', () => {
    startSpotMode = startSelect.value === 'selected' ? 'selected' : 'root';
  });

  rangeChallengeToggle?.addEventListener('change', () => {
    rangeChallengeEnabled = rangeChallengeToggle.checked;
  });

  sessionToggleBtn?.addEventListener('click', toggleSession);

  jumpSetupBtn?.addEventListener('click', () => {
    options.onNavigate?.('setup');
    window.dispatchEvent(new CustomEvent('trainer:navigate', { detail: { view: 'setup' } }));
  });

  jumpStrategyBtn?.addEventListener('click', () => {
    options.onNavigate?.('strategy');
    window.dispatchEvent(new CustomEvent('trainer:navigate', { detail: { view: 'strategy' } }));
  });

  for (const tab of tabButtons) {
    tab.addEventListener('click', () => {
      const name = tab.dataset.trainerTab;
      for (const t of tabButtons) {
        const active = t === tab;
        t.classList.toggle('is-active', active);
        t.setAttribute('aria-selected', String(active));
      }
      for (const panel of tabPanels) {
        panel.hidden = panel.dataset.trainerPanel !== name;
      }
    });
  }

  for (const btn of peekModeButtons) {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.peekMode === 'ev' ? 'ev' : 'strategy';
      peekMode = mode;
      for (const b of peekModeButtons) {
        const active = b.dataset.peekMode === mode;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', String(active));
      }
      if (matrix && heroActedThisHand) {
        renderPeek(true);
      }
    });
  }

  actionBar?.addEventListener('click', (event: Event) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    const nextBtn = target.closest<HTMLElement>('[data-next-hand]');
    if (nextBtn) {
      void startHand(sessionToken);
      return;
    }
    const actionBtn = target.closest<HTMLElement>('[data-action-index]');
    if (actionBtn) {
      const index = Number(actionBtn.dataset.actionIndex);
      if (Number.isFinite(index)) void handleHeroAction(index);
    }
  });

  const onKeydown = (event: KeyboardEvent): void => {
    if (!sessionActive) return;
    const tag = (event.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

    if (waitingForNextHand && (event.code === 'Space' || event.key === 'Enter')) {
      event.preventDefault();
      void startHand(sessionToken);
      return;
    }

    if (currentNode && isActionNode(currentNode) && currentHand && currentNode.player === currentHand.heroPlayer) {
      if (event.key >= '1' && event.key <= '9') {
        const index = Number(event.key) - 1;
        const actions = currentNode.actions ?? [];
        if (index >= 0 && index < actions.length) {
          event.preventDefault();
          void handleHeroAction(index);
        }
      }
    }
  };
  window.addEventListener('keydown', onKeydown);

  const onPracticeSpot = (event: Event): void => {
    const detail = (event as CustomEvent<PracticeSpotDetail>).detail;
    if (!detail) return;
    selectedSpot = { nodeId: detail.nodeId, board: detail.board };
    if (startSelect) startSelect.value = 'selected';
    startSpotMode = 'selected';
    setCallout(false);
    if (!sessionActive) {
      sessionActive = true;
      sessionToken += 1;
      updateSessionButton();
      void startHand(sessionToken);
    }
  };
  window.addEventListener('explorer:practice-spot', onPracticeSpot);

  // Initial state
  renderStats();
  renderLog();
  renderActionBar();
  updateSessionButton();
  ensureTable();
  void checkTreeAvailability();

  async function checkTreeAvailability(): Promise<void> {
    try {
      const health = await client.getHealth();
      const hasTree = Boolean((health as { has_tree?: boolean }).has_tree);
      if (!hasTree) {
        setCallout(true);
      }
    } catch {
      // ignore
    }
  }

  const destroy = (): void => {
    sessionToken += 1;
    window.removeEventListener('keydown', onKeydown);
    window.removeEventListener('explorer:practice-spot', onPracticeSpot);
    table?.destroy();
    matrix?.destroy();
    element.remove();
  };
  (element as HTMLElement & { destroy?: () => void }).destroy = destroy;

  if (options.mount) options.mount.appendChild(element);
  return element;
}
