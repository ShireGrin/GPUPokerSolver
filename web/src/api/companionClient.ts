/**
 * Typed client for the local PT4 + texassolver_db Companion API.
 *
 * Routes are proxied by Vite from `/api/*` to the FastAPI companion
 * service (default `http://127.0.0.1:8766`) with the `/api` prefix stripped.
 */

export interface CompanionConfig {
  pt4_connected: boolean;
  solver_db_connected: boolean;
  pt4_error?: string | null;
  solver_db_error?: string | null;
  default_players?: string[];
  pt4_databases?: string[];
  solver_url?: string;
}

export interface CompanionHealth extends CompanionConfig {
  status?: string;
}

export interface SolverBetSizes {
  flop?: number[];
  turn?: number[];
  river?: number[];
}

export interface SolverPayload {
  board: string;
  range_oop: string;
  range_ip: string;
  pot: number;
  effective_stack: number;
  street: string;
  bet_sizes?: SolverBetSizes;
  /** Optional actual turn card from the imported hand (distinct from `board`). */
  preselected_turn?: string;
  /** Optional actual river card from the imported hand (distinct from `board`). */
  preselected_river?: string;
}

export interface VillainProfile {
  player_name?: string;
  vpip?: number | null;
  pfr?: number | null;
  threebet?: number | null;
  af?: number | null;
  wtsd?: number | null;
  cnt_hands?: number | null;
  cluster_name?: string | null;
}

export interface TourneySummary {
  id_tourney: number;
  tourney_no?: string | null;
  date_start?: string | null;
  buyin?: number | null;
  fee?: number | null;
  cnt_players?: number | null;
  finish?: number | null;
  amt_won?: number | null;
  total_hands?: number | null;
  smart_solvable_hands?: number | null;
  total_ev_loss?: number | null;
  reviewed_decisions?: number | null;
}

export interface TourneysResponse {
  tourneys: TourneySummary[];
  count: number;
  error?: string;
}

export interface SmartClassification {
  solvable_street: 'flop' | 'turn' | 'river';
  category: string;
  label?: string;
}

export interface HandSummary {
  id_hand: number;
  id_tourney?: number;
  hand_no?: number | null;
  date_played?: string | null;
  player_name?: string | null;
  hero_name?: string | null;
  hero_hole_cards?: string | null;
  villain_name?: string | null;
  villain_profile?: VillainProfile | null;
  solvable_street?: 'flop' | 'turn' | 'river' | null;
  smart_classification?: SmartClassification | null;
  board?: string | null;
  pot?: number | null;
  effective_stack?: number | null;
  amt_bb?: number | null;
  ev_loss?: number | null;
  gto_action?: string | null;
  action_taken?: string | null;
}

export interface HandsResponse {
  hands: HandSummary[];
  count: number;
  id_tourney: number;
  error?: string;
}

export interface HandDetail extends HandSummary {
  history?: string | null;
  villain_range_source?: 'cluster' | 'fallback';
  gto_solver_payload?: SolverPayload;
  villain_solver_payload?: SolverPayload;
  /** Optional actual turn card of the hand, used to pre-highlight the runout. */
  preselected_turn?: string;
  /** Optional actual river card of the hand, used to pre-highlight the runout. */
  preselected_river?: string;
}

export interface LeakDecision {
  id_decision: number;
  id_hand: number;
  street?: string | null;
  action_sequence?: string | null;
  action_taken?: string | null;
  gto_action?: string | null;
  ev_action?: number | null;
  ev_gto?: number | null;
  ev_loss?: number | null;
  player_name?: string | null;
}

export interface LeaksResponse {
  id_tourney: number;
  leaks: LeakDecision[];
  total_ev_loss: number;
  error?: string;
}

export interface SavedSolveSummary {
  id_solve: number;
  id_hand?: number | null;
  parent_id_solve?: number | null;
  name?: string | null;
  label?: string | null;
  board?: string | null;
  pot?: number | null;
  effective_stack?: number | null;
  created_at?: string | null;
  [key: string]: unknown;
}

