/**
 * Strategy Explorer navigation layer for the poker solver web client.
 *
 * Renders an action-line breadcrumb and a tree navigator rooted at the solver
 * root node. Navigation fetches `/solve/node?node_id=<id>&cards=<csv>` via
 * `SolverClient`. Chance nodes open an accessible 52-card picker (dead board
 * cards excluded) and append the chosen card to `cards=` before following the
 * node's `child_node_id`.
 *
 * Consumers (heatmap, locking panel) can subscribe to selection/navigation
 * events either through the typed `onSelectionChange` option or via DOM events
 * dispatched from the component root (`strategy-explorer:selection`).
 */

import {
  SolverClient,
  type ActionNodeResponse,
  type ChanceNodeResponse,
  type NodeAction,
  type ShowdownNodeResponse,
  type SolveNodeResponse,
  type TerminalNodeResponse,
} from '../api/solverClient.ts';
import {
  cardDisplaySymbolColored,
  getLiveCards,
  parseBoard,
  tryParseBoard,
  type Card,
} from '../lib/cards.ts';

const RANKS = ['A', 'K', 'Q', 'J', 'T', '9', '8', '7', '6', '5', '4', '3', '2'] as const;
const SUITS = ['s', 'h', 'd', 'c'] as const;

const ROOT_NODE_ID = 'root';

const ROUND_LABELS: Readonly<Record<number, string>> = {
  1: 'Flop',
  2: 'Turn',
  3: 'River',
};

/** Detail payload emitted whenever the active node changes. */
export interface ExplorerSelection {
  nodeId: string;
  cards: string;
  node: SolveNodeResponse;
  playerLabel: string | null;
  roundLabel: string;
  pot: number;
  actions: ExplorerActionInfo[];
}

export interface ExplorerActionInfo {
  index: number;
  action: NodeAction;
  label: string;
  amount: number;
  childNodeId?: string;
  aggregateFrequency: number;
  aggregateFrequencyPct: string;
  isLocked: boolean;
}

/** Breadcrumb entry describing a step taken from root to the active node. */
export interface BreadcrumbEntry {
  nodeId: string;
  cards: string;
  label: string;
}

export interface StrategyExplorerOptions {
  client?: SolverClient;
  rootNodeId?: string;
  initialCards?: string;
  onSelectionChange?: (selection: ExplorerSelection) => void;
  /** Optional callback invoked when navigation fails (e.g. before a tree exists). */
  onError?: (error: unknown) => void;
}

interface CardChoice {
  nodeId: string;
  cards: string;
  childNodeId?: string;
}

export class StrategyExplorer {
  readonly element: HTMLElement;

  private readonly client: SolverClient;
  private readonly rootNodeId: string;
  private readonly onSelectionChange?: (selection: ExplorerSelection) => void;
  private readonly onError?: (error: unknown) => void;

  private cards: string;
  private currentNode: SolveNodeResponse | null = null;
  private selection: ExplorerSelection | null = null;
  private breadcrumb: BreadcrumbEntry[] = [];
  private pendingCardChoice: CardChoice | null = null;
  private loading = false;
  private errorMessage: string | null = null;
  private requestToken = 0;
  private disposed = false;

  private readonly breadcrumbEl: HTMLElement;
  private readonly statusEl: HTMLElement;
  private readonly bodyEl: HTMLElement;

  constructor(options: StrategyExplorerOptions = {}) {
    this.client = options.client ?? new SolverClient();
    this.rootNodeId = options.rootNodeId ?? ROOT_NODE_ID;
    this.cards = normalizeCards(options.initialCards ?? '');
    this.onSelectionChange = options.onSelectionChange;
    this.onError = options.onError;

    this.element = document.createElement('section');
    this.element.className = 'explorer';
    this.element.setAttribute('aria-label', 'Strategy explorer');

    const header = document.createElement('header');
    header.className = 'explorer__header';

    const title = document.createElement('h2');
    title.className = 'explorer__title';
    title.textContent = 'Strategy Explorer';

    this.breadcrumbEl = document.createElement('nav');
    this.breadcrumbEl.className = 'explorer__breadcrumb';
    this.breadcrumbEl.setAttribute('aria-label', 'Action line breadcrumb');

    header.append(title, this.breadcrumbEl);

    this.statusEl = document.createElement('div');
    this.statusEl.className = 'explorer__status';
    this.statusEl.setAttribute('role', 'status');
    this.statusEl.setAttribute('aria-live', 'polite');

    this.bodyEl = document.createElement('div');
    this.bodyEl.className = 'explorer__body';

    this.element.append(header, this.statusEl, this.bodyEl);
    this.render();
  }

