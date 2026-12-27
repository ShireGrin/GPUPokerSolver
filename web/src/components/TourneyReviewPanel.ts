/**
 * Tourney Review panel for GPUPokerSolver Studio.
 *
 * Connects to the local Companion API (`/api`) to browse PT4 tournaments,
 * Smart Hand Participation hands, villain profiles, and EV-loss leaks, and
 * loads a reviewed spot directly into SpotSetupPanel.
 */

import {
  CompanionClient,
  type CompanionConfig,
  type HandDetail,
  type HandSummary,
  type LeakDecision,
  type TourneySummary,
  type VillainProfile,
} from '../api/companionClient.ts';
import { cardDisplaySymbol, tryParseCard } from '../lib/cards.ts';
import type { LoadSpotPayload } from './SpotSetupPanel.ts';

export type SpotVariant = 'gto' | 'villain';
export type ParticipationMode = 'smart' | 'flop_hu' | 'all';

export interface TourneyReviewPanelOptions {
  client?: CompanionClient;
  mount?: HTMLElement;
  onLoadSpot?: (spot: LoadSpotPayload, variant: SpotVariant, detail: HandDetail) => void;
}

export interface TourneyReviewPanelController {
  readonly element: HTMLElement;
  readonly client: CompanionClient;
  refresh: () => Promise<void>;
  destroy: () => void;
}

interface ReviewState {
  config: CompanionConfig | null;
  healthOk: boolean;
  player: string;
  mode: ParticipationMode;
  tourneys: TourneySummary[];
  selectedTourney: number | null;
  hands: HandSummary[];
  selectedHand: number | null;
  detail: HandDetail | null;
  leaks: LeakDecision[];
  loadingTourneys: boolean;
  loadingHands: boolean;
  loadingDetail: boolean;
  error: string | null;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtNum(value: number | null | undefined, digits = 0): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return '—';
  }
  return Number(value).toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function fmtBuyin(t: TourneySummary): string {
  const buyin = Number(t.buyin ?? 0);
  const fee = Number(t.fee ?? 0);
  if (!Number.isFinite(buyin)) {
    return '—';
  }
  return `$${(buyin + (Number.isFinite(fee) ? fee : 0)).toFixed(2)}`;
}

function fmtDate(value: string | null | undefined): string {
  if (!value) {
    return '—';
  }
  const text = String(value);
  return text.length > 16 ? text.slice(0, 16) : text;
}

function fmtBb(value: number | null | undefined, amtBb: number | null | undefined): string {
  const bb = Number(amtBb ?? 0);
  const amount = Number(value ?? 0);
  if (!Number.isFinite(amount) || amount <= 0) {
    return '—';
  }
  if (Number.isFinite(bb) && bb > 0) {
    return `${(amount / bb).toFixed(1)} BB`;
  }
  return fmtNum(amount, 2);
}

function clusterBucket(profile: VillainProfile | null | undefined): 'nit' | 'tag' | 'lag' | 'other' {
  const name = String(profile?.cluster_name ?? '').toLowerCase();
  if (name.includes('nit') || name.includes('rock')) {
    return 'nit';
  }
  if (name.includes('tag') || name.includes('tight')) {
    return 'tag';
  }
  if (name.includes('lag') || name.includes('loose') || name.includes('aggro')) {
    return 'lag';
  }
  const vpip = Number(profile?.vpip ?? NaN);
  const pfr = Number(profile?.pfr ?? NaN);
  if (Number.isFinite(vpip) && Number.isFinite(pfr)) {
    if (vpip < 18) return 'nit';
    if (vpip < 28 && pfr >= 12) return 'tag';
    if (vpip >= 28 || pfr < 10) return 'lag';
  }
  return 'other';
}

function clusterLabel(bucket: 'nit' | 'tag' | 'lag' | 'other', profile?: VillainProfile | null): string {
  const raw = profile?.cluster_name;
  if (raw) {
    return String(raw);
  }
  return bucket === 'other' ? 'Unknown' : bucket.toUpperCase();
}

function splitCards(board: string | null | undefined): string[] {
  if (!board) {
    return [];
  }
  return String(board)
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter((part) => part.length >= 2)
    .map((part) => part.slice(0, 2));
}

