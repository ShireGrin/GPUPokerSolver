/**
 * Hold'em hand category classification for the strategy explorer.
 *
 * Pure TypeScript port of the 19 categories implemented in
 * `src/ui/strategyexplorer.cpp` (StrategyExplorer::comboMatchesCategory).
 * Card integers follow the solver convention:
 *   cardInt = (rank - 2) * 4 + suit
 * with ranks 2..14 and suits 0..3 (c, d, h, s).
 */

import { parseCard } from './cards';

export const HAND_CATEGORIES = [
  'Top Pair',
  'Second Pair',
  'Third Pair',
  'Overpair',
  'PP < Top Card',
  'PP < 2nd Card',
  'Underpair',
  'Two Pair',
  'Quads',
  'Full House',
  'Flush',
  'Straight',
  'Trips/Set',
  'Flush Draw',
  'Combo Draw',
  'Straight Draw (8+ outs)',
  'Straight Draw (4 outs)',
  'Ace High',
  'King High',
] as const;

export type HandCategory = (typeof HAND_CATEGORIES)[number];

interface ParsedCombo {
  card1: number;
  card2: number;
}

function parseComboInts(combo: string): ParsedCombo | null {
  const trimmed = combo.trim();
  if (trimmed.length < 4) return null;
  try {
    const first = parseCard(trimmed.slice(0, 2));
    const second = parseCard(trimmed.slice(2, 4));
    return { card1: first.index, card2: second.index };
  } catch {
    return null;
  }
}

function cardRank(cardInt: number): number {
  return Math.floor(cardInt / 4) + 2;
}

function cardSuit(cardInt: number): number {
  return cardInt % 4;
}

function parseBoardCardInts(boardCards: readonly (string | number)[]): number[] {
  const result: number[] = [];
  for (const entry of boardCards) {
    if (typeof entry === 'number') {
      if (Number.isInteger(entry) && entry >= 0 && entry < 52) {
        result.push(entry);
      }
      continue;
    }
    const trimmed = entry.trim();
    if (!trimmed) continue;
    try {
      result.push(parseCard(trimmed).index);
    } catch {
      // Ignore malformed board entries rather than throwing.
    }
  }
  return result;
}

function countStraightOuts(
  allRanks: readonly number[],
  usedCards: ReadonlySet<number>,
): number {
  const haveRanks = new Set(allRanks);
  let outs = 0;

  for (let tryRank = 2; tryRank <= 14; tryRank += 1) {
    if (haveRanks.has(tryRank)) continue;

    const tempRanks = new Set(haveRanks);
    tempRanks.add(tryRank);

    let hasStraight = false;
    if (
      tempRanks.has(14) &&
      tempRanks.has(2) &&
      tempRanks.has(3) &&
      tempRanks.has(4) &&
      tempRanks.has(5)
    ) {
      hasStraight = true;
    }
    if (!hasStraight) {
      for (let low = 2; low <= 10; low += 1) {
        let allPresent = true;
        for (let k = 0; k < 5; k += 1) {
          if (!tempRanks.has(low + k)) {
            allPresent = false;
            break;
          }
        }
        if (allPresent) {
          hasStraight = true;
          break;
        }
      }
    }

    if (hasStraight) {
      for (let suit = 0; suit < 4; suit += 1) {
        const candidateCard = (tryRank - 2) * 4 + suit;
        if (!usedCards.has(candidateCard)) {
          outs += 1;
        }
      }
    }
  }

  return outs;
}

function hasMadeStraight(allRanks: readonly number[]): boolean {
  const haveRanks = new Set(allRanks);
  if (
    haveRanks.has(14) &&
    haveRanks.has(2) &&
    haveRanks.has(3) &&
    haveRanks.has(4) &&
    haveRanks.has(5)
  ) {
    return true;
  }
  for (let low = 2; low <= 10; low += 1) {
    let allPresent = true;
    for (let k = 0; k < 5; k += 1) {
      if (!haveRanks.has(low + k)) {
        allPresent = false;
        break;
      }
    }
    if (allPresent) return true;
  }
  return false;
}

