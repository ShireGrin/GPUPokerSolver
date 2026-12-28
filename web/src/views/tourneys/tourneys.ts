/**
 * Tourneys view for GPUPokerSolver Studio.
 *
 * Two-pane master-detail review of PT4 tournaments and hands using the
 * Companion API: connection pills, player filter from `/api/config`,
 * Smart Participation filters, tournament list, hands table, and a
 * slide-up Hand Detail sheet that loads a spot into Setup & Solve.
 */

import {
  CompanionClient,
  type CompanionConfig,
  type HandDetail,
  type HandSummary,
  type TourneySummary,
  type VillainProfile,
} from '../../api/companionClient.ts';
import { cardDisplaySymbol, tryParseCard } from '../../lib/cards.ts';
import {
  createAutoEvPanel,
  type AutoEvPanelController,
} from '../../components/auto-ev-panel/auto-ev-panel.ts';
import templateHtml from './tourneys.html?raw';
import './tourneys.css';

export interface LoadSpotPayload {
  board: string;
  pot: number;
  effective_stack: number;
  range_oop?: string;
  range_ip?: string;
  bet_sizes?: { flop?: number[]; turn?: number[]; river?: number[] };
  preselected_turn?: string;
  preselected_river?: string;
}

export type SpotVariant = 'gto' | 'villain';
export type ParticipationMode = 'smart' | 'flop_hu' | 'all';

export interface TourneysViewOptions {
  client?: CompanionClient;
  mount?: HTMLElement;
  onLoadSpot?: (spot: LoadSpotPayload, variant: SpotVariant, detail: HandDetail) => void;
}

export interface TourneysViewController {
  readonly element: HTMLElement;
  readonly client: CompanionClient;
  refresh: () => Promise<void>;
  destroy: () => void;
}

interface TourneysState {
  config: CompanionConfig | null;
  healthOk: boolean | null;
  player: string;
  mode: ParticipationMode;
  tourneys: TourneySummary[];
  selectedTourney: number | null;
  hands: HandSummary[];
  selectedHand: number | null;
  detail: HandDetail | null;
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
  const tokens = String(board)
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter((part) => part.length >= 2);
  const out: string[] = [];
  for (const token of tokens) {
    if (token.length >= 4 && token.length % 2 === 0) {
      for (let i = 0; i < token.length; i += 2) {
        out.push(token.slice(i, i + 2));
      }
    } else {
      out.push(token.slice(0, 2));
    }
  }
  return out;
}

function cardSuit(code: string): string {
  const parsed = tryParseCard(code);
  if (parsed) {
    return parsed.suit;
  }
  return code[1]?.toLowerCase() ?? 's';
}

function cardLabel(code: string): string {
  const parsed = tryParseCard(code);
  return parsed ? cardDisplaySymbol(parsed.code) : code.toUpperCase();
}

function renderCardChips(cards: string[], className = 'hand-card'): string {
  if (cards.length === 0) {
    return '<span class="tourneys-muted">—</span>';
  }
  return `<span class="card-row">${cards
    .map((code) => `<span class="${className} ${className}--${escapeHtml(cardSuit(code))}">${escapeHtml(cardLabel(code))}</span>`)
    .join('')}</span>`;
}

function renderStreetBadge(street: string | null | undefined): string {
  const key = String(street ?? '').toLowerCase();
  if (key === 'flop' || key === 'turn' || key === 'river') {
    return `<span class="street-badge street-badge--${key}">${key.toUpperCase()}</span>`;
  }
  return '<span class="tourneys-muted">—</span>';
}

function renderEvLoss(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return '<span class="tourneys-muted">—</span>';
  }
  const num = Number(value);
  if (num === 0) {
    return '<span class="tourneys-muted">0.00</span>';
  }
  return `<span class="ev-loss">${num.toFixed(2)}</span>`;
}