function renderCardChips(cards: string[]): string {
  if (cards.length === 0) {
    return '<span class="tourney-muted">—</span>';
  }
  return `
    <span class="tourney-cards">
      ${cards
        .map((code) => {
          const parsed = tryParseCard(code);
          const suit = parsed ? parsed.suit : code[1]?.toLowerCase() ?? 's';
          const label = parsed ? cardDisplaySymbol(parsed.code) : code.toUpperCase();
          return `<span class="tourney-card-chip tourney-card-chip--${escapeHtml(suit)}">${escapeHtml(label)}</span>`;
        })
        .join('')}
    </span>
  `;
}

function renderStreetBadge(street: string | null | undefined): string {
  const key = String(street ?? '').toLowerCase();
  if (key === 'flop' || key === 'turn' || key === 'river') {
    return `<span class="tourney-badge tourney-badge--${key}">${key.toUpperCase()}</span>`;
  }
  return '<span class="tourney-muted">—</span>';
}

function renderEvLoss(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return '<span class="tourney-muted">—</span>';
  }
  const num = Number(value);
  if (num === 0) {
    return '<span class="tourney-muted">0.00</span>';
  }
  return `<span class="tourney-ev-loss">${num.toFixed(2)}</span>`;
}

function renderConnectionPill(label: string, ok: boolean | null): string {
  if (ok === null) {
    return `<span class="tourney-pill"><span class="tourney-pill__dot"></span>${escapeHtml(label)}: checking</span>`;
  }
  const cls = ok ? 'tourney-pill--ok' : 'tourney-pill--down';
  return `<span class="tourney-pill ${cls}"><span class="tourney-pill__dot"></span>${escapeHtml(label)}: ${ok ? 'connected' : 'offline'}</span>`;
}

function renderTourneyRows(tourneys: TourneySummary[], selected: number | null): string {
  if (tourneys.length === 0) {
    return '<tr><td colspan="7" class="tourney-empty">No tournaments found for this player.</td></tr>';
  }
  return tourneys
    .map((t) => {
      const selectedCls = selected === t.id_tourney ? ' is-selected' : '';
      return `
        <tr class="tourney-row${selectedCls}" data-tourney-id="${t.id_tourney}">
          <td>${escapeHtml(fmtBuyin(t))}</td>
          <td>${escapeHtml(fmtDate(t.date_start))}</td>
          <td>${t.finish !== null && t.finish !== undefined ? `${t.finish}${t.cnt_players ? ' / ' + t.cnt_players : ''}` : '—'}</td>
          <td>${fmtNum(t.total_hands)}</td>
          <td>${fmtNum(t.smart_solvable_hands)}</td>
          <td>${renderEvLoss(t.total_ev_loss)}</td>
          <td>${fmtNum(t.reviewed_decisions)}</td>
        </tr>
      `;
    })
    .join('');
}

function renderHandRows(hands: HandSummary[], selected: number | null): string {
  if (hands.length === 0) {
    return '<tr><td colspan="8" class="tourney-empty">Select a tournament to list hands.</td></tr>';
  }
  return hands
    .map((h) => {
      const selectedCls = selected === h.id_hand ? ' is-selected' : '';
      const boardCards = splitCards(h.board);
      const heroCards = splitCards(h.hero_hole_cards);
      const villain = h.villain_name || '—';
      const bucket = clusterBucket(h.villain_profile);
      const badgeLabel = clusterLabel(bucket, h.villain_profile);
      return `
        <tr class="tourney-row${selectedCls}" data-hand-id="${h.id_hand}">
          <td>${renderCardChips(boardCards)}</td>
          <td>${renderCardChips(heroCards)}</td>
          <td>${renderStreetBadge(h.solvable_street)}</td>
          <td>${escapeHtml(fmtBb(h.pot, h.amt_bb))}</td>
          <td>${escapeHtml(fmtBb(h.effective_stack, h.amt_bb))}</td>
          <td>${escapeHtml(villain)} <span class="tourney-badge tourney-badge--${bucket}">${escapeHtml(badgeLabel)}</span></td>
          <td>${renderEvLoss(h.ev_loss)}</td>
          <td>${h.gto_action ? escapeHtml(h.gto_action) : '—'}</td>
        </tr>
      `;
    })
    .join('');
}

