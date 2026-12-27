/**
 * Range Editor Modal component.
 *
 * A modal dialog for editing IP / OOP preflop ranges. It composes the shared
 * `range-matrix` component for the 13x13 grid (with drag-painting and weight
 * editing), a weight slider that controls the paint weight, tournament presets
 * from `lib/ranges.ts`, a live combo counter, and a bidirectional TexasSolver
 * range-text box.
 *
 * Emits `range-editor-modal:apply` with the chosen position, weights, and
 * formatted range text when the user applies changes.
 */

import {
  countRangeCombos,
  formatRangeText,
  getRangePresets,
  parseRangeText,
  type RangePreset,
  type RangeWeights,
} from '../../lib/ranges.ts';
import {
  createRangeMatrix,
  type RangeMatrixController,
} from '../range-matrix/range-matrix.ts';
import templateHtml from './range-editor-modal.html?raw';
import './range-editor-modal.css';

export type RangePosition = 'ip' | 'oop';

export interface RangeEditorApplyDetail {
  readonly position: RangePosition;
  readonly weights: RangeWeights;
  readonly rangeText: string;
  readonly comboCount: number;
}

export const RANGE_EDITOR_APPLY_EVENT = 'range-editor-modal:apply' as const;

export interface RangeEditorModalOptions {
  /** Initial IP range weights. */
  ipWeights?: RangeWeights;
  /** Initial OOP range weights. */
  oopWeights?: RangeWeights;
  /** Initial active position tab (default 'ip'). */
  position?: RangePosition;
  /** Called when the user applies the edited range. */
  onApply?: (detail: RangeEditorApplyDetail) => void;
  /** Called whenever the open range changes. */
  onChange?: (detail: RangeEditorApplyDetail) => void;
  /** Optional host to mount into immediately. */
  mount?: HTMLElement;
}

export interface RangeEditorModalController {
  readonly element: HTMLElement;
  open: (position?: RangePosition) => void;
  close: () => void;
  isOpen: () => boolean;
  getPosition: () => RangePosition;
  setPosition: (position: RangePosition) => void;
  getWeights: (position?: RangePosition) => RangeWeights;
  setWeights: (position: RangePosition, weights: RangeWeights) => void;
  getRangeText: (position?: RangePosition) => string;
  applyPreset: (presetId: string, target?: RangePosition) => void;
  destroy: () => void;
}

const TOTAL_COMBOS = 1326;

function formatComboReadout(count: number): string {
  const pct = (count / TOTAL_COMBOS) * 100;
  return `${count.toFixed(1)} combos \u00b7 ${pct.toFixed(1)}%`;
}

function cloneWeights(weights: RangeWeights | undefined): Record<string, number> {
  const result: Record<string, number> = {};
  if (!weights) return result;
  for (const [code, weight] of Object.entries(weights)) {
    if (Number.isFinite(weight) && weight > 0) {
      result[code] = weight > 1 ? 1 : weight;
    }
  }
  return result;
}

