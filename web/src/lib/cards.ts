/**
 * Card and board utilities for the poker solver web client.
 *
 * Card indexing matches the solver core:
 *   cardInt = (rankVal - 2) * 4 + suitVal
 * with ranks 2..9, T=10, J=11, Q=12, K=13, A=14 and suits c=0, d=1, h=2, s=3.
 * The resulting index range is 0..51.
 */

export const RANK_VALUES = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14] as const;
export type RankValue = (typeof RANK_VALUES)[number];

export const RANK_CHARS = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'] as const;
export type RankChar = (typeof RANK_CHARS)[number];

export const SUIT_CHARS = ['c', 'd', 'h', 's'] as const;
export type SuitChar = (typeof SUIT_CHARS)[number];

export const SUIT_SYMBOLS: Readonly<Record<SuitChar, string>> = {
  c: '\u2663', // ♣
  d: '\u2666', // ♦
  h: '\u2665', // ♥
  s: '\u2660', // ♠
};

export const SUIT_NAMES: Readonly<Record<SuitChar, string>> = {
  c: 'clubs',
  d: 'diamonds',
  h: 'hearts',
  s: 'spades',
};

export const DECK_SIZE = 52;
export const RANK_COUNT = 13;
export const SUIT_COUNT = 4;
export const MAX_BOARD_CARDS = 5;

export interface Card {
  /** Canonical two-character representation, e.g. "As" or "Td". */
  readonly code: string;
  readonly rank: RankChar;
  readonly rankValue: RankValue;
  readonly suit: SuitChar;
  /** Solver card index in 0..51. */
  readonly index: number;
}

export interface ParseBoardOptions {
  /** Maximum number of cards allowed (default 5). */
  maxCards?: number;
  /** Reject duplicate cards (default true). */
  rejectDuplicates?: boolean;
}

export class CardParseError extends Error {
  readonly input: string;

  constructor(message: string, input: string) {
    super(message);
    this.name = 'CardParseError';
    this.input = input;
  }
}

const RANK_VALUE_BY_CHAR: ReadonlyMap<string, RankValue> = new Map(
  RANK_CHARS.map((char, index) => [char, RANK_VALUES[index]]),
);

const SUIT_VALUE_BY_CHAR: ReadonlyMap<string, number> = new Map(
  SUIT_CHARS.map((char, index) => [char, index]),
);

const CARD_BY_INDEX: readonly Card[] = buildDeck();

export function isValidRankValue(value: number): value is RankValue {
  return Number.isInteger(value) && value >= 2 && value <= 14;
}

export function isValidSuitValue(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 3;
}

export function isValidCardInt(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value < DECK_SIZE;
}

export function rankValueToChar(rankValue: number): RankChar {
  if (!isValidRankValue(rankValue)) {
    throw new RangeError(`Invalid rank value: ${rankValue}`);
  }
  return RANK_CHARS[rankValue - 2];
}

export function rankCharToValue(rank: string): RankValue {
  const normalized = normalizeRankChar(rank);
  const value = RANK_VALUE_BY_CHAR.get(normalized);
  if (value === undefined) {
    throw new CardParseError(`Invalid rank: ${rank}`, rank);
  }
  return value;
}

export function suitCharToValue(suit: string): number {
  const normalized = normalizeSuitChar(suit);
  const value = SUIT_VALUE_BY_CHAR.get(normalized);
  if (value === undefined) {
    throw new CardParseError(`Invalid suit: ${suit}`, suit);
  }
  return value;
}

export function suitValueToChar(suitValue: number): SuitChar {
  if (!isValidSuitValue(suitValue)) {
    throw new RangeError(`Invalid suit value: ${suitValue}`);
  }
  return SUIT_CHARS[suitValue];
}

export function cardToInt(rank: RankChar | string, suit: SuitChar | string): number {
  const rankValue = rankCharToValue(rank);
  const suitValue = suitCharToValue(suit);
  return (rankValue - 2) * SUIT_COUNT + suitValue;
}

export function intToCard(cardInt: number): Card {
  if (!isValidCardInt(cardInt)) {
    throw new RangeError(`Invalid card index: ${cardInt}`);
  }
  return CARD_BY_INDEX[cardInt];
}