function renderTourneyList(tourneys: TourneySummary[], selected: number | null): string {
  if (tourneys.length === 0) {
    return '<div class="tourneys-empty">No tournaments found for this player.</div>';
  }
  return tourneys
    .map((t) => {
      const selectedCls = selected === t.id_tourney ? ' is-selected' : '';
      const finish = t.finish !== null && t.finish !== undefined
        ? `${t.finish}${t.cnt_players ? ' / ' + t.cnt_players : ''}`
        : '—';
      return `
        <button type="button" class="tourney-item${selectedCls}" data-tourney-id="${t.id_tourney}" role="option" aria-selected="${selected === t.id_tourney}">
          <span class="tourney-item__top">
            <span class="tourney-item__buyin">${escapeHtml(fmtBuyin(t))}</span>
            <span class="tourney-item__finish">${escapeHtml(finish)}</span>
          </span>
          <span class="tourney-item__date">${escapeHtml(fmtDate(t.date_start))}</span>
          <span class="tourney-item__meta">
            <span>${fmtNum(t.total_hands)} hands</span>
            <span class="tourney-item__solvable">${fmtNum(t.smart_solvable_hands)} solvable</span>
          </span>
          <span class="tourney-item__ev">${renderEvLoss(t.total_ev_loss)}</span>
        </button>
      `;
    })
    .join('');
}