export function createRangeEditorModal(
  options: RangeEditorModalOptions = {},
): RangeEditorModalController {
  const template = document.createElement('template');
  template.innerHTML = templateHtml.trim();
  const element = template.content.firstElementChild as HTMLElement | null;
  if (!element) {
    throw new Error('Range editor modal template is empty');
  }

  const matrixHost = element.querySelector<HTMLElement>('[data-matrix-host]');
  const backdrop = element.querySelector<HTMLElement>('[data-modal-backdrop]');
  const closeButton = element.querySelector<HTMLButtonElement>('[data-modal-close]');
  const comboBadge = element.querySelector<HTMLElement>('[data-combo-badge]');
  const weightSlider = element.querySelector<HTMLInputElement>('[data-weight-slider]');
  const weightValue = element.querySelector<HTMLElement>('[data-weight-value]');
  const presetHost = element.querySelector<HTMLElement>('[data-preset-list]');
  const textArea = element.querySelector<HTMLTextAreaElement>('[data-solver-text]');
  const textStatus = element.querySelector<HTMLElement>('[data-text-status]');
  const clearButton = element.querySelector<HTMLButtonElement>('[data-clear-range]');
  const applyButton = element.querySelector<HTMLButtonElement>('[data-apply-range]');
  const cancelButton = element.querySelector<HTMLButtonElement>('[data-cancel-range]');
  const tabButtons = Array.from(
    element.querySelectorAll<HTMLButtonElement>('[data-range-tab]'),
  );

  if (!matrixHost || !backdrop || !closeButton || !comboBadge || !weightSlider || !weightValue
    || !presetHost || !textArea || !textStatus || !clearButton || !applyButton || !cancelButton) {
    throw new Error('Range editor modal template is missing required regions');
  }

  let position: RangePosition = options.position ?? 'ip';
  const ranges: Record<RangePosition, Record<string, number>> = {
    ip: cloneWeights(options.ipWeights),
    oop: cloneWeights(options.oopWeights),
  };
  let isOpen = false;
  let syncingText = false;

  const buildApplyDetail = (): RangeEditorApplyDetail => {
    const weights = { ...ranges[position] };
    return {
      position,
      weights,
      rangeText: formatRangeText(weights),
      comboCount: countRangeCombos(weights),
    };
  };

  const updateComboBadge = (): void => {
    const count = countRangeCombos(ranges[position]);
    comboBadge.textContent = formatComboReadout(count);
  };

  const updateTextFromMatrix = (): void => {
    syncingText = true;
    textArea.value = formatRangeText(ranges[position]);
    textStatus.textContent = '';
    textStatus.dataset.state = 'ok';
    syncingText = false;
  };

  const matrix: RangeMatrixController = createRangeMatrix({
    weights: ranges[position],
    mode: 'range',
    paintWeight: Number(weightSlider.value) || 1,
    mount: matrixHost,
    onChange: (detail) => {
      ranges[position] = { ...detail.weights };
      updateComboBadge();
      if (!syncingText) updateTextFromMatrix();
      options.onChange?.(buildApplyDetail());
    },
  });

  const setActiveTab = (): void => {
    for (const button of tabButtons) {
      const active = button.dataset.rangeTab === position;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    }
  };

  const loadPositionIntoMatrix = (): void => {
    matrix.setWeights(ranges[position]);
    updateComboBadge();
    updateTextFromMatrix();
  };

  const setPosition = (next: RangePosition): void => {
    if (next === position) return;
    position = next;
    setActiveTab();
    loadPositionIntoMatrix();
  };

  const setWeights = (target: RangePosition, weights: RangeWeights): void => {
    ranges[target] = cloneWeights(weights);
    if (target === position) {
      matrix.setWeights(ranges[position]);
      updateComboBadge();
      updateTextFromMatrix();
    }
  };

  const applyPreset = (presetId: string, target?: RangePosition): void => {
    const preset = getRangePresets().find((item) => item.id === presetId);
    if (!preset) return;
    const targetPos = target ?? position;
    // For presets with a secondary range (e.g. 15bb SnG Jam/Call), map the
    // primary range to IP and the secondary range to OOP.
    if (preset.secondaryWeights) {
      ranges.ip = cloneWeights(preset.weights);
      ranges.oop = cloneWeights(preset.secondaryWeights);
    } else {
      ranges[targetPos] = cloneWeights(preset.weights);
    }
    loadPositionIntoMatrix();
    options.onChange?.(buildApplyDetail());
  };

  const renderPresets = (): void => {
    const presets: readonly RangePreset[] = getRangePresets();
    presetHost.innerHTML = '';
    for (const preset of presets) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'range-editor-modal__preset';
      button.dataset.presetId = preset.id;
      button.textContent = preset.name;
      button.title = preset.description;
      presetHost.append(button);
    }
  };

  const handleSliderInput = (): void => {
    const value = Math.max(0, Math.min(1, Number(weightSlider.value) || 0));
    matrix.setPaintWeight(value);
    weightValue.textContent = `${Math.round(value * 100)}%`;
  };

  const handleTextInput = (): void => {
    if (syncingText) return;
    const raw = textArea.value;
    if (!raw.trim()) {
      ranges[position] = {};
      matrix.setWeights({});
      updateComboBadge();
      textStatus.textContent = 'Empty range';
      textStatus.dataset.state = 'ok';
      options.onChange?.(buildApplyDetail());
      return;
    }
    try {
      const parsed = parseRangeText(raw);
      ranges[position] = parsed;
      syncingText = true;
      matrix.setWeights(parsed);
      syncingText = false;
      updateComboBadge();
      textStatus.textContent = 'Parsed range text';
      textStatus.dataset.state = 'ok';
      options.onChange?.(buildApplyDetail());
    } catch (error) {
      textStatus.textContent = error instanceof Error ? error.message : 'Invalid range text';
      textStatus.dataset.state = 'error';
    }
  };

  const clearRange = (): void => {
    ranges[position] = {};
    matrix.clear();
    updateComboBadge();
    updateTextFromMatrix();
    options.onChange?.(buildApplyDetail());
  };

  const apply = (): void => {
    const detail = buildApplyDetail();
    options.onApply?.(detail);
    element.dispatchEvent(
      new CustomEvent<RangeEditorApplyDetail>(RANGE_EDITOR_APPLY_EVENT, {
        detail,
        bubbles: true,
        composed: true,
      }),
    );
    close();
  };

  const open = (nextPosition?: RangePosition): void => {
    if (nextPosition) {
      position = nextPosition;
      setActiveTab();
    }
    isOpen = true;
    element.hidden = false;
    loadPositionIntoMatrix();
    window.addEventListener('keydown', handleKeydown);
  };

  const close = (): void => {
    if (!isOpen) return;
    isOpen = false;
    element.hidden = true;
    window.removeEventListener('keydown', handleKeydown);
  };

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  }

  const handleTabClick = (event: MouseEvent): void => {
    const target = event.target as HTMLElement | null;
    const button = target?.closest<HTMLButtonElement>('[data-range-tab]');
    const next = button?.dataset.rangeTab as RangePosition | undefined;
    if (next === 'ip' || next === 'oop') {
      setPosition(next);
    }
  };

  const handlePresetClick = (event: MouseEvent): void => {
    const target = event.target as HTMLElement | null;
    const button = target?.closest<HTMLButtonElement>('[data-preset-id]');
    const presetId = button?.dataset.presetId;
    if (presetId) applyPreset(presetId);
  };

  renderPresets();
  setActiveTab();
  weightSlider.addEventListener('input', handleSliderInput);
  textArea.addEventListener('input', handleTextInput);
  clearButton.addEventListener('click', clearRange);
  applyButton.addEventListener('click', apply);
  cancelButton.addEventListener('click', close);
  closeButton.addEventListener('click', close);
  backdrop.addEventListener('click', close);
  for (const button of tabButtons) {
    button.addEventListener('click', handleTabClick);
  }
  presetHost.addEventListener('click', handlePresetClick);

  updateComboBadge();
  updateTextFromMatrix();
  handleSliderInput();

  if (options.mount) {
    options.mount.appendChild(element);
  }

  return {
    element,
    open,
    close,
    isOpen: () => isOpen,
    getPosition: () => position,
    setPosition,
    getWeights: (target?: RangePosition) => ({ ...ranges[target ?? position] }),
    setWeights,
    getRangeText: (target?: RangePosition) => formatRangeText(ranges[target ?? position]),
    applyPreset,
    destroy: () => {
      window.removeEventListener('keydown', handleKeydown);
      weightSlider.removeEventListener('input', handleSliderInput);
      textArea.removeEventListener('input', handleTextInput);
      clearButton.removeEventListener('click', clearRange);
      applyButton.removeEventListener('click', apply);
      cancelButton.removeEventListener('click', close);
      closeButton.removeEventListener('click', close);
      backdrop.removeEventListener('click', close);
      for (const button of tabButtons) {
        button.removeEventListener('click', handleTabClick);
      }
      presetHost.removeEventListener('click', handlePresetClick);
      matrix.destroy();
      element.remove();
    },
  };
}

export default createRangeEditorModal;
