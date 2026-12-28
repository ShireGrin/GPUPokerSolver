/**
 * Modular Auto-EV Batch panel component.
 *
 * Drives the companion Auto-EV batch endpoints (POST /auto-ev/start,
 * GET /auto-ev/status, POST /auto-ev/stop, GET /auto-ev/results) with a
 * controls form, live progress bar, auto-scrolling monospace log viewer, and a
 * compact recent-results table. Styled with tokens.css dark theme variables.
 */

import {
  CompanionApiError,
  type AutoEvEngine,
  type AutoEvLogEntry,
  type AutoEvPrecision,
  type AutoEvRangeMode,
  type AutoEvResultRow,
  type AutoEvState,
  type AutoEvStatusResponse,
  type CompanionClient,
} from '../../api/companionClient.ts';
import templateHtml from './auto-ev-panel.html?raw';
import './auto-ev-panel.css';

export type AutoEvScope = 'tourney' | 'recent';

export interface AutoEvPanelOptions {
  mount?: HTMLElement;
  client: CompanionClient;
  /** Pre-filled hero player name. */
  player?: string;
  /** Pre-selected tourney id; used when scope is 'tourney'. */
  idTourney?: number | null;
  /** Polling interval in milliseconds (default 1500). */
  pollIntervalMs?: number;
  /** Maximum log lines retained locally (default 2000). */
  maxLines?: number;
  /** Called whenever a batch finishes (completed/stopped/failed). */
  onFinished?: (status: AutoEvStatusResponse) => void;
}

