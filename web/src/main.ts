/**
 * Bootstrap for GPUPokerSolver Studio.
 *
 * Mounts the modular application shell and wires the three modular views:
 *   - tourneys: PT4 tournament / hand review (Companion API)
 *   - setup:    Spot setup, tree building, VRAM estimate & solve
 *   - strategy: Strategy & Lock explorer
 *   - stats-mda: MDA Profile Explorer + Hero Stats & Ranges (lazy-loaded)
 */

import { SolverClient } from './api/solverClient.ts';
import { CompanionClient } from './api/companionClient.ts';
import { sharedSolverTelemetry } from './lib/useSolverTelemetry.ts';
import { createAppShell } from './shell/app-shell.ts';
import { createTourneysView } from './views/tourneys/tourneys.ts';
import { createSetupView } from './views/setup/setup.ts';
import { createExplorerView } from './views/explorer/explorer.ts';
import { createTrainerView } from './views/trainer/trainer.ts';
import { createStatsMdaView } from './views/stats-mda/stats-mda.ts';
import './styles/tokens.css';
import './shell/app-shell.css';

const root = document.querySelector<HTMLDivElement>('#app');

if (root) {
  root.innerHTML = '';

  const initialHasTree = Boolean(sharedSolverTelemetry.getSnapshot().health?.has_tree);
  const shell = createAppShell({
    store: sharedSolverTelemetry,
    initialView: initialHasTree ? 'strategy' : 'setup',
    mount: root,
  });

  const solverClient = new SolverClient({ baseUrl: sharedSolverTelemetry.getSnapshot().baseUrl });
  const companionClient = new CompanionClient();

  const tourneysHost = shell.getViewPanel('tourneys');
  const setupHost = shell.getViewPanel('setup');
  const strategyHost = shell.getViewPanel('strategy');
  const trainerHost = shell.getViewPanel('trainer');
  const statsMdaHost = shell.getViewPanel('stats-mda');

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

  // GTO Trainer view — practice mode on top of the solved tree.
  createTrainerView({
    mount: trainerHost ?? undefined,
    client: solverClient,
    onNavigate: (view) => shell.setView(view),
  });

  window.addEventListener('trainer:navigate', (event: Event) => {
    const view = (event as CustomEvent<{ view?: 'setup' | 'strategy' }>).detail?.view;
    if (view) shell.setView(view);
  });

  // Stats & MDA view — MDA Profile Explorer (default) + lazy Hero Stats & Ranges.
  const setupEl = setupView as HTMLElement & {
    setPlayerRange?: (side: 'oop' | 'ip', rangeText: string, opts?: { jump?: boolean }) => void;
  };
  createStatsMdaView({
    mount: statsMdaHost ?? undefined,
    client: companionClient,
    onApplyRange: (side, rangeText) => {
      setupEl.setPlayerRange?.(side, rangeText);
    },
    onJumpToSetup: () => shell.setView('setup'),
  });

  // Drawer mounts requested by the Strategy Studio slide-over panels.
  let destroySetupDrawer: (() => void) | null = null;
  window.addEventListener('strategy:mount-setup-drawer', (event: Event) => {
    const mount = (event as CustomEvent<{ mount?: HTMLElement }>).detail?.mount;
    if (!mount) return;
    destroySetupDrawer?.();
    destroySetupDrawer = null;
    mount.replaceChildren();
    const drawerSetup = createSetupView({ mount, client: solverClient }) as HTMLElement & { destroy?: () => void };
    destroySetupDrawer = () => drawerSetup.destroy?.();
  });

  window.addEventListener('strategy:mount-import-drawer', (event: Event) => {
    const mount = (event as CustomEvent<{ mount?: HTMLElement }>).detail?.mount;
    if (!mount) return;
    mount.replaceChildren();
    const importTourneys = createTourneysView({
      client: companionClient,
      mount,
      onLoadSpot: (spot) => {
        const setupEl = setupView as HTMLElement & { loadSpot?: (s: typeof spot) => void };
        setupEl.loadSpot?.(spot);
        shell.setView('setup');
      },
    });
    void importTourneys.refresh();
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

  // When a tree becomes available after initial setup, default into Strategy Studio.
  let switchedToStrategy = initialHasTree;
  sharedSolverTelemetry.subscribe((snap) => {
    if (!switchedToStrategy && snap.health?.has_tree) {
      switchedToStrategy = true;
      shell.setView('strategy');
    }
  });
}
