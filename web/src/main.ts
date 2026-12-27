import { SolverClient } from './api/solverClient.ts';
import { CompanionClient } from './api/companionClient.ts';
import { createSpotSetupPanel } from './components/SpotSetupPanel.ts';
import { createTourneyReviewPanel } from './components/TourneyReviewPanel.ts';
import { StrategyExplorer } from './components/StrategyExplorer.ts';
import { StrategyHeatmap } from './components/StrategyHeatmap.ts';
import { NodeLockingPanel } from './components/NodeLockingPanel.ts';
import { sharedSolverTelemetry, type SolverTelemetrySnapshot } from './lib/useSolverTelemetry.ts';
import { createAppShell } from './shell/app-shell.ts';
import './shell/app-shell.css';
import './styles/tokens.css';
import './styles/spotSetupPanel.css';
import './styles/strategyExplorer.css';
import './styles/strategyHeatmap.css';
import './styles/nodeLockingPanel.css';
import './styles/tourneyReviewPanel.css';

const root = document.querySelector<HTMLDivElement>('#app');
if (root) {
  root.innerHTML = '';
  const shell = createAppShell({ store: sharedSolverTelemetry, initialView: 'setup', mount: root });
  const client = new SolverClient({ baseUrl: sharedSolverTelemetry.getSnapshot().baseUrl });
  const tourneys = shell.getViewPanel('tourneys');
  const setup = shell.getViewPanel('setup');
  const strategy = shell.getViewPanel('strategy');
  const spot = createSpotSetupPanel({ store: sharedSolverTelemetry, client, mount: setup ?? undefined });
  const review = createTourneyReviewPanel({
    client: new CompanionClient(),
    mount: tourneys ?? undefined,
    onLoadSpot: (payload) => { spot.loadSpot(payload); shell.setView('setup'); },
  });
  void review.refresh();
  const explorerHost = document.createElement('div');
  const heatmapHost = document.createElement('div');
  const lockHost = document.createElement('div');
  strategy?.append(explorerHost, heatmapHost, lockHost);
  const heatmap = new StrategyHeatmap();
  const locking = new NodeLockingPanel({ client });
  const explorer = new StrategyExplorer({ client, onSelectionChange: (s) => { heatmap.setNode(s.node); locking.setNode(s.node, s.cards); } });
  heatmapHost.append(heatmap.element);
  lockHost.append(locking.element);
  void explorer.mount(explorerHost).catch(() => undefined);
  let prevState = sharedSolverTelemetry.getSnapshot().state;
  sharedSolverTelemetry.subscribe((snap: SolverTelemetrySnapshot) => {
    if (snap.baseUrl !== client.getBaseUrl()) client.setBaseUrl(snap.baseUrl);
    if (prevState !== 'solved' && snap.state === 'solved') void explorer.loadRoot().catch(() => undefined);
    prevState = snap.state;
  });
}
