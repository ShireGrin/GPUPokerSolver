/**
 * Poker range utilities for the solver web client.
 *
 * Hand classes follow standard 169-hand notation:
 *   - Pairs: "AA", "KK", ... "22"
 *   - Suited: "AKs" (higher rank first)
 *   - Offsuit: "AKo" (higher rank first)
 *
 * The canonical order is pairs (AA..22), then suited hands, then offsuit hands.
 * For the 13x13 grid, suited hands occupy the upper-right triangle and offsuit
 * hands the lower-left triangle, with pairs on the diagonal.
 *
 * TexasSolver range text uses comma-separated tokens such as:
 *   "AA:0.5,AKs,KQo:1.0"
 * A missing weight defaults to 1.0. A zero weight removes the hand class.
 *
 * Combo enumeration and counting use the 52-card indexing from cards.ts:
 *   cardInt = (rankVal - 2) * 4 + suitVal
 */

import { DECK_SIZE, RANK_CHARS, RANK_COUNT, SUIT_COUNT, cardToInt } from './cards.ts';
import type { RankChar } from './cards.ts';

export const HAND_CLASS_COUNT = 169;

export type HandSuitKind = 'pair' | 'suited' | 'offsuit';

export interface HandClass {
  /** Canonical hand class string, e.g. "AA", "AKs", "KQo". */
  readonly code: string;
  readonly highRank: RankChar;
  readonly lowRank: RankChar;
  readonly highRankValue: number;
  readonly lowRankValue: number;
  readonly kind: HandSuitKind;
  /** Index in the canonical 0..168 hand-class order. */
  readonly index: number;
  /** Column (0..12) in the 13x13 grid, ordered A..2 left to right. */
  readonly gridColumn: number;
  /** Row (0..12) in the 13x13 grid, ordered A..2 top to bottom. */
  readonly gridRow: number;
}

export interface Combo {
  readonly handClass: string;
  readonly card1: number;
  readonly card2: number;
  readonly card1Code: string;
  readonly card2Code: string;
}

export type RangeWeights = Readonly<Record<string, number>>;

export interface RangeParseOptions {
  /**
   * Whether zero weights are retained in the returned map. Defaults to false,
   * so parsed ranges contain only positive-weight hand classes.
   */
  keepZeroWeights?: boolean;
}

export class RangeParseError extends Error {
  readonly input: string;

  constructor(message: string, input: string) {
    super(message);
    this.name = 'RangeParseError';
    this.input = input;
  }
}

const RANK_VALUE_BY_CHAR: ReadonlyMap<RankChar, number> = new Map(
  RANK_CHARS.map((char, index) => [char, index + 2]),
);

const ALL_HAND_CLASSES: readonly HandClass[] = buildHandClasses();
const HAND_CLASS_BY_CODE: ReadonlyMap<string, HandClass> = new Map(
  ALL_HAND_CLASSES.map((handClass) => [handClass.code, handClass]),
);
const HAND_CLASS_BY_GRID: readonly HandClass[] = buildGrid();

function buildHandClasses(): HandClass[] {
  const result: HandClass[] = [];
  let index = 0;

  // Pairs first, AA down to 22, matching the grid's diagonal from top-left.
  for (let rankIndex = RANK_COUNT - 1; rankIndex >= 0; rankIndex -= 1) {
    const rank = RANK_CHARS[rankIndex];
    result.push(makeHandClass(rank, rank, 'pair', index));
    index += 1;
  }

  // Suited hands, high rank descending then low rank descending.
  for (let highIndex = RANK_COUNT - 1; highIndex >= 1; highIndex -= 1) {
    for (let lowIndex = highIndex - 1; lowIndex >= 0; lowIndex -= 1) {
      result.push(
        makeHandClass(RANK_CHARS[highIndex], RANK_CHARS[lowIndex], 'suited', index),
      );
      index += 1;
    }
  }

  // Offsuit hands, same ordering as suited.
  for (let highIndex = RANK_COUNT - 1; highIndex >= 1; highIndex -= 1) {
    for (let lowIndex = highIndex - 1; lowIndex >= 0; lowIndex -= 1) {
      result.push(
        makeHandClass(RANK_CHARS[highIndex], RANK_CHARS[lowIndex], 'offsuit', index),
      );
      index += 1;
    }
  }

  return result;
}

