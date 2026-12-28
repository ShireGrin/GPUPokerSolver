/**
 * Modular application shell for GPUPokerSolver Studio.
 *
 * Owns the sticky compact top bar (brand, 4 primary nav tabs, live solver
 * status + GPU VRAM strip with an editable server-URL popover) and full-width
 * active-view switching. View content is mounted by the bootstrap into the
 * provided panel hosts.
 */

import templateHtml from './app-shell.html?raw';
import {
  sharedSolverTelemetry,
  type ConnectionState,
  type GpuVramReadout,
  type SolverTelemetrySnapshot,
  type SolverTelemetryStore,
} from '../lib/useSolverTelemetry.ts';
import type { SolverState } from '../api/solverClient.ts';

export type ShellView = 'tourneys' | 'setup' | 'strategy' | 'trainer' | 'stats-mda';

export interface AppShellOptions {
  store?: SolverTelemetryStore;
  initialView?: ShellView;
  mount?: HTMLElement;
  onViewChange?: (view: ShellView) => void;
}

export interface AppShellController {
  readonly element: HTMLElement;
  readonly store: SolverTelemetryStore;
  getView: () => ShellView;
  setView: (view: ShellView) => void;
  getViewPanel: (view: ShellView) => HTMLElement | null;
  destroy: () => void;
}

const CONNECTION_LABELS: Record<ConnectionState, string> = {
  connecting: 'Connecting',
  online: 'Connected',
  offline: 'Offline',
};

const STATE_LABELS: Record<SolverState, string> = {
  idle: 'Idle',
  building: 'Building tree',
  solving: 'Solving',
  solved: 'Solved',
  error: 'Error',
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatNumber(value: number): string {
  return value.toLocaleString('en-US');
}

function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, '0')}m ${String(seconds).padStart(2, '0')}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  }
  return `${seconds}s`;
}

function formatExploitability(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return '\u2014';
  }
  if (value === 0) {
    return '0';
  }
  const abs = Math.abs(value);
  if (abs >= 0.01) {
    return `${value.toFixed(4)}%`;
  }
  return `${value.toExponential(2)}%`;
}

function renderGpuBar(gpu: GpuVramReadout): string {
  const pct = Math.max(0, Math.min(100, gpu.usedPct));
  const hasTotal = gpu.totalGb > 0;
  const label = hasTotal ? `${gpu.usedGb.toFixed(1)}/${gpu.totalGb.toFixed(1)}G` : 'n/a';
  const title = `${gpu.name}${gpu.arch ? ` (${gpu.arch})` : ''}: ${gpu.usedGb.toFixed(1)} / ${gpu.totalGb.toFixed(1)} GB`;
  return `
    <span class="solver-status__gpu" title="${escapeHtml(title)}">
      <span class="solver-status__gpu-label">GPU ${gpu.id}</span>
      <span class="solver-status__gpu-track" role="meter" aria-label="GPU ${gpu.id} VRAM" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct.toFixed(1)}">
        <span class="solver-status__gpu-fill" style="width: ${pct.toFixed(1)}%"></span>
      </span>
      <span class="solver-status__gpu-value">${escapeHtml(label)}</span>
    </span>
  `;
}

