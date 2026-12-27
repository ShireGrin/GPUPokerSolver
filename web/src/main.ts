import { createTelemetryBar } from './components/TelemetryBar';
import { sharedSolverTelemetry } from './lib/useSolverTelemetry';
import './styles/telemetryBar.css';

const app = document.querySelector<HTMLDivElement>('#app');

if (app) {
  app.innerHTML = '';

  const shell = document.createElement('div');
  shell.className = 'app-shell';

  const main = document.createElement('main');
  main.className = 'app-shell__content';
  main.innerHTML = `
    <h1 style="margin: 0 0 8px; font-size: 1.75rem;">GPUPokerSolver Studio</h1>
    <p style="margin: 0; color: var(--muted);">Vite + TypeScript solver workspace scaffold is ready.</p>
  `;

  const telemetryBar = createTelemetryBar({
    store: sharedSolverTelemetry,
    mount: shell,
  });

  shell.appendChild(main);
  app.appendChild(shell);

  const hot = (import.meta as unknown as { hot?: { dispose: (cb: () => void) => void } }).hot;
  if (hot) {
    hot.dispose(() => {
      telemetryBar.destroy();
    });
  }
}
