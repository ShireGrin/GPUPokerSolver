/**
 * GPUPokerSolver Studio unified entry point.
 *
 * Composes:
 *  - Top live telemetry & GPU VRAM connection bar (`TelemetryBar`)
 *  - Spot setup, 52-card board picker, 13x13 IP/OOP range selectors,
 *    memory estimator, and solve lifecycle controls (`SpotSetupPanel`)
 *  - Interactive strategy tree navigator, 13x13 strategy/EV heatmap,
 *    and combo node-locking workspace (`StrategyExplorer`, `StrategyHeatmap`,
 *    `NodeLockingPanel`)
 */

import { SolverClient, type SolveStartRequest } from './api/solverClient.ts';
import { CompanionClient } from './api/companionClient.ts';
import { createTelemetryBar } from './components/TelemetryBar.ts';
import { createSpotSetupPanel } from './components/SpotSetupPanel.ts';
import { createTourneyReviewPanel, type SpotVariant } from './components/TourneyReviewPanel.ts';
import { StrategyExplorer } from './components/StrategyExplorer.ts';
import {
  StrategyHeatmap,
  type HeatmapSelection,
} from './components/StrategyHeatmap.ts';
import {
  NodeLockingPanel,
  type LockStatusInfo,
} from './components/NodeLockingPanel.ts';
import {
  sharedSolverTelemetry,
  type SolverTelemetrySnapshot,
} from './lib/useSolverTelemetry.ts';
import './styles/telemetryBar.css';
import './styles/spotSetupPanel.css';
import './styles/strategyExplorer.css';
import './styles/strategyHeatmap.css';
import './styles/nodeLockingPanel.css';
import './styles/tourneyReviewPanel.css';
import './styles/workspace.css';

type LayoutMode = 'split' | 'setup' | 'explore' | 'review';

const DEFAULT_SOLVE_REQUEST: SolveStartRequest = {
  engine: 'gpu_hip',
  precision: 'fp16',
  gpu_mode: 'auto',
  iterations: 500,
  accuracy: 0.5,
};

const app = document.querySelector<HTMLDivElement>('#app');