function renderDetailDrawer(state: ReviewState): string {
  if (!state.selectedHand) {
    return '';
  }
  const detail = state.detail;
  const loading = state.loadingDetail || !detail;
  const boardCards = splitCards(detail?.board);
  const heroCards = splitCards(detail?.hero_hole_cards);
  const villain = detail?.villain_name || '—';
  const bucket = clusterBucket(detail?.villain_profile);
  const badgeLabel = clusterLabel(bucket, detail?.villain_profile);
  const profile = detail?.villain_profile;
  const stats = profile
    ? `VPIP ${fmtNum(profile.vpip, 1)} · PFR ${fmtNum(profile.pfr, 1)} · 3B ${fmtNum(profile.threebet, 1)} · AF ${fmtNum(profile.af, 2)} · WTSD ${fmtNum(profile.wtsd, 1)} · ${fmtNum(profile.cnt_hands)} hands`
    : 'No villain profile available';
  const gtoReady = Boolean(detail?.gto_solver_payload);
  const villainReady = Boolean(detail?.villain_solver_payload);

  return `
    <div class="tourney-drawer-backdrop" data-close-drawer></div>
    <aside class="tourney-drawer" role="dialog" aria-label="Hand detail">
      <div class="tourney-drawer__header">
        <div>
          <h3 class="tourney-drawer__title">Hand #${state.selectedHand}</h3>
          <div class="tourney-muted">${escapeHtml(detail?.hero_name ?? state.player)}${detail?.hand_no ? ` · Hand ${detail.hand_no}` : ''}</div>
        </div>
        <button type="button" class="tourney-drawer__close" data-close-drawer aria-label="Close">×</button>
      </div>

      ${loading
        ? '<div class="tourney-empty">Loading hand details…</div>'
        : `
          <div class="tourney-review__pills">
            ${renderStreetBadge(detail?.solvable_street)}
            ${renderCardChips(boardCards)}
            ${renderCardChips(heroCards)}
            <span class="tourney-pill">Pot ${escapeHtml(fmtBb(detail?.pot, detail?.amt_bb))}</span>
            <span class="tourney-pill">Stack ${escapeHtml(fmtBb(detail?.effective_stack, detail?.amt_bb))}</span>
          </div>

          <div class="tourney-card">
            <h4 class="tourney-card__title">Villain: ${escapeHtml(villain)} <span class="tourney-badge tourney-badge--${bucket}">${escapeHtml(badgeLabel)}</span></h4>
            <div class="tourney-muted">${escapeHtml(stats)}</div>
            <div class="tourney-muted">Range source: ${escapeHtml(detail?.villain_range_source ?? 'fallback')}</div>
          </div>

          <div class="tourney-card">
            <h4 class="tourney-card__title">Reviewed Decision</h4>
            <div class="tourney-muted">GTO: ${escapeHtml(detail?.gto_action ?? '—')} · Taken: ${escapeHtml(detail?.action_taken ?? '—')}</div>
            <div>EV loss: ${renderEvLoss(detail?.ev_loss)}</div>
          </div>

          <div class="tourney-drawer__actions">
            <button type="button" class="tourney-btn tourney-btn--primary" data-load-spot="gto" ${gtoReady ? '' : 'disabled'}>Load Spot (vs GTO)</button>
            <button type="button" class="tourney-btn" data-load-spot="villain" ${villainReady ? '' : 'disabled'}>Load Spot (vs Villain)</button>
          </div>

          ${detail?.history ? `<pre class="tourney-history">${escapeHtml(detail.history)}</pre>` : ''}
        `}
    </aside>
  `;
}

function renderLeaks(leaks: LeakDecision[]): string {
  if (leaks.length === 0) {
    return '';
  }
  const rows = leaks
    .slice(0, 6)
    .map(
      (leak) => `
        <tr class="tourney-row" data-hand-id="${leak.id_hand}">
          <td>${escapeHtml(leak.street ?? '—')}</td>
          <td>${escapeHtml(leak.gto_action ?? '—')}</td>
          <td>${escapeHtml(leak.action_taken ?? '—')}</td>
          <td>${renderEvLoss(leak.ev_loss)}</td>
        </tr>
      `,
    )
    .join('');
  return `
    <div class="tourney-card">
      <h4 class="tourney-card__title">Top EV-loss leaks</h4>
      <div class="tourney-table-wrap">
        <table class="tourney-table">
          <thead><tr><th>Street</th><th>GTO</th><th>Taken</th><th>EV loss</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </div>
  `;
}