export function formatCard(rank: RankChar | string, suit: SuitChar | string): string {
  return `${normalizeRankChar(rank)}${normalizeSuitChar(suit)}`;
}

export function formatCardInt(cardInt: number): string {
  return intToCard(cardInt).code;
}

export function parseCard(input: string): Card {
  const raw = input.trim();
  if (raw.length !== 2) {
    throw new CardParseError(`Card must be two characters: ${input}`, input);
  }
  const rank = normalizeRankChar(raw[0]);
  const suit = normalizeSuitChar(raw[1]);
  const rankValue = RANK_VALUE_BY_CHAR.get(rank);
  const suitValue = SUIT_VALUE_BY_CHAR.get(suit);
  if (rankValue === undefined || suitValue === undefined) {
    throw new CardParseError(`Invalid card: ${input}`, input);
  }
  return intToCard((rankValue - 2) * SUIT_COUNT + suitValue);
}

export function parseCardInt(input: string): number {
  return parseCard(input).index;
}

export function tryParseCard(input: string): Card | null {
  try {
    return parseCard(input);
  } catch {
    return null;
  }
}

/**
 * Human-friendly display symbols, e.g. "As" -> "A♠", "Td" -> "T♦".
 * Accepts card codes or card indexes.
 */
export function cardDisplaySymbol(card: string | number): string {
  const parsed = typeof card === 'number' ? intToCard(card) : parseCard(card);
  return `${parsed.rank}${SUIT_SYMBOLS[parsed.suit]}`;
}

/**
 * Colored display symbols suitable for light-background UIs.
 */
export function cardDisplaySymbolColored(card: string | number): { text: string; isRed: boolean; suitSymbol: string } {
  const parsed = typeof card === 'number' ? intToCard(card) : parseCard(card);
  return {
    text: `${parsed.rank}${SUIT_SYMBOLS[parsed.suit]}`,
    isRed: parsed.suit === 'd' || parsed.suit === 'h',
    suitSymbol: SUIT_SYMBOLS[parsed.suit],
  };
}

export function getAllCards(): readonly Card[] {
  return CARD_BY_INDEX;
}

export function getAllCardInts(): readonly number[] {
  return ALL_CARD_INTS;
}

/**
 * Parse a comma-separated board string such as "Qs,Jh,2h,7c".
 * Whitespace around commas is ignored. Empty input yields an empty board.
 */
export function parseBoard(text: string, options: ParseBoardOptions = {}): Card[] {
  const maxCards = options.maxCards ?? MAX_BOARD_CARDS;
  const rejectDuplicates = options.rejectDuplicates ?? true;
  const trimmed = text.trim();
  if (!trimmed) {
    return [];
  }
  const parts = trimmed.split(',').map((part) => part.trim());
  if (parts.length > maxCards) {
    throw new CardParseError(`Board has ${parts.length} cards; maximum is ${maxCards}`, text);
  }
  const seen = new Set<number>();
  const cards: Card[] = [];
  for (const part of parts) {
    if (!part) {
      throw new CardParseError(`Empty board entry in: ${text}`, text);
    }
    const card = parseCard(part);
    if (rejectDuplicates && seen.has(card.index)) {
      throw new CardParseError(`Duplicate board card: ${card.code}`, text);
    }
    seen.add(card.index);
    cards.push(card);
  }
  return cards;
}

export function parseBoardInts(text: string, options: ParseBoardOptions = {}): number[] {
  return parseBoard(text, options).map((card) => card.index);
}

export function tryParseBoard(text: string, options: ParseBoardOptions = {}): Card[] | null {
  try {
    return parseBoard(text, options);
  } catch {
    return null;
  }
}

export function formatBoard(cards: readonly (Card | string | number)[]): string {
  return cards.map((card) => {
    if (typeof card === 'number') {
      return formatCardInt(card);
    }
    if (typeof card === 'string') {
      return parseCard(card).code;
    }
    return card.code;
  }).join(',');
}

export function formatBoardInts(cardInts: readonly number[]): string {
  return cardInts.map(formatCardInt).join(',');
}

