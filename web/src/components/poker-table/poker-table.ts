/**
 * Shared Poker Table component for the GTO trainer.
 *
 * Renders a compact dark-felt table matching web/src/styles/tokens.css:
 * - Villain top seat with OOP/IP badge and hidden card backs until showdown
 * - Center pot/street/board (4-color suits) and action breadcrumb
 * - Hero bottom seat with prominent hole cards
 *
 * Consumes the verified trainerEngine.ts types/API.
 */

import {
  formatActionName,
  parseBoardInts,
  streetFromBoardCount,
  type ActiveRole,
  type ServerPlayer,
  type Street,
  type TrainerHandState,
} from '../../lib/trainerEngine.ts';
import { intToCard, SUIT_SYMBOLS, type SuitChar } from '../../lib/cards.ts';
import templateHtml from './poker-table.html?raw';
import './poker-table.css';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface BreadcrumbEntry {
  actor: 'hero' | 'villain' | 'board';
  label: string;
}

export interface PokerTableState {
  heroCards: readonly (number | string)[];
  villainCards: readonly (number | string)[];
  board: readonly (number | string)[] | string;
  potBB?: number;
  street?: Street | string;
  heroRole?: ActiveRole;
  villainRole?: ActiveRole;
  heroName?: string;
  villainName?: string;
  /** Reveal Villain hole cards (e.g. at showdown). */
  revealVillain?: boolean;
  breadcrumb?: readonly BreadcrumbEntry[];
}

export interface PokerTableOptions extends Partial<PokerTableState> {
  /** Optional host to mount into immediately. */
  mount?: HTMLElement;
}

