/**
 * Pure DOM-free GTO trainer engine.
 *
 * Implements active tree root/selected start-node parsing, weighted combo
 * sampling, opponent profiles, chance-card advancement, Hero grading, and
 * Range Challenge accuracy on top of SolverClient contracts.
 */

import type {
  ActionNodeResponse,
  ChanceNodeResponse,
  NodeAction,
  ShowdownNodeResponse,
  SolveNodeResponse,
  SolverClient,
  TerminalNodeResponse,
  TreeStructureAction,
  TreeStructureNode,
  TreeStructureResponse,
} from '../api/solverClient.ts';
import { DECK_SIZE, intToCard, parseBoard, parseCardInt, tryParseCard } from './cards.ts';
import type { Combo } from './ranges.ts';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type TrainerRole = 'ip' | 'oop' | 'both';
export type ActiveRole = 'ip' | 'oop';
export type OpponentProfile = 'gto' | 'calling_station' | 'nit' | 'maniac';
export type FeedbackLevel = 'correct' | 'inaccuracy' | 'blunder';
export type Street = 'preflop' | 'flop' | 'turn' | 'river';

/** Server player index: 0 = OOP, 1 = IP (correcting explorer.ts inversion). */
export type ServerPlayer = 0 | 1;

export const SERVER_PLAYER_OOP: ServerPlayer = 0;
export const SERVER_PLAYER_IP: ServerPlayer = 1;

export interface TrainerStartInfo {
  rootNodeId: string;
  startNodeId: string;
  board: string;
  round: number;
}

export interface ComboSample {
  combo: Combo;
  card1: number;
  card2: number;
}

export interface HeroGradeInput {
  chosenActionIndex: number;
  actionIndexes: readonly number[];
  strategy: readonly number[];
  evs: readonly number[];
}

export interface HeroGrade {
  chosenActionIndex: number;
  bestActionIndex: number;
  chosenFrequency: number;
  bestFrequency: number;
  chosenEv: number;
  bestEv: number;
  evLossBB: number;
  level: FeedbackLevel;
}

export interface RangeChallengeAction {
  actionIndex: number;
  action: string;
  frequency: number;
  isBest: boolean;
}

export interface RangeChallengeResult {
  frequencies: number[];
  bestActionIndex: number;
  bestFrequency: number;
  chosenFrequency: number;
  accuracy: number; // 0..100
  actions: RangeChallengeAction[];
}