export function boardDisplaySymbols(text: string, options: ParseBoardOptions = {}): string[] {
  return parseBoard(text, options).map((card) => cardDisplaySymbol(card.code));
}

/**
 * Return the 52-card indexes that remain after removing dead cards.
 * Dead cards may be provided as card codes or numeric card indexes.
 */
export function getLiveCardInts(deadCards: Iterable<string | number> = []): number[] {
  const dead = toCardIntSet(deadCards);
  const live: number[] = [];
  for (let cardInt = 0; cardInt < DECK_SIZE; cardInt += 1) {
    if (!dead.has(cardInt)) {
      live.push(cardInt);
    }
  }
  return live;
}

export function getLiveCards(deadCards: Iterable<string | number> = []): Card[] {
  return getLiveCardInts(deadCards).map(intToCard);
}

export function getDeadCardInts(deadCards: Iterable<string | number> = []): number[] {
  return [...toCardIntSet(deadCards)].sort((a, b) => a - b);
}

export function isCardDead(card: string | number, deadCards: Iterable<string | number>): boolean {
  return toCardIntSet(deadCards).has(toCardInt(card));
}

export function filterLiveCards(cards: Iterable<string | number>, deadCards: Iterable<string | number>): Card[] {
  const dead = toCardIntSet(deadCards);
  const result: Card[] = [];
  for (const card of cards) {
    const cardInt = toCardInt(card);
    if (!dead.has(cardInt)) {
      result.push(intToCard(cardInt));
    }
  }
  return result;
}

export function filterLiveCardInts(cardInts: Iterable<number>, deadCards: Iterable<string | number>): number[] {
  const dead = toCardIntSet(deadCards);
  const result: number[] = [];
  for (const cardInt of cardInts) {
    if (!isValidCardInt(cardInt)) {
      throw new RangeError(`Invalid card index: ${cardInt}`);
    }
    if (!dead.has(cardInt)) {
      result.push(cardInt);
    }
  }
  return result;
}

/**
 * Check whether two cards conflict (same card) or form a valid pair of distinct cards.
 */
export function cardsConflict(a: string | number, b: string | number): boolean {
  return toCardInt(a) === toCardInt(b);
}

function toCardInt(card: string | number): number {
  if (typeof card === 'number') {
    if (!isValidCardInt(card)) {
      throw new RangeError(`Invalid card index: ${card}`);
    }
    return card;
  }
  return parseCardInt(card);
}

function toCardIntSet(cards: Iterable<string | number>): Set<number> {
  const result = new Set<number>();
  for (const card of cards) {
    result.add(toCardInt(card));
  }
  return result;
}

function normalizeRankChar(input: string): RankChar {
  const upper = input.trim().toUpperCase();
  if (upper === '10') {
    return 'T';
  }
  if (upper.length !== 1) {
    throw new CardParseError(`Invalid rank: ${input}`, input);
  }
  const char = upper as RankChar;
  if (!RANK_VALUE_BY_CHAR.has(char)) {
    throw new CardParseError(`Invalid rank: ${input}`, input);
  }
  return char;
}

function normalizeSuitChar(input: string): SuitChar {
  const lower = input.trim().toLowerCase();
  if (lower.length !== 1) {
    throw new CardParseError(`Invalid suit: ${input}`, input);
  }
  const char = lower as SuitChar;
  if (!SUIT_VALUE_BY_CHAR.has(char)) {
    throw new CardParseError(`Invalid suit: ${input}`, input);
  }
  return char;
}

const ALL_CARD_INTS: readonly number[] = Array.from({ length: DECK_SIZE }, (_, index) => index);

function buildDeck(): Card[] {
  const deck: Card[] = [];
  for (let rankIndex = 0; rankIndex < RANK_COUNT; rankIndex += 1) {
    const rank = RANK_CHARS[rankIndex];
    const rankValue = RANK_VALUES[rankIndex];
    for (let suitIndex = 0; suitIndex < SUIT_COUNT; suitIndex += 1) {
      const suit = SUIT_CHARS[suitIndex];
      const index = (rankValue - 2) * SUIT_COUNT + suitIndex;
      deck[index] = {
        code: `${rank}${suit}`,
        rank,
        rankValue,
        suit,
        index,
      };
    }
  }
  return deck;
}