export interface SavedSolvesResponse {
  solves: SavedSolveSummary[];
  count?: number;
  error?: string;
}

export interface MdaCluster {
  id_cluster: number;
  cluster_name: string;
  vpip_mean: number;
  pfr_mean: number;
  threebet_mean: number;
  af_mean: number;
  wtsd_mean: number;
}

export interface MdaScenario {
  id_scenario: number;
  name: string;
  description: string;
  frequency: number;
  typical_pot_bb: number;
  parent_scenario_id: number | null;
}

export interface MdaPosition {
  id_position: number;
  name: string;
  seat_order: number;
}

export interface MdaStackCluster {
  id_stack_cluster: number;
  cluster_name: string;
  bb_min: number;
  bb_max: number;
}

export interface MdaFiltersResponse {
  clusters: MdaCluster[];
  scenarios: MdaScenario[];
  positions: MdaPosition[];
  stack_clusters: MdaStackCluster[];
}

export interface MdaHand {
  weight: number;
  count: number;
}

export interface MdaRangeResponse {
  range_text: string;
  hands: Record<string, MdaHand>;
  total_hands: number;
  rows_matched: number;
  editable: boolean;
}

export interface MdaRangeSaveResponse {
  status: string;
  cluster_id: number;
  scenario_id: number;
  position_id: number;
  stack_id: number;
  range_text: string;
}

export interface StatsFilterParams {
  player?: string;
  db?: string;
  position?: string;
  min_stack_bb?: number;
  max_stack_bb?: number;
  min_buyin?: number;
  max_buyin?: number;
  date_from?: string;
  date_to?: string;
  tourney_id?: number;
  refresh?: boolean;
}

export interface StatsOverall {
  hands: number;
  vpip_pct: number;
  pfr_pct: number;
  threebet_pct: number;
  net_bb: number;
  ev_bb: number;
  bb_per_100: number;
  ev_bb_per_100: number;
  gto_decisions: number;
  total_ev_loss: number;
}

export interface StatsPositionBreakdown {
  position: string;
  hands: number;
  vpip_pct: number;
  pfr_pct: number;
  net_bb: number;
  ev_bb: number;
}

export interface StatsStackBreakdown {
  bucket: string;
  hands: number;
  vpip_pct: number;
  pfr_pct: number;
  net_bb: number;
  ev_bb: number;
}

export interface StatsSummaryResponse {
  overall: StatsOverall;
  by_position: StatsPositionBreakdown[];
  by_stack: StatsStackBreakdown[];
  cached?: boolean;
}

export interface StatsHand {
  dealt: number;
  played: number;
  freq: number;
  net_bb: number;
  ev_bb: number;
  bb_per_100: number;
  ev_bb_per_100: number;
}

export interface StatsRangesResponse {
  hands: Record<string, StatsHand>;
  total_dealt: number;
  total_played: number;
  vpip_pct: number;
  range_text: string;
  cached?: boolean;
}

export type StatsRangeAction = 'all' | 'vpip' | 'pfr' | 'rfi' | 'call' | 'limp';

export type AutoEvRangeMode = 'gto' | 'cluster';
export type AutoEvEngine = 'gpu_hip' | 'cpu_pcfr';
export type AutoEvPrecision = 'bf16' | 'fp16' | 'fp32' | 'mixed_fp8';
export type AutoEvState = 'idle' | 'running' | 'stopping' | 'completed' | 'stopped' | 'failed';

export interface AutoEvStartRequest {
  player: string;
  id_tourney?: number | null;
  limit?: number;
  mode?: 'smart' | 'flop_hu' | 'all';
  range_mode?: AutoEvRangeMode;
  engine?: AutoEvEngine;
  precision?: AutoEvPrecision;
  iterations?: number;
  accuracy?: number;
  force?: boolean;
}

export interface AutoEvStartResponse {
  status: 'started';
  job_id: string;
}

