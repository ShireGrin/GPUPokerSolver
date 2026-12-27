import { createSpotSetupPanel } from './components/SpotSetupPanel';
import { createTelemetryBar } from './components/TelemetryBar';
import { sharedSolverTelemetry } from './lib/useSolverTelemetry';
import './styles/telemetryBar.css';
import './styles/spotSetupPanel.css';

const app = document.querySelector<HTMLDivElement>('#app');

if (app) {
  app.innerHTML = '';

  const shell = document.createElement('div');
  shell.className = 'app-shell';

  const main = document.createElement('main');
  main.className = 'app-shell__content';
  const heading = document.createElement('h1');
  heading.style.margin = '0 0 12px';
  heading.style.fontSize = '1.75rem';
  heading.textContent = 'GPUPokerSolver Studio';
  main.appendChild(heading);

  const telemetryBar = createTelemetryBar({
    store: sharedSolverTelemetry,
    mount: shell,
  });

  const spotSetupPanel = createSpotSetupPanel({
    store: sharedSolverTelemetry,
    mount: main,
  });

  shell.appendChild(main);
  app.appendChild(shell);

  const hot = (import.meta as unknown as { hot?: { dispose: (cb: () => void) => void } }).hot;
  if (hot) {
    hot.dispose(() => {
      spotSetupPanel.destroy();
      telemetryBar.destroy();
    });
  }
}