function makeHandClass(
  highRank: RankChar,
  lowRank: RankChar,
  kind: HandSuitKind,
  index: number,
): HandClass {
  const highRankValue = RANK_VALUE_BY_CHAR.get(highRank);
  const lowRankValue = RANK_VALUE_BY_CHAR.get(lowRank);
  if (highRankValue === undefined || lowRankValue === undefined) {
    throw new RangeError(`Invalid hand class ranks: ${highRank}${lowRank}`);
  }
  const suffix = kind === 'pair' ? '' : kind === 'suited' ? 's' : 'o';
  // Grid axes run A..2 left to right and top to bottom, so A maps to index 0
  // and 2 maps to index 12. For pairs this places AA at [0][0] and 22 at [12][12].
  const gridColumn = 14 - highRankValue;
  const gridRow = 14 - highRankValue;
  return {
    code: `${highRank}${lowRank}${suffix}`,
    highRank,
    lowRank,
    highRankValue,
    lowRankValue,
    kind,
    index,
    gridColumn,
    gridRow,
  };
}

function buildGrid(): HandClass[] {
  const grid: HandClass[] = new Array<HandClass>(HAND_CLASS_COUNT);
  for (const handClass of ALL_HAND_CLASSES) {
    if (handClass.kind === 'pair') {
      grid[handClass.gridRow * RANK_COUNT + handClass.gridColumn] = handClass;
    } else if (handClass.kind === 'suited') {
      // Suited hands are in the upper-right triangle (row < column): row is
      // the high rank (closer to A, smaller index), column is the low rank.
      const row = 14 - handClass.highRankValue;
      const column = 14 - handClass.lowRankValue;
      grid[row * RANK_COUNT + column] = handClass;
    } else {
      // Offsuit hands are in the lower-left triangle (row > column): column is
      // the high rank (closer to A, smaller index), row is the low rank.
      const row = 14 - handClass.lowRankValue;
      const column = 14 - handClass.highRankValue;
      grid[row * RANK_COUNT + column] = handClass;
    }
  }
  return grid;
}

export function getAllHandClasses(): readonly HandClass[] {
  return ALL_HAND_CLASSES;
}

export function getAllHandClassCodes(): readonly string[] {
  return ALL_HAND_CLASSES.map((handClass) => handClass.code);
}

/**
 * Return the 13x13 grid of hand classes. Rows run A..2 top to bottom and columns
 * run A..2 left to right, so AA is at [0][0] and 22 is at [12][12]. Pairs are on
 * the diagonal, suited hands are in the upper-right triangle (row < column),
 * and offsuit hands are in the lower-left triangle (row > column).
 */
export function getHandClassGrid(): readonly (readonly HandClass[])[] {
  const rows: HandClass[][] = [];
  for (let row = 0; row < RANK_COUNT; row += 1) {
    const rowCells: HandClass[] = [];
    for (let column = 0; column < RANK_COUNT; column += 1) {
      rowCells.push(HAND_CLASS_BY_GRID[row * RANK_COUNT + column]);
    }
    rows.push(rowCells);
  }
  return rows;
}

export function getHandClassByCode(code: string): HandClass | undefined {
  return HAND_CLASS_BY_CODE.get(normalizeHandClassCode(code));
}

export function isValidHandClassCode(code: string): boolean {
  return HAND_CLASS_BY_CODE.has(normalizeHandClassCode(code));
}

export function normalizeHandClassCode(code: string): string {
  const raw = code.trim();
  if (raw.length < 2 || raw.length > 3) {
    return raw.toUpperCase();
  }
  const ranks = raw.slice(0, 2).toUpperCase();
  const suffix = raw.length === 3 ? raw[2].toLowerCase() : '';
  return `${ranks}${suffix}`;
}

/**
 * Parse a TexasSolver range string such as "AA:0.5,AKs,KQo:1.0" into a
 * normalized weight map keyed by canonical hand-class code.
 */
export function parseRangeText(text: string, options: RangeParseOptions = {}): Record<string, number> {
  const keepZeroWeights = options.keepZeroWeights ?? false;
  const result: Record<string, number> = {};
  const trimmed = text.trim();
  if (!trimmed) {
    return result;
  }

  const tokens = trimmed.split(',').map((token) => token.trim());
  for (const token of tokens) {
    if (!token) {
      throw new RangeParseError(`Empty range token in: ${text}`, text);
    }
    const [rawCode, rawWeight, ...rest] = token.split(':');
    if (rest.length > 0) {
      throw new RangeParseError(`Invalid range token: ${token}`, text);
    }
    const handClass = HAND_CLASS_BY_CODE.get(normalizeHandClassCode(rawCode));
    if (handClass === undefined) {
      throw new RangeParseError(`Invalid hand class: ${rawCode}`, text);
    }
    const weight = rawWeight === undefined ? 1 : parseWeight(rawWeight, token, text);
    if (weight === 0 && !keepZeroWeights) {
      delete result[handClass.code];
    } else {
      result[handClass.code] = weight;
    }
  }
  return result;
}

