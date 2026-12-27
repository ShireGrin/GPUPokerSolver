/**
 * GPUPokerSolver Studio workspace entry point.
 *
 * Integrates the strategy explorer, the 13x13 strategy/EV heatmap, and the
 * node-locking panel into a single dark, responsive workspace layout.
 */

import { SolverClient, type SolveStartRequest } from './api/solverClient.ts';
import { StrategyExplorer } from './components/StrategyExplorer.ts';
import {
  StrategyHeatmap,
  type HeatmapSelection,
} from './components/StrategyHeatmap.ts';
import {
  NodeLockingPanel,
  type LockStatusInfo,
} from './components/NodeLockingPanel.ts';
import './styles/strategyExplorer.css';
import './styles/strategyHeatmap.css';
import './styles/nodeLockingPanel.css';
import './styles/workspace.css';

const DEFAULT_SOLVE_REQUEST: SolveStartRequest = {
  engine: 'gpu_hip',
  precision: 'fp32',
  gpu_mode: 'auto',
  iterations: 500,
  accuracy: 0.5,
};

const app = document.querySelector<HTMLDivElement>('#app');

if (app) {
  app.innerHTML = `
    <div class="workspace">
      <header class="workspace__header">
        <div>
          <h1 class="workspace__title">GPUPokerSolver Studio</h1>
          <p class="workspace__subtitle">Explore strategies, inspect EVs, and lock combos in real time.</p>
        </div>
      </header>
      <div class="workspace__grid">
        <aside class="workspace__column workspace__column--explorer" id="workspace-explorer"></aside>
        <section class="workspace__column workspace__column--main">
          <div id="workspace-heatmap"></div>
          <div id="workspace-locking"></div>
        </section>
      </div>
    </div>
  `;

  const explorerHost = app.querySelector<HTMLElement>('#workspace-explorer');
  const heatmapHost = app.querySelector<HTMLElement>('#workspace-heatmap');
  const lockingHost = app.querySelector<HTMLElement>('#workspace-locking');

  const client = new SolverClient();

  let currentCards = '';
  let heatmap: StrategyHeatmap | null = null;
  let lockingPanel: NodeLockingPanel | null = null;

  const applyHeatmapSelection = (selection: HeatmapSelection): void => {
    lockingPanel?.setSelection({
      nodeId: selection.nodeId,
      handClasses: selection.selectedHandClasses ?? selection.handClasses,
      combos: selection.combos,
    });
  };

  const explorer = new StrategyExplorer({
    client,
    onSelectionChange: (selection) => {
      currentCards = selection.cards;
      heatmap?.setNode(selection.node);
      lockingPanel?.setNode(selection.node, selection.cards);
    },
    onError: (error) => {
      console.error('Strategy explorer error', error);
    },
  });

  heatmap = new StrategyHeatmap({
    onSelectionChange: applyHeatmapSelection,
  });

  lockingPanel = new NodeLockingPanel({
    client,
    defaultSolveRequest: DEFAULT_SOLVE_REQUEST,
    onLockChange: (info: LockStatusInfo) => {
      console.info('Lock state updated', info);
    },
    onSolveStart: (request) => {
      console.info('Re-solve started', request);
    },
    onError: (error) => {
      console.error('Node locking error', error);
    },
  });

  // Keep the locking panel cards in sync if the explorer updates the board.
  lockingPanel.setNode(null, currentCards);

  if (explorerHost) {
    void explorer.mount(explorerHost).catch((error) => {
      console.error('Failed to mount strategy explorer', error);
    });
  }
  heatmapHost?.append(heatmap.element);
  lockingHost?.append(lockingPanel.element);

  // Allow the heatmap DOM event to feed the locking panel even if a consumer
  // bypasses the callback path.
  heatmap.element.addEventListener('strategy-heatmap:selection', (event) => {
    const detail = (event as CustomEvent<HeatmapSelection>).detail;
    if (detail) {
      applyHeatmapSelection(detail);
    }
  });
}