  /** Mount the explorer into a host element and load the root node. */
  async mount(container: HTMLElement): Promise<void> {
    container.append(this.element);
    await this.loadRoot();
  }

  /** Fetch and render the configured root node (clearing prior path state). */
  async loadRoot(): Promise<void> {
    this.breadcrumb = [];
    this.pendingCardChoice = null;
    await this.navigate(this.rootNodeId, this.cards, false);
  }

  /** Return the current selection payload, if a node has been loaded. */
  getSelection(): ExplorerSelection | null {
    return this.selection;
  }

  /** Replace the active board cards and reload the root node. */
  async setCards(cards: string): Promise<void> {
    this.cards = normalizeCards(cards);
    await this.loadRoot();
  }

  /** Remove listeners and ignore any in-flight requests. */
  destroy(): void {
    this.disposed = true;
    this.requestToken += 1;
    this.element.remove();
  }

  private async navigate(nodeId: string, cards: string, pushBreadcrumb: boolean): Promise<void> {
    const token = ++this.requestToken;
    this.loading = true;
    this.errorMessage = null;
    this.pendingCardChoice = null;
    this.render();

    try {
      const node = await this.client.getSolveNode(nodeId, cards || undefined);
      if (this.disposed || token !== this.requestToken) {
        return;
      }
      this.currentNode = node;
      this.cards = cards;
      this.selection = buildSelection(node, nodeId, cards, this.pendingCardChoice);

      if (pushBreadcrumb) {
        this.breadcrumb.push({ nodeId, cards, label: breadcrumbLabelFor(node) });
      } else {
        this.breadcrumb = [{ nodeId, cards, label: breadcrumbLabelFor(node) }];
      }

      // Chance nodes require a card choice before a child can be fetched.
      if (node.type === 'chance') {
        this.pendingCardChoice = {
          nodeId,
          cards,
          childNodeId: node.child_node_id,
        };
      }

      this.emitSelection(this.selection);
    } catch (error) {
      if (this.disposed || token !== this.requestToken) {
        return;
      }
      this.errorMessage = formatError(error);
      this.onError?.(error);
    } finally {
      if (!this.disposed && token === this.requestToken) {
        this.loading = false;
        this.render();
      }
    }
  }

  private emitSelection(selection: ExplorerSelection): void {
    this.onSelectionChange?.(selection);
    this.element.dispatchEvent(
      new CustomEvent<ExplorerSelection>('strategy-explorer:selection', {
        bubbles: true,
        detail: selection,
      }),
    );
  }

  private async chooseCard(card: Card): Promise<void> {
    const choice = this.pendingCardChoice;
    if (!choice) {
      return;
    }
    const nextCards = appendCard(this.cards, card.code);
    this.cards = nextCards;

    // The chosen card is appended to `cards=` before fetching the child node.
    const targetNodeId = choice.childNodeId;
    if (targetNodeId) {
      await this.navigate(targetNodeId, nextCards, true);
    } else {
      // No child_node_id supplied: re-fetch the chance node with the new board.
      await this.navigate(choice.nodeId, nextCards, true);
    }
  }

  private async followAction(action: ExplorerActionInfo): Promise<void> {
    const childId = action.childNodeId;
    if (!childId) {
      return;
    }
    await this.navigate(childId, this.cards, true);
  }

  private async jumpToBreadcrumb(entry: BreadcrumbEntry): Promise<void> {
    const index = this.breadcrumb.findIndex((item) => item.nodeId === entry.nodeId && item.cards === entry.cards);
    if (index < 0) {
      return;
    }
    this.breadcrumb = this.breadcrumb.slice(0, index);
    this.cards = entry.cards;
    await this.navigate(entry.nodeId, entry.cards, true);
  }