export function tryParseRangeText(text: string, options: RangeParseOptions = {}): Record<string, number> | null {
  try {
    return parseRangeText(text, options);
  } catch {
    return null;
  }
}

/**
 * Serialize normalized hand-class weights back into TexasSolver range text.
 * Entries are emitted in canonical hand-class order. Weights equal to 1 omit
 * the ":1.0" suffix, and zero-weight entries are skipped.
 */
export function formatRangeText(weights: RangeWeights): string {
  const parts: string[] = [];
  for (const handClass of ALL_HAND_CLASSES) {
    const rawWeight = weights[handClass.code];
    if (rawWeight === undefined) {
      continue;
    }
    const weight = clampWeight(rawWeight);
    if (weight <= 0) {
      continue;
    }
    parts.push(weight === 1 ? handClass.code : `${handClass.code}:${formatWeight(weight)}`);
  }
  return parts.join(',');
}

/**
 * Fill a complete 169-hand weight map from a sparse map, using 0 for omitted
 * hand classes.
 */
export function normalizeRangeWeights(weights: RangeWeights): Record<string, number> {
  const result: Record<string, number> = {};
  for (const handClass of ALL_HAND_CLASSES) {
    const rawWeight = weights[handClass.code];
    result[handClass.code] = rawWeight === undefined ? 0 : clampWeight(rawWeight);
  }
  return result;
}

/** Return a copy of the weights containing only positive-weight hand classes. */
export function compactRangeWeights(weights: RangeWeights): Record<string, number> {
  const result: Record<string, number> = {};
  for (const handClass of ALL_HAND_CLASSES) {
    const rawWeight = weights[handClass.code];
    if (rawWeight === undefined) {
      continue;
    }
    const weight = clampWeight(rawWeight);
    if (weight > 0) {
      result[handClass.code] = weight;
    }
  }
  return result;
}

export function getRangeWeight(weights: RangeWeights, handClassCode: string): number {
  const handClass = HAND_CLASS_BY_CODE.get(normalizeHandClassCode(handClassCode));
  if (handClass === undefined) {
    throw new RangeError(`Invalid hand class: ${handClassCode}`);
  }
  const rawWeight = weights[handClass.code];
  return rawWeight === undefined ? 0 : clampWeight(rawWeight);
}

export function setRangeWeight(
  weights: RangeWeights,
  handClassCode: string,
  weight: number,
): Record<string, number> {
  const handClass = HAND_CLASS_BY_CODE.get(normalizeHandClassCode(handClassCode));
  if (handClass === undefined) {
    throw new RangeError(`Invalid hand class: ${handClassCode}`);
  }
  const result: Record<string, number> = { ...weights };
  const clamped = clampWeight(weight);
  if (clamped <= 0) {
    delete result[handClass.code];
  } else {
    result[handClass.code] = clamped;
  }
  return result;
}

/**
 * Return the standard number of combos in a hand class ignoring dead cards:
 * pairs have 6, suited hands 4, and offsuit hands 12.
 */
export function getBaseComboCount(handClassCode: string): number {
  const handClass = HAND_CLASS_BY_CODE.get(normalizeHandClassCode(handClassCode));
  if (handClass === undefined) {
    throw new RangeError(`Invalid hand class: ${handClassCode}`);
  }
  return handClass.kind === 'pair' ? 6 : handClass.kind === 'suited' ? 4 : 12;
}

/**
 * Enumerate all 2-card combos for a hand class, excluding any combos that
 * contain a dead card. Dead cards may be card codes or numeric card indexes.
 */
