/**
 * Modular Saved Solves panel component.
 *
 * Lists persisted solves from GET /api/solves with four-color board cards,
 * pot/stack, exploitability, locked badge, compact KB/MB size and timestamp.
 * Each card exposes a Load button (POST /api/solves/{id}/load, refreshes solver
 * telemetry and switches to the Strategy & Lock view) and a Delete button
 * (DELETE /api/solves/{id}).
 */

import {
  CompanionApiError,
  CompanionClient,
  type SavedSolveSummary,
} from '../../api/companionClient.ts';
import { SUIT_SYMBOLS, tryParseCard } from '../../lib/cards.ts';
import type { SolverTelemetryStore } from '../../lib/useSolverTelemetry.ts';
import templateHtml from './saved-solves-panel.html?raw';
import './saved-solves-panel.css';

export interface SavedSolvesPanelOptions {
  mount?: HTMLElement;
  client?: CompanionClient;
  telemetry?: SolverTelemetryStore;
  /** Max solves to request from the API (default 100). */
  limit?: number;
  /** Invoked after a solve is loaded, e.g. to switch to Strategy & Lock. */
  onLoadSolve?: (solve: SavedSolveSummary) => void;
  /** Invoked after a solve is deleted. */
  onDeleteSolve?: (solve: SavedSolveSummary) => void;
}

export interface SavedSolvesPanelController {
  readonly element: HTMLElement;
  refresh: () => Promise<void>;
  getSolves: () => SavedSolveSummary[];
  destroy: () => void;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const num = Number(value);
    if (Number.isFinite(num)) return num;
  }
  return null;
}

function formatCompactSize(bytes: number | null): string {
  if (bytes === null || bytes <= 0) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
}

function formatTimestamp(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim() === '') return '—';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatPotStack(solve: SavedSolveSummary): string {
  const pot = toFiniteNumber(solve.pot);
  const stack = toFiniteNumber(solve.effective_stack);
  const potText = pot !== null ? pot.toFixed(pot % 1 === 0 ? 0 : 1) : '—';
  const stackText = stack !== null ? stack.toFixed(stack % 1 === 0 ? 0 : 1) : '—';
  return `${potText} / ${stackText} bb`;
}

function formatExploitability(solve: SavedSolveSummary): string {
  const raw = toFiniteNumber(solve.exploitability ?? solve.exploitability_pct);
  if (raw === null) return '—';
  const pct = raw <= 1 ? raw * 100 : raw;
  return `${pct.toFixed(2)}%`;
}

function isLocked(solve: SavedSolveSummary): boolean {
  return Boolean(solve.is_node_locked ?? solve.locked);
}

function renderBoard(board: string | null | undefined): string {
  if (!board || board.trim() === '') {
    return '<span class="saved-solves__board-empty">No board</span>';
  }
  const parts = board.split(',').map((p) => p.trim()).filter(Boolean);
  const chips = parts.map((part) => {
    const card = tryParseCard(part);
    if (!card) return '';
    const suitClass = `saved-solves__card-chip--${card.suit}`;
    return `<span class="saved-solves__card-chip ${suitClass}" data-card-code="${escapeHtml(card.code)}">${escapeHtml(card.rank)}${SUIT_SYMBOLS[card.suit]}</span>`;
  }).join('');
  return `<span class="saved-solves__board">${chips}</span>`;
}

