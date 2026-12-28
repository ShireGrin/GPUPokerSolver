/**
 * Strategy node CSV export helpers.
 *
 * Produces the same tabular shape as the Qt strategy explorer's Dump CSV:
 * one row per private combo, one column per action frequency, plus per-action
 * EV columns when EV data is available on the node.
 */

import type { ActionNodeResponse } from '../api/solverClient';

function csvEscape(value: string): string {
  if (value.includes(',') || value.includes('"') || value.includes('\n') || value.includes('\r')) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function formatNumber(value: number | undefined | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return '0';
  }
  return String(value);
}

function actionLabels(node: ActionNodeResponse): string[] {
  const actions = Array.isArray(node.actions) ? node.actions : [];
  return actions.map((action, index) => {
    const label = action.action?.trim() || `Action ${index + 1}`;
    return label;
  });
}

function comboActionVector(
  matrix: number[][][] | undefined,
  comboIndex: number,
  actionCount: number,
): number[] {
  const result = new Array<number>(actionCount).fill(0);
  if (!matrix || comboIndex < 0) return result;
  const direct = matrix[comboIndex];
  if (Array.isArray(direct)) {
    for (let action = 0; action < actionCount; action += 1) {
      const value = direct[action];
      if (typeof value === 'number') result[action] = value;
    }
  }
  return result;
}

/**
 * Build CSV text for an action node.
 *
 * Columns: combo,hand_class,<Action1_freq>,...,<Action1_ev>,...
 */
export function buildNodeCsv(node: ActionNodeResponse): string {
  const labels = actionLabels(node);
  const actionCount = labels.length;
  const combos = Array.isArray(node.combos) ? node.combos : [];

  const header = ['combo', 'hand_class'];
  for (const label of labels) {
    header.push(`${label}_freq`);
  }
  for (const label of labels) {
    header.push(`${label}_ev`);
  }

  const lines: string[] = [header.map(csvEscape).join(',')];

  for (let comboIndex = 0; comboIndex < combos.length; comboIndex += 1) {
    const combo = combos[comboIndex];
    const handClass = combo;
    const freqVector = comboActionVector(node.strategy, comboIndex, actionCount);
    const evVector = comboActionVector(node.evs, comboIndex, actionCount);

    const row: string[] = [combo, handClass];
    for (let action = 0; action < actionCount; action += 1) {
      row.push(formatNumber(freqVector[action]));
    }
    for (let action = 0; action < actionCount; action += 1) {
      row.push(formatNumber(evVector[action]));
    }
    lines.push(row.map(csvEscape).join(','));
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Trigger a browser download of the node CSV.
 *
 * Returns the generated CSV text so callers can also persist or inspect it.
 */
export function downloadNodeCsv(node: ActionNodeResponse, filename?: string): string {
  const csv = buildNodeCsv(node);
  const safeFilename = filename?.trim() || `${node.node_id || 'strategy'}_strategy.csv`;

  if (typeof document !== 'undefined' && typeof Blob !== 'undefined') {
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = safeFilename;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  return csv;
}
