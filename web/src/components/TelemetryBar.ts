import {
  createSolverTelemetryStore,
  type ConnectionState,
  type GpuVramReadout,
  type SolverTelemetrySnapshot,
  type SolverTelemetryStore,
} from '../lib/useSolverTelemetry';
import type { SolverState } from '../api/solverClient';

export interface TelemetryBarOptions {
  store?: SolverTelemetryStore;
  pollIntervalMs?: number;
  mount?: HTMLElement;
}

export interface TelemetryBarController {
  readonly element: HTMLElement;
  readonly store: SolverTelemetryStore;
  render: (snapshot?: SolverTelemetrySnapshot) => void;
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

function formatNumber(value: number, fractionDigits = 0): string {
  return value.toLocaleString('en-US', {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  });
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
    return '—';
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
  const title = `${gpu.name}${gpu.arch ? ` (${gpu.arch})` : ''}: ${gpu.usedGb.toFixed(1)} / ${gpu.totalGb.toFixed(1)} GB used`;
  const hasTotal = gpu.totalGb > 0;
  const label = hasTotal ? `${gpu.usedGb.toFixed(1)}/${gpu.totalGb.toFixed(1)} GB` : 'VRAM unavailable';
  return `
    <div class="telemetry-gpu" title="${escapeHtml(title)}">
      <span class="telemetry-gpu__label">GPU ${gpu.id}</span>
      <span class="telemetry-gpu__track" role="meter" aria-label="GPU ${gpu.id} VRAM usage" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct.toFixed(1)}">
        <span class="telemetry-gpu__fill" style="width: ${pct.toFixed(1)}%"></span>
      </span>
      <span class="telemetry-gpu__value">${escapeHtml(label)}</span>
    </div>
  `;
}

export function renderTelemetryBarHtml(snapshot: SolverTelemetrySnapshot): string {
  const { connection, baseUrl, state, gpus, cpuCores, systemRamGb, iteration, maxIterations, exploitability, elapsedMs, lastError } = snapshot;
  const gpuMarkup = gpus.length > 0
    ? gpus.map(renderGpuBar).join('')
    : '<span class="telemetry-muted">No GPU telemetry</span>';
  const cpuLabel = cpuCores !== null ? `${formatNumber(cpuCores)} cores` : 'CPU —';
  const ramLabel = systemRamGb !== null ? `${formatNumber(systemRamGb, 1)} GB RAM` : 'RAM —';
  const iterationLabel = maxIterations > 0
    ? `${formatNumber(iteration)} / ${formatNumber(maxIterations)}`
    : formatNumber(iteration);
  const errorTitle = lastError ? ` title="${escapeHtml(lastError)}"` : '';

  return `
    <header class="telemetry-bar" data-connection="${connection}" data-state="${state}">
      <div class="telemetry-bar__group telemetry-bar__server">
        <span class="telemetry-dot telemetry-dot--${connection}" aria-hidden="true"></span>
        <span class="telemetry-bar__server-label">${escapeHtml(CONNECTION_LABELS[connection])}</span>
        <span class="telemetry-badge telemetry-badge--url"${errorTitle}>${escapeHtml(baseUrl)}</span>
      </div>

      <div class="telemetry-bar__group">
        <span class="telemetry-pill telemetry-pill--${state}">${escapeHtml(STATE_LABELS[state] ?? state)}</span>
      </div>

      <div class="telemetry-bar__group telemetry-bar__gpus">
        ${gpuMarkup}
      </div>

      <div class="telemetry-bar__group telemetry-bar__system">
        <span class="telemetry-stat"><span class="telemetry-stat__label">CPU</span><span class="telemetry-stat__value">${escapeHtml(cpuLabel)}</span></span>
        <span class="telemetry-stat"><span class="telemetry-stat__label">RAM</span><span class="telemetry-stat__value">${escapeHtml(ramLabel)}</span></span>
      </div>

      <div class="telemetry-bar__group telemetry-bar__metrics">
        <span class="telemetry-stat"><span class="telemetry-stat__label">Iter</span><span class="telemetry-stat__value">${escapeHtml(iterationLabel)}</span></span>
        <span class="telemetry-stat"><span class="telemetry-stat__label">Exploitability</span><span class="telemetry-stat__value">${escapeHtml(formatExploitability(exploitability))}</span></span>
        <span class="telemetry-stat"><span class="telemetry-stat__label">Elapsed</span><span class="telemetry-stat__value">${escapeHtml(formatElapsed(elapsedMs))}</span></span>
      </div>
    </header>
  `;
}

export function createTelemetryBar(options: TelemetryBarOptions = {}): TelemetryBarController {
  const store = options.store ?? createSolverTelemetryStore();
  const element = document.createElement('div');
  element.className = 'telemetry-bar-host';

  const render = (snapshot: SolverTelemetrySnapshot = store.getSnapshot()) => {
    element.innerHTML = renderTelemetryBarHtml(snapshot);
  };

  render();
  const unsubscribe = store.subscribe(render);
  const stopPolling = store.startPolling(options.pollIntervalMs);

  if (options.mount) {
    options.mount.appendChild(element);
  }

  return {
    element,
    store,
    render,
    destroy: () => {
      unsubscribe();
      stopPolling();
      element.remove();
    },
  };
}
