/**
 * Shared Board Picker component.
 *
 * Renders Flop 1-3 / Turn / River slots plus a compact horizontal 4x13 deck
 * (4 suit rows x 13 rank columns, ~140px tall, four-color suits) and exposes
 * a typed board-state/event API suitable for the application shell.
 */

import {
  getAllCards,
  getLiveCards,
  parseBoard,
  type Card,
  type SuitChar,
} from '../../lib/cards.ts';
import templateHtml from './board-picker.html?raw';
import './board-picker.css';

export const BOARD_SLOT_LABELS = [
  'Flop 1',
  'Flop 2',
  'Flop 3',
  'Turn',
  'River',
] as const;

export type BoardSlotIndex = 0 | 1 | 2 | 3 | 4;

/** Ordered suit rows in the compact deck (spades, hearts, diamonds, clubs). */
export const BOARD_SUIT_ORDER: readonly SuitChar[] = ['s', 'h', 'd', 'c'];

/** Rank columns left-to-right: A..2. */
export const BOARD_RANK_ORDER = [
  'A', 'K', 'Q', 'J', 'T', '9', '8', '7', '6', '5', '4', '3', '2',
] as const;

/** Four-color suit palette (aligned with tokens.css --suit-*). */
export const BOARD_SUIT_COLOR: Readonly<Record<SuitChar, string>> = {
  s: '#e6edf3',
  h: '#f87171',
  d: '#60a5fa',
  c: '#34d399',
};

export const BOARD_SUIT_GLYPH: Readonly<Record<SuitChar, string>> = {
  s: '\u2660',
  h: '\u2665',
  d: '\u2666',
  c: '\u2663',
};

export const BOARD_SUIT_LABEL: Readonly<Record<SuitChar, string>> = {
  s: 'spades',
  h: 'hearts',
  d: 'diamonds',
  c: 'clubs',
};

export type BoardState = readonly [
  Card | null,
  Card | null,
  Card | null,
  Card | null,
  Card | null,
];

export interface BoardPickerChangeDetail {
  /** Five-slot board (Flop 1-3, Turn, River). */
  board: BoardState;
  /** Ordered codes of populated slots, e.g. ["As", "Kd"]. */
  cards: string[];
  /** Comma-joined board string compatible with solver/spot payloads. */
  boardText: string;
  /** Which slot was activated, or null when the board was cleared. */
  slot: BoardSlotIndex | null;
  /** Which card code was placed/removed, or null when the board was cleared. */
  card: string | null;
}

export type BoardPickerChangeEvent = CustomEvent<BoardPickerChangeDetail>;

export const BOARD_PICKER_EVENT = 'board-picker:change' as const;

export interface BoardPickerOptions {
  /** Initial board cards (array of Card|null or a board string like "As,Kd,2c"). */
  board?: readonly (Card | null)[] | string;
  /** Slot highlighted as the active placement target. */
  activeSlot?: BoardSlotIndex | null;
  /** Called whenever the board changes. */
  onChange?: (detail: BoardPickerChangeDetail) => void;
  /** Optional host to mount into immediately. */
  mount?: HTMLElement;
}

export interface BoardPickerController {
  readonly element: HTMLElement;
  readonly deckElement: HTMLElement;
  readonly slotsElement: HTMLElement;
  readonly clearButton: HTMLButtonElement;
  /** Current five-slot board state. */
  getBoard: () => BoardState;
  /** Populated card codes in slot order. */
  getCards: () => string[];
  /** Comma-joined board string ("As,Kd,2c"). */
  getBoardText: () => string;
  /** Active placement target slot, or null. */
  getActiveSlot: () => BoardSlotIndex | null;
  /** Replace the board from cards or a comma-separated board string. */
  setBoard: (board: readonly (Card | null)[] | string) => void;
  /** Set the active placement target slot. */
  setActiveSlot: (slot: BoardSlotIndex | null) => void;
  /** Clear all five slots. */
  clear: () => void;
  /** Re-render from current state. */
  render: () => void;
  /** Remove listeners and DOM. */
  destroy: () => void;
}

const EMPTY_BOARD: BoardState = [null, null, null, null, null];

