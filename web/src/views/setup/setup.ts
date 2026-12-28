import { SolverApiError, SolverClient, type GpuEstimateResponse, type GpuMode, type SolverEngine, type SolverPrecision, type TreeEstimateResponse, type PlayerStreetConfig, type StreetCfg } from '../../api/solverClient';
import { BB_DEFEND_VS_BTN_PRESET, BTN_OPEN_45_PRESET, countRangeCombos, tryParseRangeText, type RangeWeights } from '../../lib/ranges';
import { sharedSolverTelemetry, type SolverTelemetrySnapshot } from '../../lib/useSolverTelemetry';
import { CompanionClient } from '../../api/companionClient';
import { createBoardPicker, type BoardPickerController } from '../../components/board-picker/board-picker';
import { createRangeEditorModal } from '../../components/range-editor-modal/range-editor-modal';
import { createSolverLogDrawer } from '../../components/solver-log-drawer/solver-log-drawer';
import { createSavedSolvesPanel } from '../../components/saved-solves-panel/saved-solves-panel';
import templateHtml from './setup.html?raw';
import './setup.css';

type Role = 'ip' | 'oop';
type Street = 'flop' | 'turn' | 'river';
type SizingKind = 'bet' | 'raise' | 'donk';

interface StreetSizing {
  bet: number[];
  raise: number[];
  donk: number[];
  allin: boolean;
}

interface SetupState {
  pot: number;
  effectiveStack: number;
  raiseLimit: number;
  allInThreshold: number;
  sizes: Record<Street, Record<Role, StreetSizing>>;
  engine: SolverEngine;
  precision: SolverPrecision;
  gpuMode: GpuMode;
  threads: number;
  useIsomorphism: boolean;
  iterations: number;
  exploitabilityTarget: number;
  logInterval: number;
  preselectedTurn: string;
  preselectedRiver: string;
  status: string | null;
  error: string | null;
  estimate: TreeEstimateResponse | null;
}

const STREETS: Street[] = ['flop', 'turn', 'river'];
const SIZING_KINDS: SizingKind[] = ['bet', 'raise', 'donk'];
const DEFAULT_STATE: SetupState = {
  pot: 100,
  effectiveStack: 100,
  raiseLimit: 3,
  allInThreshold: 0.67,
  sizes: {
    flop: {
      oop: { bet: [33, 75], raise: [75, 125], donk: [33, 75], allin: true },
      ip: { bet: [33, 75], raise: [75, 125], donk: [], allin: true },
    },
    turn: {
      oop: { bet: [50, 100], raise: [75, 125], donk: [50, 100], allin: true },
      ip: { bet: [50, 100], raise: [75, 125], donk: [], allin: true },
    },
    river: {
      oop: { bet: [50, 100], raise: [75, 125], donk: [50, 100], allin: true },
      ip: { bet: [50, 100], raise: [75, 125], donk: [], allin: true },
    },
  },
  engine: 'gpu_hip',
  precision: 'bf16',
  gpuMode: 'auto',
  threads: 32,
  useIsomorphism: true,
  iterations: 4000,
  exploitabilityTarget: 0.5,
  logInterval: 40,
  preselectedTurn: '',
  preselectedRiver: '',
  status: null,
  error: null,
  estimate: null,
};

function parseSizes(raw: string): number[] {
  return raw
    .split(/[\s,]+/)
    .map((part) => Number(part.trim()))
    .filter((num) => Number.isFinite(num) && num > 0);
}

function formatSizes(sizes: number[]): string {
  return sizes.join(', ');
}

function cloneSizing(sizing: StreetSizing): StreetSizing {
  return {
    bet: [...sizing.bet],
    raise: [...sizing.raise],
    donk: [...sizing.donk],
    allin: sizing.allin,
  };
}

