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

function buildQuery(params: Record<string, string | number | undefined | null>): string {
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
    options: { method?: 'GET' | 'POST' | 'DELETE'; body?: unknown } = {},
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
}
