/**
 * Modular Game Tree panel component.
 *
 * Renders a collapsible TreeStructureResponse hierarchy with OOP/IP badges,
 * pot tags, expand/collapse chevrons, active-node highlight and node selection.
 * Also hosts dedicated four-color Turn / River runout dropdowns that disable
 * dead initial-board cards and duplicate turn/river cards.
 */

import type {
  TreeStructureAction,
  TreeStructureNode,
  TreeStructureResponse,
} from '../../api/solverClient.ts';
import {
  SUIT_SYMBOLS,
  getAllCards,
  parseBoard,
  tryParseCard,
  type SuitChar,
} from '../../lib/cards.ts';
import templateHtml from './game-tree-panel.html?raw';
import './game-tree-panel.css';

export const GAME_TREE_SELECT_EVENT = 'game-tree-panel:select' as const;
export const GAME_TREE_RUNOUT_EVENT = 'game-tree-panel:runout' as const;

export interface GameTreeSelectDetail {
  nodeId: string;
  requiredStreetCardsCount: number;
}

export interface GameTreeRunoutDetail {
  turn: string | null;
  river: string | null;
}

export interface GameTreePanelOptions {
  tree?: TreeStructureResponse | null;
  board?: string;
  turn?: string | null;
  river?: string | null;
  activeNodeId?: string | null;
  onSelectNode?: (nodeId: string, requiredStreetCardsCount: number) => void;
  onRunoutChange?: (turn: string | null, river: string | null) => void;
  mount?: HTMLElement;
}

export interface GameTreePanelController {
  readonly element: HTMLElement;
  setTree: (tree: TreeStructureResponse | null) => void;
  setBoard: (board: string) => void;
  setActiveNode: (nodeId: string | null) => void;
  setPreselectedRunout: (turn: string | null, river: string | null) => void;
  getRunout: () => GameTreeRunoutDetail;
  destroy: () => void;
}

const SUIT_ORDER: readonly SuitChar[] = ['s', 'h', 'd', 'c'];
const RANK_ORDER = ['A', 'K', 'Q', 'J', 'T', '9', '8', '7', '6', '5', '4', '3', '2'] as const;

function formatPot(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/0$/, '');
}

function normalizeCardCode(input: string | null | undefined): string | null {
  if (!input) return null;
  const card = tryParseCard(input);
  return card ? card.code : null;
}

function parseBoardCodes(board: string | undefined): string[] {
  if (!board) return [];
  const trimmed = board.trim();
  if (!trimmed) return [];
  const normalized = trimmed.includes(',') ? trimmed : trimmed.replace(/(..)/g, '$1,').replace(/,$/, '');
  try {
    return parseBoard(normalized, { maxCards: 5 }).map((card) => card.code);
  } catch {
    return [];
  }
}