export interface PokerTableController {
  readonly element: HTMLElement;
  /** Update any subset of table state and re-render. */
  setState: (patch: Partial<PokerTableState>) => void;
  /** Render a full trainer hand state from trainerEngine. */
  setHandState: (
    hand: TrainerHandState,
    extras?: { potBB?: number; revealVillain?: boolean; breadcrumb?: readonly BreadcrumbEntry[] },
  ) => void;
  /** Reveal or hide Villain's hole cards. */
  setRevealVillain: (reveal: boolean) => void;
  /** Append an action breadcrumb entry. */
  pushBreadcrumb: (entry: BreadcrumbEntry) => void;
  /** Clear the action breadcrumb. */
  clearBreadcrumb: () => void;
  /** Current table state. */
  getState: () => PokerTableState;
  /** Re-render from current state. */
  render: () => void;
  /** Remove listeners and DOM. */
  destroy: () => void;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const STREET_LABELS: Readonly<Record<string, string>> = {
  preflop: 'Preflop',
  flop: 'Flop',
  turn: 'Turn',
  river: 'River',
};

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function normalizeCardInts(cards: readonly (number | string)[] | undefined): number[] {
  if (!cards) return [];
  const result: number[] = [];
  for (const card of cards) {
    if (typeof card === 'number' && Number.isInteger(card) && card >= 0 && card < 52) {
      result.push(card);
    } else if (typeof card === 'string') {
      const parsed = parseBoardInts(card);
      if (parsed.length === 1) result.push(parsed[0]);
    }
  }
  return result;
}

function normalizeBoard(board: readonly (number | string)[] | string | undefined): number[] {
  if (!board) return [];
  if (typeof board === 'string') return parseBoardInts(board);
  return normalizeCardInts(board);
}

function roleLabel(role: ActiveRole | undefined, fallback: ActiveRole): string {
  return (role ?? fallback).toUpperCase();
}

function cardFaceHtml(cardInt: number): string {
  const card = intToCard(cardInt);
  const suit = card.suit as SuitChar;
  const glyph = SUIT_SYMBOLS[suit];
  const aria = `${card.rank} of ${suitName(suit)}`;
  return `
    <span class="poker-table__card poker-table__card--${suit}" data-card-code="${escapeAttr(card.code)}" aria-label="${escapeAttr(aria)}">
      <span class="poker-table__card-rank">${card.rank}</span>
      <span class="poker-table__card-suit" aria-hidden="true">${glyph}</span>
    </span>
  `;
}

function suitName(suit: SuitChar): string {
  switch (suit) {
    case 's':
      return 'spades';
    case 'h':
      return 'hearts';
    case 'd':
      return 'diamonds';
    default:
      return 'clubs';
  }
}

function cardBackHtml(): string {
  return '<span class="poker-table__card poker-table__card--back" aria-label="Hidden card" aria-hidden="true"></span>';
}

function cardEmptyHtml(): string {
  return '<span class="poker-table__card poker-table__card--empty" aria-hidden="true"></span>';
}

function renderCardRow(cards: readonly number[], hidden: boolean, placeholders: number): string {
  const parts: string[] = [];
  for (let i = 0; i < cards.length; i += 1) {
    parts.push(hidden ? cardBackHtml() : cardFaceHtml(cards[i]));
  }
  for (let i = cards.length; i < placeholders; i += 1) {
    parts.push(cardEmptyHtml());
  }
  return parts.join('');
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createPokerTable(options: PokerTableOptions = {}): PokerTableController {
  const template = document.createElement('template');
  template.innerHTML = templateHtml.trim();
  const element = template.content.firstElementChild as HTMLElement | null;
  if (!element) {
    throw new Error('Poker table template is empty');
  }

  const villainNameEl = element.querySelector<HTMLElement>('[data-villain-name]');
  const villainBadgeEl = element.querySelector<HTMLElement>('[data-villain-badge]');
  const villainCardsEl = element.querySelector<HTMLElement>('[data-villain-cards]');
  const heroNameEl = element.querySelector<HTMLElement>('[data-hero-name]');
  const heroBadgeEl = element.querySelector<HTMLElement>('[data-hero-badge]');
  const heroCardsEl = element.querySelector<HTMLElement>('[data-hero-cards]');
  const streetEl = element.querySelector<HTMLElement>('[data-street]');
  const potEl = element.querySelector<HTMLElement>('[data-pot]');
  const boardEl = element.querySelector<HTMLElement>('[data-board]');
  const breadcrumbEl = element.querySelector<HTMLElement>('[data-breadcrumb]');

  if (
    !villainNameEl ||
    !villainBadgeEl ||
    !villainCardsEl ||
    !heroNameEl ||
    !heroBadgeEl ||
    !heroCardsEl ||
    !streetEl ||
    !potEl ||
    !boardEl ||
    !breadcrumbEl
  ) {
    throw new Error('Poker table template is missing required regions');
  }

  let state: PokerTableState = {
    heroCards: normalizeCardInts(options.heroCards),
    villainCards: normalizeCardInts(options.villainCards),
    board: normalizeBoard(options.board),
    potBB: options.potBB ?? 0,
    street: options.street,
    heroRole: options.heroRole ?? 'ip',
    villainRole: options.villainRole ?? 'oop',
    heroName: options.heroName ?? 'Hero',
    villainName: options.villainName ?? 'Villain',
    revealVillain: options.revealVillain ?? false,
    breadcrumb: options.breadcrumb ? [...options.breadcrumb] : [],
  };

  const formatPot = (potBB: number | undefined): string => {
    const safe = Number.isFinite(potBB) ? Math.max(0, potBB as number) : 0;
    const rounded = Math.round(safe * 100) / 100;
    const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
    return `Pot ${text} BB`;
  };

  const renderBreadcrumb = (): void => {
    const entries = state.breadcrumb ?? [];
    if (entries.length === 0) {
      breadcrumbEl.innerHTML = '<span class="poker-table__breadcrumb-empty">No actions yet</span>';
      return;
    }
    breadcrumbEl.innerHTML = entries
      .map((entry) => {
        const actorLabel =
          entry.actor === 'hero' ? 'Hero' : entry.actor === 'villain' ? 'Villain' : 'Board';
        const cls = `poker-table__crumb${entry.actor === 'hero' ? ' poker-table__crumb--hero' : ''}`;
        return `<span class="${cls}" data-crumb-actor="${entry.actor}"><span class="poker-table__crumb-actor">${escapeAttr(actorLabel)}</span><span>${escapeAttr(entry.label)}</span></span>`;
      })
      .join('');
  };

  const render = (): void => {
    const heroCards = normalizeCardInts(state.heroCards);
    const villainCards = normalizeCardInts(state.villainCards);
    const board = normalizeBoard(state.board);

    const heroRole = state.heroRole ?? 'ip';
    const villainRole = state.villainRole ?? 'oop';

    villainNameEl.textContent = state.villainName ?? 'Villain';
    villainBadgeEl.textContent = roleLabel(villainRole, 'oop');
    heroNameEl.textContent = state.heroName ?? 'Hero';
    heroBadgeEl.textContent = roleLabel(heroRole, 'ip');

    const reveal = state.revealVillain === true;
    villainCardsEl.innerHTML = renderCardRow(villainCards, !reveal, 2);
    villainCardsEl.dataset.revealed = reveal ? 'true' : 'false';

    heroCardsEl.innerHTML = renderCardRow(heroCards, false, 2);

    const streetKey =
      typeof state.street === 'string'
        ? state.street.toLowerCase()
        : streetFromBoardCount(board.length);
    streetEl.textContent = STREET_LABELS[streetKey] ?? streetKey;
    potEl.textContent = formatPot(state.potBB);

    boardEl.innerHTML = board.length > 0 ? board.map((card) => cardFaceHtml(card)).join('') : '<span class="poker-table__breadcrumb-empty">No board</span>';

    renderBreadcrumb();
  };

  const setState = (patch: Partial<PokerTableState>): void => {
    state = { ...state, ...patch };
    render();
  };

  const setHandState: PokerTableController['setHandState'] = (hand, extras) => {
    state = {
      ...state,
      heroCards: hand.heroCards,
      villainCards: hand.villainCards,
      board: hand.board,
      heroRole: hand.role,
      villainRole: hand.role === 'ip' ? 'oop' : 'ip',
      revealVillain: extras?.revealVillain ?? state.revealVillain ?? false,
      potBB: extras?.potBB ?? state.potBB,
      breadcrumb: extras?.breadcrumb ? [...extras.breadcrumb] : state.breadcrumb,
    };
    render();
  };

  const setRevealVillain = (reveal: boolean): void => {
    state = { ...state, revealVillain: reveal };
    render();
  };

  const pushBreadcrumb = (entry: BreadcrumbEntry): void => {
    const next = [...(state.breadcrumb ?? []), entry];
    state = { ...state, breadcrumb: next };
    render();
  };

  const clearBreadcrumb = (): void => {
    state = { ...state, breadcrumb: [] };
    render();
  };

  render();

  if (options.mount) {
    options.mount.appendChild(element);
  }

  return {
    element,
    setState,
    setHandState,
    setRevealVillain,
    pushBreadcrumb,
    clearBreadcrumb,
    getState: () => state,
    render,
    destroy: () => {
      element.remove();
    },
  };
}

/** Format a breadcrumb entry from an action name and player role. */
export function breadcrumbFromAction(
  actor: 'hero' | 'villain',
  action: Parameters<typeof formatActionName>[0],
): BreadcrumbEntry {
  return { actor, label: formatActionName(action) };
}

export type { ServerPlayer };
export default createPokerTable;