  private render(): void {
    this.renderBreadcrumb();
    this.renderStatus();
    this.bodyEl.replaceChildren();

    if (this.loading && !this.currentNode) {
      const loading = document.createElement('p');
      loading.className = 'explorer__message';
      loading.textContent = 'Loading node\u2026';
      this.bodyEl.append(loading);
      return;
    }

    if (this.errorMessage) {
      const error = document.createElement('p');
      error.className = 'explorer__message explorer__message--error';
      error.setAttribute('role', 'alert');
      error.textContent = this.errorMessage;
      this.bodyEl.append(error);
    }

    const node = this.currentNode;
    if (!node) {
      if (!this.errorMessage) {
        const empty = document.createElement('p');
        empty.className = 'explorer__message';
        empty.textContent = 'No node loaded.';
        this.bodyEl.append(empty);
      }
      return;
    }

    const meta = document.createElement('div');
    meta.className = 'explorer__meta';
    meta.append(
      this.makeMetaChip(ROUND_LABELS[node.round] ?? `Round ${node.round}`),
      this.makeMetaChip(`Pot ${formatPot(node.pot)}`),
      this.makeMetaChip(node.type === 'action' ? playerLabel(node.player) : nodeTypeLabel(node)),
    );
    if (this.cards) {
      const boardChips = document.createElement('div');
      boardChips.className = 'explorer__board';
      for (const card of parseCardsSafe(this.cards)) {
        boardChips.append(this.makeBoardChip(card));
      }
      meta.append(boardChips);
    }
    this.bodyEl.append(meta);

    switch (node.type) {
      case 'action':
        this.bodyEl.append(this.renderActionNode(node));
        break;
      case 'chance':
        this.bodyEl.append(this.renderChanceNode(node));
        break;
      case 'showdown':
        this.bodyEl.append(this.renderTerminalLike(node, 'Showdown', 'The hand has reached showdown.'));
        break;
      case 'terminal':
        this.bodyEl.append(this.renderTerminalLike(node, 'Terminal', 'The hand has ended.'));
        break;
    }
  }

  private renderBreadcrumb(): void {
    this.breadcrumbEl.replaceChildren();
    const list = document.createElement('ol');
    list.className = 'explorer__breadcrumb-list';

    const entries = this.breadcrumb.length > 0
      ? this.breadcrumb
      : [{ nodeId: this.rootNodeId, cards: this.cards, label: 'Root' }];

    entries.forEach((entry, index) => {
      const item = document.createElement('li');
      item.className = 'explorer__breadcrumb-item';
      const isCurrent = index === entries.length - 1;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'explorer__breadcrumb-button';
      button.textContent = entry.label;
      if (isCurrent) {
        button.setAttribute('aria-current', 'page');
        button.disabled = true;
      } else {
        button.addEventListener('click', () => {
          void this.jumpToBreadcrumb(entry);
        });
      }
      item.append(button);
      list.append(item);
    });

    this.breadcrumbEl.append(list);
  }

  private renderStatus(): void {
    this.statusEl.replaceChildren();
    if (this.loading) {
      const spinner = document.createElement('span');
      spinner.className = 'explorer__spinner';
      spinner.setAttribute('aria-hidden', 'true');
      const label = document.createElement('span');
      label.textContent = 'Fetching node\u2026';
      this.statusEl.append(spinner, label);
      return;
    }
    if (this.currentNode) {
      const label = document.createElement('span');
      label.textContent = `Node ${this.currentNode.node_id} \u00b7 ${nodeTypeLabel(this.currentNode)}`;
      this.statusEl.append(label);
    }
  }