export function createGameTreePanel(options: GameTreePanelOptions = {}): GameTreePanelController {
  const template = document.createElement('template');
  template.innerHTML = templateHtml.trim();
  const element = template.content.firstElementChild as HTMLElement | null;
  if (!element) {
    throw new Error('Game tree panel template is empty');
  }

  const metaEl = element.querySelector<HTMLElement>('[data-tree-meta]');
  const bodyEl = element.querySelector<HTMLElement>('[data-tree-body]');
  const expandBtn = element.querySelector<HTMLButtonElement>('[data-tree-expand-all]');
  const collapseBtn = element.querySelector<HTMLButtonElement>('[data-tree-collapse-all]');
  const turnSelect = element.querySelector<HTMLSelectElement>('[data-runout-turn]');
  const riverSelect = element.querySelector<HTMLSelectElement>('[data-runout-river]');
  if (!bodyEl || !turnSelect || !riverSelect) {
    throw new Error('Game tree panel template is missing required regions');
  }

  let tree: TreeStructureResponse | null = options.tree ?? null;
  let boardCodes: string[] = parseBoardCodes(options.board);
  let turn: string | null = normalizeCardCode(options.turn);
  let river: string | null = normalizeCardCode(options.river);
  let activeNodeId: string | null = options.activeNodeId ?? null;
  const collapsed = new Set<string>();

  const allCards = getAllCards();

  const cardLabel = (code: string): string => {
    const card = tryParseCard(code);
    if (!card) return code;
    return `${card.rank}${SUIT_SYMBOLS[card.suit]} ${code}`;
  };

  const renderRunoutSelect = (select: HTMLSelectElement, kind: 'turn' | 'river'): void => {
    const dead = new Set(boardCodes);
    if (kind === 'river' && turn) dead.add(turn);
    if (kind === 'turn' && river) dead.add(river);
    const current = kind === 'turn' ? turn : river;

    select.replaceChildren();
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = kind === 'turn' ? '\u2014 Turn \u2014' : '\u2014 River \u2014';
    select.append(placeholder);

    for (const suit of SUIT_ORDER) {
      const group = document.createElement('optgroup');
      group.label = `${SUIT_SYMBOLS[suit]} ${suit.toUpperCase()}`;
      for (const rank of RANK_ORDER) {
        const card = allCards.find((c) => c.rank === rank && c.suit === suit);
        if (!card) continue;
        const opt = document.createElement('option');
        opt.value = card.code;
        opt.textContent = cardLabel(card.code);
        const disabled = dead.has(card.code) && card.code !== current;
        opt.disabled = disabled;
        if (disabled) opt.title = 'Dead or duplicate card';
        if (card.code === current) opt.selected = true;
        group.append(opt);
      }
      select.append(group);
    }

    select.classList.toggle('is-preselected', Boolean(current));
    select.value = current ?? '';
    select.disabled = boardCodes.length >= 5;
  };

  const renderRunout = (): void => {
    renderRunoutSelect(turnSelect, 'turn');
    renderRunoutSelect(riverSelect, 'river');
  };

  const actionLabel = (action: TreeStructureAction): string => {
    if (action.label) return action.label;
    const raw = action.action;
    const lower = raw.toLowerCase();
    if (lower === 'check') return 'CHECK';
    if (lower === 'fold') return 'FOLD';
    if (lower === 'call') return 'CALL';
    if (lower === 'allin' || action.is_allin) return 'ALL-IN';
    if (action.amount > 0) {
      const pct = Math.round(action.amount * 100);
      return `${raw.toUpperCase()} ${pct}%`;
    }
    return raw.toUpperCase();
  };

  const chanceLabel = (node: TreeStructureNode): string => {
    if (node.label) return node.label;
    if (node.street) return node.street;
    if (node.required_street_cards === 1) {
      return node.round === 3 ? 'River Chance' : 'Turn Chance';
    }
    if (node.required_street_cards === 2) return 'Turn + River Chance';
    return 'Chance';
  };

  const nodeRequiredCards = (node: TreeStructureNode | null | undefined, fallback: number): number => {
    if (!node) return fallback;
    if (typeof node.required_street_cards === 'number') return node.required_street_cards;
    if (node.type === 'chance') return 1;
    return 0;
  };

  const getActionChildren = (action: TreeStructureAction): TreeStructureNode[] => {
    if (action.children && action.children.length > 0) return action.children;
    return action.child ? [action.child] : [];
  };

  const getNodeChildren = (node: TreeStructureNode): TreeStructureNode[] => {
    if (node.children && node.children.length > 0) return node.children;
    return node.child ? [node.child] : [];
  };

  const renderNode = (node: TreeStructureNode, depth: number, edgeLabel?: string): HTMLElement => {
    const group = document.createElement('div');
    group.className = 'game-tree__group';

    const directChildren = getNodeChildren(node);
    const hasChildren =
      Boolean(node.actions && node.actions.length) || directChildren.length > 0;
    const isCollapsed = collapsed.has(node.node_id);
    const isChance = node.type === 'chance';

    const row = document.createElement('div');
    row.className = 'game-tree__row';

    if (hasChildren) {
      const chevron = document.createElement('button');
      chevron.type = 'button';
      chevron.className = 'game-tree__chevron';
      chevron.textContent = isCollapsed ? '\u25B6' : '\u25BC';
      chevron.setAttribute('aria-label', isCollapsed ? 'Expand node' : 'Collapse node');
      chevron.addEventListener('click', (event) => {
        event.stopPropagation();
        if (collapsed.has(node.node_id)) collapsed.delete(node.node_id);
        else collapsed.add(node.node_id);
        renderTree();
      });
      row.append(chevron);
    } else {
      const spacer = document.createElement('span');
      spacer.className = 'game-tree__chevron-spacer';
      row.append(spacer);
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'game-tree__node';
    if (isChance) btn.classList.add('is-chance');
    if (activeNodeId && activeNodeId === node.node_id) btn.classList.add('is-active');
    btn.dataset.nodeId = node.node_id;

    if (node.player === 1) {
      const badge = document.createElement('span');
      badge.className = 'game-tree__badge game-tree__badge--oop';
      badge.textContent = 'OOP';
      btn.append(badge);
    } else if (node.player === 0) {
      const badge = document.createElement('span');
      badge.className = 'game-tree__badge game-tree__badge--ip';
      badge.textContent = 'IP';
      btn.append(badge);
    } else if (isChance) {
      const badge = document.createElement('span');
      badge.className = 'game-tree__badge game-tree__badge--chance';
      badge.textContent = 'CHANCE';
      btn.append(badge);
    }

    const label = document.createElement('span');
    label.className = 'game-tree__label';
    const baseLabel = isChance ? chanceLabel(node) : node.label ?? (depth === 0 ? 'ROOT' : (node.type === 'showdown' ? 'Showdown' : node.type === 'terminal' ? 'Fold' : 'Node'));
    label.textContent = edgeLabel ? `${edgeLabel} \u2192 ${baseLabel}` : baseLabel;
    btn.append(label);

    if (typeof node.pot === 'number') {
      const pot = document.createElement('span');
      pot.className = 'game-tree__pot';
      pot.textContent = `Pot ${formatPot(node.pot)}`;
      btn.append(pot);
    }

    if (typeof node.required_street_cards === 'number' && node.required_street_cards > 0) {
      const cards = document.createElement('span');
      cards.className = 'game-tree__cards';
      cards.textContent = `${node.required_street_cards}c`;
      btn.append(cards);
    }

    btn.addEventListener('click', () => {
      const required = nodeRequiredCards(node, node.required_street_cards ?? 0);
      options.onSelectNode?.(node.node_id, required);
      element.dispatchEvent(
        new CustomEvent<GameTreeSelectDetail>(GAME_TREE_SELECT_EVENT, {
          detail: { nodeId: node.node_id, requiredStreetCardsCount: required },
          bubbles: true,
        }),
      );
    });

    row.append(btn);
    group.append(row);

    if (hasChildren && !isCollapsed) {
      const childrenWrap = document.createElement('div');
      childrenWrap.className = 'game-tree__children';

      for (const action of node.actions ?? []) {
        const actionKids = getActionChildren(action);
        const edge = actionLabel(action);
        if (actionKids.length === 1) {
          childrenWrap.append(renderNode(actionKids[0], depth + 1, edge));
          continue;
        }
        const childRow = document.createElement('div');
        childRow.className = 'game-tree__row';
        const spacer = document.createElement('span');
        spacer.className = 'game-tree__chevron-spacer';
        childRow.append(spacer);

        const actionBtn = document.createElement('button');
        actionBtn.type = 'button';
        actionBtn.className = 'game-tree__node';
        const targetId = action.node_id ?? action.child?.node_id;
        if (targetId && activeNodeId === targetId) actionBtn.classList.add('is-active');
        const actionLabelEl = document.createElement('span');
        actionLabelEl.className = 'game-tree__label';
        actionLabelEl.textContent = edge;
        actionBtn.append(actionLabelEl);
        if (action.is_allin) {
          const badge = document.createElement('span');
          badge.className = 'game-tree__badge game-tree__badge--oop';
          badge.textContent = 'ALL-IN';
          actionBtn.append(badge);
        }
        actionBtn.addEventListener('click', () => {
          if (!targetId) return;
          options.onSelectNode?.(targetId, 0);
          element.dispatchEvent(
            new CustomEvent<GameTreeSelectDetail>(GAME_TREE_SELECT_EVENT, {
              detail: { nodeId: targetId, requiredStreetCardsCount: 0 },
              bubbles: true,
            }),
          );
        });
        childRow.append(actionBtn);
        childrenWrap.append(childRow);

        for (const child of actionKids) {
          childrenWrap.append(renderNode(child, depth + 2));
        }
      }

      for (const child of directChildren) {
        childrenWrap.append(renderNode(child, depth + 1));
      }

      group.append(childrenWrap);
    }

    return group;
  };

  const renderTree = (): void => {
    bodyEl.replaceChildren();
    const roots: TreeStructureNode[] = [];
    if (tree?.root) roots.push(tree.root);
    if (tree?.nodes && tree.nodes.length) roots.push(...tree.nodes);

    if (!roots.length) {
      const empty = document.createElement('p');
      empty.className = 'game-tree__empty';
      empty.textContent = tree?.error ?? 'Tree structure unavailable.';
      bodyEl.append(empty);
    } else {
      for (const root of roots) {
        bodyEl.append(renderNode(root, 0));
      }
    }

    if (metaEl) {
      if (tree) {
        const parts: string[] = [];
        if (tree.board) parts.push(`Board ${tree.board}`);
        if (typeof tree.round === 'number') parts.push(`Round ${tree.round}`);
        if (typeof tree.required_street_cards === 'number') parts.push(`${tree.required_street_cards} card chance`);
        metaEl.textContent = parts.join(' \u00b7 ') || 'Tree loaded';
      } else {
        metaEl.textContent = 'No tree loaded';
      }
    }
  };

  const collectExpandableIds = (node: TreeStructureNode, ids: string[], minDepth = 0, depth = 0): void => {
    const directChildren = getNodeChildren(node);
    const hasChildren =
      Boolean(node.actions && node.actions.length) || directChildren.length > 0;
    if (hasChildren && depth >= minDepth) ids.push(node.node_id);
    for (const action of node.actions ?? []) {
      for (const child of getActionChildren(action)) collectExpandableIds(child, ids, minDepth, depth + 1);
    }
    for (const child of directChildren) collectExpandableIds(child, ids, minDepth, depth + 1);
  };

  expandBtn?.addEventListener('click', () => {
    collapsed.clear();
    renderTree();
  });

  collapseBtn?.addEventListener('click', () => {
    const ids: string[] = [];
    if (tree?.root) collectExpandableIds(tree.root, ids);
    for (const node of tree?.nodes ?? []) collectExpandableIds(node, ids);
    collapsed.clear();
    for (const id of ids) collapsed.add(id);
    renderTree();
  });

  const emitRunout = (): void => {
    const detail: GameTreeRunoutDetail = { turn, river };
    options.onRunoutChange?.(turn, river);
    element.dispatchEvent(
      new CustomEvent<GameTreeRunoutDetail>(GAME_TREE_RUNOUT_EVENT, { detail, bubbles: true }),
    );
  };

  turnSelect.addEventListener('change', () => {
    turn = normalizeCardCode(turnSelect.value);
    if (river && river === turn) river = null;
    renderRunout();
    emitRunout();
  });

  riverSelect.addEventListener('change', () => {
    river = normalizeCardCode(riverSelect.value);
    renderRunout();
    emitRunout();
  });

  renderRunout();
  renderTree();

  if (options.mount) options.mount.append(element);

  return {
    element,
    setTree: (nextTree) => {
      tree = nextTree;
      collapsed.clear();
      // Collapse deep branches (depth >= 2) initially so large Flop trees stay fast & scannable.
      if (tree?.root) {
        const deepIds: string[] = [];
        collectExpandableIds(tree.root, deepIds, 2, 0);
        for (const id of deepIds) collapsed.add(id);
      }
      renderTree();
    },
    setBoard: (nextBoard) => {
      boardCodes = parseBoardCodes(nextBoard);
      if (turn && boardCodes.includes(turn)) turn = null;
      if (river && boardCodes.includes(river)) river = null;
      renderRunout();
    },
    setActiveNode: (nodeId) => {
      activeNodeId = nodeId;
      renderTree();
    },
    setPreselectedRunout: (nextTurn, nextRiver) => {
      turn = normalizeCardCode(nextTurn);
      river = normalizeCardCode(nextRiver);
      renderRunout();
    },
    getRunout: () => ({ turn, river }),
    destroy: () => {
      element.remove();
    },
  };
}