function renderHandRows(hands: HandSummary[], selected: number | null): string {
  if (hands.length === 0) {
    return '<tr><td colspan="7" class="tourneys-empty-cell">Select a tournament to list hands.</td></tr>';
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
        <tr class="hand-row${selectedCls}" data-hand-id="${h.id_hand}" tabindex="0">
          <td>${renderCardChips(boardCards)}</td>
          <td>${renderCardChips(heroCards)}</td>
          <td>${renderStreetBadge(h.solvable_street)}</td>
          <td class="num">${escapeHtml(fmtBb(h.pot, h.amt_bb))}</td>
          <td class="num">${escapeHtml(fmtBb(h.effective_stack, h.amt_bb))}</td>
          <td><span class="villain-name">${escapeHtml(villain)}</span> <span class="cluster-badge cluster-badge--${bucket}">${escapeHtml(badgeLabel)}</span></td>
          <td class="num">${renderEvLoss(h.ev_loss)}</td>
        </tr>
      `;
    })
    .join('');
}

function renderDetailBody(state: TourneysState): string {
  if (state.loadingDetail || !state.detail) {
    return '<div class="tourneys-empty">Loading hand details…</div>';
  }
  const detail = state.detail;
  const boardCards = splitCards(detail.board);
  const heroCards = splitCards(detail.hero_hole_cards);
  const villain = detail.villain_name || '—';
  const bucket = clusterBucket(detail.villain_profile);
  const badgeLabel = clusterLabel(bucket, detail.villain_profile);
  const profile = detail.villain_profile;
  const stats = profile
    ? `VPIP ${fmtNum(profile.vpip, 1)} · PFR ${fmtNum(profile.pfr, 1)} · 3B ${fmtNum(profile.threebet, 1)} · AF ${fmtNum(profile.af, 2)} · WTSD ${fmtNum(profile.wtsd, 1)} · ${fmtNum(profile.cnt_hands)} hands`
    : 'No villain profile available';
  return `
    <div class="hand-detail__spot">
      ${renderStreetBadge(detail.solvable_street)}
      <span class="detail-label">Board</span>${renderCardChips(boardCards)}
      <span class="detail-label">Hero</span>${renderCardChips(heroCards)}
    </div>
    <div class="detail-stats">
      <span class="detail-pill">Pot ${escapeHtml(fmtBb(detail.pot, detail.amt_bb))}</span>
      <span class="detail-pill">Stack ${escapeHtml(fmtBb(detail.effective_stack, detail.amt_bb))}</span>
      <span class="detail-pill">EV loss ${renderEvLoss(detail.ev_loss)}</span>
    </div>
    <div class="detail-card">
      <h4>Villain: ${escapeHtml(villain)} <span class="cluster-badge cluster-badge--${bucket}">${escapeHtml(badgeLabel)}</span></h4>
      <p class="tourneys-muted">${escapeHtml(stats)}</p>
      <p class="tourneys-muted">Range source: ${escapeHtml(detail.villain_range_source ?? 'fallback')}</p>
    </div>
    <div class="detail-card">
      <h4>Reviewed Decision</h4>
      <p class="tourneys-muted">GTO: ${escapeHtml(detail.gto_action ?? '—')} · Taken: ${escapeHtml(detail.action_taken ?? '—')}</p>
    </div>
    ${detail.history ? `<pre class="hand-history">${escapeHtml(detail.history)}</pre>` : ''}
  `;
}

export function createTourneysView(options: TourneysViewOptions = {}): TourneysViewController {
  const client = options.client ?? new CompanionClient();
  const template = document.createElement('template');
  template.innerHTML = templateHtml.trim();
  const element = template.content.firstElementChild as HTMLElement | null;
  if (!element) {
    throw new Error('Tourneys view template is empty');
  }
  if (options.mount) {
    options.mount.appendChild(element);
  }

  const state: TourneysState = {
    config: null,
    healthOk: null,
    player: '',
    mode: 'smart',
    tourneys: [],
    selectedTourney: null,
    hands: [],
    selectedHand: null,
    detail: null,
    loadingTourneys: false,
    loadingHands: false,
    loadingDetail: false,
    error: null,
  };

  const pillEls: Record<'api' | 'pt4' | 'solver', HTMLElement | null> = {
    api: element.querySelector<HTMLElement>('[data-conn="api"]'),
    pt4: element.querySelector<HTMLElement>('[data-conn="pt4"]'),
    solver: element.querySelector<HTMLElement>('[data-conn="solver"]'),
  };
  const playerSelect = element.querySelector<HTMLSelectElement>('[data-player-select]');
  const modeButtons = Array.from(element.querySelectorAll<HTMLButtonElement>('[data-mode]'));
  const refreshBtn = element.querySelector<HTMLButtonElement>('[data-refresh]');
  const errorEl = element.querySelector<HTMLElement>('[data-error]');
  const tourneyCountEl = element.querySelector<HTMLElement>('[data-tourney-count]');
  const tourneyListEl = element.querySelector<HTMLElement>('[data-tourney-list]');
  const handCountEl = element.querySelector<HTMLElement>('[data-hand-count]');
  const handsBodyEl = element.querySelector<HTMLElement>('[data-hands-body]');
  const backdropEl = element.querySelector<HTMLElement>('[data-hand-backdrop]');
  const detailEl = element.querySelector<HTMLElement>('[data-hand-detail]');
  const detailTitleEl = element.querySelector<HTMLElement>('[data-detail-title]');
  const detailSubtitleEl = element.querySelector<HTMLElement>('[data-detail-subtitle]');
  const detailBodyEl = element.querySelector<HTMLElement>('[data-detail-body]');
  const detailActionsEl = element.querySelector<HTMLElement>('[data-detail-actions]');
  const loadGtoBtn = element.querySelector<HTMLButtonElement>('[data-load-spot="gto"]');
  const loadVillainBtn = element.querySelector<HTMLButtonElement>('[data-load-spot="villain"]');
  const autoEvBackdropEl = element.querySelector<HTMLElement>('[data-auto-ev-backdrop]');
  const autoEvDrawerEl = element.querySelector<HTMLElement>('[data-auto-ev-drawer]');
  const autoEvMountEl = element.querySelector<HTMLElement>('[data-auto-ev-mount]');
  const autoEvSubtitleEl = element.querySelector<HTMLElement>('[data-auto-ev-subtitle]');
  let autoEvPanel: AutoEvPanelController | null = null;
  let autoEvOpen = false;

  const syncAutoEvSubtitle = (): void => {
    if (!autoEvSubtitleEl) return;
    const parts: string[] = [];
    if (state.player) parts.push(state.player);
    if (state.selectedTourney !== null) parts.push(`tourney #${state.selectedTourney}`);
    autoEvSubtitleEl.textContent = parts.length > 0
      ? parts.join(' · ')
      : 'Evaluate hands against the live solver';
  };

  const renderAutoEvDrawer = (): void => {
    if (autoEvBackdropEl) autoEvBackdropEl.hidden = !autoEvOpen;
    if (autoEvDrawerEl) {
      autoEvDrawerEl.hidden = !autoEvOpen;
      autoEvDrawerEl.classList.toggle('is-open', autoEvOpen);
    }
    if (autoEvPanel) {
      autoEvPanel.setPlayer(state.player);
      autoEvPanel.setIdTourney(state.selectedTourney);
    }
    syncAutoEvSubtitle();
  };

  const openAutoEv = (): void => {
    if (!autoEvMountEl) return;
    autoEvOpen = true;
    if (!autoEvPanel) {
      autoEvPanel = createAutoEvPanel({
        client,
        mount: autoEvMountEl,
        player: state.player,
        idTourney: state.selectedTourney,
        onFinished: () => {
          void refresh();
        },
      });
    }
    renderAutoEvDrawer();
  };

  const closeAutoEv = (): void => {
    autoEvOpen = false;
    renderAutoEvDrawer();
  };

  const setPill = (key: 'api' | 'pt4' | 'solver', label: string, ok: boolean | null): void => {
    const el = pillEls[key];
    if (!el) {
      return;
    }
    el.classList.toggle('is-ok', ok === true);
    el.classList.toggle('is-down', ok === false);
    el.classList.toggle('is-checking', ok === null);
    const textEl = el.querySelector<HTMLElement>('[data-conn-label]');
    if (textEl) {
      textEl.textContent = `${label}: ${ok === null ? 'checking' : ok ? 'connected' : 'offline'}`;
    }
  };

  const renderPlayerOptions = (): void => {
    if (!playerSelect) {
      return;
    }
    const players = state.config?.default_players ?? [];
    const current = state.player;
    const optionsHtml = [
      '<option value="">All players</option>',
      ...players.map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`),
    ];
    if (current && !players.includes(current)) {
      optionsHtml.push(`<option value="${escapeHtml(current)}">${escapeHtml(current)}</option>`);
    }
    playerSelect.innerHTML = optionsHtml.join('');
    playerSelect.value = current;
  };

  const renderModeButtons = (): void => {
    for (const btn of modeButtons) {
      const active = btn.dataset.mode === state.mode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
  };

  const renderError = (): void => {
    if (!errorEl) {
      return;
    }
    if (state.error) {
      errorEl.textContent = state.error;
      errorEl.hidden = false;
    } else {
      errorEl.textContent = '';
      errorEl.hidden = true;
    }
  };

  const renderTourneys = (): void => {
    if (tourneyCountEl) {
      tourneyCountEl.textContent = String(state.tourneys.length);
    }
    if (tourneyListEl) {
      tourneyListEl.innerHTML = state.loadingTourneys
        ? '<div class="tourneys-empty">Loading tournaments…</div>'
        : renderTourneyList(state.tourneys, state.selectedTourney);
    }
  };

  const renderHands = (): void => {
    if (handCountEl) {
      handCountEl.textContent = String(state.hands.length);
    }
    if (handsBodyEl) {
      handsBodyEl.innerHTML = state.loadingHands
        ? '<tr><td colspan="7" class="tourneys-empty-cell">Loading hands…</td></tr>'
        : renderHandRows(state.hands, state.selectedHand);
    }
  };

  const renderDetail = (): void => {
    const open = state.selectedHand !== null;
    if (backdropEl) {
      backdropEl.hidden = !open;
    }
    if (detailEl) {
      detailEl.hidden = !open;
      detailEl.classList.toggle('is-open', open);
    }
    if (!open) {
      return;
    }
    if (detailTitleEl) {
      detailTitleEl.textContent = `Hand #${state.selectedHand}`;
    }
    if (detailSubtitleEl) {
      const hero = state.detail?.hero_name ?? state.player;
      const handNo = state.detail?.hand_no ? ` · Hand ${state.detail.hand_no}` : '';
      detailSubtitleEl.textContent = `${hero || 'Hero'}${handNo}`;
    }
    if (detailBodyEl) {
      detailBodyEl.innerHTML = renderDetailBody(state);
    }
    const detail = state.detail;
    const ready = Boolean(detail) && !state.loadingDetail;
    if (detailActionsEl) {
      detailActionsEl.hidden = !ready;
    }
    if (loadGtoBtn) {
      loadGtoBtn.disabled = !(ready && detail?.gto_solver_payload);
    }
    if (loadVillainBtn) {
      loadVillainBtn.disabled = !(ready && detail?.villain_solver_payload);
    }
  };

  const render = (): void => {
    setPill('api', 'Companion API', state.healthOk);
    setPill('pt4', 'PT4 DB', state.config ? Boolean(state.config.pt4_connected) : null);
    setPill('solver', 'Solver DB', state.config ? Boolean(state.config.solver_db_connected) : null);
    renderPlayerOptions();
    renderModeButtons();
    renderError();
    renderTourneys();
    renderHands();
    renderDetail();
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
    render();
  };

  const loadHandDetail = async (idHand: number): Promise<void> => {
    state.selectedHand = idHand;
    state.detail = null;
    state.loadingDetail = true;
    state.error = null;
    render();
    try {
      state.detail = await client.getHand(idHand, { player: state.player || undefined });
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
        preselected_turn: payload.preselected_turn ?? detail.preselected_turn,
        preselected_river: payload.preselected_river ?? detail.preselected_river,
      },
      variant,
      detail,
    );
  };

  const refresh = async (): Promise<void> => {
    state.error = null;
    if (refreshBtn) {
      refreshBtn.disabled = true;
    }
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
      if (refreshBtn) {
        refreshBtn.disabled = false;
      }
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
        if (refreshBtn) {
          refreshBtn.disabled = false;
        }
        await loadHands(first.id_tourney);
        return;
      }
    } catch (error) {
      state.tourneys = [];
      state.error = error instanceof Error ? error.message : String(error);
    } finally {
      state.loadingTourneys = false;
      if (refreshBtn) {
        refreshBtn.disabled = false;
      }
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
    if (target.closest('[data-open-auto-ev]')) {
      openAutoEv();
      return;
    }
    if (target.closest('[data-close-auto-ev]') || target === autoEvBackdropEl) {
      closeAutoEv();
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
    const tourneyItem = target.closest<HTMLElement>('[data-tourney-id]');
    if (tourneyItem && tourneyItem.dataset.tourneyId) {
      void loadHands(Number(tourneyItem.dataset.tourneyId));
      return;
    }
    const handRow = target.closest<HTMLElement>('[data-hand-id]');
    if (handRow && handRow.dataset.handId) {
      void loadHandDetail(Number(handRow.dataset.handId));
      return;
    }
    const loadBtn = target.closest<HTMLButtonElement>('[data-load-spot]');
    if (loadBtn && !loadBtn.disabled && loadBtn.dataset.loadSpot) {
      loadSpot(loadBtn.dataset.loadSpot as SpotVariant);
      return;
    }
    if (target.closest('[data-close-detail]')) {
      state.selectedHand = null;
      state.detail = null;
      render();
    }
  };

  const onChange = (event: Event): void => {
    const target = event.target as HTMLSelectElement | null;
    if (target && target.matches('[data-player-select]')) {
      state.player = target.value;
      void refresh();
    }
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && autoEvOpen) {
      closeAutoEv();
      return;
    }
    if (event.key === 'Escape' && state.selectedHand !== null) {
      state.selectedHand = null;
      state.detail = null;
      render();
      return;
    }
    if (event.key === 'Enter') {
      const target = event.target as HTMLElement | null;
      const handRow = target?.closest<HTMLElement>('[data-hand-id]');
      if (handRow && handRow.dataset.handId) {
        void loadHandDetail(Number(handRow.dataset.handId));
      }
    }
  };

  element.addEventListener('click', onClick);
  element.addEventListener('change', onChange);
  element.addEventListener('keydown', onKeyDown);
  render();

  return {
    element,
    client,
    refresh,
    destroy: () => {
      element.removeEventListener('click', onClick);
      element.removeEventListener('change', onChange);
      element.removeEventListener('keydown', onKeyDown);
      autoEvPanel?.destroy();
      autoEvPanel = null;
      element.remove();
    },
  };
}