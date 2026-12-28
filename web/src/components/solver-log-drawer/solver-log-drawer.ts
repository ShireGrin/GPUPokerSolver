/**
 * Modular Solver Log drawer component.
 *
 * Collapsible terminal-style log panel that polls GET /solver/solve/logs?since=...
 * while the solver is running or the drawer is expanded, supports an auto-scroll
 * toggle, shows a line-count badge, clears the log via POST
 * /solver/solve/logs/clear, and degrades gracefully when either endpoint is
 * missing (HTTP 404).
 */

import {
  SolverApiError,
  type SolveLogLine,
  type SolverClient,
} from '../../api/solverClient.ts';
import templateHtml from './solver-log-drawer.html?raw';
import './solver-log-drawer.css';

export interface SolverLogDrawerOptions {
  mount?: HTMLElement;
  client?: SolverClient;
  /** Polling interval in milliseconds (default 1000). */
  pollIntervalMs?: number;
  /** Whether the drawer starts expanded (default false). */
  expanded?: boolean;
  /** Maximum number of lines retained in the terminal (default 5000). */
  maxLines?: number;
}

export interface SolverLogDrawerController {
  readonly element: HTMLElement;
  /** Update whether the solver is currently solving (drives polling when collapsed). */
  setSolving: (solving: boolean) => void;
  isSolving: () => boolean;
  setExpanded: (expanded: boolean) => void;
  isExpanded: () => boolean;
  setAutoScroll: (enabled: boolean) => void;
  isAutoScroll: () => boolean;
  /** Fetch any new log lines immediately. */
  poll: () => Promise<void>;
  /** POST /solver/solve/logs/clear and reset local log state. */
  clearLog: () => Promise<void>;
  getLineCount: () => number;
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

function formatLine(line: SolveLogLine): { text: string; level: string } {
  const rawMessage =
    typeof line.message === 'string' && line.message.length > 0
      ? line.message
      : typeof line.text === 'string'
        ? line.text
        : '';
  const message = rawMessage.length > 0 ? rawMessage : JSON.stringify(line);
  const level = typeof line.level === 'string' ? line.level.toLowerCase() : '';
  let tsPrefix = '';
  if (typeof line.ts === 'number' && Number.isFinite(line.ts)) {
    // ts may be epoch seconds or milliseconds; normalize to HH:MM:SS.
    const ms = line.ts > 1e12 ? line.ts : line.ts * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      const ss = String(d.getSeconds()).padStart(2, '0');
      tsPrefix = `[${hh}:${mm}:${ss}] `;
    }
  }
  return { text: `${tsPrefix}${message}`, level };
}

function levelClass(level: string): string {
  if (level === 'error' || level === 'err' || level === 'fatal') return 'solver-log__line solver-log__line--error';
  if (level === 'warn' || level === 'warning') return 'solver-log__line solver-log__line--warn';
  return 'solver-log__line';
}