if (app) {
  app.innerHTML = '';

  const shell = document.createElement('div');
  shell.className = 'app-shell';

  const telemetryBar = createTelemetryBar({
    store: sharedSolverTelemetry,
    mount: shell,
  });

  const workspace = document.createElement('div');
  workspace.className = 'workspace workspace--split';
  workspace.innerHTML = `
    <header class="workspace__header">
      <div>
        <h1 class="workspace__title">GPUPokerSolver Studio</h1>
        <p class="workspace__subtitle">Configure spots, verify GPU VRAM fit, solve, explore 13×13 strategies &amp; EVs, and node-lock combos.</p>
      </div>
      <div class="workspace__tabs" role="tablist" aria-label="Workspace view">
        <button type="button" class="workspace__tab workspace__tab--active" data-layout="split" role="tab" aria-selected="true">Split View</button>
        <button type="button" class="workspace__tab" data-layout="setup" role="tab" aria-selected="false">Setup &amp; Solve</button>
        <button type="button" class="workspace__tab" data-layout="explore" role="tab" aria-selected="false">Strategy Explorer</button>
        <button type="button" class="workspace__tab" data-layout="review" role="tab" aria-selected="false">Tourney Review</button>
      </div>
    </header>
    <div class="workspace__layout">
      <section class="workspace__pane workspace__pane--setup" id="workspace-setup"></section>
      <section class="workspace__pane workspace__pane--explore">
        <div class="workspace__grid">
          <aside class="workspace__column workspace__column--explorer" id="workspace-explorer"></aside>
          <section class="workspace__column workspace__column--main">
            <div id="workspace-heatmap"></div>
            <div id="workspace-locking"></div>
          </section>
        </div>
      </section>
      <section class="workspace__pane workspace__pane--review" id="workspace-review"></section>
    </div>
  `;

  shell.appendChild(workspace);
  app.appendChild(shell);

  const setupHost = workspace.querySelector<HTMLElement>('#workspace-setup');
  const explorerHost = workspace.querySelector<HTMLElement>('#workspace-explorer');
  const heatmapHost = workspace.querySelector<HTMLElement>('#workspace-heatmap');
  const lockingHost = workspace.querySelector<HTMLElement>('#workspace-locking');
  const reviewHost = workspace.querySelector<HTMLElement>('#workspace-review');

  const client = new SolverClient({
    baseUrl: sharedSolverTelemetry.getSnapshot().baseUrl,
  });

  const spotSetupPanel = createSpotSetupPanel({
    store: sharedSolverTelemetry,
    client,
    mount: setupHost ?? undefined,
  });

  let setLayoutRef: ((mode: LayoutMode) => void) | null = null;

  const companionClient = new CompanionClient();
  const tourneyReviewPanel = createTourneyReviewPanel({
    client: companionClient,
    mount: reviewHost ?? undefined,
    onLoadSpot: (spot, variant: SpotVariant, detail) => {
      spotSetupPanel.loadSpot(spot);
      setLayoutRef?.('split');
      console.info(`Loaded ${variant} spot for hand ${detail.id_hand}`);
    },
  });
  void tourneyReviewPanel.refresh();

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
    onSolveStart: () => {
      void sharedSolverTelemetry.refresh();
    },
    onError: (error) => {
      console.error('Node locking error', error);
    },
  });

  lockingPanel.setNode(null, currentCards);

  if (explorerHost) {
    void explorer.mount(explorerHost).catch(() => {
      // No tree built yet on fresh server startup; explorer will auto-load once a tree exists.
    });
  }
  heatmapHost?.append(heatmap.element);
  lockingHost?.append(lockingPanel.element);

  heatmap.element.addEventListener('strategy-heatmap:selection', (event) => {
    const detail = (event as CustomEvent<HeatmapSelection>).detail;
    if (detail) {
      applyHeatmapSelection(detail);
    }
  });

  // Layout tabs (Split / Setup / Explore)
  const tabButtons = Array.from(
    workspace.querySelectorAll<HTMLButtonElement>('[data-layout]'),
  );
  const setLayout = (mode: LayoutMode): void => {
    workspace.classList.remove('workspace--split', 'workspace--setup', 'workspace--explore', 'workspace--review');
    workspace.classList.add(`workspace--${mode}`);
    for (const btn of tabButtons) {
      const active = btn.dataset.layout === mode;
      btn.classList.toggle('workspace__tab--active', active);
      btn.setAttribute('aria-selected', String(active));
    }
  };
  setLayoutRef = setLayout;
  for (const btn of tabButtons) {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.layout as LayoutMode | undefined;
      if (mode) setLayout(mode);
    });
  }

  // Keep shared client baseUrl synced and auto-reload explorer when a tree is
  // built or a solve finishes.
  let prevState = sharedSolverTelemetry.getSnapshot().state;
  let prevHasTree = Boolean(sharedSolverTelemetry.getSnapshot().health?.has_tree);
  let prevBaseUrl = sharedSolverTelemetry.getSnapshot().baseUrl;

  const unsubscribe = sharedSolverTelemetry.subscribe((snapshot: SolverTelemetrySnapshot) => {
    if (snapshot.baseUrl !== prevBaseUrl) {
      prevBaseUrl = snapshot.baseUrl;
      client.setBaseUrl(snapshot.baseUrl);
    }
    const hasTree = Boolean(snapshot.health?.has_tree);
    const justFinishedSolve = prevState !== 'solved' && snapshot.state === 'solved';
    const justBuiltTree = !prevHasTree && hasTree && snapshot.state !== 'solving';
    prevState = snapshot.state;
    prevHasTree = hasTree;

    if (justFinishedSolve || justBuiltTree) {
      void explorer.loadRoot().catch(() => {
        // Ignore transient fetch errors during state transitions.
      });
    }
  });

  const hot = (import.meta as unknown as { hot?: { dispose: (cb: () => void) => void } }).hot;
  if (hot) {
    hot.dispose(() => {
      unsubscribe();
      explorer.destroy();
      tourneyReviewPanel.destroy();
      spotSetupPanel.destroy();
      telemetryBar.destroy();
    });
  }
}