export interface AutoEvPanelController {
  readonly element: HTMLElement;
  setPlayer: (player: string) => void;
  setIdTourney: (idTourney: number | null) => void;
  refreshStatus: () => Promise<void>;
  refreshResults: () => Promise<void>;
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

function formatTs(ts: number): string {
  if (!Number.isFinite(ts)) return '';
  const ms = ts > 1e12 ? ts : ts * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `[${hh}:${mm}:${ss}] `;
}

function logLevelClass(level: string): string {
  const l = level.toLowerCase();
  if (l === 'error' || l === 'err' || l === 'fatal') return 'auto-ev__line auto-ev__line--error';
  if (l === 'warn' || l === 'warning') return 'auto-ev__line auto-ev__line--warn';
  return 'auto-ev__line';
}

function formatEv(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return value.toFixed(3);
}

function lossClass(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '';
  const abs = Math.abs(value);
  if (abs >= 0.5) return 'auto-ev__loss--high';
  if (abs >= 0.1) return 'auto-ev__loss--mid';
  return 'auto-ev__loss--low';
}

function isActiveState(state: AutoEvState | undefined | null): boolean {
  return state === 'running' || state === 'stopping';
}

export function createAutoEvPanel(options: AutoEvPanelOptions): AutoEvPanelController {
  const template = document.createElement('template');
  template.innerHTML = templateHtml.trim();
  const element = template.content.firstElementChild as HTMLElement | null;
  if (!element) throw new Error('Auto-EV panel template is empty');

  const form = element.querySelector<HTMLFormElement>('[data-auto-ev-form]');
  const playerInput = element.querySelector<HTMLInputElement>('[data-auto-ev-player]');
  const scopeSelect = element.querySelector<HTMLSelectElement>('[data-auto-ev-scope]');
  const limitInput = element.querySelector<HTMLInputElement>('[data-auto-ev-limit]');
  const rangeSelect = element.querySelector<HTMLSelectElement>('[data-auto-ev-range]');
  const engineSelect = element.querySelector<HTMLSelectElement>('[data-auto-ev-engine]');
  const precisionSelect = element.querySelector<HTMLSelectElement>('[data-auto-ev-precision]');
  const iterationsInput = element.querySelector<HTMLInputElement>('[data-auto-ev-iterations]');
  const startBtn = element.querySelector<HTMLButtonElement>('[data-auto-ev-start]');
  const stopBtn = element.querySelector<HTMLButtonElement>('[data-auto-ev-stop]');

  const stateEl = element.querySelector<HTMLElement>('[data-auto-ev-state]');
  const summaryEl = element.querySelector<HTMLElement>('[data-auto-ev-summary]');
  const errorEl = element.querySelector<HTMLElement>('[data-auto-ev-error]');
  const progressLabel = element.querySelector<HTMLElement>('[data-auto-ev-progress-label]');
  const progressCounts = element.querySelector<HTMLElement>('[data-auto-ev-progress-counts]');
  const progressBar = element.querySelector<HTMLElement>('[data-auto-ev-progress-bar]');
  const progressFill = element.querySelector<HTMLElement>('[data-auto-ev-progress-fill]');

  const logTerminal = element.querySelector<HTMLElement>('[data-auto-ev-log-terminal]');
  const logEmpty = element.querySelector<HTMLElement>('[data-auto-ev-log-empty]');
  const logClearBtn = element.querySelector<HTMLButtonElement>('[data-auto-ev-log-clear]');
  const logRefreshBtn = element.querySelector<HTMLButtonElement>('[data-auto-ev-log-refresh]');
  const resultsBody = element.querySelector<HTMLElement>('[data-auto-ev-results-body]');
  const resultsRefreshBtn = element.querySelector<HTMLButtonElement>('[data-auto-ev-results-refresh]');

  const client = options.client;
  const pollIntervalMs = options.pollIntervalMs && options.pollIntervalMs > 0 ? options.pollIntervalMs : 1500;
  const maxLines = options.maxLines && options.maxLines > 0 ? options.maxLines : 2000;

  let player = options.player ?? '';
  let idTourney: number | null = options.idTourney ?? null;
  let state: AutoEvState = 'idle';
  let sinceSeq = 0;
  let logEntries: string[] = [];
  let pollTimer: number | null = null;
  let inFlight = false;
  let destroyed = false;
  let autoScroll = true;

  if (playerInput) playerInput.value = player;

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

  const renderLog = (): void => {
    if (!logTerminal) return;
    if (logEntries.length === 0) {
      logTerminal.innerHTML = '';
      if (logEmpty) logEmpty.hidden = false;
      return;
    }
    if (logEmpty) logEmpty.hidden = true;
    logTerminal.innerHTML = logEntries
      .map((entry) => {
        const sep = entry.indexOf('\u0000');
        const cls = sep >= 0 ? entry.slice(0, sep) : 'auto-ev__line';
        const text = sep >= 0 ? entry.slice(sep + 1) : entry;
        return `<span class="${cls}">${escapeHtml(text)}</span>`;
      })
      .join('');
    if (autoScroll) {
      logTerminal.scrollTop = logTerminal.scrollHeight;
    }
  };

  const appendLogs = (logs: AutoEvLogEntry[]): void => {
    if (!logs || logs.length === 0) return;
    const appended: string[] = [];
    for (const line of logs) {
      const cls = logLevelClass(line.level ?? '');
      const text = `${formatTs(line.ts)}${line.message ?? ''}`;
      appended.push(`${cls}\u0000${text}`);
    }
    logEntries = logEntries.concat(appended);
    if (logEntries.length > maxLines) {
      logEntries = logEntries.slice(logEntries.length - maxLines);
    }
    renderLog();
  };

  const applyStatus = (status: AutoEvStatusResponse): void => {
    const prevState = state;
    state = status.state;
    if (stateEl) stateEl.textContent = status.state;

    const processed = status.processed ?? 0;
    const total = status.total ?? 0;
    const succeeded = status.succeeded ?? 0;
    const failed = status.failed ?? 0;
    const pct = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 0;

    if (progressLabel) progressLabel.textContent = `${processed} / ${total} processed`;
    if (progressCounts) progressCounts.textContent = `${succeeded} succeeded · ${failed} failed`;
    if (progressFill) progressFill.style.width = `${pct}%`;
    if (progressBar) progressBar.setAttribute('aria-valuenow', String(pct));

    if (summaryEl) {
      if (status.current_hand_id !== null && status.current_hand_id !== undefined && isActiveState(state)) {
        summaryEl.textContent = `Hand #${status.current_hand_id}${status.job_id ? ` · job ${status.job_id}` : ''}`;
      } else if (status.job_id) {
        summaryEl.textContent = `Job ${status.job_id}`;
      } else {
        summaryEl.textContent = 'No active job';
      }
    }

    if (status.error) {
      setError(status.error);
    }

    if (Array.isArray(status.logs) && status.logs.length > 0) {
      appendLogs(status.logs);
    }
    if (typeof status.next_seq === 'number' && Number.isFinite(status.next_seq)) {
      sinceSeq = status.next_seq;
    }

    const active = isActiveState(state);
    if (startBtn) startBtn.disabled = active;
    if (stopBtn) stopBtn.disabled = !active;

    const finishedNow = !active && prevState !== state && (state === 'completed' || state === 'stopped' || state === 'failed');
    if (finishedNow && options.onFinished) {
      options.onFinished(status);
    }
  };

  const stopPolling = (): void => {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const startPolling = (): void => {
    if (pollTimer !== null || destroyed) return;
    pollTimer = window.setInterval(() => {
      void refreshStatus();
    }, pollIntervalMs);
  };

  const syncPolling = (): void => {
    if (isActiveState(state)) {
      startPolling();
    } else {
      stopPolling();
    }
  };

  const refreshStatus = async (): Promise<void> => {
    if (destroyed || inFlight) return;
    inFlight = true;
    try {
      const status = await client.getAutoEvStatus(sinceSeq);
      applyStatus(status);
      syncPolling();
    } catch (error) {
      if (error instanceof CompanionApiError) {
        setError(`Status request failed (${error.status})`);
      } else {
        setError('Status request failed');
      }
    } finally {
      inFlight = false;
    }
  };

  const renderResults = (rows: AutoEvResultRow[]): void => {
    if (!resultsBody) return;
    if (!rows || rows.length === 0) {
      resultsBody.innerHTML = '<tr class="auto-ev__row-empty"><td colspan="7">No results yet.</td></tr>';
      return;
    }
    resultsBody.innerHTML = rows
      .map((row) => {
        const handNo = row.hand_no ?? row.id_hand ?? '';
        const loss = row.ev_loss;
        const cls = lossClass(loss);
        return (
          `<tr>` +
          `<td>${escapeHtml(String(handNo))}</td>` +
          `<td>${escapeHtml(row.street ?? '—')}</td>` +
          `<td>${escapeHtml(row.action_taken ?? '—')}</td>` +
          `<td>${escapeHtml(row.gto_action ?? '—')}</td>` +
          `<td>${escapeHtml(formatEv(row.ev_action))}</td>` +
          `<td>${escapeHtml(formatEv(row.ev_gto))}</td>` +
          `<td class="${cls}">${escapeHtml(formatEv(loss))}</td>` +
          `</tr>`
        );
      })
      .join('');
  };

  const refreshResults = async (): Promise<void> => {
    if (destroyed) return;
    try {
      const response = await client.getAutoEvResults({
        player: player || undefined,
        id_tourney: idTourney ?? undefined,
        limit: 50,
      });
      renderResults(response.results ?? []);
    } catch (error) {
      if (error instanceof CompanionApiError) {
        setError(`Results request failed (${error.status})`);
      } else {
        setError('Results request failed');
      }
    }
  };

  const handleStart = async (): Promise<void> => {
    setError(null);
    const nextPlayer = (playerInput?.value ?? player).trim();
    if (!nextPlayer) {
      setError('Hero player is required.');
      return;
    }
    player = nextPlayer;

    const scope = (scopeSelect?.value as AutoEvScope) ?? 'recent';
    const limitRaw = Number(limitInput?.value ?? 20);
    const limit = Math.min(200, Math.max(1, Number.isFinite(limitRaw) ? Math.round(limitRaw) : 20));
    const iterationsRaw = Number(iterationsInput?.value ?? 500);
    const iterations = Number.isFinite(iterationsRaw) && iterationsRaw > 0 ? Math.round(iterationsRaw) : 500;

    const rangeMode = (rangeSelect?.value as AutoEvRangeMode) ?? 'gto';
    const engine = (engineSelect?.value as AutoEvEngine) ?? 'gpu_hip';
    const precision = (precisionSelect?.value as AutoEvPrecision) ?? 'bf16';

    if (scope === 'tourney' && (idTourney === null || idTourney === undefined)) {
      setError('No tourney selected for Selected Tourney scope.');
      return;
    }

    sinceSeq = 0;
    logEntries = [];
    renderLog();

    if (startBtn) startBtn.disabled = true;
    try {
      await client.startAutoEv({
        player,
        id_tourney: scope === 'tourney' ? idTourney : null,
        limit,
        mode: 'smart',
        range_mode: rangeMode,
        engine,
        precision,
        iterations,
        accuracy: 0.5,
        force: false,
      });
      state = 'running';
      if (stateEl) stateEl.textContent = 'running';
      if (stopBtn) stopBtn.disabled = false;
      syncPolling();
      void refreshStatus();
    } catch (error) {
      if (startBtn) startBtn.disabled = false;
      if (error instanceof CompanionApiError && error.status === 409) {
        setError('A batch job is already running.');
        state = 'running';
        syncPolling();
        void refreshStatus();
      } else if (error instanceof CompanionApiError) {
        setError(`Start failed (${error.status})`);
      } else {
        setError('Start failed');
      }
    }
  };

  const handleStop = async (): Promise<void> => {
    if (stopBtn) stopBtn.disabled = true;
    try {
      await client.stopAutoEv();
      state = 'stopping';
      if (stateEl) stateEl.textContent = 'stopping';
      syncPolling();
    } catch {
      if (stopBtn) stopBtn.disabled = false;
      setError('Stop request failed');
    }
  };

  const handleClear = (): void => {
    logEntries = [];
    renderLog();
  };

  form?.addEventListener('submit', (event) => {
    event.preventDefault();
    void handleStart();
  });
  stopBtn?.addEventListener('click', () => {
    void handleStop();
  });
  logClearBtn?.addEventListener('click', handleClear);
  logRefreshBtn?.addEventListener('click', () => {
    void refreshStatus();
  });
  resultsRefreshBtn?.addEventListener('click', () => {
    void refreshResults();
  });

  renderLog();
  void refreshStatus();
  void refreshResults();

  const controller: AutoEvPanelController = {
    element,
    setPlayer: (next: string) => {
      player = next;
      if (playerInput) playerInput.value = next;
    },
    setIdTourney: (next: number | null) => {
      idTourney = next;
    },
    refreshStatus,
    refreshResults,
    destroy: () => {
      destroyed = true;
      stopPolling();
      element.remove();
    },
  };

  if (options.mount) options.mount.append(element);
  return controller;
}
