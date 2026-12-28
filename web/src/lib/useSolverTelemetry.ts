import {
  DEFAULT_BASE_URL,
  getStoredBaseUrl,
  setStoredBaseUrl,
  SolverClient,
  type GpuDevice,
  type GpuStatusResponse,
  type HealthResponse,
  type SolveStatusResponse,
  type SolverState,
} from '../api/solverClient';

export type ConnectionState = 'connecting' | 'online' | 'offline';

export interface GpuVramReadout {
  id: number;
  name: string;
  arch?: string;
  totalGb: number;
  usedGb: number;
  freeGb: number;
  usedPct: number;
}

export interface SolverTelemetrySnapshot {
  connection: ConnectionState;
  baseUrl: string;
  health: HealthResponse | null;
  gpu: GpuStatusResponse | null;
  solve: SolveStatusResponse | null;
  state: SolverState;
  gpus: GpuVramReadout[];
  cpuCores: number | null;
  systemRamGb: number | null;
  iteration: number;
  maxIterations: number;
  exploitability: number | null;
  elapsedMs: number;
  lastError: string | null;
  lastUpdatedAt: number | null;
}

export interface SolverTelemetryStore {
  getSnapshot: () => SolverTelemetrySnapshot;
  subscribe: (listener: (snapshot: SolverTelemetrySnapshot) => void) => () => void;
  refresh: () => Promise<SolverTelemetrySnapshot>;
  startPolling: (intervalMs?: number) => () => void;
  stopPolling: () => void;
  setBaseUrl: (baseUrl: string) => void;
  resetBaseUrl: () => void;
  patch: (patch: Partial<SolverTelemetrySnapshot>) => void;
  dispose: () => void;
}

const DEFAULT_POLL_INTERVAL_MS = 1000;

function normalizeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function firstFinite(...values: unknown[]): number | null {
  for (const value of values) {
    const num = normalizeNumber(value);
    if (num !== null) {
      return num;
    }
  }
  return null;
}

function formatError(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return String(error);
}

export function toGpuVramReadouts(gpuStatus: GpuStatusResponse | null): GpuVramReadout[] {
  if (!gpuStatus || !Array.isArray(gpuStatus.devices)) {
    return [];
  }
  return gpuStatus.devices.map((device: GpuDevice, index: number) => {
    const raw = device as unknown as Record<string, unknown>;
    const totalGb = firstFinite(
      device.vram_total_gb,
      device.total_gb,
      raw.vram_total,
    ) ?? 0;
    const explicitUsedGb = firstFinite(
      device.vram_used_gb,
      device.used_gb,
      raw.vram_used,
    );
    const explicitFreeGb = firstFinite(
      device.vram_free_gb,
      device.free_gb,
      raw.vram_free,
    );
    const usedGb = explicitUsedGb !== null
      ? explicitUsedGb
      : totalGb > 0 && explicitFreeGb !== null
        ? Math.max(0, totalGb - explicitFreeGb)
        : 0;
    const freeGb = explicitFreeGb ?? (totalGb > 0 ? Math.max(0, totalGb - usedGb) : 0);
    const safeTotal = totalGb > 0 ? totalGb : 0;
    const safeUsed = Math.max(0, Math.min(usedGb, safeTotal || usedGb));
    const usedPct = safeTotal > 0 ? Math.min(100, (safeUsed / safeTotal) * 100) : 0;
    return {
      id: typeof device.device_id === 'number' ? device.device_id : index,
      name: device.name || `GPU ${index}`,
      arch: device.arch,
      totalGb: safeTotal,
      usedGb: safeUsed,
      freeGb: Math.max(0, freeGb),
      usedPct,
    };
  });
}

function buildInitialSnapshot(baseUrl: string): SolverTelemetrySnapshot {
  return {
    connection: 'connecting',
    baseUrl,
    health: null,
    gpu: null,
    solve: null,
    state: 'idle',
    gpus: [],
    cpuCores: null,
    systemRamGb: null,
    iteration: 0,
    maxIterations: 0,
    exploitability: null,
    elapsedMs: 0,
    lastError: null,
    lastUpdatedAt: null,
  };
}