export function createSavedSolvesPanel(options: SavedSolvesPanelOptions = {}): SavedSolvesPanelController {
  const template = document.createElement('template');
  template.innerHTML = templateHtml.trim();
  const element = template.content.firstElementChild as HTMLElement | null;
  if (!element) throw new Error('Saved solves panel template is empty');

  const client = options.client ?? new CompanionClient();
  const telemetry = options.telemetry;
  const limit = options.limit && options.limit > 0 ? options.limit : 100;

  const statusEl = element.querySelector<HTMLElement>('[data-solves-status]');
  const countBadgeEl = element.querySelector<HTMLElement>('[data-solves-count-badge]');
  const listEl = element.querySelector<HTMLElement>('[data-solves-list]');
  const emptyEl = element.querySelector<HTMLElement>('[data-solves-empty]');
  const errorEl = element.querySelector<HTMLElement>('[data-solves-error]');
  const refreshBtn = element.querySelector<HTMLButtonElement>('[data-solves-refresh]');

  let solves: SavedSolveSummary[] = [];
  let busy = false;
  let destroyed = false;

  const setStatus = (message: string): void => {
    if (statusEl) statusEl.textContent = message;
  };

  const setError = (message: string | null): void => {
    if (!errorEl) return;
    if (message) {
      errorEl.textContent = message;
      errorEl.hidden = false;
    } else {
      errorEl.textContent = '';
      errorEl.hidden = true;
    }
  };

  const updateCountBadge = (): void => {
    if (!countBadgeEl) return;
    const count = solves.length;
    countBadgeEl.textContent = `${count} ${count === 1 ? 'solve' : 'solves'}`;
  };

  const cardHtml = (solve: SavedSolveSummary): string => {
    const id = solve.id_solve;
    const name = solve.name || solve.label || `Solve #${id}`;
    const locked = isLocked(solve);
    const size = toFiniteNumber(solve.size_bytes);
    return `
      <article class="saved-solves__card" role="listitem" data-solve-id="${id}">
        <div class="saved-solves__card-head">
          <span class="saved-solves__name">${escapeHtml(String(name))}</span>
          ${locked ? '<span class="saved-solves__locked-badge">Locked</span>' : ''}
        </div>
        <div class="saved-solves__card-row">${renderBoard(solve.board)}</div>
        <dl class="saved-solves__meta">
          <div><dt>Pot / Stack</dt><dd>${escapeHtml(formatPotStack(solve))}</dd></div>
          <div><dt>Exploitability</dt><dd>${escapeHtml(formatExploitability(solve))}</dd></div>
          <div><dt>Size</dt><dd>${escapeHtml(formatCompactSize(size))}</dd></div>
          <div><dt>Saved</dt><dd>${escapeHtml(formatTimestamp(solve.created_at ?? solve.solve_date))}</dd></div>
        </dl>
        <div class="saved-solves__card-actions">
          <button type="button" class="btn btn--primary saved-solves__load" data-solve-load="${id}">Load</button>
          <button type="button" class="btn btn--ghost saved-solves__delete" data-solve-delete="${id}">Delete</button>
        </div>
      </article>`;
  };

  const render = (): void => {
    if (!listEl) return;
    if (solves.length === 0) {
      listEl.innerHTML = '';
      if (emptyEl) emptyEl.hidden = false;
    } else {
      if (emptyEl) emptyEl.hidden = true;
      listEl.innerHTML = solves.map(cardHtml).join('');
    }
    updateCountBadge();
  };

  const findSolve = (id: number): SavedSolveSummary | undefined => solves.find((s) => s.id_solve === id);

  const handleLoad = async (id: number): Promise<void> => {
    if (busy || destroyed) return;
    const solve = findSolve(id);
    if (!solve) return;
    busy = true;
    setError(null);
    setStatus('Loading solve…');
    try {
      await client.loadSolve(id);
      if (telemetry) await telemetry.refresh();
      setStatus('Solve loaded');
      if (options.onLoadSolve) options.onLoadSolve(solve);
    } catch (error) {
      const msg = error instanceof CompanionApiError ? `Load failed (${error.status})` : 'Load failed';
      setStatus('Load failed');
      setError(msg);
    } finally {
      busy = false;
    }
  };

  const handleDelete = async (id: number): Promise<void> => {
    if (busy || destroyed) return;
    const solve = findSolve(id);
    if (!solve) return;
    busy = true;
    setError(null);
    setStatus('Deleting solve…');
    try {
      await client.deleteSolve(id);
      solves = solves.filter((s) => s.id_solve !== id);
      render();
      setStatus('Solve deleted');
      if (options.onDeleteSolve) options.onDeleteSolve(solve);
    } catch (error) {
      const msg = error instanceof CompanionApiError ? `Delete failed (${error.status})` : 'Delete failed';
      setStatus('Delete failed');
      setError(msg);
    } finally {
      busy = false;
    }
  };

  const refresh = async (): Promise<void> => {
    if (destroyed) return;
    setError(null);
    setStatus('Loading…');
    try {
      const response = await client.getSolves(limit);
      solves = Array.isArray(response.solves) ? response.solves : [];
      render();
      setStatus(solves.length > 0 ? 'Loaded' : 'No solves');
    } catch (error) {
      solves = [];
      render();
      const msg = error instanceof CompanionApiError ? `Unable to load solves (${error.status})` : 'Unable to load solves';
      setStatus('Load failed');
      setError(msg);
    }
  };

  listEl?.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    const loadBtn = target.closest<HTMLElement>('[data-solve-load]');
    if (loadBtn) {
      const id = Number(loadBtn.dataset.solveLoad);
      if (Number.isFinite(id)) void handleLoad(id);
      return;
    }
    const deleteBtn = target.closest<HTMLElement>('[data-solve-delete]');
    if (deleteBtn) {
      const id = Number(deleteBtn.dataset.solveDelete);
      if (Number.isFinite(id)) void handleDelete(id);
    }
  });
  refreshBtn?.addEventListener('click', () => { void refresh(); });

  if (options.mount) options.mount.append(element);
  void refresh();

  return {
    element,
    refresh,
    getSolves: () => solves.slice(),
    destroy: () => {
      destroyed = true;
      element.remove();
    },
  };
}