function cloneSizes(sizes: Record<Street, Record<Role, StreetSizing>>): Record<Street, Record<Role, StreetSizing>> {
  return {
    flop: { oop: cloneSizing(sizes.flop.oop), ip: cloneSizing(sizes.flop.ip) },
    turn: { oop: cloneSizing(sizes.turn.oop), ip: cloneSizing(sizes.turn.ip) },
    river: { oop: cloneSizing(sizes.river.oop), ip: cloneSizing(sizes.river.ip) },
  };
}

function boardString(picker: BoardPickerController): string {
  return picker.getBoardText();
}

function normalizeCardInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const upper = trimmed[0]?.toUpperCase() ?? '';
  const lower = (trimmed[1] ?? '').toLowerCase();
  if (!'AKQJT98765432'.includes(upper) || !'shdc'.includes(lower)) return '';
  return `${upper}${lower}`;
}

function formatError(err: unknown): string {
  if (err instanceof SolverApiError) {
    const body = err.body as { error?: unknown; detail?: unknown } | null;
    if (body && typeof body.error === 'string' && body.error.trim()) {
      return `${body.error} (HTTP ${err.status})`;
    }
    if (body && typeof body.detail === 'string' && body.detail.trim()) {
      return `${body.detail} (HTTP ${err.status})`;
    }
  }
  return err instanceof Error ? err.message : String(err);
}