  private renderActionNode(node: ActionNodeResponse): HTMLElement {
    const wrapper = document.createElement('div');
    wrapper.className = 'explorer__actions';

    const heading = document.createElement('h3');
    heading.className = 'explorer__actions-heading';
    heading.textContent = `${playerLabel(node.player)} actions`;
    wrapper.append(heading);

    const selection = this.selection;
    const actions = selection?.actions ?? [];

    if (actions.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'explorer__message';
      empty.textContent = 'No actions available at this node.';
      wrapper.append(empty);
      return wrapper;
    }

    const list = document.createElement('ul');
    list.className = 'explorer__action-list';
    list.setAttribute('role', 'tree');
    list.setAttribute('aria-label', 'Available actions');

    for (const info of actions) {
      const item = document.createElement('li');
      item.className = 'explorer__action-item';
      item.setAttribute('role', 'none');

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'explorer__action-button';
      button.setAttribute('role', 'treeitem');
      button.disabled = !info.childNodeId || this.loading;

      const nameEl = document.createElement('span');
      nameEl.className = 'explorer__action-name';
      nameEl.textContent = info.label;

      const freqEl = document.createElement('span');
      freqEl.className = 'explorer__action-freq';
      freqEl.textContent = info.aggregateFrequencyPct;

      const bar = document.createElement('span');
      bar.className = 'explorer__action-bar';
      bar.setAttribute('aria-hidden', 'true');
      const fill = document.createElement('span');
      fill.className = 'explorer__action-bar-fill';
      fill.style.width = `${Math.max(0, Math.min(100, info.aggregateFrequency * 100)).toFixed(1)}%`;
      bar.append(fill);

      const detailEl = document.createElement('span');
      detailEl.className = 'explorer__action-detail';
      detailEl.textContent = `Pot ${formatPot(node.pot)} \u00b7 ${playerLabel(node.player)}`;

      button.append(nameEl, freqEl, bar, detailEl);
      if (info.isLocked) {
        const lockBadge = document.createElement('span');
        lockBadge.className = 'explorer__lock-badge';
        lockBadge.textContent = 'Locked';
        button.append(lockBadge);
      }

      button.addEventListener('click', () => {
        void this.followAction(info);
      });

      item.append(button);
      list.append(item);
    }

    wrapper.append(list);
    return wrapper;
  }

  private renderChanceNode(node: ChanceNodeResponse): HTMLElement {
    const wrapper = document.createElement('div');
    wrapper.className = 'explorer__chance';

    const prompt = document.createElement('p');
    prompt.className = 'explorer__chance-prompt';
    prompt.textContent = 'Choose the next board card to continue:';
    wrapper.append(prompt);

    if (!this.pendingCardChoice) {
      return wrapper;
    }

    const deadCards = parseCardsSafe(this.cards).map((card) => card.code);
    const liveCards = getLiveCards(deadCards);
    const liveByCode = new Map(liveCards.map((card) => [card.code, card]));

    const grid = document.createElement('div');
    grid.className = 'explorer__card-grid';
    grid.setAttribute('role', 'group');
    grid.setAttribute('aria-label', 'Available board cards');

    for (const rank of RANKS) {
      for (const suit of SUITS) {
        const code = `${rank}${suit}`;
        const card = liveByCode.get(code);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'explorer__card-button';
        if (!card) {
          button.classList.add('explorer__card-button--dead');
          button.disabled = true;
          button.setAttribute('aria-label', `${rank}${suit} (dead card)`);
        } else {
          const colored = cardDisplaySymbolColored(card.code);
          if (colored.isRed) {
            button.classList.add('explorer__card-button--red');
          }
          button.textContent = colored.text;
          button.setAttribute('aria-label', `Add ${colored.text} to board`);
          button.disabled = this.loading;
          button.addEventListener('click', () => {
            void this.chooseCard(card);
          });
        }
        grid.append(button);
      }
    }

    wrapper.append(grid);
    if (node.child_node_id) {
      const hint = document.createElement('p');
      hint.className = 'explorer__chance-hint';
      hint.textContent = 'Selecting a card appends it to the board and loads the child node.';
      wrapper.append(hint);
    }
    return wrapper;
  }

  private renderTerminalLike(
    node: ShowdownNodeResponse | TerminalNodeResponse,
    title: string,
    message: string,
  ): HTMLElement {
    const wrapper = document.createElement('div');
    wrapper.className = 'explorer__terminal';

    const heading = document.createElement('h3');
    heading.className = 'explorer__terminal-heading';
    heading.textContent = title;

    const detail = document.createElement('p');
    detail.className = 'explorer__terminal-message';
    detail.textContent = `${message} Pot ${formatPot(node.pot)}.`;

    wrapper.append(heading, detail);
    return wrapper;
  }

  private makeMetaChip(text: string): HTMLElement {
    const chip = document.createElement('span');
    chip.className = 'explorer__chip';
    chip.textContent = text;
    return chip;
  }

  private makeBoardChip(card: Card): HTMLElement {
    const colored = cardDisplaySymbolColored(card.code);
    const chip = document.createElement('span');
    chip.className = 'explorer__board-chip';
    if (colored.isRed) {
      chip.classList.add('explorer__board-chip--red');
    }
    chip.textContent = colored.text;
    return chip;
  }
}