function renderPanelHtml(state: ReviewState): string {
  const config = state.config;
  const apiOk = state.healthOk;
  const pt4Ok = config ? Boolean(config.pt4_connected) : null;
  const solverOk = config ? Boolean(config.solver_db_connected) : null;
  const modeButtons: { mode: ParticipationMode; label: string }[] = [
    { mode: 'smart', label: 'Smart HU' },
    { mode: 'flop_hu', label: '2-way Flop' },
    { mode: 'all', label: 'All' },
  ];

  return `
    <div class="tourney-review">
      <div class="tourney-review__header">
        <div>
          <h2 class="tourney-review__title">Tourney Review</h2>
          <p class="tourney-review__subtitle">Review PT4 low-stakes SnG/MTT hands with Smart Hand Participation, villain clusters, and GTO EV loss.</p>
        </div>
        <div class="tourney-review__pills">
          ${renderConnectionPill('Companion API', apiOk)}
          ${renderConnectionPill('PT4', pt4Ok)}
          ${renderConnectionPill('Solver DB', solverOk)}
        </div>
      </div>

      ${state.error ? `<div class="tourney-error">${escapeHtml(state.error)}</div>` : ''}

      <div class="tourney-review__controls">
        <label class="tourney-field">
          <span>Player filter</span>
          <input class="tourney-input" type="text" data-player-input value="${escapeHtml(state.player)}" placeholder="Hero screen name" />
        </label>
        <div class="tourney-field">
          <span>Smart Participation</span>
          <div class="tourney-toggle" role="group" aria-label="Smart Participation filter">
            ${modeButtons
              .map(
                (item) =>
                  `<button type="button" class="tourney-toggle__btn${state.mode === item.mode ? ' tourney-toggle__btn--active' : ''}" data-mode="${item.mode}">${escapeHtml(item.label)}</button>`,
              )
              .join('')}
          </div>
        </div>
        <button type="button" class="tourney-btn" data-refresh>Refresh</button>
      </div>

      <div class="tourney-review__grid">
        <div class="tourney-card">
          <h3 class="tourney-card__title">Tournaments</h3>
          <div class="tourney-table-wrap">
            <table class="tourney-table">
              <thead>
                <tr><th>Buy-in</th><th>Date</th><th>Finish</th><th>Hands</th><th>Solvable</th><th>EV loss</th><th>Reviewed</th></tr>
              </thead>
              <tbody>
                ${state.loadingTourneys ? '<tr><td colspan="7" class="tourney-empty">Loading tournaments…</td></tr>' : renderTourneyRows(state.tourneys, state.selectedTourney)}
              </tbody>
            </table>
          </div>
        </div>

        <div class="tourney-card">
          <h3 class="tourney-card__title">Hands</h3>
          <div class="tourney-table-wrap">
            <table class="tourney-table">
              <thead>
                <tr><th>Board</th><th>Hero</th><th>Street</th><th>Pot</th><th>Stack</th><th>Villain</th><th>EV loss</th><th>GTO</th></tr>
              </thead>
              <tbody>
                ${state.loadingHands ? '<tr><td colspan="8" class="tourney-empty">Loading hands…</td></tr>' : renderHandRows(state.hands, state.selectedHand)}
              </tbody>
            </table>
          </div>
          ${renderLeaks(state.leaks)}
        </div>
      </div>

      ${renderDetailDrawer(state)}
    </div>
  `;
}

