import { SolverClient, type GpuEstimateResponse, type SolverEngine, type SolverPrecision, type TreeEstimateResponse, type PlayerStreetConfig, type StreetCfg } from '../../api/solverClient';
import { countRangeCombos, type RangeWeights } from '../../lib/ranges';
import { sharedSolverTelemetry, type SolverTelemetrySnapshot } from '../../lib/useSolverTelemetry';
import { createBoardPicker, type BoardPickerController } from '../../components/board-picker/board-picker';
import { createRangeEditorModal } from '../../components/range-editor-modal/range-editor-modal';
import templateHtml from './setup.html?raw';
import './setup.css';

type Role = 'ip' | 'oop';
type Street = 'flop' | 'turn' | 'river';

interface SetupState {
  pot: number;
  effectiveStack: number;
  raiseLimit: number;
  allInThreshold: number;
  sizes: Record<Street, Record<Role, number[]>>;
  engine: SolverEngine;
  precision: SolverPrecision;
  iterations: number;
  exploitabilityTarget: number;
  status: string | null;
  error: string | null;
  estimate: TreeEstimateResponse | null;
}

const STREETS: Street[] = ['flop', 'turn', 'river'];
const DEFAULT_STATE: SetupState = {
  pot: 10,
  effectiveStack: 100,
  raiseLimit: 3,
  allInThreshold: 0.67,
  sizes: {
    flop: { oop: [33, 75], ip: [33, 75] },
    turn: { oop: [50, 100], ip: [50, 100] },
    river: { oop: [50, 100], ip: [50, 100] },
  },
  engine: 'gpu_hip',
  precision: 'fp32',
  iterations: 200,
  exploitabilityTarget: 0.5,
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

function boardString(picker: BoardPickerController): string {
  return picker.getBoardText();
}

export function createSetupView(options: { mount?: HTMLElement; client?: SolverClient } = {}): HTMLElement {
  const template = document.createElement('template');
  template.innerHTML = templateHtml.trim();
  const element = template.content.firstElementChild as HTMLElement | null;
  if (!element) throw new Error('Setup view template is empty');

  const state: SetupState = {
    ...DEFAULT_STATE,
    sizes: {
      flop: { oop: [...DEFAULT_STATE.sizes.flop.oop], ip: [...DEFAULT_STATE.sizes.flop.ip] },
      turn: { oop: [...DEFAULT_STATE.sizes.turn.oop], ip: [...DEFAULT_STATE.sizes.turn.ip] },
      river: { oop: [...DEFAULT_STATE.sizes.river.oop], ip: [...DEFAULT_STATE.sizes.river.ip] },
    },
  };

  const client = options.client ?? new SolverClient();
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

  let rangeText: Record<Role, string> = { ip: '', oop: '' };
  let rangeWeights: Record<Role, RangeWeights> = { ip: {}, oop: {} };

  const picker = boardHost ? createBoardPicker({ mount: boardHost, onChange: () => updateBoardSummary() }) : null;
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
    boardSummary.textContent = text || 'No board';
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

  const renderSizes = (): void => {
    for (const street of STREETS) {
      const quick = element.querySelector<HTMLInputElement>(`[data-quick="${street}"]`);
      const oop = element.querySelector<HTMLInputElement>(`[data-size="${street}:oop"]`);
      const ip = element.querySelector<HTMLInputElement>(`[data-size="${street}:ip"]`);
      if (quick) quick.value = formatSizes(state.sizes[street].oop);
      if (oop) oop.value = formatSizes(state.sizes[street].oop);
      if (ip) ip.value = formatSizes(state.sizes[street].ip);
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
    if ('per_device_gb' in est) {
      const gpu = est as GpuEstimateResponse;
      vramBody.innerHTML = `<p><strong>${gpu.total_gb.toFixed(2)} GB</strong> total · ${gpu.per_device_gb.toFixed(2)} GB / GPU · ${gpu.gpu_count} GPU(s)</p><p class="setup-muted">${gpu.precision} · System RAM ${gpu.system_ram_gb.toFixed(1)} GB</p>`;
    } else {
      vramBody.innerHTML = `<p><strong>${est.cpu_gb.toFixed(2)} GB</strong> CPU PCFR</p><p class="setup-muted">System RAM ${est.system_ram_gb.toFixed(1)} GB</p>`;
    }
  };

  const renderProgress = (snap: SolverTelemetrySnapshot): void => {
    if (!progressState || !progressText || !progressFill || !exploreBtn) return;
    progressState.textContent = snap.state;
    const max = snap.maxIterations || state.iterations;
    const pct = max > 0 ? Math.max(0, Math.min(100, (snap.iteration / max) * 100)) : 0;
    progressFill.style.width = `${pct.toFixed(1)}%`;
    progressText.textContent = snap.state === 'solving'
      ? `${snap.iteration}/${max} iterations · exploit ${snap.exploitability ?? '—'}%`
      : snap.state === 'solved'
        ? 'Solve complete. Explore strategy.'
        : snap.state === 'building'
          ? 'Building tree...'
          : 'No active solve.';
    exploreBtn.disabled = snap.state !== 'solved';
    if (stopBtn) stopBtn.hidden = snap.state !== 'solving' && snap.state !== 'building';
    if (startBtn) startBtn.disabled = snap.state === 'solving' || snap.state === 'building';
  };

  const buildPayload = () => {
    const oopCfg: PlayerStreetConfig = {};
    const ipCfg: PlayerStreetConfig = {};
    for (const street of STREETS) {
      const oopStreet: StreetCfg = { bet_sizes: state.sizes[street].oop, raise_sizes: state.sizes[street].oop };
      const ipStreet: StreetCfg = { bet_sizes: state.sizes[street].ip, raise_sizes: state.sizes[street].ip };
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

  const runBuild = async (): Promise<void> => {
    state.status = 'Building tree...';
    state.error = null;
    renderStatus();
    try {
      await client.buildTree(buildPayload());
      state.status = 'Tree built.';
    } catch (err) {
      state.error = err instanceof Error ? err.message : String(err);
    }
    renderStatus();
  };

  const runEstimate = async (): Promise<void> => {
    state.status = 'Estimating VRAM...';
    state.error = null;
    renderStatus();
    try {
      state.estimate = await client.estimateTree({
        engine: state.engine,
        precision: state.precision,
        board: picker ? boardString(picker) : undefined,
        range_oop: rangeText.oop,
        range_ip: rangeText.ip,
      });
      state.status = 'VRAM estimated.';
      renderEstimate();
    } catch (err) {
      state.error = err instanceof Error ? err.message : String(err);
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
        iterations: state.iterations,
        accuracy: state.exploitabilityTarget,
      });
      state.status = 'Solve started.';
    } catch (err) {
      state.error = err instanceof Error ? err.message : String(err);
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
      state.error = err instanceof Error ? err.message : String(err);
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
    if (target.closest('[data-action="build"]')) { void runBuild(); return; }
    if (target.closest('[data-action="estimate"]')) { void runEstimate(); return; }
    if (target.closest('[data-action="start"]')) { void runStart(); return; }
    if (target.closest('[data-action="stop"]')) { void runStop(); return; }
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
    if (target.dataset.engineField === 'iterations') state.iterations = Number(target.value) || 1;
    if (target.dataset.engineField === 'exploitabilityTarget') state.exploitabilityTarget = Number(target.value) || 0;
    if (target.dataset.engineField === 'engine') state.engine = target.value as SolverEngine;
    if (target.dataset.engineField === 'precision') state.precision = target.value as SolverPrecision;
    if (target.dataset.quick) {
      const street = target.dataset.quick as Street;
      const sizes = parseSizes(target.value);
      state.sizes[street].oop = [...sizes];
      state.sizes[street].ip = [...sizes];
      const oop = element.querySelector<HTMLInputElement>(`[data-size="${street}:oop"]`);
      const ip = element.querySelector<HTMLInputElement>(`[data-size="${street}:ip"]`);
      if (oop) oop.value = formatSizes(sizes);
      if (ip) ip.value = formatSizes(sizes);
    }
    if (target.dataset.size) {
      const [street, role] = target.dataset.size.split(':') as [Street, Role];
      state.sizes[street][role] = parseSizes(target.value);
    }
  };

  (element as HTMLElement & { loadSpot?: (spot: { board: string; pot: number; effective_stack: number; range_oop: string; range_ip: string; bet_sizes?: { flop?: number[]; turn?: number[]; river?: number[] } }) => void }).loadSpot = (spot) => {
    state.pot = Number(spot.pot) || state.pot;
    state.effectiveStack = Number(spot.effective_stack) || state.effectiveStack;
    rangeText = { ...rangeText, oop: spot.range_oop ?? '', ip: spot.range_ip ?? '' };
    if (spot.bet_sizes) {
      for (const street of STREETS) {
        const sizes = spot.bet_sizes[street];
        if (sizes && sizes.length > 0) {
          state.sizes[street].oop = [...sizes];
          state.sizes[street].ip = [...sizes];
        }
      }
    }
    const potInput = element.querySelector<HTMLInputElement>('[data-field="pot"]');
    if (potInput) potInput.value = String(state.pot);
    const stackInput = element.querySelector<HTMLInputElement>('[data-field="effectiveStack"]');
    if (stackInput) stackInput.value = String(state.effectiveStack);
    picker?.setBoard(spot.board);
    updateBoardSummary();
    renderRanges();
    renderSizes();
    state.status = 'Loaded spot from tourney review.';
    state.error = null;
    renderStatus();
  };

  element.addEventListener('click', onClick);
  element.addEventListener('input', onInput);
  element.addEventListener('change', onInput);

  renderSizes();
  renderRanges();
  updateBoardSummary();
  renderStatus();
  renderEstimate();
  renderProgress(sharedSolverTelemetry.getSnapshot());

  const unsubscribe = sharedSolverTelemetry.subscribe((snap) => renderProgress(snap));
  (element as HTMLElement & { destroy?: () => void }).destroy = () => {
    unsubscribe();
    element.removeEventListener('click', onClick);
    element.removeEventListener('input', onInput);
    element.removeEventListener('change', onInput);
    picker?.destroy();
    modal?.destroy();
    element.remove();
  };

  if (options.mount) options.mount.appendChild(element);
  return element;
}

export default createSetupView;