export interface AutoEvLogEntry {
  seq: number;
  ts: number;
  level: string;
  message: string;
}

export interface AutoEvStatusResponse {
  state: AutoEvState;
  job_id: string | null;
  player: string | null;
  id_tourney: number | null;
  processed: number;
  total: number;
  succeeded: number;
  failed: number;
  current_hand_id: number | null;
  started_at: number | null;
  finished_at: number | null;
  error: string | null;
  logs: AutoEvLogEntry[];
  next_seq: number;
}

export interface AutoEvStopResponse {
  status: 'stopping' | 'idle';
}

export interface AutoEvResultRow {
  id_decision: number;
  id_hand: number;
  id_player?: number;
  street?: string | null;
  action_sequence?: string | null;
  action_taken?: string | null;
  gto_action?: string | null;
  ev_action?: number | null;
  ev_gto?: number | null;
  ev_loss?: number | null;
  player_name?: string | null;
  hand_no?: string | number | null;
  board?: string | null;
  id_tourney?: number | null;
}

export interface AutoEvResultsResponse {
  results: AutoEvResultRow[];
}

export class CompanionApiError extends Error {
  readonly status: number;
  readonly statusText: string;
  readonly body: unknown;

  constructor(status: number, statusText: string, body: unknown) {
    super(`Companion API ${status} ${statusText}`.trim());
    this.name = 'CompanionApiError';
    this.status = status;
    this.statusText = statusText;
    this.body = body;
  }
}

export interface CompanionClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

function buildQuery(params: Record<string, string | number | boolean | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') {
      continue;
    }
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