export interface TrainerHandState {
  role: ActiveRole;
  heroPlayer: ServerPlayer;
  villainPlayer: ServerPlayer;
  heroCards: [number, number];
  villainCards: [number, number];
  board: number[];
  turnCard: number | null;
  riverCard: number | null;
  startNodeId: string;
  rootNodeId: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const FEEDBACK_CORRECT_MAX = 0.02;
const FEEDBACK_INACCURACY_MAX = 0.10;

// ---------------------------------------------------------------------------
// Basic helpers
// ---------------------------------------------------------------------------

export function roleToServerPlayer(role: ActiveRole): ServerPlayer {
  return role === 'ip' ? SERVER_PLAYER_IP : SERVER_PLAYER_OOP;
}

export function serverPlayerToRole(player: ServerPlayer): ActiveRole {
  return player === SERVER_PLAYER_IP ? 'ip' : 'oop';
}

export function opponentPlayer(player: ServerPlayer): ServerPlayer {
  return player === SERVER_PLAYER_IP ? SERVER_PLAYER_OOP : SERVER_PLAYER_IP;
}

export function resolveActiveRole(role: TrainerRole, rng: () => number = Math.random): ActiveRole {
  if (role === 'ip' || role === 'oop') return role;
  return rng() < 0.5 ? 'ip' : 'oop';
}

export function streetFromBoardCount(count: number): Street {
  if (count >= 5) return 'river';
  if (count === 4) return 'turn';
  if (count === 3) return 'flop';
  return 'preflop';
}

export function normalizeBoardString(board: string | undefined): string {
  if (!board) return '';
  return board
    .split(/[,;\s]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join(',');
}

export function parseBoardInts(board: string | undefined): number[] {
  const normalized = normalizeBoardString(board);
  if (!normalized) return [];
  return parseBoard(normalized).map((card) => card.index);
}

export function comboKey(card1: number, card2: number): string {
  return card1 <= card2 ? `${card1}:${card2}` : `${card2}:${card1}`;
}

export function comboCodesToInts(card1: string, card2: string): [number, number] {
  return [parseCardInt(card1), parseCardInt(card2)];
}

export function formatActionName(action: NodeAction | TreeStructureAction | string): string {
  const raw = typeof action === 'string' ? action : action.action;
  const amount = typeof action === 'string' ? undefined : action.amount;
  const upper = raw.toUpperCase();
  let label = raw;
  if (upper === 'FOLD') label = 'Fold';
  else if (upper === 'CHECK') label = 'Check';
  else if (upper === 'CALL') label = 'Call';
  else if (upper === 'BET') label = 'Bet';
  else if (upper === 'RAISE') label = 'Raise';
  else if (upper === 'ALLIN' || upper === 'ALL_IN' || upper === 'ALLIN_CALL') label = 'All-in';
  else {
    label = raw
      .replace(/^BET_/i, 'Bet ')
      .replace(/^RAISE_/i, 'Raise ')
      .replace(/^CALL_/i, 'Call ')
      .replace(/^ALLIN_/i, 'All-in ');
  }
  if (amount !== undefined && Number.isFinite(amount) && amount > 0 && (upper.includes('BET') || upper.includes('RAISE') || upper.includes('ALLIN'))) {
    return `${label} ${formatAmount(amount)}`;
  }
  return label;
}

function formatAmount(amount: number): string {
  const rounded = Math.round(amount * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

export function actionCategory(action: string): 'fold' | 'call' | 'raise' | 'other' {
  const upper = action.toUpperCase();
  if (upper.includes('FOLD')) return 'fold';
  if (upper.includes('CHECK') || upper.includes('CALL')) return 'call';
  if (upper.includes('BET') || upper.includes('RAISE') || upper.includes('ALLIN') || upper.includes('ALL_IN')) return 'raise';
  return 'other';
}

// ---------------------------------------------------------------------------
// Tree structure / start-node parsing
// ---------------------------------------------------------------------------

function flattenStructureNodes(structure: TreeStructureResponse): TreeStructureNode[] {
  const result: TreeStructureNode[] = [];
  const visit = (node: TreeStructureNode | undefined): void => {
    if (!node) return;
    result.push(node);
    if (node.child) visit(node.child);
    if (node.children) {
      for (const child of node.children) visit(child);
    }
    if (node.actions) {
      for (const action of node.actions) {
        if (action.child) visit(action.child);
        if (action.children) {
          for (const child of action.children) visit(child);
        }
      }
    }
  };
  if (structure.root) visit(structure.root);
  if (structure.nodes) {
    for (const node of structure.nodes) visit(node);
  }
  return result;
}

function actionChildNodeId(action: TreeStructureAction | undefined): string | undefined {
  if (!action) return undefined;
  return action.node_id ?? action.child?.node_id;
}

function actionNodeFromStructure(structure: TreeStructureResponse, nodeId: string): TreeStructureNode | undefined {
  const nodes = flattenStructureNodes(structure);
  return nodes.find((node) => node.node_id === nodeId);
}

function pickStartNodeId(structure: TreeStructureResponse): string {
  const nodes = flattenStructureNodes(structure);
  const candidates = nodes.filter((node) => node.type === 'action' || (node.actions && node.actions.length > 0));
  if (candidates.length === 0) {
    const rootId = structure.root_node_id ?? structure.root?.node_id ?? structure.nodes?.[0]?.node_id;
    if (!rootId) throw new Error('Tree structure does not contain a start node');
    return rootId;
  }
  // Prefer a node that has actions; otherwise the first action node.
  const withActions = candidates.find((node) => node.actions && node.actions.length > 0);
  return (withActions ?? candidates[0]).node_id;
}

/**
 * Parse active tree root and selected start node using GET /tree/structure
 * (and optionally GET /solve/node for validation). Never calls /tree/summary.
 */
export async function parseActiveTree(
  client: SolverClient,
  options: { startNodeId?: string; board?: string } = {},
): Promise<TrainerStartInfo> {
  const structure = await client.getTreeStructure();
  if (structure.error) {
    throw new Error(`Tree structure error: ${structure.error}`);
  }
  const rootNodeId = structure.root_node_id ?? structure.root?.node_id ?? structure.nodes?.[0]?.node_id;
  if (!rootNodeId) {
    throw new Error('Tree structure is missing root_node_id');
  }
  const startNodeId = options.startNodeId ?? pickStartNodeId(structure);
  const structureNode = actionNodeFromStructure(structure, startNodeId);
  const board = normalizeBoardString(options.board ?? structure.board ?? '');
  const round = structureNode?.round ?? structure.round ?? 1;
  return { rootNodeId, startNodeId, board, round };
}

export interface TrainerNodeLookup {
  node: SolveNodeResponse;
  rootNodeId: string;
  startNodeId: string;
  board: string;
  round: number;
}

/**
 * Parse active tree and fetch the selected start node via GET /solve/node.
 */
export async function loadStartNode(
  client: SolverClient,
  options: { startNodeId?: string; board?: string; cards?: string } = {},
): Promise<TrainerNodeLookup> {
  const info = await parseActiveTree(client, options);
  const node = await client.getSolveNode(info.startNodeId, options.cards);
  return {
    node,
    rootNodeId: info.rootNodeId,
    startNodeId: info.startNodeId,
    board: info.board || normalizeBoardString((node as { board?: string }).board ?? ''),
    round: node.round ?? info.round,
  };
}

/**
 * Resolve the next child node_id for an action on an action node.
 * Uses exact child_node_id strings when present; otherwise constructs the
 * canonical path id (`parent/p<player>:<action>`).
 */
export function resolveActionChildId(
  parentNodeId: string,
  player: ServerPlayer,
  action: NodeAction | TreeStructureAction,
  actionIndex: number,
): string {
  const direct = 'child_node_id' in action ? action.child_node_id : actionChildNodeId(action);
  if (direct) return direct;
  const rawAction = action.action ?? `ACTION_${actionIndex}`;
  return `${parentNodeId}/p${player}:${rawAction}`;
}

export function isActionNode(node: SolveNodeResponse): node is ActionNodeResponse {
  return node.type === 'action';
}

export function isChanceNode(node: SolveNodeResponse): node is ChanceNodeResponse {
  return node.type === 'chance';
}

export function isShowdownNode(node: SolveNodeResponse): node is ShowdownNodeResponse {
  return node.type === 'showdown';
}

export function isTerminalNode(node: SolveNodeResponse): node is TerminalNodeResponse {
  return node.type === 'terminal';
}

// ---------------------------------------------------------------------------
// Matrix / strategy helpers
// ---------------------------------------------------------------------------

export function getComboVector<T>(
  matrix: readonly (readonly (readonly T[])[])[] | undefined,
  card1: number,
  card2: number,
): T[] {
  if (!matrix) return [];
  const direct = matrix[card1]?.[card2];
  if (Array.isArray(direct) && direct.length > 0) return direct as T[];
  const transposed = matrix[card2]?.[card1];
  if (Array.isArray(transposed) && transposed.length > 0) return transposed as T[];
  return [];
}

export function getComboStrategy(
  node: ActionNodeResponse,
  card1: number,
  card2: number,
): number[] {
  const raw = getComboVector<number>(node.strategy, card1, card2);
  if (raw.length === 0) return [];
  return raw.map((v) => (Number.isFinite(v) ? Math.max(0, v) : 0));
}

export function getComboEvs(
  node: ActionNodeResponse,
  card1: number,
  card2: number,
): number[] {
  const raw = getComboVector<number>(node.evs, card1, card2);
  return raw.map((v) => (Number.isFinite(v) ? v : 0));
}

// ---------------------------------------------------------------------------
// Weighted combo sampling
// ---------------------------------------------------------------------------

function comboFromCodes(codeA: string, codeB: string): Combo | null {
  const a = tryParseCard(codeA);
  const b = tryParseCard(codeB);
  if (!a || !b || a.index === b.index) return null;
  return {
    handClass: '',
    card1: a.index,
    card2: b.index,
    card1Code: a.code,
    card2Code: b.code,
  };
}

function enumerateAllCombos(): Combo[] {
  const combos: Combo[] = [];
  for (let i = 0; i < DECK_SIZE; i += 1) {
    for (let j = i + 1; j < DECK_SIZE; j += 1) {
      const a = intToCard(i);
      const b = intToCard(j);
      combos.push({
        handClass: '',
        card1: i,
        card2: j,
        card1Code: a.code,
        card2Code: b.code,
      });
    }
  }
  return combos;
}

function blockedSet(cards: readonly number[]): Set<number> {
  return new Set(cards);
}

function parseNodeCombos(combos: readonly string[] | undefined): Combo[] {
  if (!combos) return [];
  const result: Combo[] = [];
  for (const combo of combos) {
    const parts = combo.trim().split(/[:\s-]+/).filter(Boolean);
    if (parts.length !== 2) continue;
    const parsed = comboFromCodes(parts[0], parts[1]);
    if (parsed) result.push(parsed);
  }
  return result;
}

function weightedSample(weights: readonly number[], rng: () => number): number {
  let total = 0;
  for (const w of weights) {
    if (Number.isFinite(w) && w > 0) total += w;
  }
  if (total <= 0) return -1;
  const target = rng() * total;
  let running = 0;
  for (let i = 0; i < weights.length; i += 1) {
    const w = weights[i];
    if (!Number.isFinite(w) || w <= 0) continue;
    running += w;
    if (target <= running) return i;
  }
  for (let i = weights.length - 1; i >= 0; i -= 1) {
    if (weights[i] > 0) return i;
  }
  return -1;
}

export interface SampleComboOptions {
  blockedCards?: readonly number[];
  range?: Readonly<Record<string, number>> | readonly Combo[];
  rng?: () => number;
}

/**
 * Sample a valid non-blocking Hero combo weighted by range/reach, with a
 * uniform fallback over all non-blocking combos when weights are unavailable.
 */
export function sampleValidCombo(
  combos: readonly string[] | undefined,
  range: Readonly<Record<string, number>> | readonly Combo[] | undefined,
  blockedCards: readonly number[],
  rng: () => number = Math.random,
): ComboSample {
  const blocked = blockedSet(blockedCards);
  const candidates = parseNodeCombos(combos).filter(
    (combo) => !blocked.has(combo.card1) && !blocked.has(combo.card2),
  );

  if (candidates.length > 0) {
    const weights = candidates.map((combo) => {
      if (!range) return 1;
      if (Array.isArray(range)) {
        const key = comboKey(combo.card1, combo.card2);
        const found = (range as readonly Combo[]).find(
          (entry) => comboKey(entry.card1, entry.card2) === key,
        );
        return found ? 1 : 0;
      }
      const map = range as Readonly<Record<string, number>>;
      const direct = map[combo.handClass] ?? map[comboKey(combo.card1, combo.card2)];
      return direct !== undefined && direct > 0 ? direct : 1;
    });
    const idx = weightedSample(weights, rng);
    const chosen = candidates[idx >= 0 ? idx : 0];
    return { combo: chosen, card1: chosen.card1, card2: chosen.card2 };
  }

  // Uniform fallback over all non-blocking combos in the deck.
  const all = enumerateAllCombos().filter(
    (combo) => !blocked.has(combo.card1) && !blocked.has(combo.card2),
  );
  if (all.length === 0) {
    throw new Error('No valid non-blocking combos available');
  }
  const idx = Math.floor(rng() * all.length);
  const chosen = all[Math.min(Math.max(idx, 0), all.length - 1)];
  return { combo: chosen, card1: chosen.card1, card2: chosen.card2 };
}

/**
 * Sample both Hero and Villain combos, ensuring they never collide with each
 * other or with the board.
 */
export function sampleHandComboPair(
  options: {
    heroCombos?: readonly string[];
    villainCombos?: readonly string[];
    heroRange?: Readonly<Record<string, number>> | readonly Combo[];
    villainRange?: Readonly<Record<string, number>> | readonly Combo[];
    boardCards?: readonly number[];
    rng?: () => number;
  },
): { hero: ComboSample; villain: ComboSample } {
  const rng = options.rng ?? Math.random;
  const board = options.boardCards ?? [];
  const hero = sampleValidCombo(options.heroCombos, options.heroRange, board, rng);
  const villain = sampleValidCombo(
    options.villainCombos,
    options.villainRange,
    [...board, hero.card1, hero.card2],
    rng,
  );
  return { hero, villain };
}

// ---------------------------------------------------------------------------
// Opponent profiles
// ---------------------------------------------------------------------------

/**
 * Apply the verified opponent-profile action-category shifts:
 * - calling_station: move 40% of fold and raise/bet mass to call/check
 * - nit: move 40% of raise/bet mass to call/check, then 40% of call/check mass to fold
 * - maniac: move 40% of fold and call/check mass to raise/bet
 * - gto: unchanged
 * The result is renormalized to sum to 1 when possible.
 */
export function adjustStrategyForProfile(
  strategy: readonly number[],
  actions: readonly (NodeAction | TreeStructureAction | string)[],
  profile: OpponentProfile,
): number[] {
  const adjusted = strategy.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  if (adjusted.length === 0 || profile === 'gto') {
    return renormalize(adjusted);
  }

  const foldIdxs: number[] = [];
  const callCheckIdxs: number[] = [];
  const raiseBetIdxs: number[] = [];

  for (let i = 0; i < actions.length; i += 1) {
    const rawAction = actions[i];
    const category = actionCategory(
      typeof rawAction === 'string' ? rawAction : rawAction.action,
    );
    if (category === 'fold') foldIdxs.push(i);
    else if (category === 'call') callCheckIdxs.push(i);
    else if (category === 'raise') raiseBetIdxs.push(i);
  }

  const shift = (from: readonly number[], to: readonly number[], factor: number): void => {
    if (from.length === 0 || to.length === 0) return;
    let mass = 0;
    for (const idx of from) {
      if (idx < 0 || idx >= adjusted.length) continue;
      const amount = adjusted[idx] * factor;
      adjusted[idx] -= amount;
      mass += amount;
    }
    const per = mass / to.length;
    for (const idx of to) {
      if (idx < 0 || idx >= adjusted.length) continue;
      adjusted[idx] += per;
    }
  };

  if (profile === 'calling_station') {
    shift(foldIdxs, callCheckIdxs, 0.4);
    shift(raiseBetIdxs, callCheckIdxs, 0.4);
  } else if (profile === 'nit') {
    shift(raiseBetIdxs, callCheckIdxs, 0.4);
    shift(callCheckIdxs, foldIdxs, 0.4);
  } else if (profile === 'maniac') {
    shift(foldIdxs, raiseBetIdxs, 0.4);
    shift(callCheckIdxs, raiseBetIdxs, 0.4);
  }

  return renormalize(adjusted.map((v) => Math.max(0, v)));
}

function renormalize(values: readonly number[]): number[] {
  const sum = values.reduce((acc, v) => acc + (Number.isFinite(v) && v > 0 ? v : 0), 0);
  if (sum > 0.0001) {
    return values.map((v) => (Number.isFinite(v) && v > 0 ? v / sum : 0));
  }
  return values.slice();
}

/**
 * Sample an opponent action index using the profile-adjusted strategy.
 */
export function sampleOpponentAction(
  strategy: readonly number[],
  actions: readonly (NodeAction | TreeStructureAction | string)[],
  profile: OpponentProfile,
  rng: () => number = Math.random,
): number {
  const adjusted = adjustStrategyForProfile(strategy, actions, profile);
  const idx = weightedSample(adjusted, rng);
  if (idx >= 0) return idx;
  return 0;
}

// ---------------------------------------------------------------------------
// CHANCE node auto-advance
// ---------------------------------------------------------------------------

export interface ChanceAdvanceResult {
  card: number;
  cardCode: string;
  board: number[];
  childNodeId: string;
  street: Street;
}

function remainingDeck(used: readonly number[]): number[] {
  const usedSet = new Set(used);
  const deck: number[] = [];
  for (let i = 0; i < DECK_SIZE; i += 1) {
    if (!usedSet.has(i)) deck.push(i);
  }
  return deck;
}

function findChanceChildByCard(
  node: ChanceNodeResponse,
  structure: TreeStructureResponse | undefined,
  parentNodeId: string,
  card: number,
): string | undefined {
  const cardCode = intToCard(card).code;
  if (node.child_node_id) {
    // Exact child node_id strings may include the dealt card or path suffix.
    if (node.child_node_id.includes(cardCode)) return node.child_node_id;
  }
  if (!structure) {
    return node.child_node_id;
  }
  const nodes = flattenStructureNodes(structure);
  const exactMatches: string[] = [];
  for (const candidate of nodes) {
    if (candidate.node_id === parentNodeId) continue;
    if (candidate.node_id.includes(`:${cardCode}`) || candidate.node_id.includes(`/${cardCode}`) || candidate.node_id.includes(`/${cardCode}/`)) {
      exactMatches.push(candidate.node_id);
    }
    if (candidate.label && candidate.label.toLowerCase() === cardCode.toLowerCase()) {
      exactMatches.push(candidate.node_id);
    }
  }
  if (exactMatches.length > 0) return exactMatches[0];
  const directChild = nodes.find((candidate) => candidate.node_id.startsWith(`${parentNodeId}/`) && candidate.node_id.includes(cardCode));
  if (directChild) return directChild.node_id;
  return node.child_node_id;
}

/**
 * Auto-advance a CHANCE node by dealing a live Turn/River card and matching
 * the exact child node_id string from the tree structure when available.
 */
export function advanceChanceNode(
  node: ChanceNodeResponse,
  board: readonly number[],
  usedCards: readonly number[],
  structure?: TreeStructureResponse,
  rng: () => number = Math.random,
): ChanceAdvanceResult {
  const deck = remainingDeck([...board, ...usedCards]);
  if (deck.length === 0) {
    throw new Error('No cards remaining to deal at CHANCE node');
  }
  const card = deck[Math.min(deck.length - 1, Math.floor(rng() * deck.length))];
  const nextBoard = [...board, card];
  const childNodeId = findChanceChildByCard(node, structure, node.node_id, card);
  if (!childNodeId) {
    throw new Error(`Unable to resolve CHANCE child node_id for card ${intToCard(card).code}`);
  }
  return {
    card,
    cardCode: intToCard(card).code,
    board: nextBoard,
    childNodeId,
    street: streetFromBoardCount(nextBoard.length),
  };
}

// ---------------------------------------------------------------------------
// Hero grading
// ---------------------------------------------------------------------------

export function feedbackLevelForEvLoss(evLossBB: number): FeedbackLevel {
  if (evLossBB < FEEDBACK_CORRECT_MAX) return 'correct';
  if (evLossBB < FEEDBACK_INACCURACY_MAX) return 'inaccuracy';
  return 'blunder';
}

/**
 * Grade a Hero action using unadjusted GTO strategy/EVs and verified feedback
 * thresholds (<0.02 BB correct, <0.10 BB inaccuracy, otherwise blunder).
 */
export function gradeHeroAction(
  strategy: readonly number[],
  evs: readonly number[],
  chosenActionIndex: number,
): HeroGrade {
  const safeIndex = chosenActionIndex >= 0 && chosenActionIndex < strategy.length ? chosenActionIndex : 0;
  const chosenFrequency = Number.isFinite(strategy[safeIndex]) ? strategy[safeIndex] : 0;

  let bestEv = -Infinity;
  for (let i = 0; i < evs.length; i += 1) {
    const ev = Number.isFinite(evs[i]) ? evs[i] : -Infinity;
    if (ev > bestEv) {
      bestEv = ev;
    }
  }
  if (!Number.isFinite(bestEv)) {
    bestEv = 0;
  }
  const chosenEv = Number.isFinite(evs[safeIndex]) ? evs[safeIndex] : 0;
  const evLossBB = Math.max(0, bestEv - chosenEv);

  let bestFrequency = 0;
  let bestFreqIndex = 0;
  for (let i = 0; i < strategy.length; i += 1) {
    const freq = Number.isFinite(strategy[i]) ? strategy[i] : 0;
    if (freq > bestFrequency) {
      bestFrequency = freq;
      bestFreqIndex = i;
    }
  }

  return {
    chosenActionIndex: safeIndex,
    bestActionIndex: bestFreqIndex,
    chosenFrequency,
    bestFrequency,
    chosenEv,
    bestEv,
    evLossBB,
    level: feedbackLevelForEvLoss(evLossBB),
  };
}

export function gradeHeroFromInput(input: HeroGradeInput): HeroGrade {
  const strategy = input.strategy;
  const evs = input.evs;
  const mappedIndex = input.chosenActionIndex;
  return gradeHeroAction(strategy, evs, mappedIndex);
}

// ---------------------------------------------------------------------------
// Range Challenge
// ---------------------------------------------------------------------------

export interface RangeChallengeCombo {
  card1: number;
  card2: number;
  weight: number;
  strategy: readonly number[];
}

/**
 * Compute aggregate GTO action frequencies across Hero combos weighted by
 * range/reach, and score a chosen action by its aggregate-frequency accuracy.
 */
export function computeRangeChallenge(
  combos: readonly RangeChallengeCombo[],
  actions: readonly (NodeAction | TreeStructureAction | string)[],
  chosenActionIndex: number,
): RangeChallengeResult {
  const actionCount = actions.length;
  const sums = new Array<number>(actionCount).fill(0);
  let totalWeight = 0;

  for (const combo of combos) {
    if (!Number.isFinite(combo.weight) || combo.weight <= 0) continue;
    const strategy = combo.strategy;
    if (strategy.length === 0) continue;
    for (let a = 0; a < actionCount; a += 1) {
      const value = Number.isFinite(strategy[a]) ? strategy[a] : 0;
      sums[a] += combo.weight * value;
    }
    totalWeight += combo.weight;
  }

  const frequencies = sums.map((sum) => (totalWeight > 0 ? sum / totalWeight : 0));
  if (totalWeight <= 0 && actionCount > 0) frequencies[0] = 1;

  let bestActionIndex = 0;
  let bestFrequency = -1;
  for (let a = 0; a < actionCount; a += 1) {
    if (frequencies[a] > bestFrequency) {
      bestFrequency = frequencies[a];
      bestActionIndex = a;
    }
  }
  if (bestFrequency < 0) bestFrequency = 0;

  const safeChosen = chosenActionIndex >= 0 && chosenActionIndex < actionCount ? chosenActionIndex : 0;
  const chosenFrequency = frequencies[safeChosen] ?? 0;
  let accuracy = 0;
  if (safeChosen === bestActionIndex) {
    accuracy = 100;
  } else if (bestFrequency > 0) {
    accuracy = 100 * (chosenFrequency / bestFrequency);
  }
  accuracy = Math.min(100, Math.max(0, accuracy));

  const resultActions: RangeChallengeAction[] = actions.map((action, index) => ({
    actionIndex: index,
    action: formatActionName(action),
    frequency: frequencies[index] ?? 0,
    isBest: index === bestActionIndex,
  }));

  return {
    frequencies,
    bestActionIndex,
    bestFrequency,
    chosenFrequency,
    accuracy,
    actions: resultActions,
  };
}

/**
 * Convenience helper to build RangeChallengeCombo entries from a SolveNode's
 * strategy tensor and a combo list.
 */
export function buildRangeChallengeCombos(
  node: ActionNodeResponse,
  combos: readonly string[] | undefined,
  weights?: Readonly<Record<string, number>>,
): RangeChallengeCombo[] {
  const parsed = parseNodeCombos(combos);
  const result: RangeChallengeCombo[] = [];
  for (const combo of parsed) {
    const strategy = getComboStrategy(node, combo.card1, combo.card2);
    if (strategy.length === 0) continue;
    const weight = weights?.[combo.handClass] ?? 1;
    result.push({
      card1: combo.card1,
      card2: combo.card2,
      weight,
      strategy,
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Session initialization helpers
// ---------------------------------------------------------------------------

export function buildTrainerHandState(
  role: ActiveRole,
  hero: ComboSample,
  villain: ComboSample,
  board: readonly number[],
  startNodeId: string,
  rootNodeId: string,
): TrainerHandState {
  const heroPlayer = roleToServerPlayer(role);
  const villainPlayer = opponentPlayer(heroPlayer);
  return {
    role,
    heroPlayer,
    villainPlayer,
    heroCards: [hero.card1, hero.card2],
    villainCards: [villain.card1, villain.card2],
    board: [...board],
    turnCard: board.length >= 4 ? board[3] : null,
    riverCard: board.length >= 5 ? board[4] : null,
    startNodeId,
    rootNodeId,
  };
}