export function createSetupView(options: { mount?: HTMLElement; client?: SolverClient; companionClient?: CompanionClient } = {}): HTMLElement {
  const template = document.createElement('template');
  template.innerHTML = templateHtml.trim();
  const element = template.content.firstElementChild as HTMLElement | null;
  if (!element) throw new Error('Setup view template is empty');

  const state: SetupState = {
    ...DEFAULT_STATE,
    sizes: cloneSizes(DEFAULT_STATE.sizes),
  };

  const client = options.client ?? new SolverClient();
  const companionClient = options.companionClient ?? new CompanionClient();
  const boardHost = element.querySelector<HTMLElement>('[data-board-host]');
  const modalHost = element.querySelector<HTMLElement>('[data-range-modal-host]');
  const boardSummary = element.querySelector<HTMLElement>('[data-board-summary]');
  const actionStatus = element.querySelector<HTMLElement>('[data-action-status]');
  const actionError = element.querySelector<HTMLElement>('[data-action-error]');
  const vramBadge = element.querySelector<HTMLElement>('[data-vram-badge]');
  const vramBody = element.querySelector<HTMLElement>('[data-vram-body]');
  const progressState = element.querySelector<HTMLElement>('[data-progress-state]');
  const progressText = element.querySelector<HTMLElement>('[data-progress-text]');
  const progressFill = element.querySelector<HTMLElement>('[data-progress-fill]');
  const exploreBtn = element.querySelector<HTMLButtonElement>('[data-explore-strategy]');
  const startBtn = element.querySelector<HTMLButtonElement>('[data-action="start"]');
  const stopBtn = element.querySelector<HTMLButtonElement>('[data-action="stop"]');
  const saveSolveBtn = element.querySelector<HTMLButtonElement>('[data-action="save-solve"]');
  const solverLogHost = element.querySelector<HTMLElement>('[data-solver-log-host]');
  const savedSolvesHost = element.querySelector<HTMLElement>('[data-saved-solves-host]');

  let rangeText: Record<Role, string> = {
    ip: BTN_OPEN_45_PRESET.rangeText,
    oop: BB_DEFEND_VS_BTN_PRESET.rangeText,
  };
  let rangeWeights: Record<Role, RangeWeights> = {
    ip: tryParseRangeText(BTN_OPEN_45_PRESET.rangeText) ?? {},
    oop: tryParseRangeText(BB_DEFEND_VS_BTN_PRESET.rangeText) ?? {},
  };
  let threadsTouched = false;

  const picker = boardHost ? createBoardPicker({ mount: boardHost, onChange: () => updateBoardSummary() }) : null;
  const solverLog = solverLogHost ? createSolverLogDrawer({ mount: solverLogHost, client }) : null;
  const savedSolves = savedSolvesHost
    ? createSavedSolvesPanel({
        mount: savedSolvesHost,
        client: companionClient,
        telemetry: sharedSolverTelemetry,
        onLoadSolve: () => {
          window.dispatchEvent(new CustomEvent('setup:explore-strategy', { bubbles: true }));
        },
      })
    : null;
  void savedSolves?.refresh();
  const modal = modalHost
    ? createRangeEditorModal({
        mount: modalHost,
        onApply: (detail) => {
          rangeWeights = { ...rangeWeights, [detail.position]: detail.weights };
          rangeText = { ...rangeText, [detail.position]: detail.rangeText };
          renderRanges();
        },
      })
    : null;

  const updateBoardSummary = (): void => {
    if (!boardSummary) return;
    const text = picker ? boardString(picker) : '';
    const count = picker ? picker.getCards().length : 0;
    const streetTag = count === 3 ? 'Flop' : count === 4 ? 'Turn' : count === 5 ? 'River' : '';
    boardSummary.textContent = text ? (streetTag ? `${streetTag} · ${text}` : text) : 'No board';
  };

  const renderRanges = (): void => {
    for (const role of ['oop', 'ip'] as Role[]) {
      const comboEl = element.querySelector<HTMLElement>(`[data-range-combos="${role}"]`);
      const textEl = element.querySelector<HTMLElement>(`[data-range-text="${role}"]`);
      const combos = countRangeCombos(rangeWeights[role]);
      if (comboEl) comboEl.textContent = `${combos.toFixed(1)} combos`;
      if (textEl) textEl.textContent = rangeText[role] || 'Empty range';
    }
  };

  const renderRunoutSummary = (): void => {
    const summary = element.querySelector<HTMLElement>('[data-runout-summary]');
    if (!summary) return;
    const parts = [state.preselectedTurn, state.preselectedRiver].filter(Boolean);
    summary.textContent = parts.length > 0 ? parts.join(' / ') : 'Auto';
  };

  const broadcastRunout = (): void => {
    window.dispatchEvent(new CustomEvent('setup:runout-changed', {
      bubbles: true,
      detail: {
        board: picker ? boardString(picker) : '',
        preselectedTurn: state.preselectedTurn,
        preselectedRiver: state.preselectedRiver,
      },
    }));
  };

  const renderFields = (): void => {
    const setVal = (selector: string, val: string): void => {
      const el = element.querySelector<HTMLInputElement | HTMLSelectElement>(selector);
      if (el) el.value = val;
    };
    setVal('[data-field="pot"]', String(state.pot));
    setVal('[data-field="effectiveStack"]', String(state.effectiveStack));
    setVal('[data-field="raiseLimit"]', String(state.raiseLimit));
    setVal('[data-field="allInThreshold"]', String(state.allInThreshold));
    setVal('[data-engine-field="engine"]', state.engine);
    setVal('[data-engine-field="precision"]', state.precision);
    setVal('[data-engine-field="gpuMode"]', state.gpuMode);
    setVal('[data-engine-field="threads"]', String(state.threads));
    setVal('[data-engine-field="iterations"]', String(state.iterations));
    setVal('[data-engine-field="exploitabilityTarget"]', String(state.exploitabilityTarget));
    setVal('[data-engine-field="logInterval"]', String(state.logInterval));
    setVal('[data-field="preselectedTurn"]', state.preselectedTurn);
    setVal('[data-field="preselectedRiver"]', state.preselectedRiver);
    renderRunoutSummary();
    const iso = element.querySelector<HTMLInputElement>('[data-engine-field="useIsomorphism"]');
    if (iso) iso.checked = state.useIsomorphism;
  };

  const renderSizes = (): void => {
    for (const street of STREETS) {
      const quick = element.querySelector<HTMLInputElement>(`[data-quick="${street}"]`);
      if (quick) quick.value = formatSizes(state.sizes[street].oop.bet);
      for (const role of ['oop', 'ip'] as Role[]) {
        for (const kind of SIZING_KINDS) {
          const input = element.querySelector<HTMLInputElement>(`[data-size="${street}:${role}:${kind}"]`);
          if (input) input.value = formatSizes(state.sizes[street][role][kind]);
        }
        const allin = element.querySelector<HTMLInputElement>(`[data-allin="${street}:${role}"]`);
        if (allin) allin.checked = state.sizes[street][role].allin;
      }
    }
  };

  const renderStatus = (): void => {
    if (actionStatus) actionStatus.textContent = state.status ?? '';
    if (actionError) {
      actionError.hidden = !state.error;
      actionError.textContent = state.error ?? '';
    }
  };

  const renderEstimate = (): void => {
    if (!vramBadge || !vramBody) return;
    const est = state.estimate;
    if (!est) {
      vramBadge.textContent = 'Not estimated';
      vramBody.innerHTML = '<p class="setup-muted">Estimate VRAM after building the tree.</p>';
      return;
    }
    vramBadge.textContent = est.fits ? 'Fits' : 'Too large';
    const fmtMem = (gb: number): string =>
      gb < 0.1 ? `${(gb * 1024).toFixed(1)} MB` : `${gb.toFixed(2)} GB`;
    if ('per_device_gb' in est) {
      const gpu = est as GpuEstimateResponse;
      const perGpuLine = gpu.devices && gpu.devices.length > 1
        ? gpu.devices
            .map((d) => `<p class="setup-muted">GPU ${d.device_id}: ${fmtMem(d.slice_gb)}${d.free_gb !== undefined ? ` / ${fmtMem(d.free_gb)} free` : ''}</p>`)
            .join('')
        : '';
      vramBody.innerHTML = `<p><strong>${fmtMem(gpu.total_gb)}</strong> total · ${fmtMem(gpu.per_device_gb)} / GPU · ${gpu.gpu_count} GPU(s)</p>${perGpuLine}<p class="setup-muted">${gpu.precision} · System RAM ${gpu.system_ram_gb.toFixed(1)} GB</p>`;
    } else {
      vramBody.innerHTML = `<p><strong>${fmtMem(est.cpu_gb)}</strong> CPU PCFR</p><p class="setup-muted">System RAM ${est.system_ram_gb.toFixed(1)} GB</p>`;
    }
  };

  const renderProgress = (snap: SolverTelemetrySnapshot): void => {
    if (!progressState || !progressText || !progressFill || !exploreBtn) return;
    progressState.textContent = snap.state;
    const max = snap.maxIterations || state.iterations;
    const pct = max > 0 ? Math.max(0, Math.min(100, (snap.iteration / max) * 100)) : 0;
    const explText = snap.exploitability !== null ? `${snap.exploitability.toFixed(3)}%` : '—';
    const elapsedSec = snap.elapsedMs > 0 ? `${(snap.elapsedMs / 1000).toFixed(2)}s` : '';
    progressFill.style.width = `${(snap.state === 'solved' ? 100 : pct).toFixed(1)}%`;
    progressText.textContent = snap.state === 'solving'
      ? `${snap.iteration}/${max} iterations · exploit ${explText}`
      : snap.state === 'solved'
        ? `Solved in ${snap.iteration}/${max} iters · exploit ${explText}${elapsedSec ? ` · ${elapsedSec}` : ''}`
        : snap.state === 'building'
          ? 'Building tree...'
          : 'No active solve.';
    exploreBtn.disabled = !snap.health?.has_tree;
    exploreBtn.textContent = snap.health?.has_tree && snap.state === 'idle'
      ? 'Node Lock / Explore →'
      : 'Explore Strategy →';
    if (saveSolveBtn) saveSolveBtn.disabled = snap.state !== 'solved';
    if (stopBtn) stopBtn.hidden = snap.state !== 'solving' && snap.state !== 'building';
    if (startBtn) startBtn.disabled = snap.state === 'solving' || snap.state === 'building';
    solverLog?.setSolving(snap.state === 'solving' || snap.state === 'building');
  };

  const buildPayload = () => {
    const oopCfg: PlayerStreetConfig = {};
    const ipCfg: PlayerStreetConfig = {};
    for (const street of STREETS) {
      const oopSizing = state.sizes[street].oop;
      const ipSizing = state.sizes[street].ip;
      const oopStreet: StreetCfg = {
        bet: [...oopSizing.bet],
        raise: [...oopSizing.raise],
        donk: [...oopSizing.donk],
        allin: oopSizing.allin,
      };
      const ipStreet: StreetCfg = {
        bet: [...ipSizing.bet],
        raise: [...ipSizing.raise],
        donk: [...ipSizing.donk],
        allin: ipSizing.allin,
      };
      oopCfg[street] = oopStreet;
      ipCfg[street] = ipStreet;
    }
    return {
      pot: state.pot,
      effective_stack: state.effectiveStack,
      board: picker ? boardString(picker) : '',
      range_oop: rangeText.oop,
      range_ip: rangeText.ip,
      raise_limit: state.raiseLimit,
      allin_threshold: state.allInThreshold,
      oop: oopCfg,
      ip: ipCfg,
    };
  };

  const runBuild = async (): Promise<boolean> => {
    state.status = 'Building tree...';
    state.error = null;
    renderStatus();
    try {
      const payload = buildPayload();
      await client.buildTree(payload);
      state.status = 'Tree built.';
      window.dispatchEvent(new CustomEvent('setup:tree-built', {
        bubbles: true,
        detail: {
          board: payload.board,
          preselectedTurn: state.preselectedTurn,
          preselectedRiver: state.preselectedRiver,
        },
      }));
      broadcastRunout();
      renderStatus();
      return true;
    } catch (err) {
      state.error = formatError(err);
      renderStatus();
      return false;
    }
  };

  const runEstimate = async (): Promise<void> => {
    state.status = 'Estimating VRAM...';
    state.error = null;
    renderStatus();
    const availableGpus = Math.max(1, sharedSolverTelemetry.getSnapshot().gpus.length || 2);
    const gpuCount = state.gpuMode === 'single' ? 1 : availableGpus;
    const requestEstimate = () =>
      client.estimateTree({
        engine: state.engine,
        precision: state.precision,
        gpu_mode: state.gpuMode,
        gpu_count: gpuCount,
        board: picker ? boardString(picker) : undefined,
        range_oop: rangeText.oop,
        range_ip: rangeText.ip,
      });
    try {
      state.estimate = await requestEstimate();
      state.status = 'VRAM estimated.';
      renderEstimate();
    } catch (err) {
      if (err instanceof SolverApiError && err.status === 409) {
        const built = await runBuild();
        if (built) {
          try {
            state.estimate = await requestEstimate();
            state.status = 'Tree built & VRAM estimated.';
            renderEstimate();
          } catch (retryErr) {
            state.error = formatError(retryErr);
          }
        }
      } else {
        state.error = formatError(err);
      }
    }
    renderStatus();
  };

  const runStart = async (): Promise<void> => {
    state.status = 'Starting solve...';
    state.error = null;
    renderStatus();
    try {
      await client.startSolve({
        engine: state.engine,
        precision: state.precision,
        gpu_mode: state.gpuMode,
        threads: state.threads,
        use_isomorphism: state.useIsomorphism,
        iterations: state.iterations,
        accuracy: state.exploitabilityTarget,
        log_interval: state.logInterval,
      });
      state.status = 'Solve started.';
    } catch (err) {
      state.error = formatError(err);
    }
    renderStatus();
  };

  const runSaveSolve = async (): Promise<void> => {
    state.status = 'Saving solve...';
    state.error = null;
    renderStatus();
    try {
      const saved = await companionClient.saveSolve({});
      state.status = `Saved solve #${saved.id_solve}.`;
      await savedSolves?.refresh();
    } catch (err) {
      state.error = formatError(err);
    }
    renderStatus();
  };

  const runStop = async (): Promise<void> => {
    state.status = 'Stopping solve...';
    state.error = null;
    renderStatus();
    try {
      await client.stopSolve();
      state.status = 'Stop requested.';
    } catch (err) {
      state.error = formatError(err);
    }
    renderStatus();
  };

  const onClick = (event: MouseEvent): void => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    const editBtn = target.closest<HTMLButtonElement>('[data-edit-range]');
    if (editBtn && modal) {
      const role = editBtn.dataset.editRange as Role;
      modal.setWeights(role, rangeWeights[role]);
      modal.open(role);
      return;
    }
    if (target.closest('[data-copy-ip-oop]')) {
      for (const street of STREETS) {
        state.sizes[street].oop = cloneSizing(state.sizes[street].ip);
      }
      renderSizes();
      return;
    }
    const tabBtn = target.closest<HTMLButtonElement>('[data-setup-tab]');
    if (tabBtn) {
      const selected = tabBtn.dataset.setupTab ?? 'log';
      element.querySelectorAll<HTMLButtonElement>('[data-setup-tab]').forEach((btn) => {
        const active = btn.dataset.setupTab === selected;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-selected', String(active));
      });
      element.querySelectorAll<HTMLElement>('[data-setup-panel]').forEach((panel) => {
        panel.hidden = panel.dataset.setupPanel !== selected;
      });
      return;
    }
    if (target.closest('[data-action="build"]')) { void runBuild(); return; }
    if (target.closest('[data-action="estimate"]')) { void runEstimate(); return; }
    if (target.closest('[data-action="start"]')) { void runStart(); return; }
    if (target.closest('[data-action="stop"]')) { void runStop(); return; }
    if (target.closest('[data-action="save-solve"]')) { void runSaveSolve(); return; }
    if (target.closest('[data-explore-strategy]')) {
      window.dispatchEvent(new CustomEvent('setup:explore-strategy', { bubbles: true }));
    }
  };

  const onInput = (event: Event): void => {
    const target = event.target as HTMLInputElement | HTMLSelectElement | null;
    if (!target) return;
    if (target.dataset.field === 'pot') state.pot = Number(target.value) || 0;
    if (target.dataset.field === 'effectiveStack') state.effectiveStack = Number(target.value) || 0;
    if (target.dataset.field === 'raiseLimit') state.raiseLimit = Number(target.value) || 0;
    if (target.dataset.field === 'allInThreshold') state.allInThreshold = Number(target.value) || 0;
    if (target.dataset.field === 'preselectedTurn') {
      state.preselectedTurn = normalizeCardInput(target.value);
      renderRunoutSummary();
      broadcastRunout();
    }
    if (target.dataset.field === 'preselectedRiver') {
      state.preselectedRiver = normalizeCardInput(target.value);
      renderRunoutSummary();
      broadcastRunout();
    }
    if (target.dataset.engineField === 'iterations') state.iterations = Number(target.value) || 1;
    if (target.dataset.engineField === 'exploitabilityTarget') state.exploitabilityTarget = Number(target.value) || 0;
    if (target.dataset.engineField === 'logInterval') state.logInterval = Math.max(1, Number(target.value) || 1);
    if (target.dataset.engineField === 'engine') state.engine = target.value as SolverEngine;
    if (target.dataset.engineField === 'precision') state.precision = target.value as SolverPrecision;
    if (target.dataset.engineField === 'gpuMode') state.gpuMode = target.value as GpuMode;
    if (target.dataset.engineField === 'threads') {
      threadsTouched = true;
      state.threads = Math.max(1, Number(target.value) || 1);
    }
    if (target.dataset.engineField === 'useIsomorphism' && target instanceof HTMLInputElement) {
      state.useIsomorphism = target.checked;
    }
    if (target.dataset.quick) {
      const street = target.dataset.quick as Street;
      const sizes = parseSizes(target.value);
      for (const role of ['oop', 'ip'] as Role[]) {
        state.sizes[street][role].bet = [...sizes];
        const betInput = element.querySelector<HTMLInputElement>(`[data-size="${street}:${role}:bet"]`);
        if (betInput) betInput.value = formatSizes(sizes);
      }
    }
    if (target.dataset.size) {
      const [street, role, kind] = target.dataset.size.split(':') as [Street, Role, SizingKind];
      state.sizes[street][role][kind] = parseSizes(target.value);
    }
    if (target.dataset.allin && target instanceof HTMLInputElement) {
      const [street, role] = target.dataset.allin.split(':') as [Street, Role];
      state.sizes[street][role].allin = target.checked;
    }
  };

  (element as HTMLElement & { loadSpot?: (spot: { board: string; pot: number; effective_stack: number; range_oop?: string; range_ip?: string; bet_sizes?: { flop?: number[]; turn?: number[]; river?: number[] }; preselected_turn?: string; preselected_river?: string }) => void }).loadSpot = (spot) => {
    state.preselectedTurn = normalizeCardInput(spot.preselected_turn ?? '');
    state.preselectedRiver = normalizeCardInput(spot.preselected_river ?? '');
    state.pot = Number(spot.pot) || state.pot;
    state.effectiveStack = Number(spot.effective_stack) || state.effectiveStack;
    const nextOop = spot.range_oop ?? rangeText.oop;
    const nextIp = spot.range_ip ?? rangeText.ip;
    rangeText = { oop: nextOop, ip: nextIp };
    rangeWeights = {
      oop: tryParseRangeText(nextOop) ?? {},
      ip: tryParseRangeText(nextIp) ?? {},
    };
    if (spot.bet_sizes) {
      for (const street of STREETS) {
        const sizes = spot.bet_sizes[street];
        if (sizes && sizes.length > 0) {
          for (const role of ['oop', 'ip'] as Role[]) {
            state.sizes[street][role].bet = [...sizes];
          }
        }
      }
    }
    renderFields();
    picker?.setBoard(spot.board);
    updateBoardSummary();
    broadcastRunout();
    renderRanges();
    renderSizes();
    state.status = 'Loaded spot from tourney review.';
    state.error = null;
    renderStatus();
  };

  (element as HTMLElement & {
    setPlayerRange?: (side: Role, nextRangeText: string, opts?: { jump?: boolean }) => void;
  }).setPlayerRange = (side, nextRangeText, opts) => {
    const cleaned = nextRangeText.trim();
    if (!cleaned) {
      state.status = `No range to apply to ${side.toUpperCase()}.`;
      state.error = null;
      renderStatus();
      return;
    }
    const weights = tryParseRangeText(cleaned) ?? {};
    rangeText = { ...rangeText, [side]: cleaned };
    rangeWeights = { ...rangeWeights, [side]: weights };
    renderRanges();
    const combos = countRangeCombos(weights);
    state.error = null;
    state.status = `Applied ${combos.toFixed(1)} combos to ${side.toUpperCase()} from Stats & MDA.`;
    renderStatus();
    if (opts?.jump) {
      element.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  element.addEventListener('click', onClick);
  element.addEventListener('input', onInput);
  element.addEventListener('change', onInput);

  renderFields();
  renderRunoutSummary();
  renderSizes();
  renderRanges();
  updateBoardSummary();
  renderStatus();
  renderEstimate();
  renderProgress(sharedSolverTelemetry.getSnapshot());

  const unsubscribe = sharedSolverTelemetry.subscribe((snap) => {
    if (!threadsTouched && snap.cpuCores && snap.cpuCores > 0 && state.threads !== snap.cpuCores) {
      state.threads = snap.cpuCores;
      const threadsInput = element.querySelector<HTMLInputElement>('[data-engine-field="threads"]');
      if (threadsInput) threadsInput.value = String(state.threads);
    }
    renderProgress(snap);
  });
  (element as HTMLElement & { destroy?: () => void }).destroy = () => {
    unsubscribe();
    element.removeEventListener('click', onClick);
    element.removeEventListener('input', onInput);
    element.removeEventListener('change', onInput);
    picker?.destroy();
    modal?.destroy();
    solverLog?.destroy();
    savedSolves?.destroy();
    element.remove();
  };

  if (options.mount) options.mount.appendChild(element);
  return element;
}

export default createSetupView;
