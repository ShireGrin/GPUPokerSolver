export type SolverState = 'idle' | 'building' | 'solving' | 'solved' | 'error';
export type SolverEngine = 'gpu_hip' | 'cpu_pcfr';
export type SolverPrecision = 'fp32' | 'bf16' | 'fp16' | 'mixed_fp8' | 'fp8';
export type GpuMode = 'auto' | 'single' | 'multi';

export interface HealthResponse {
  status: 'ok';
  mode: string;
  state: SolverState;
  has_tree: boolean;
  has_solver: boolean;
  job_id: string;
  elapsed_ms: number;
  last_error?: string;
  hip_enabled: boolean;
  cpu_cores: number;
  system_ram_gb: number;
  /** Board cards of the current tree, e.g. "AsKdQh" or "AsKdQhJc". */
  board?: string;
  /** Current street round of the loaded tree (1 flop, 2 turn, 3 river). */
  round?: number;
}

export interface GpuDevice {
  device_id: number;
  name: string;
  arch?: string;
  total_gb?: number;
  free_gb?: number;
  used_gb?: number;
  vram_total_gb?: number;
  vram_free_gb?: number;
  vram_used_gb?: number;
}

export interface GpuTelemetry {
  devices?: GpuDevice[];
  [key: string]: unknown;
}

export interface GpuStatusResponse {
  hip_enabled: boolean;
  device_count: number;
  devices: GpuDevice[];
  telemetry: GpuTelemetry | null;
}

export interface StreetCfg {
  bet?: number[];
  raise?: number[];
  donk?: number[];
  allin?: boolean;
  [key: string]: unknown;
}

export interface BetSizes {
  flop: number[];
  turn: number[];
  river: number[];
}

export interface PlayerStreetConfig {
  flop?: StreetCfg;
  turn?: StreetCfg;
  river?: StreetCfg;
}

export interface TreeBuildRequest {
  pot: number;
  effective_stack: number;
  board: string;
  range_oop: string;
  range_ip: string;
  raise_limit?: number;
  allin_threshold?: number;
  bet_sizes?: BetSizes;
  oop?: PlayerStreetConfig;
  ip?: PlayerStreetConfig;
}

export interface TreeBuildResponse {
  status: 'ok';
  job_id: string;
  board: string;
  round: 1 | 2 | 3;
  range_oop_combos: number;
  range_ip_combos: number;
  has_tree: true;
  elapsed_ms: number;
  root_node_id: string;
}

export interface TreeEstimateRequest {
  engine: SolverEngine;
  precision?: SolverPrecision;
  gpu_mode?: GpuMode;
  gpu_count?: number;
  cpu_halffloats?: number;
  board?: string;
  range_oop?: string;
  range_ip?: string;
}

export interface GpuEstimateDevice {
  device_id: number;
  slice_gb: number;
  free_gb?: number;
  fits?: boolean;
}

export interface GpuEstimateResponse {
  engine: 'gpu_hip';
  precision: string;
  gpu_count: number;
  total_gb: number;
  per_device_gb: number;
  devices: GpuEstimateDevice[];
  fits: boolean;
  system_ram_gb: number;
  alternatives: string[];
}

export interface CpuEstimateResponse {
  engine: 'cpu_pcfr';
  cpu_gb: number;
  system_ram_gb: number;
  fits: boolean;
}

export type TreeEstimateResponse = GpuEstimateResponse | CpuEstimateResponse;

export interface SolveStartRequest {
  engine: SolverEngine;
  precision?: SolverPrecision;
  gpu_mode?: GpuMode;
  gpu_count?: number;
  iterations: number;
  accuracy: number;
  log_interval?: number;
  threads?: number;
  use_isomorphism?: boolean;
  cpu_halffloats?: number;
}

export interface SolveStartResponse {
  status: 'started';
  job_id: string;
}

export interface SolveStatusResponse {
  state: SolverState;
  job_id: string;
  elapsed_ms: number;
  error: string;
  iteration: number;
  max_iterations: number;
  exploitability: number;
  gpu_telemetry: GpuTelemetry | null;
}

export interface SolveStopResponse {
  status: 'stopping' | 'idle';
}