export function enumerateCombos(
  handClassCode: string,
  deadCards: Iterable<string | number> = [],
): Combo[] {
  const handClass = HAND_CLASS_BY_CODE.get(normalizeHandClassCode(handClassCode));
  if (handClass === undefined) {
    throw new RangeError(`Invalid hand class: ${handClassCode}`);
  }
  const dead = toDeadCardSet(deadCards);
  const combos: Combo[] = [];

  if (handClass.kind === 'pair') {
    const rank = handClass.highRank;
    for (let suit1 = 0; suit1 < SUIT_COUNT; suit1 += 1) {
      for (let suit2 = suit1 + 1; suit2 < SUIT_COUNT; suit2 += 1) {
        const card1 = cardIntFor(rank, suit1);
        const card2 = cardIntFor(rank, suit2);
        if (dead.has(card1) || dead.has(card2)) {
          continue;
        }
        combos.push(makeCombo(handClass.code, card1, card2));
      }
    }
    return combos;
  }

  const highRank = handClass.highRank;
  const lowRank = handClass.lowRank;
  for (let highSuit = 0; highSuit < SUIT_COUNT; highSuit += 1) {
    for (let lowSuit = 0; lowSuit < SUIT_COUNT; lowSuit += 1) {
      const isSuited = highSuit === lowSuit;
      if (handClass.kind === 'suited' && !isSuited) {
        continue;
      }
      if (handClass.kind === 'offsuit' && isSuited) {
        continue;
      }
      const card1 = cardIntFor(highRank, highSuit);
      const card2 = cardIntFor(lowRank, lowSuit);
      if (dead.has(card1) || dead.has(card2)) {
        continue;
      }
      combos.push(makeCombo(handClass.code, card1, card2));
    }
  }
  return combos;
}

/** Count unblocked combos for a single hand class. */
export function countCombos(handClassCode: string, deadCards: Iterable<string | number> = []): number {
  return enumerateCombos(handClassCode, deadCards).length;
}

/** Enumerate all unblocked combos for every positive-weight hand class in a range. */
export function enumerateRangeCombos(
  weights: RangeWeights,
  deadCards: Iterable<string | number> = [],
): Combo[] {
  const dead = toDeadCardSet(deadCards);
  const combos: Combo[] = [];
  for (const handClass of ALL_HAND_CLASSES) {
    const rawWeight = weights[handClass.code];
    if (rawWeight === undefined || clampWeight(rawWeight) <= 0) {
      continue;
    }
    combos.push(...enumerateCombos(handClass.code, dead));
  }
  return combos;
}

/**
 * Count weighted unblocked combos in a range. Each combo contributes the weight
 * of its hand class, so a 0.5-weighted hand class with 12 available combos
 * contributes 6.
 */
export function countRangeCombos(
  weights: RangeWeights,
  deadCards: Iterable<string | number> = [],
): number {
  const dead = toDeadCardSet(deadCards);
  let total = 0;
  for (const handClass of ALL_HAND_CLASSES) {
    const rawWeight = weights[handClass.code];
    if (rawWeight === undefined) {
      continue;
    }
    const weight = clampWeight(rawWeight);
    if (weight <= 0) {
      continue;
    }
    total += enumerateCombos(handClass.code, dead).length * weight;
  }
  return total;
}

/**
 * Count unweighted (raw) unblocked combos in a range, ignoring hand weights.
 */
export function countUnweightedRangeCombos(
  weights: RangeWeights,
  deadCards: Iterable<string | number> = [],
): number {
  return enumerateRangeCombos(weights, deadCards).length;
}

/**
 * Return the percentage of the 1326 total combos represented by a weighted
 * range. Dead cards are accounted for in the numerator; the denominator is the
 * fixed 52-card combo count (1326), matching common range-display conventions.
 */
export function getRangeComboPercentage(
  weights: RangeWeights,
  deadCards: Iterable<string | number> = [],
): number {
  const totalCombos = (DECK_SIZE * (DECK_SIZE - 1)) / 2;
  return (countRangeCombos(weights, deadCards) / totalCombos) * 100;
}

/**
 * Tournament presets, expressed as normalized weight maps. Presets are built
 * from explicit TexasSolver-style range text so the hand-class lists remain
 * easy to audit and adjust.
 */
export interface RangePreset {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** Primary range, e.g. BTN open or SnG jam range. */
  readonly rangeText: string;
  /** Optional secondary range, e.g. BB defend or SnG call range. */
  readonly secondaryRangeText?: string;
  readonly weights: RangeWeights;
  readonly secondaryWeights?: RangeWeights;
}

const BTN_OPEN_TEXT =
  'AA,KK,QQ,JJ,TT,99,88,77,66,55,44,33,22,' +
  'AKs,AQs,AJs,ATs,A9s,A8s,A7s,A6s,A5s,A4s,A3s,A2s,' +
  'KQs,KJs,KTs,K9s,K8s,K7s,K6s,K5s,' +
  'QJs,QTs,Q9s,Q8s,Q7s,' +
  'JTs,J9s,J8s,T9s,T8s,98s,87s,76s,65s,54s,' +
  'AKo,AQo,AJo,ATo,A9o,A8o,A7o,A6o,A5o,A4o,A3o,A2o,' +
  'KQo,KJo,KTo,K9o,K8o,K7o,' +
  'QJo,QTo,Q9o,Q8o,' +
  'JTo,J9o,J8o,T9o,T8o,98o,87o,76o,65o';

