const app = document.querySelector<HTMLDivElement>('#app');

if (app) {
  app.innerHTML = `
    <main style="max-width: 960px; margin: 48px auto; padding: 0 20px;">
      <h1 style="margin: 0 0 8px; font-size: 1.75rem;">GPUPokerSolver Studio</h1>
      <p style="margin: 0; color: var(--muted);">Vite + TypeScript solver workspace scaffold is ready.</p>
    </main>
  `;
}