function normalizeBoard(
  board: readonly (Card | null)[] | string | undefined,
): BoardState {
  const slots: (Card | null)[] = [null, null, null, null, null];
  if (!board) {
    return EMPTY_BOARD;
  }
  if (typeof board === 'string') {
    const trimmed = board.trim();
    if (!trimmed) {
      return EMPTY_BOARD;
    }
    try {
      const parsed = parseBoard(trimmed, { maxCards: 5 });
      parsed.forEach((card, index) => {
        slots[index] = card;
      });
    } catch {
      // Invalid board strings are ignored rather than crashing the picker.
      return EMPTY_BOARD;
    }
  } else {
    for (let index = 0; index < 5; index += 1) {
      const card = board[index];
      if (card) {
        slots[index] = card;
      }
    }
  }
  // Deduplicate defensively, keeping the earliest slot occurrence.
  const seen = new Set<string>();
  return slots.map((card) => {
    if (!card) return null;
    if (seen.has(card.code)) return null;
    seen.add(card.code);
    return card;
  }) as unknown as BoardState;
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function createBoardPicker(options: BoardPickerOptions = {}): BoardPickerController {
  const template = document.createElement('template');
  template.innerHTML = templateHtml.trim();
  const element = template.content.firstElementChild as HTMLElement | null;
  if (!element) {
    throw new Error('Board picker template is empty');
  }

  const slotsElement = element.querySelector<HTMLElement>('[data-board-slots]');
  const deckElement = element.querySelector<HTMLElement>('[data-board-deck]');
  const clearButton = element.querySelector<HTMLButtonElement>('[data-board-clear]');
  if (!slotsElement || !deckElement || !clearButton) {
    throw new Error('Board picker template is missing required regions');
  }

  let board: BoardState = normalizeBoard(options.board);
  let activeSlot: BoardSlotIndex | null = options.activeSlot ?? null;

  const allCards = getAllCards();

  const getCards = (): string[] =>
    board.filter((card): card is Card => card !== null).map((card) => card.code);

  const getBoardText = (): string => getCards().join(',');

  const emitChange = (slot: BoardSlotIndex | null, card: string | null): void => {
    const detail: BoardPickerChangeDetail = {
      board,
      cards: getCards(),
      boardText: getBoardText(),
      slot,
      card,
    };
    element.dispatchEvent(
      new CustomEvent<BoardPickerChangeDetail>(BOARD_PICKER_EVENT, {
        detail,
        bubbles: true,
        composed: true,
      }),
    );
    options.onChange?.(detail);
  };

  const occupiedCodes = (): Set<string> =>
    new Set(getCards());

  const renderSlots = (): void => {
    const slotsHtml = BOARD_SLOT_LABELS.map((label, index) => {
      const slotIndex = index as BoardSlotIndex;
      const card = board[slotIndex];
      const active = activeSlot === slotIndex;
      const filled = card !== null;
      const aria = card
        ? `${label}: ${card.rank}${BOARD_SUIT_GLYPH[card.suit]}`
        : `${label}: empty`;
      const cardHtml = card
        ? `<span class="board-picker__slot-card" style="color: ${BOARD_SUIT_COLOR[card.suit]}">${card.rank}${BOARD_SUIT_GLYPH[card.suit]}</span>`
        : '<span class="board-picker__slot-empty" aria-hidden="true">\u2014</span>';
      return `
        <button
          type="button"
          class="board-picker__slot${active ? ' is-active' : ''}${filled ? ' is-filled' : ''}"
          data-board-slot="${slotIndex}"
          aria-label="${escapeAttr(aria)}"
          title="${filled ? 'Click to clear this card' : 'Click to target this slot'}"
          aria-pressed="${active}"
        >
          <span class="board-picker__slot-label">${escapeAttr(label)}</span>
          ${cardHtml}
        </button>
      `;
    }).join('');
    slotsElement.innerHTML = slotsHtml;
  };

  const renderDeck = (): void => {
    const occupied = occupiedCodes();
    const live = new Set(getLiveCards(occupied).map((card) => card.index));
    const parts: string[] = [];

    // Header row: blank corner + 13 rank columns.
    parts.push('<span class="board-picker__rank-head" aria-hidden="true"></span>');
    for (const rank of BOARD_RANK_ORDER) {
      parts.push(`<span class="board-picker__rank-head" role="columnheader">${rank}</span>`);
    }

    // Four suit rows x thirteen rank columns.
    for (const suit of BOARD_SUIT_ORDER) {
      const glyph = BOARD_SUIT_GLYPH[suit];
      parts.push(
        `<span class="board-picker__suit-head board-picker__suit-head--${suit}" role="rowheader" aria-label="${BOARD_SUIT_LABEL[suit]}" title="${BOARD_SUIT_LABEL[suit]}">${glyph}</span>`,
      );
      for (const rank of BOARD_RANK_ORDER) {
        const card = allCards.find((item) => item.rank === rank && item.suit === suit);
        if (!card) {
          parts.push('<span></span>');
          continue;
        }
        const selected = occupied.has(card.code);
        const disabled = !live.has(card.index);
        parts.push(`
          <button
            type="button"
            class="board-picker__card board-picker__card--${suit}${selected ? ' is-selected' : ''}"
            data-card-code="${card.code}"
            data-card-index="${card.index}"
            aria-label="${card.rank} of ${BOARD_SUIT_LABEL[suit]}"
            aria-pressed="${selected}"
            ${disabled ? 'disabled' : ''}
          >
            <span class="board-picker__card-glyph" aria-hidden="true">${glyph}</span>
          </button>
        `);
      }
    }

    deckElement.innerHTML = parts.join('');
  };

  const render = (): void => {
    renderSlots();
    renderDeck();
    clearButton.disabled = getCards().length === 0;
  };

  const nextEmptySlot = (): BoardSlotIndex | null => {
    for (let index = 0; index < 5; index += 1) {
      if (!board[index]) {
        return index as BoardSlotIndex;
      }
    }
    return null;
  };

  const placeCard = (card: Card): void => {
    const occupied = occupiedCodes();
    if (occupied.has(card.code)) {
      return;
    }
    let target = activeSlot;
    if (target !== null && board[target]) {
      target = nextEmptySlot();
    }
    if (target === null) {
      target = nextEmptySlot();
    }
    if (target === null) {
      return;
    }
    const next = [...board] as (Card | null)[];
    next[target] = card;
    board = next as unknown as BoardState;
    activeSlot = getCards().length >= 3 ? null : nextEmptySlot();
    render();
    emitChange(target, card.code);
  };

  const removeCardAt = (slot: BoardSlotIndex): void => {
    const card = board[slot];
    if (!card) {
      return;
    }
    const next = [...board] as (Card | null)[];
    next[slot] = null;
    board = next as unknown as BoardState;
    activeSlot = slot;
    render();
    emitChange(slot, card.code);
  };

  const handleSlotClick = (event: Event): void => {
    const target = event.target as HTMLElement | null;
    const slotEl = target?.closest<HTMLElement>('[data-board-slot]');
    if (!slotEl) return;
    const slotIndex = Number(slotEl.dataset.boardSlot) as BoardSlotIndex;
    if (board[slotIndex]) {
      removeCardAt(slotIndex);
      return;
    }
    activeSlot = slotIndex;
    render();
  };

  const handleDeckClick = (event: Event): void => {
    const target = event.target as HTMLElement | null;
    const cardEl = target?.closest<HTMLButtonElement>('[data-card-code]');
    if (!cardEl || cardEl.disabled) return;
    const code = cardEl.dataset.cardCode;
    if (!code) return;
    const card = allCards.find((item) => item.code === code);
    if (!card) return;
    placeCard(card);
  };

  const clear = (): void => {
    board = EMPTY_BOARD;
    activeSlot = 0;
    render();
    emitChange(null, null);
  };

  const setBoard = (nextBoard: readonly (Card | null)[] | string): void => {
    board = normalizeBoard(nextBoard);
    activeSlot = getCards().length >= 3 ? null : nextEmptySlot();
    render();
  };

  const setActiveSlot = (slot: BoardSlotIndex | null): void => {
    activeSlot = slot;
    render();
  };

  slotsElement.addEventListener('click', handleSlotClick);
  deckElement.addEventListener('click', handleDeckClick);
  clearButton.addEventListener('click', clear);

  render();

  if (options.mount) {
    options.mount.appendChild(element);
  }

  return {
    element,
    deckElement,
    slotsElement,
    clearButton,
    getBoard: () => board,
    getCards,
    getBoardText,
    getActiveSlot: () => activeSlot,
    setBoard,
    setActiveSlot,
    clear,
    render,
    destroy: () => {
      slotsElement.removeEventListener('click', handleSlotClick);
      deckElement.removeEventListener('click', handleDeckClick);
      clearButton.removeEventListener('click', clear);
      element.remove();
    },
  };
}

export default createBoardPicker;