const CO_OPEN_TEXT =
  'AA,KK,QQ,JJ,TT,99,88,77,66,55,44,33,22,' +
  'AKs,AQs,AJs,ATs,A9s,A8s,A7s,A6s,A5s,A4s,A3s,A2s,' +
  'KQs,KJs,KTs,K9s,K8s,K7s,K6s,K5s,' +
  'QJs,QTs,Q9s,Q8s,Q7s,' +
  'JTs,J9s,J8s,T9s,T8s,98s,87s,76s,65s,' +
  'AKo,AQo,AJo,ATo,A9o,A8o,A7o,A6o,A5o,A4o,A3o,A2o,' +
  'KQo,KJo,KTo,K9o,K8o,K7o,' +
  'QJo,QTo,Q9o,Q8o,' +
  'JTo,J9o,T9o,T8o,98o,87o';

const BB_DEFEND_VS_BTN_TEXT =
  'AA,KK,QQ,JJ,TT,99,88,77,66,55,44,33,22,' +
  'AKs,AQs,AJs,ATs,A9s,A8s,A7s,A6s,A5s,A4s,A3s,A2s,' +
  'KQs,KJs,KTs,K9s,K8s,K7s,K6s,K5s,' +
  'QJs,QTs,Q9s,Q8s,Q7s,' +
  'JTs,J9s,J8s,T9s,T8s,98s,87s,76s,65s,54s,' +
  'AKo,AQo,AJo,ATo,A9o,A8o,A7o,A6o,A5o,A4o,A3o,A2o,' +
  'KQo,KJo,KTo,K9o,K8o,K7o,' +
  'QJo,QTo,Q9o,Q8o,' +
  'JTo,J9o,J8o,T9o,T8o,98o,87o,76o';

const SNG_15BB_JAM_TEXT =
  'AA,KK,QQ,JJ,TT,99,88,77,66,55,44,33,22,' +
  'AKs,AQs,AJs,ATs,A9s,A8s,A7s,A6s,A5s,A4s,A3s,A2s,' +
  'KQs,KJs,KTs,K9s,K8s,K7s,K6s,K5s,K4s,' +
  'QJs,QTs,Q9s,Q8s,Q7s,' +
  'JTs,J9s,J8s,T9s,T8s,98s,87s,76s,65s,' +
  'AKo,AQo,AJo,ATo,A9o,A8o,A7o,A6o,A5o,A4o,A3o,A2o,' +
  'KQo,KJo,KTo,K9o,K8o,K7o,' +
  'QJo,QTo,Q9o,Q8o,' +
  'JTo,J9o,T9o,T8o,98o,87o';

const SNG_15BB_CALL_TEXT =
  'AA,KK,QQ,JJ,TT,99,88,77,66,55,44,33,22,' +
  'AKs,AQs,AJs,ATs,A9s,A8s,A7s,A6s,A5s,A4s,A3s,A2s,' +
  'KQs,KJs,KTs,K9s,K8s,K7s,' +
  'QJs,QTs,Q9s,' +
  'JTs,J9s,T9s,98s,' +
  'AKo,AQo,AJo,ATo,A9o,A8o,A7o,A6o,A5o,A4o,A3o,A2o,' +
  'KQo,KJo,KTo,K9o,' +
  'QJo,QTo,' +
  'JTo';

const PRESET_DEFINITIONS: readonly Omit<RangePreset, 'weights' | 'secondaryWeights'>[] = [
  {
    id: 'btn-open-45',
    name: 'BTN Open 45%',
    description: 'Button open range targeting roughly 45% of hands.',
    rangeText: BTN_OPEN_TEXT,
  },
  {
    id: 'bb-defend-vs-btn',
    name: 'BB Defend vs BTN',
    description: 'Big-blind defend range against a button open.',
    rangeText: BB_DEFEND_VS_BTN_TEXT,
  },
  {
    id: 'co-open-28',
    name: 'CO Open 28%',
    description: 'Cutoff open range targeting roughly 28% of hands.',
    rangeText: CO_OPEN_TEXT,
  },
  {
    id: 'sng-15bb-jam-call',
    name: '15bb SnG Jam/Call',
    description: '15bb sit-and-go jam range and call range.',
    rangeText: SNG_15BB_JAM_TEXT,
    secondaryRangeText: SNG_15BB_CALL_TEXT,
  },
];