export function createTourneyReviewPanel(options: TourneyReviewPanelOptions): TourneyReviewPanelController {
  const client = options.client ?? new CompanionClient();
  const element = document.createElement('div');
  element.className = 'tourney-review-host';
  if (options.mount) {
    options.mount.appendChild(element);
  }

  const state: ReviewState = {
    config: null,
    healthOk: false,
    player: '',
    mode: 'smart',
    tourneys: [],
    selectedTourney: null,
    hands: [],
    selectedHand: null,
    detail: null,
    leaks: [],
    loadingTourneys: false,
    loadingHands: false,
    loadingDetail: false,
    error: null,
  };

  const render = (): void => {
    element.innerHTML = renderPanelHtml(state);
  };

  const loadHands = async (idTourney: number): Promise<void> => {
    state.selectedTourney = idTourney;
    state.selectedHand = null;
    state.detail = null;
    state.loadingHands = true;
    state.error = null;
    render();
    try {
      const response = await client.getTourneyHands(idTourney, {
        player: state.player || undefined,
        mode: state.mode,
      });
      state.hands = response.hands ?? [];
      if (response.error) {
        state.error = response.error;
      }
    } catch (error) {
      state.hands = [];
      state.error = error instanceof Error ? error.message : String(error);
    } finally {
      state.loadingHands = false;
    }
    try {
      const leakResponse = await client.getTourneyLeaks(idTourney);
      state.leaks = leakResponse.leaks ?? [];
    } catch {
      state.leaks = [];
    }
    render();
  };

  const loadHandDetail = async (idHand: number): Promise<void> => {
    state.selectedHand = idHand;
    state.detail = null;
    state.loadingDetail = true;
    state.error = null;
    render();
    try {
      const detail = await client.getHand(idHand, { player: state.player || undefined });
      state.detail = detail;
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
    } finally {
      state.loadingDetail = false;
    }
    render();
  };

  const loadSpot = (variant: SpotVariant): void => {
    const detail = state.detail;
    if (!detail) {
      return;
    }
    const payload = variant === 'gto' ? detail.gto_solver_payload : detail.villain_solver_payload;
    if (!payload) {
      return;
    }
    options.onLoadSpot?.(
      {
        board: payload.board,
        pot: payload.pot,
        effective_stack: payload.effective_stack,
        range_oop: payload.range_oop,
        range_ip: payload.range_ip,
        bet_sizes: payload.bet_sizes,
      },
      variant,
      detail,
    );
  };

  const refresh = async (): Promise<void> => {
    state.error = null;
    try {
      const [health, config] = await Promise.all([client.getHealth(), client.getConfig()]);
      state.healthOk = true;
      state.config = config ?? health;
      if (!state.player) {
        const defaults = state.config?.default_players ?? [];
        state.player = defaults.length > 0 ? defaults[0] : '';
      }
    } catch (error) {
      state.healthOk = false;
      state.config = null;
      state.error = error instanceof Error ? error.message : String(error);
      render();
      return;
    }

    state.loadingTourneys = true;
    render();
    try {
      const response = await client.getTourneys({ player: state.player || undefined, limit: 30 });
      state.tourneys = response.tourneys ?? [];
      if (response.error) {
        state.error = response.error;
      }
      if (state.tourneys.length > 0 && state.selectedTourney === null) {
        const first = state.tourneys[0];
        state.loadingTourneys = false;
        await loadHands(first.id_tourney);
        return;
      }
    } catch (error) {
      state.tourneys = [];
      state.error = error instanceof Error ? error.message : String(error);
    } finally {
      state.loadingTourneys = false;
    }
    render();
  };

  const onClick = (event: MouseEvent): void => {
    const target = event.target as HTMLElement | null;
    if (!target) {
      return;
    }

    if (target.closest('[data-refresh]')) {
      void refresh();
      return;
    }

    const modeBtn = target.closest<HTMLButtonElement>('[data-mode]');
    if (modeBtn && modeBtn.dataset.mode) {
      state.mode = modeBtn.dataset.mode as ParticipationMode;
      if (state.selectedTourney !== null) {
        void loadHands(state.selectedTourney);
      } else {
        render();
      }
      return;
    }

    const tourneyRow = target.closest<HTMLElement>('[data-tourney-id]');
    if (tourneyRow && tourneyRow.dataset.tourneyId) {
      void loadHands(Number(tourneyRow.dataset.tourneyId));
      return;
    }

    const loadBtn = target.closest<HTMLButtonElement>('[data-load-spot]');
    if (loadBtn && !loadBtn.disabled && loadBtn.dataset.loadSpot) {
      loadSpot(loadBtn.dataset.loadSpot as SpotVariant);
      return;
    }

    if (target.closest('[data-close-drawer]')) {
      state.selectedHand = null;
      state.detail = null;
      render();
      return;
    }

    const handRow = target.closest<HTMLElement>('[data-hand-id]');
    if (handRow && handRow.dataset.handId) {
      void loadHandDetail(Number(handRow.dataset.handId));
    }
  };

  const onInput = (event: Event): void => {
    const target = event.target as HTMLInputElement | null;
    if (target && target.matches('[data-player-input]')) {
      state.player = target.value;
    }
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Enter') {
      const target = event.target as HTMLElement | null;
      if (target && target.matches('[data-player-input]')) {
        void refresh();
      }
    }
  };

  element.addEventListener('click', onClick);
  element.addEventListener('input', onInput);
  element.addEventListener('keydown', onKeyDown);

  render();

  return {
    element,
    client,
    refresh,
    destroy: () => {
      element.removeEventListener('click', onClick);
      element.removeEventListener('input', onInput);
      element.removeEventListener('keydown', onKeyDown);
      element.remove();
    },
  };
}
