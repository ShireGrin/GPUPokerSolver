/**
 * Bootstrap for GPUPokerSolver Studio.
 *
 * Mounts the modular application shell and wires the three modular views:
 *   - tourneys: PT4 tournament / hand review (Companion API)
 *   - setup:    Spot setup, tree building, VRAM estimate & solve
 *   - strategy: Strategy & Lock explorer
 */

import { SolverClient } from './api/solverClient.ts';
import { CompanionClient } from './api/companionClient.ts';
import { sharedSolverTelemetry } from './lib/useSolverTelemetry.ts';
import { createAppShell } from './shell/app-shell.ts';
import { createTourneysView } from './views/tourneys/tourneys.ts';
import { createSetupView } from './views/setup/setup.ts';
import { createExplorerView } from './views/explorer/explorer.ts';
import './styles/tokens.css';
import './shell/app-shell.css';

const root = document.querySelector<HTMLDivElement>('#app');

if (root) {
  root.innerHTML = '';

  const shell = createAppShell({
    store: sharedSolverTelemetry,
    initialView: 'setup',
    mount: root,
  });

  const solverClient = new SolverClient({ baseUrl: sharedSolverTelemetry.getSnapshot().baseUrl });
  const companionClient = new CompanionClient();

  const tourneysHost = shell.getViewPanel('tourneys');
  const setupHost = shell.getViewPanel('setup');
  const strategyHost = shell.getViewPanel('strategy');

  // Setup & Solve view
  const setupView = createSetupView({ mount: setupHost ?? undefined, client: solverClient });

  // Tourneys view — loads a hand spot into Setup & Solve then switches tabs.
  const tourneysView = createTourneysView({
    client: companionClient,
    mount: tourneysHost ?? undefined,
    onLoadSpot: (spot) => {
      const setupEl = setupView as HTMLElement & { loadSpot?: (s: typeof spot) => void };
      setupEl.loadSpot?.(spot);
      shell.setView('setup');
    },
  });
  void tourneysView.refresh();

  // Strategy & Lock explorer view
  createExplorerView({
    mount: strategyHost ?? undefined,
    client: solverClient,
    onNavigate: (view) => shell.setView(view),
  });

  // Keep the solver client base URL in sync with the telemetry store.
  sharedSolverTelemetry.subscribe((snap) => {
    if (snap.baseUrl !== solverClient.getBaseUrl()) {
      solverClient.setBaseUrl(snap.baseUrl);
    }
  });

  // "Explore Strategy ->" from Setup & Solve switches to the explorer tab.
  window.addEventListener('setup:explore-strategy', () => {
    shell.setView('strategy');
  });
}