export function createSolverTelemetryStore(
  options: { client?: SolverClient; baseUrl?: string } = {},
): SolverTelemetryStore {
  const client = options.client ?? new SolverClient({ baseUrl: options.baseUrl ?? getStoredBaseUrl() });
  let snapshot = buildInitialSnapshot(client.getBaseUrl());
  const listeners = new Set<(next: SolverTelemetrySnapshot) => void>();
  let inFlight = false;
  let pollTimer: number | null = null;

  const notify = () => {
    for (const listener of listeners) {
      listener(snapshot);
    }
  };

  const refresh = async (): Promise<SolverTelemetrySnapshot> => {
    if (inFlight) {
      return snapshot;
    }
    inFlight = true;
    try {
      const [healthResult, gpuResult, solveResult] = await Promise.allSettled([
        client.getHealth(),
        client.getGpuStatus(),
        client.getSolveStatus(),
      ]);
      const health = healthResult.status === 'fulfilled' ? healthResult.value : null;
      const gpu = gpuResult.status === 'fulfilled' ? gpuResult.value : null;
      const solve = solveResult.status === 'fulfilled' ? solveResult.value : null;
      const online = healthResult.status === 'fulfilled' || solveResult.status === 'fulfilled' || gpuResult.status === 'fulfilled';
      const firstRejected = [healthResult, gpuResult, solveResult].find(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      const errorMessage = firstRejected ? formatError(firstRejected.reason) : null;

      const state: SolverState = solve?.state ?? health?.state ?? snapshot.state;
      const iteration = firstFinite(solve?.iteration, snapshot.iteration) ?? 0;
      const maxIterations = firstFinite(solve?.max_iterations, snapshot.maxIterations) ?? 0;
      const exploitability = firstFinite(solve?.exploitability, snapshot.exploitability);
      const elapsedMs = firstFinite(solve?.elapsed_ms, health?.elapsed_ms, snapshot.elapsedMs) ?? 0;
      const cpuCores = firstFinite(health?.cpu_cores, snapshot.cpuCores);
      const systemRamGb = firstFinite(health?.system_ram_gb, snapshot.systemRamGb);

      snapshot = {
        connection: online ? 'online' : 'offline',
        baseUrl: client.getBaseUrl(),
        health: health ?? snapshot.health,
        gpu: gpu ?? snapshot.gpu,
        solve: solve ?? snapshot.solve,
        state,
        gpus: gpu ? toGpuVramReadouts(gpu) : snapshot.gpus,
        cpuCores,
        systemRamGb,
        iteration,
        maxIterations,
        exploitability,
        elapsedMs,
        lastError: online ? null : errorMessage ?? snapshot.lastError,
        lastUpdatedAt: Date.now(),
      };
    } catch (error) {
      snapshot = {
        ...snapshot,
        connection: 'offline',
        lastError: formatError(error),
        lastUpdatedAt: Date.now(),
      };
    } finally {
      inFlight = false;
      notify();
    }
    return snapshot;
  };

  const stopPolling = () => {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const startPolling = (intervalMs = DEFAULT_POLL_INTERVAL_MS) => {
    stopPolling();
    void refresh();
    pollTimer = window.setInterval(() => {
      void refresh();
    }, Math.max(250, intervalMs));
    return stopPolling;
  };

  const setBaseUrl = (baseUrl: string) => {
    const normalized = client.setBaseUrl(baseUrl);
    const stored = setStoredBaseUrl(normalized);
    snapshot = {
      ...snapshot,
      baseUrl: stored,
      connection: 'connecting',
      lastError: null,
    };
    notify();
    void refresh();
  };

  const resetBaseUrl = () => {
    setBaseUrl(DEFAULT_BASE_URL);
  };

  const patch = (next: Partial<SolverTelemetrySnapshot>) => {
    snapshot = {
      ...snapshot,
      ...next,
      lastUpdatedAt: Date.now(),
    };
    notify();
  };

  const dispose = () => {
    stopPolling();
    listeners.clear();
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    startPolling,
    stopPolling,
    setBaseUrl,
    resetBaseUrl,
    patch,
    dispose,
  };
}

export const sharedSolverTelemetry = createSolverTelemetryStore();