const RANGE_PRESETS: readonly RangePreset[] = PRESET_DEFINITIONS.map((definition) => {
  const weights = parseRangeText(definition.rangeText);
  if (definition.secondaryRangeText === undefined) {
    return { ...definition, weights };
  }
  return {
    ...definition,
    weights,
    secondaryWeights: parseRangeText(definition.secondaryRangeText),
  };
});

export function getRangePresets(): readonly RangePreset[] {
  return RANGE_PRESETS;
}

export function getRangePreset(id: string): RangePreset | undefined {
  return RANGE_PRESETS.find((preset) => preset.id === id);
}

export const RANGE_PRESET_IDS = {
  btnOpen45: 'btn-open-45',
  bbDefendVsBtn: 'bb-defend-vs-btn',
  coOpen28: 'co-open-28',
  sng15bbJamCall: 'sng-15bb-jam-call',
} as const;

export const TOURNAMENT_RANGE_PRESETS = RANGE_PRESETS;

export const BTN_OPEN_45_PRESET = getRequiredPreset('btn-open-45');
export const BB_DEFEND_VS_BTN_PRESET = getRequiredPreset('bb-defend-vs-btn');
export const CO_OPEN_28_PRESET = getRequiredPreset('co-open-28');
export const SNG_15BB_JAM_CALL_PRESET = getRequiredPreset('sng-15bb-jam-call');

function getRequiredPreset(id: string): RangePreset {
  const preset = getRangePreset(id);
  if (preset === undefined) {
    throw new RangeError(`Missing range preset: ${id}`);
  }
  return preset;
}

function parseWeight(rawWeight: string, token: string, input: string): number {
  const trimmed = rawWeight.trim();
  if (!trimmed) {
    throw new RangeParseError(`Missing weight in token: ${token}`, input);
  }
  const weight = Number(trimmed);
  if (!Number.isFinite(weight)) {
    throw new RangeParseError(`Invalid weight in token: ${token}`, input);
  }
  return clampWeight(weight);
}

function clampWeight(weight: number): number {
  if (!Number.isFinite(weight)) {
    throw new RangeError(`Invalid range weight: ${weight}`);
  }
  if (weight <= 0) {
    return 0;
  }
  if (weight >= 1) {
    return 1;
  }
  return weight;
}

function formatWeight(weight: number): string {
  // Avoid floating-point noise while keeping compact, readable output.
  const rounded = Math.round(weight * 10000) / 10000;
  return String(rounded);
}

function cardIntFor(rank: RankChar, suit: number): number {
  const suitChar = (['c', 'd', 'h', 's'] as const)[suit];
  if (suitChar === undefined) {
    throw new RangeError(`Invalid suit index: ${suit}`);
  }
  return cardToInt(rank, suitChar);
}

function makeCombo(handClass: string, card1: number, card2: number): Combo {
  const card1Info = cardInfo(card1);
  const card2Info = cardInfo(card2);
  return {
    handClass,
    card1,
    card2,
    card1Code: card1Info,
    card2Code: card2Info,
  };
}

function cardInfo(cardInt: number): string {
  // Importing intToCard directly is avoided only to keep the combo helper
  // compact; the canonical formatting is derived from the same indexing.
  const rankValue = Math.floor(cardInt / SUIT_COUNT) + 2;
  const suitValue = cardInt % SUIT_COUNT;
  const rank = RANK_CHARS[rankValue - 2];
  const suit = ['c', 'd', 'h', 's'][suitValue];
  return `${rank}${suit}`;
}

function toDeadCardSet(deadCards: Iterable<string | number>): Set<number> {
  const dead = new Set<number>();
  for (const card of deadCards) {
    if (typeof card === 'number') {
      if (!Number.isInteger(card) || card < 0 || card >= DECK_SIZE) {
        throw new RangeError(`Invalid card index: ${card}`);
      }
      dead.add(card);
    } else {
      const raw = card.trim();
      if (raw.length !== 2) {
        throw new RangeError(`Invalid card code: ${card}`);
      }
      const rank = raw[0].toUpperCase();
      const suit = raw[1].toLowerCase();
      dead.add(cardToInt(rank, suit));
    }
  }
  return dead;
}