export interface SolveLogLine {
  seq?: number;
  ts?: number;
  level?: string;
  message?: string;
  text?: string;
  [key: string]: unknown;
}

export interface SolveLogsResponse {
  lines: SolveLogLine[];
  next_seq?: number;
  count?: number;
  error?: string;
}

export interface SolveLogsClearResponse {
  status?: string;
  next_seq?: number;
}

export interface NodeAction {
  action: string;
  amount: number;
  child_node_id?: string;
  is_locked?: boolean;
}

export interface ActionNodeResponse {
  node_id: string;
  round: number;
  pot: number;
  type: 'action';
  player: 0 | 1;
  actions: NodeAction[];
  combos?: string[];
  strategy?: number[][][];
  evs?: number[][][];
  strategy_error?: string;
}

export interface ChanceNodeResponse {
  node_id: string;
  round: number;
  pot: number;
  type: 'chance';
  child_node_id?: string;
}

export interface ShowdownNodeResponse {
  node_id: string;
  round: number;
  pot: number;
  type: 'showdown';
}

export interface TerminalNodeResponse {
  node_id: string;
  round: number;
  pot: number;
  type: 'terminal';
}

export type SolveNodeResponse =
  | ActionNodeResponse
  | ChanceNodeResponse
  | ShowdownNodeResponse
  | TerminalNodeResponse;

export interface TreeStructureAction {
  action: string;
  amount: number;
  node_id?: string;
  label?: string;
  is_allin?: boolean;
  child?: TreeStructureNode;
  children?: TreeStructureNode[];
}

export interface TreeStructureNode {
  node_id: string;
  round?: number;
  pot?: number;
  type?: 'action' | 'chance' | 'showdown' | 'terminal';
  /** 1 = OOP, 0 = IP (mirrors ActionNodeResponse.player). */
  player?: 0 | 1;
  actions?: TreeStructureAction[];
  child?: TreeStructureNode;
  children?: TreeStructureNode[];
  /** Number of community cards required to resolve this chance node. */
  required_street_cards?: number;
  street?: string;
  label?: string;
}

export interface TreeStructureResponse {
  status?: string;
  root_node_id?: string;
  board?: string;
  round?: number;
  required_street_cards?: number;
  nodes?: TreeStructureNode[];
  root?: TreeStructureNode;
  actions?: TreeStructureAction[];
  error?: string;
}

export interface ClearAllLocksRequest {
  clear_all: true;
}

export interface SetNodeLockRequest {
  node_id: string;
  deal_index?: number;
  strategy: number[];
  mask?: boolean[];
}

export type SolveLockRequest = ClearAllLocksRequest | SetNodeLockRequest;

export interface SolveLockResponse {
  status: 'ok';
  active_locks: number;
}

export interface SolverClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export const DEFAULT_BASE_URL = '/solver';
export const BASE_URL_STORAGE_KEY = 'gpu-poker-solver.api-base-url';

export class SolverApiError extends Error {
  readonly status: number;
  readonly statusText: string;
  readonly url: string;
  readonly body: unknown;

  constructor(status: number, statusText: string, url: string, body: unknown) {
    super(`Solver API request failed (${status} ${statusText}): ${url}`);
    this.name = 'SolverApiError';
    this.status = status;
    this.statusText = statusText;
    this.url = url;
    this.body = body;
  }
}

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, '');
}

function normalizeBaseUrl(value: string | null | undefined): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    return DEFAULT_BASE_URL;
  }
  return trimTrailingSlashes(trimmed) || DEFAULT_BASE_URL;
}

export function getStoredBaseUrl(): string {
  try {
    if (typeof localStorage !== 'undefined') {
      return normalizeBaseUrl(localStorage.getItem(BASE_URL_STORAGE_KEY));
    }
  } catch {
    // Storage can be unavailable in privacy-restricted contexts.
  }
  return DEFAULT_BASE_URL;
}

export function setStoredBaseUrl(baseUrl: string): string {
  const normalized = normalizeBaseUrl(baseUrl);
  try {
    if (typeof localStorage !== 'undefined') {
      if (normalized === DEFAULT_BASE_URL) {
        localStorage.removeItem(BASE_URL_STORAGE_KEY);
      } else {
        localStorage.setItem(BASE_URL_STORAGE_KEY, normalized);
      }
    }
  } catch {
    // Ignore storage failures and still return the normalized value.
  }
  return normalized;
}