function buildSelection(
  node: SolveNodeResponse,
  nodeId: string,
  cards: string,
  _pending: CardChoice | null,
): ExplorerSelection {
  const actions = node.type === 'action' ? buildActionInfos(node) : [];
  return {
    nodeId,
    cards,
    node,
    playerLabel: node.type === 'action' ? playerLabel(node.player) : null,
    roundLabel: ROUND_LABELS[node.round] ?? `Round ${node.round}`,
    pot: node.pot,
    actions,
  };
}

function buildActionInfos(node: ActionNodeResponse): ExplorerActionInfo[] {
  const combos = node.combos ?? [];
  const strategy = node.strategy;
  const comboCount = combos.length;

  return node.actions.map((action, actionIndex) => {
    const aggregateFrequency = computeAggregateFrequency(strategy, actionIndex, comboCount);
    return {
      index: actionIndex,
      action,
      label: actionLabel(action),
      amount: action.amount,
      childNodeId: action.child_node_id,
      aggregateFrequency,
      aggregateFrequencyPct: formatPercent(aggregateFrequency),
      isLocked: Boolean(action.is_locked),
    };
  });
}

/**
 * Aggregate range frequency for an action across all combos.
 *
 * The solver reports `strategy[handClass][combo][action]`. We average the
 * per-combo probability for the requested action, guarding against missing or
 * malformed entries.
 */
function computeAggregateFrequency(
  strategy: number[][][] | undefined,
  actionIndex: number,
  comboCount: number,
): number {
  if (!strategy || strategy.length === 0 || comboCount <= 0) {
    return 0;
  }
  let total = 0;
  let samples = 0;
  for (const handClass of strategy) {
    if (!handClass) {
      continue;
    }
    for (const combo of handClass) {
      if (!combo) {
        continue;
      }
      const value = combo[actionIndex];
      if (typeof value === 'number' && Number.isFinite(value)) {
        total += value;
        samples += 1;
      }
    }
  }
  if (samples === 0) {
    return 0;
  }
  return clamp01(total / samples);
}

function actionLabel(action: NodeAction): string {
  const amount = formatPot(action.amount);
  const normalized = action.action.toLowerCase();
  if (normalized.includes('fold')) {
    return 'Fold';
  }
  if (normalized.includes('check')) {
    return 'Check';
  }
  if (normalized.includes('call')) {
    return 'Call';
  }
  if (normalized.includes('allin') || normalized.includes('all-in') || normalized.includes('all_in')) {
    return 'All-in';
  }
  if (normalized.includes('bet')) {
    return `Bet ${amount}`;
  }
  if (normalized.includes('raise')) {
    return `Raise ${amount}`;
  }
  return action.action;
}

function breadcrumbLabelFor(node: SolveNodeResponse): string {
  if (node.type === 'action') {
    return `${playerLabel(node.player)} \u00b7 Pot ${formatPot(node.pot)}`;
  }
  if (node.type === 'chance') {
    return `Chance \u00b7 Pot ${formatPot(node.pot)}`;
  }
  return `${nodeTypeLabel(node)} \u00b7 Pot ${formatPot(node.pot)}`;
}

function playerLabel(player: 0 | 1): string {
  return player === 0 ? 'OOP' : 'IP';
}

function nodeTypeLabel(node: SolveNodeResponse): string {
  switch (node.type) {
    case 'action':
      return `${playerLabel(node.player)} Action`;
    case 'chance':
      return 'Chance';
    case 'showdown':
      return 'Showdown';
    case 'terminal':
      return 'Terminal';
  }
}

function normalizeCards(value: string): string {
  const cards = parseCardsSafe(value);
  return cards.map((card) => card.code).join(',');
}

function parseCardsSafe(value: string): Card[] {
  const trimmed = value.trim();
  if (!trimmed) {
    return [];
  }
  const parsed = tryParseBoard(trimmed);
  if (parsed) {
    return parsed;
  }
  try {
    return parseBoard(trimmed);
  } catch {
    return [];
  }
}

function appendCard(cards: string, code: string): string {
  const existing = parseCardsSafe(cards).map((card) => card.code);
  if (!existing.includes(code)) {
    existing.push(code);
  }
  return existing.join(',');
}

function formatPot(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
}

function formatPercent(frequency: number): string {
  const pct = clamp01(frequency) * 100;
  return `${pct.toFixed(1)}%`;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

function formatError(error: unknown): string {
  if (error instanceof Error) {
    return `Unable to load node: ${error.message}`;
  }
  return 'Unable to load node.';
}