export function createAppShell(options: AppShellOptions = {}): AppShellController {
  const store = options.store ?? sharedSolverTelemetry;
  const template = document.createElement('template');
  template.innerHTML = templateHtml.trim();
  const element = template.content.firstElementChild as HTMLElement | null;
  if (!element) {
    throw new Error('App shell template is empty');
  }

  const tabButtons = Array.from(element.querySelectorAll<HTMLButtonElement>('[data-view]'));
  const viewPanels = Array.from(element.querySelectorAll<HTMLElement>('[data-view-panel]'));
  const connectionButton = element.querySelector<HTMLButtonElement>('[data-connection-button]');
  const connectionDot = element.querySelector<HTMLElement>('[data-connection-dot]');
  const connectionLabel = element.querySelector<HTMLElement>('[data-connection-label]');
  const statePill = element.querySelector<HTMLElement>('[data-state-pill]');
  const gpuStrip = element.querySelector<HTMLElement>('[data-gpu-strip]');
  const iterEl = element.querySelector<HTMLElement>('[data-iter]');
  const exploitEl = element.querySelector<HTMLElement>('[data-exploit]');
  const elapsedEl = element.querySelector<HTMLElement>('[data-elapsed]');
  const popover = element.querySelector<HTMLElement>('[data-url-popover]');
  const urlInput = element.querySelector<HTMLInputElement>('[data-url-input]');
  const urlSave = element.querySelector<HTMLButtonElement>('[data-url-save]');
  const urlReset = element.querySelector<HTMLButtonElement>('[data-url-reset]');
  const urlCancel = element.querySelector<HTMLButtonElement>('[data-url-cancel]');

  let currentView: ShellView = options.initialView ?? 'setup';

  const getViewPanel = (view: ShellView): HTMLElement | null =>
    viewPanels.find((panel) => panel.dataset.viewPanel === view) ?? null;

  const setView = (view: ShellView): void => {
    currentView = view;
    for (const btn of tabButtons) {
      const active = btn.dataset.view === view;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    }
    for (const panel of viewPanels) {
      panel.hidden = panel.dataset.viewPanel !== view;
    }
    options.onViewChange?.(view);
  };

  const renderStatus = (snapshot: SolverTelemetrySnapshot): void => {
    if (connectionDot) {
      connectionDot.dataset.connection = snapshot.connection;
    }
    if (connectionLabel) {
      connectionLabel.textContent = CONNECTION_LABELS[snapshot.connection];
    }
    if (statePill) {
      statePill.textContent = STATE_LABELS[snapshot.state] ?? snapshot.state;
      statePill.dataset.state = snapshot.state;
    }
    if (gpuStrip) {
      gpuStrip.innerHTML = snapshot.gpus.length > 0
        ? snapshot.gpus.map(renderGpuBar).join('')
        : '<span class="solver-status__gpu-empty">No GPU</span>';
    }
    if (iterEl) {
      iterEl.textContent = snapshot.maxIterations > 0
        ? `${formatNumber(snapshot.iteration)}/${formatNumber(snapshot.maxIterations)}`
        : formatNumber(snapshot.iteration);
    }
    if (exploitEl) {
      exploitEl.textContent = formatExploitability(snapshot.exploitability);
    }
    if (elapsedEl) {
      elapsedEl.textContent = formatElapsed(snapshot.elapsedMs);
    }
    if (connectionButton && snapshot.lastError) {
      connectionButton.title = snapshot.lastError;
    }
  };

  const openPopover = (): void => {
    if (!popover) return;
    if (urlInput) {
      urlInput.value = store.getSnapshot().baseUrl;
    }
    popover.hidden = false;
    connectionButton?.setAttribute('aria-expanded', 'true');
    urlInput?.focus();
  };

  const closePopover = (): void => {
    if (!popover) return;
    popover.hidden = true;
    connectionButton?.setAttribute('aria-expanded', 'false');
  };

  const onTabClick = (event: Event): void => {
    const target = event.target as HTMLElement | null;
    const btn = target?.closest<HTMLButtonElement>('[data-view]');
    if (!btn) return;
    const view = btn.dataset.view as ShellView | undefined;
    if (view) setView(view);
  };

  const onConnectionClick = (): void => {
    if (popover?.hidden === false) {
      closePopover();
    } else {
      openPopover();
    }
  };

  const onUrlSave = (): void => {
    if (!urlInput) return;
    const value = urlInput.value.trim();
    if (value) {
      store.setBaseUrl(value);
    }
    closePopover();
  };

  const onUrlReset = (): void => {
    store.resetBaseUrl();
    if (urlInput) {
      urlInput.value = store.getSnapshot().baseUrl;
    }
  };

  const onUrlCancel = (): void => {
    closePopover();
  };

  const onUrlKeydown = (event: KeyboardEvent): void => {
    if (event.key === 'Enter') {
      event.preventDefault();
      onUrlSave();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      closePopover();
    }
  };

  const onDocumentClick = (event: MouseEvent): void => {
    if (!popover || popover.hidden) return;
    const target = event.target as Node | null;
    if (target && !popover.contains(target) && !connectionButton?.contains(target)) {
      closePopover();
    }
  };

  element.addEventListener('click', onTabClick);
  connectionButton?.addEventListener('click', onConnectionClick);
  urlSave?.addEventListener('click', onUrlSave);
  urlReset?.addEventListener('click', onUrlReset);
  urlCancel?.addEventListener('click', onUrlCancel);
  urlInput?.addEventListener('keydown', onUrlKeydown);
  document.addEventListener('click', onDocumentClick);

  const unsubscribe = store.subscribe(renderStatus);
  const stopPolling = store.startPolling();
  renderStatus(store.getSnapshot());
  setView(currentView);

  if (options.mount) {
    options.mount.appendChild(element);
  }

  return {
    element,
    store,
    getView: () => currentView,
    setView,
    getViewPanel,
    destroy: () => {
      unsubscribe();
      stopPolling();
      element.removeEventListener('click', onTabClick);
      connectionButton?.removeEventListener('click', onConnectionClick);
      urlSave?.removeEventListener('click', onUrlSave);
      urlReset?.removeEventListener('click', onUrlReset);
      urlCancel?.removeEventListener('click', onUrlCancel);
      urlInput?.removeEventListener('keydown', onUrlKeydown);
      document.removeEventListener('click', onDocumentClick);
      element.remove();
    },
  };
}

export default createAppShell;