export function createSolverLogDrawer(options: SolverLogDrawerOptions = {}): SolverLogDrawerController {
  const template = document.createElement('template');
  template.innerHTML = templateHtml.trim();
  const element = template.content.firstElementChild as HTMLElement | null;
  if (!element) throw new Error('Solver log drawer template is empty');

  const statusEl = element.querySelector<HTMLElement>('[data-log-status]');
  const countBadgeEl = element.querySelector<HTMLElement>('[data-log-count-badge]');
  const toggleBtn = element.querySelector<HTMLButtonElement>('[data-log-toggle]');
  const autoScrollBtn = element.querySelector<HTMLButtonElement>('[data-log-autoscroll]');
  const clearBtn = element.querySelector<HTMLButtonElement>('[data-log-clear]');
  const bodyEl = element.querySelector<HTMLElement>('[data-log-body]');
  const terminalEl = element.querySelector<HTMLElement>('[data-log-terminal]');
  const emptyEl = element.querySelector<HTMLElement>('[data-log-empty]');

  const client = options.client;
  const pollIntervalMs = options.pollIntervalMs && options.pollIntervalMs > 0 ? options.pollIntervalMs : 1000;
  const maxLines = options.maxLines && options.maxLines > 0 ? options.maxLines : 5000;

  let lines: string[] = [];
  let since = 0;
  let expanded = options.expanded ?? false;
  let solving = false;
  let autoScroll = true;
  let pollTimer: number | null = null;
  let inFlight = false;
  let destroyed = false;

  const setStatus = (message: string): void => {
    if (statusEl) statusEl.textContent = message;
  };

  const updateCountBadge = (): void => {
    if (!countBadgeEl) return;
    const count = lines.length;
    countBadgeEl.textContent = `${count} ${count === 1 ? 'line' : 'lines'}`;
  };

  const renderLines = (): void => {
    if (!terminalEl) return;
    if (lines.length === 0) {
      terminalEl.innerHTML = '';
      if (emptyEl) emptyEl.hidden = false;
    } else {
      if (emptyEl) emptyEl.hidden = true;
      terminalEl.innerHTML = lines
        .map((entry) => {
          // entry stored as `${levelClass}\u0000${text}` to preserve level styling.
          const sep = entry.indexOf('\u0000');
          const cls = sep >= 0 ? entry.slice(0, sep) : 'solver-log__line';
          const text = sep >= 0 ? entry.slice(sep + 1) : entry;
          return `<span class="${cls}">${escapeHtml(text)}</span>`;
        })
        .join('');
      if (autoScroll) {
        terminalEl.scrollTop = terminalEl.scrollHeight;
      }
    }
    updateCountBadge();
  };

  const stopPolling = (): void => {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const shouldPoll = (): boolean => !destroyed && (solving || expanded);

  const startPolling = (): void => {
    if (pollTimer !== null || !shouldPoll()) return;
    pollTimer = window.setInterval(() => {
      void poll();
    }, pollIntervalMs);
  };

  const syncPolling = (): void => {
    if (shouldPoll()) {
      startPolling();
    } else {
      stopPolling();
    }
  };

  const poll = async (): Promise<void> => {
    if (destroyed || !client || inFlight) return;
    if (!shouldPoll()) return;
    inFlight = true;
    try {
      const response = await client.getSolveLogs(since);
      const incoming = response.lines ?? [];
      if (incoming.length > 0) {
        const appended: string[] = [];
        for (const line of incoming) {
          const { text, level } = formatLine(line);
          appended.push(`${levelClass(level)}\u0000${text}`);
        }
        lines = lines.concat(appended);
        if (lines.length > maxLines) {
          lines = lines.slice(lines.length - maxLines);
        }
        // Advance the cursor using monotonic sequence numbers reported by the server.
        const lastSeq = incoming.reduce<number | null>((acc, line) => {
          return typeof line.seq === 'number' && Number.isFinite(line.seq)
            ? Math.max(acc ?? line.seq, line.seq)
            : acc;
        }, null);
        if (typeof response.next_seq === 'number' && Number.isFinite(response.next_seq)) {
          since = response.next_seq;
        } else if (lastSeq !== null) {
          since = lastSeq + 1;
        } else if (typeof response.count === 'number' && Number.isFinite(response.count)) {
          since = response.count;
        } else {
          since += incoming.length;
        }
        renderLines();
      } else if (typeof response.next_seq === 'number' && Number.isFinite(response.next_seq)) {
        since = response.next_seq;
      } else if (typeof response.count === 'number' && Number.isFinite(response.count)) {
        since = response.count;
      }
      setStatus(solving ? 'Polling while solving…' : 'Polling…');
    } catch (error) {
      if (error instanceof SolverApiError && error.status === 404) {
        // Endpoint not available yet: treat as empty log and keep polling quietly.
        setStatus('Logs unavailable');
      } else {
        setStatus('Log fetch failed');
      }
    } finally {
      inFlight = false;
    }
  };

  const clearLog = async (): Promise<void> => {
    if (destroyed) return;
    let nextSince = since;
    try {
      if (client) {
        const res = await client.clearSolveLogs();
        if (res && typeof res.next_seq === 'number' && Number.isFinite(res.next_seq)) {
          nextSince = res.next_seq;
        }
      }
    } catch (error) {
      if (!(error instanceof SolverApiError && error.status === 404)) {
        // Non-404 clear failures are swallowed to keep the UI responsive.
      }
    }
    lines = [];
    since = nextSince;
    renderLines();
    setStatus('Log cleared');
  };

  const setExpanded = (next: boolean): void => {
    expanded = next;
    element.classList.toggle('is-expanded', expanded);
    if (bodyEl) bodyEl.hidden = !expanded;
    if (toggleBtn) {
      toggleBtn.textContent = expanded ? 'Collapse' : 'Expand';
      toggleBtn.setAttribute('aria-expanded', String(expanded));
    }
    syncPolling();
    if (expanded) void poll();
  };

  const setAutoScroll = (next: boolean): void => {
    autoScroll = next;
    if (autoScrollBtn) {
      autoScrollBtn.textContent = `Auto-scroll: ${autoScroll ? 'On' : 'Off'}`;
      autoScrollBtn.setAttribute('aria-pressed', String(autoScroll));
      autoScrollBtn.classList.toggle('is-active', autoScroll);
    }
    if (autoScroll && terminalEl) {
      terminalEl.scrollTop = terminalEl.scrollHeight;
    }
  };

  const setSolving = (next: boolean): void => {
    solving = next;
    setStatus(solving ? 'Solving…' : 'Idle');
    syncPolling();
    if (shouldPoll()) void poll();
  };

  toggleBtn?.addEventListener('click', () => setExpanded(!expanded));
  autoScrollBtn?.addEventListener('click', () => setAutoScroll(!autoScroll));
  clearBtn?.addEventListener('click', () => { void clearLog(); });

  setExpanded(expanded);
  setAutoScroll(autoScroll);
  renderLines();

  const controller: SolverLogDrawerController = {
    element,
    setSolving,
    isSolving: () => solving,
    setExpanded,
    isExpanded: () => expanded,
    setAutoScroll,
    isAutoScroll: () => autoScroll,
    poll,
    clearLog,
    getLineCount: () => lines.length,
    destroy: () => {
      destroyed = true;
      stopPolling();
      element.remove();
    },
  };

  if (options.mount) options.mount.append(element);
  return controller;
}