function hasMadeFlush(allSuits: readonly number[]): boolean {
  const suitCount = [0, 0, 0, 0];
  for (const suit of allSuits) suitCount[suit] += 1;
  return suitCount[0] >= 5 || suitCount[1] >= 5 || suitCount[2] >= 5 || suitCount[3] >= 5;
}

function hasFlushDraw(
  allSuits: readonly number[],
  suit1: number,
  suit2: number,
): boolean {
  if (hasMadeFlush(allSuits)) return false;
  const suitCount = [0, 0, 0, 0];
  for (const suit of allSuits) suitCount[suit] += 1;
  for (let suit = 0; suit < 4; suit += 1) {
    if (suitCount[suit] === 4 && (suit1 === suit || suit2 === suit)) {
      return true;
    }
  }
  return false;
}

/**
 * Return true when the given hole-card combo matches a Hold'em category.
 *
 * `boardCards` may contain card codes ("As") or numeric card indexes; both
 * 0/3/4/5-card boards are supported and evaluated with the same semantics as the
 * Qt strategy explorer.
 */
export function comboMatchesCategory(
  combo: string,
  boardCards: readonly (string | number)[],
  category: HandCategory | string,
): boolean {
  const parsed = parseComboInts(combo);
  if (!parsed) return false;

  const { card1, card2 } = parsed;
  const rank1 = cardRank(card1);
  const suit1 = cardSuit(card1);
  const rank2 = cardRank(card2);
  const suit2 = cardSuit(card2);

  const boardCardInts = parseBoardCardInts(boardCards);
  const boardRanks: number[] = [];
  const boardSuits: number[] = [];
  for (const boardCard of boardCardInts) {
    boardRanks.push(cardRank(boardCard));
    boardSuits.push(cardSuit(boardCard));
  }

  const allRanks = [...boardRanks, rank1, rank2];
  const allSuits = [...boardSuits, suit1, suit2];

  const sortedBoardRanks = [...boardRanks].sort((a, b) => b - a);
  const uniqueBoardRanks: number[] = [];
  for (const rank of sortedBoardRanks) {
    if (uniqueBoardRanks.length === 0 || uniqueBoardRanks[uniqueBoardRanks.length - 1] !== rank) {
      uniqueBoardRanks.push(rank);
    }
  }

  const pairsWithRank = (targetRank: number): boolean => {
    if (!boardRanks.includes(targetRank)) return false;
    return rank1 === targetRank || rank2 === targetRank;
  };

  const usedCards = new Set<number>(boardCardInts);
  usedCards.add(card1);
  usedCards.add(card2);

  const rankCounts = new Map<number, number>();
  for (const rank of allRanks) {
    rankCounts.set(rank, (rankCounts.get(rank) ?? 0) + 1);
  }

  let pairCount = 0;
  let tripsCount = 0;
  let quadsCount = 0;
  for (const count of rankCounts.values()) {
    if (count === 2) pairCount += 1;
    else if (count === 3) tripsCount += 1;
    else if (count === 4) quadsCount += 1;
  }

  const madeFlush = hasMadeFlush(allSuits);
  const madeStraight = hasMadeStraight(allRanks);

  const isQuads = quadsCount > 0;
  const isFullHouse = !isQuads && (tripsCount >= 2 || (tripsCount === 1 && pairCount >= 1));
  const isFlush = !isQuads && !isFullHouse && madeFlush;
  const isStraight = !isQuads && !isFullHouse && !isFlush && madeStraight;
  const isTripsOrSet = !isQuads && !isFullHouse && !isFlush && !isStraight && tripsCount >= 1;

  const isStrongHand = isQuads || isFullHouse || isFlush || isStraight || isTripsOrSet;

  let matchesTopPair = false;
  let matchesSecondPair = false;
  let matchesThirdPair = false;
  let matchesOverpair = false;
  let matchesPPBelowTop = false;
  let matchesPPBelowSecond = false;
  let matchesUnderpair = false;
  let matchesTwoPair = false;

  if (!isStrongHand) {
    if (rank1 !== rank2) {
      const pair1 = boardRanks.includes(rank1);
      const pair2 = boardRanks.includes(rank2);
      if (pair1 && pair2) {
        matchesTwoPair = true;
      } else if (uniqueBoardRanks.length >= 1 && pairsWithRank(uniqueBoardRanks[0])) {
        matchesTopPair = true;
      } else if (uniqueBoardRanks.length >= 2 && pairsWithRank(uniqueBoardRanks[1])) {
        matchesSecondPair = true;
      } else if (uniqueBoardRanks.length >= 3 && pairsWithRank(uniqueBoardRanks[2])) {
        matchesThirdPair = true;
      }
    } else if (uniqueBoardRanks.length >= 1 && rank1 > uniqueBoardRanks[0]) {
      matchesOverpair = true;
    } else if (uniqueBoardRanks.length >= 2 && rank1 > uniqueBoardRanks[1]) {
      matchesPPBelowTop = true;
    } else if (uniqueBoardRanks.length >= 3 && rank1 > uniqueBoardRanks[2]) {
      matchesPPBelowSecond = true;
    } else {
      matchesUnderpair = true;
    }
  }

  let matchesAceHigh = false;
  let matchesKingHigh = false;
  if (
    !isStrongHand &&
    !matchesTwoPair &&
    !matchesTopPair &&
    !matchesSecondPair &&
    !matchesThirdPair &&
    !matchesOverpair &&
    rank1 !== rank2
  ) {
    const pairsBoard = boardRanks.some((br) => br === rank1 || br === rank2);
    if (!pairsBoard) {
      const highCard = Math.max(rank1, rank2);
      if (highCard === 14) matchesAceHigh = true;
      else if (highCard === 13) matchesKingHigh = true;
    }
  }

  switch (category) {
    case 'Quads':
      return isQuads;
    case 'Full House':
      return isFullHouse;
    case 'Flush':
      return isFlush;
    case 'Straight':
      return isStraight;
    case 'Trips/Set':
      return isTripsOrSet;
    case 'Top Pair':
      return matchesTopPair;
    case 'Second Pair':
      return matchesSecondPair;
    case 'Third Pair':
      return matchesThirdPair;
    case 'Overpair':
      return matchesOverpair;
    case 'PP < Top Card':
      return matchesPPBelowTop;
    case 'PP < 2nd Card':
      return matchesPPBelowSecond;
    case 'Underpair':
      return matchesUnderpair;
    case 'Two Pair':
      return matchesTwoPair;
    case 'Flush Draw':
      return hasFlushDraw(allSuits, suit1, suit2);
    case 'Combo Draw':
      return hasFlushDraw(allSuits, suit1, suit2) && countStraightOuts(allRanks, usedCards) >= 4;
    case 'Straight Draw (8+ outs)': {
      if (madeStraight || madeFlush) return false;
      return countStraightOuts(allRanks, usedCards) >= 8;
    }
    case 'Straight Draw (4 outs)': {
      if (madeStraight || madeFlush) return false;
      const outs = countStraightOuts(allRanks, usedCards);
      return outs >= 4 && outs < 8;
    }
    case 'Ace High':
      return matchesAceHigh;
    case 'King High':
      return matchesKingHigh;
    default:
      return false;
  }
}

/**
 * Filter a list of combo strings (e.g. "AhKs") to those matching the category.
 */
export function getMatchingCombos(
  combos: readonly string[],
  boardCards: readonly (string | number)[],
  category: HandCategory | string,
): string[] {
  return combos.filter((combo) => comboMatchesCategory(combo, boardCards, category));
}