export class CompanionClient {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: CompanionClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? '/api').replace(/\/$/, '');
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
  }

  private async request<T>(
    path: string,
    options: { method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; body?: unknown } = {},
  ): Promise<T> {
    const init: RequestInit = {
      method: options.method ?? 'GET',
      headers: { Accept: 'application/json' },
    };
    if (options.body !== undefined) {
      init.headers = {
        ...(init.headers as Record<string, string>),
        'Content-Type': 'application/json',
      };
      init.body = JSON.stringify(options.body);
    }
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, init);
    const text = await response.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    if (!response.ok) {
      throw new CompanionApiError(response.status, response.statusText, parsed);
    }
    return parsed as T;
  }

  getHealth(): Promise<CompanionHealth> {
    return this.request<CompanionHealth>('/health');
  }

  getConfig(): Promise<CompanionConfig> {
    return this.request<CompanionConfig>('/config');
  }

  getTourneys(params: {
    player?: string;
    limit?: number;
    offset?: number;
    minBuyin?: number;
    maxBuyin?: number;
    db?: string;
  } = {}): Promise<TourneysResponse> {
    const query = buildQuery({
      player: params.player,
      limit: params.limit,
      offset: params.offset,
      min_buyin: params.minBuyin,
      max_buyin: params.maxBuyin,
      db: params.db,
    });
    return this.request<TourneysResponse>(`/tourneys${query}`);
  }

  getTourneyHands(
    idTourney: number,
    params: {
      player?: string;
      mode?: 'smart' | 'flop_hu' | 'all';
      limit?: number;
      offset?: number;
      db?: string;
    } = {},
  ): Promise<HandsResponse> {
    const query = buildQuery({
      player: params.player,
      mode: params.mode,
      limit: params.limit,
      offset: params.offset,
      db: params.db,
    });
    return this.request<HandsResponse>(`/tourneys/${idTourney}/hands${query}`);
  }

  getHand(idHand: number, params: { player?: string; db?: string } = {}): Promise<HandDetail> {
    const query = buildQuery({ player: params.player, db: params.db });
    return this.request<HandDetail>(`/hands/${idHand}${query}`);
  }

  getTourneyLeaks(idTourney: number): Promise<LeaksResponse> {
    return this.request<LeaksResponse>(`/tourneys/${idTourney}/leaks`);
  }

  getSolves(limit?: number): Promise<SavedSolvesResponse> {
    const query = buildQuery({ limit });
    return this.request<SavedSolvesResponse>(`/solves${query}`);
  }

  saveSolve(payload: { id_hand?: number | null; parent_id_solve?: number | null } = {}): Promise<SavedSolveSummary> {
    return this.request<SavedSolveSummary>('/solves/save', { method: 'POST', body: payload });
  }

  loadSolve(idSolve: number): Promise<unknown> {
    return this.request<unknown>(`/solves/${idSolve}/load`, { method: 'POST' });
  }

  deleteSolve(idSolve: number): Promise<unknown> {
    return this.request<unknown>(`/solves/${idSolve}`, { method: 'DELETE' });
  }

  getMdaFilters(): Promise<MdaFiltersResponse> {
    return this.request<MdaFiltersResponse>('/mda/filters');
  }

  getMdaRange(params: {
    cluster_id?: number;
    scenario_id?: number;
    position_id?: number;
    stack_id?: number;
    clean?: boolean;
  } = {}): Promise<MdaRangeResponse> {
    const query = buildQuery({
      cluster_id: params.cluster_id,
      scenario_id: params.scenario_id,
      position_id: params.position_id,
      stack_id: params.stack_id,
      clean: params.clean,
    });
    return this.request<MdaRangeResponse>(`/mda/range${query}`);
  }

  saveMdaRange(payload: {
    cluster_id: number;
    scenario_id: number;
    position_id: number;
    stack_id: number;
    range_text: string;
  }): Promise<MdaRangeSaveResponse> {
    return this.request<MdaRangeSaveResponse>('/mda/range', { method: 'PUT', body: payload });
  }

  getStatsSummary(params: StatsFilterParams = {}): Promise<StatsSummaryResponse> {
    const query = buildQuery({
      player: params.player,
      db: params.db,
      position: params.position,
      min_stack_bb: params.min_stack_bb,
      max_stack_bb: params.max_stack_bb,
      min_buyin: params.min_buyin,
      max_buyin: params.max_buyin,
      date_from: params.date_from,
      date_to: params.date_to,
      tourney_id: params.tourney_id,
      refresh: params.refresh ? true : undefined,
    });
    return this.request<StatsSummaryResponse>(`/stats/summary${query}`);
  }

  getStatsRanges(
    params: StatsFilterParams & { action?: StatsRangeAction } = {},
  ): Promise<StatsRangesResponse> {
    const query = buildQuery({
      player: params.player,
      db: params.db,
      position: params.position,
      min_stack_bb: params.min_stack_bb,
      max_stack_bb: params.max_stack_bb,
      min_buyin: params.min_buyin,
      max_buyin: params.max_buyin,
      date_from: params.date_from,
      date_to: params.date_to,
      tourney_id: params.tourney_id,
      action: params.action,
      refresh: params.refresh ? true : undefined,
    });
    return this.request<StatsRangesResponse>(`/stats/ranges${query}`);
  }

  startAutoEv(payload: AutoEvStartRequest): Promise<AutoEvStartResponse> {
    return this.request<AutoEvStartResponse>('/auto-ev/start', {
      method: 'POST',
      body: payload,
    });
  }

  getAutoEvStatus(sinceSeq = 0): Promise<AutoEvStatusResponse> {
    const query = buildQuery({ since_seq: sinceSeq });
    return this.request<AutoEvStatusResponse>(`/auto-ev/status${query}`);
  }

  stopAutoEv(): Promise<AutoEvStopResponse> {
    return this.request<AutoEvStopResponse>('/auto-ev/stop', { method: 'POST' });
  }

  getAutoEvResults(params: {
    player?: string;
    id_tourney?: number;
    limit?: number;
  } = {}): Promise<AutoEvResultsResponse> {
    const query = buildQuery({
      player: params.player,
      id_tourney: params.id_tourney,
      limit: params.limit,
    });
    return this.request<AutoEvResultsResponse>(`/auto-ev/results${query}`);
  }
}