async function parseResponseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export class SolverClient {
  private baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: SolverClientOptions = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? getStoredBaseUrl());
    this.fetchImpl = options.fetchImpl ?? fetch.bind(globalThis);
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  setBaseUrl(baseUrl: string): string {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    return this.baseUrl;
  }

  private buildUrl(path: string, query?: Record<string, string | number | boolean | undefined>): string {
    const suffix = path.startsWith('/') ? path : `/${path}`;
    const url = `${this.baseUrl}${suffix}`;
    if (!query) {
      return url;
    }
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) {
        params.set(key, String(value));
      }
    }
    const queryString = params.toString();
    return queryString ? `${url}?${queryString}` : url;
  }

  private async request<T>(method: string, path: string, options: { body?: unknown; query?: Record<string, string | number | boolean | undefined> } = {}): Promise<T> {
    const url = this.buildUrl(path, options.query);
    const init: RequestInit = {
      method,
      headers: {
        Accept: 'application/json',
      },
    };

    if (options.body !== undefined) {
      init.headers = {
        ...init.headers,
        'Content-Type': 'application/json',
      };
      init.body = JSON.stringify(options.body);
    }

    const response = await this.fetchImpl(url, init);
    const body = await parseResponseBody(response);
    if (!response.ok) {
      throw new SolverApiError(response.status, response.statusText, url, body);
    }
    return body as T;
  }

  getHealth(): Promise<HealthResponse> {
    return this.request<HealthResponse>('GET', '/health');
  }

  getGpuStatus(): Promise<GpuStatusResponse> {
    return this.request<GpuStatusResponse>('GET', '/gpu/status');
  }

  buildTree(payload: TreeBuildRequest): Promise<TreeBuildResponse> {
    return this.request<TreeBuildResponse>('POST', '/tree/build', { body: payload });
  }

  estimateTree(payload: TreeEstimateRequest): Promise<TreeEstimateResponse> {
    return this.request<TreeEstimateResponse>('POST', '/tree/estimate', { body: payload });
  }

  startSolve(payload: SolveStartRequest): Promise<SolveStartResponse> {
    return this.request<SolveStartResponse>('POST', '/solve/start', { body: payload });
  }

  getSolveStatus(): Promise<SolveStatusResponse> {
    return this.request<SolveStatusResponse>('GET', '/solve/status');
  }

  stopSolve(): Promise<SolveStopResponse> {
    return this.request<SolveStopResponse>('POST', '/solve/stop');
  }

  async getSolveLogs(since?: number, limit?: number): Promise<SolveLogsResponse> {
    try {
      const result = await this.request<SolveLogsResponse>('GET', '/solve/logs', {
        query: { since, limit },
      });
      if (!result || typeof result !== 'object') {
        return { lines: [] };
      }
      const lines = Array.isArray(result.lines) ? result.lines : [];
      return { ...result, lines };
    } catch (error) {
      if (error instanceof SolverApiError && error.status === 404) {
        return { lines: [] };
      }
      return { lines: [] };
    }
  }

  async clearSolveLogs(): Promise<SolveLogsClearResponse | null> {
    try {
      return await this.request<SolveLogsClearResponse>('POST', '/solve/logs/clear');
    } catch (error) {
      if (error instanceof SolverApiError && error.status === 404) {
        return null;
      }
      return null;
    }
  }

  getTreeStructure(): Promise<TreeStructureResponse> {
    return this.request<TreeStructureResponse>('GET', '/tree/structure');
  }

  getSolveNode(nodeId: string, cards?: string): Promise<SolveNodeResponse> {
    return this.request<SolveNodeResponse>('GET', '/solve/node', {
      query: {
        node_id: nodeId,
        cards,
      },
    });
  }

  lockNode(payload: SolveLockRequest): Promise<SolveLockResponse> {
    return this.request<SolveLockResponse>('POST', '/solve/lock', { body: payload });
  }

  clearLocks(): Promise<SolveLockResponse> {
    return this.lockNode({ clear_all: true });
  }
}

export function createSolverClient(options?: SolverClientOptions): SolverClient {
  return new SolverClient(options);
}
