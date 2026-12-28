/**
 * Stats & MDA view.
 *
 * Hosts two sub-tabs:
 *   - MDA Profile Explorer (default)
 *   - Hero Stats & Ranges (lazy-loaded)
 *
 * Send to OOP/IP actions are forwarded to Setup & Solve via a `stats-mda:apply-range`
 * custom event, and can optionally jump to the Setup tab.
 */

import { CompanionClient } from '../../api/companionClient.ts';
import {
  createMdaProfileExplorer,
  type MdaApplySide,
  type MdaProfileExplorerController,
} from '../../components/mda-profile-explorer/mda-profile-explorer.ts';
import templateHtml from './stats-mda.html?raw';
import './stats-mda.css';

type StatsMdaTab = 'mda' | 'stats';

export type StatsMdaApplySide = 'oop' | 'ip';

export interface StatsMdaViewOptions {
  mount?: HTMLElement;
  client?: CompanionClient;
  initialTab?: StatsMdaTab;
  onApplyRange?: (side: StatsMdaApplySide, rangeText: string) => void;
  onJumpToSetup?: () => void;
}

export interface StatsMdaViewController {
  readonly element: HTMLElement;
  getTab: () => StatsMdaTab;
  setTab: (tab: StatsMdaTab) => void;
  destroy: () => void;
}

interface HeroStatsPanelModule {
  createHeroStatsPanel: (options: {
    mount?: HTMLElement;
    client?: CompanionClient;
    onApplyRange?: (side: StatsMdaApplySide, rangeText: string) => void;
  }) => {
    readonly element: HTMLElement;
    refresh: () => Promise<void>;
    destroy: () => void;
  };
}

let heroStatsPanelModulePromise: Promise<HeroStatsPanelModule> | null = null;

function loadHeroStatsPanel(): Promise<HeroStatsPanelModule> {
  if (!heroStatsPanelModulePromise) {
    heroStatsPanelModulePromise = import(
      '../../components/hero-stats-panel/hero-stats-panel.ts'
    ) as unknown as Promise<HeroStatsPanelModule>;
  }
  return heroStatsPanelModulePromise;
}

export function createStatsMdaView(options: StatsMdaViewOptions = {}): StatsMdaViewController {
  const template = document.createElement('template');
  template.innerHTML = templateHtml.trim();
  const element = template.content.firstElementChild as HTMLElement | null;
  if (!element) {
    throw new Error('Stats & MDA template is empty');
  }

  const client = options.client ?? new CompanionClient();
  const tabButtons = Array.from(element.querySelectorAll<HTMLButtonElement>('[data-stats-mda-tab]'));
  const panels = Array.from(element.querySelectorAll<HTMLElement>('[data-stats-mda-panel]'));
  const mdaHost = element.querySelector<HTMLElement>('[data-stats-mda-host]');
  const statsHost = element.querySelector<HTMLElement>('[data-hero-stats-host]');
  const statsStatus = element.querySelector<HTMLElement>('[data-hero-stats-status]');
  const jumpBtn = element.querySelector<HTMLButtonElement>('[data-jump-setup]');
  const jumpCheckbox = element.querySelector<HTMLInputElement>('[data-jump-setup-toggle]');

  let currentTab: StatsMdaTab = options.initialTab ?? 'mda';
  let mdaExplorer: MdaProfileExplorerController | null = null;
  let heroStatsPanel: {
    readonly element: HTMLElement;
    refresh: () => Promise<void>;
    destroy: () => void;
  } | null = null;
  let heroStatsLoading = false;
  let disposed = false;

  const applyRange = (side: StatsMdaApplySide, rangeText: string): void => {
    options.onApplyRange?.(side, rangeText);
    window.dispatchEvent(
      new CustomEvent('stats-mda:apply-range', {
        bubbles: true,
        detail: { side, rangeText },
      }),
    );
    if (jumpCheckbox?.checked) {
      options.onJumpToSetup?.();
      window.dispatchEvent(new CustomEvent('stats-mda:jump-setup', { bubbles: true }));
    }
  };

  const ensureMdaExplorer = (): void => {
    if (mdaExplorer || !mdaHost) return;
    mdaExplorer = createMdaProfileExplorer({
      mount: mdaHost,
      client,
      onApplyRange: (side: MdaApplySide, rangeText: string) => applyRange(side, rangeText),
    });
  };

  const ensureHeroStatsPanel = async (): Promise<void> => {
    if (heroStatsPanel || heroStatsLoading || !statsHost) return;
    heroStatsLoading = true;
    if (statsStatus) {
      statsStatus.textContent = 'Loading Hero Stats & Ranges…';
      statsStatus.hidden = false;
    }
    try {
      const module = await loadHeroStatsPanel();
      if (disposed || !statsHost) return;
      const createHeroStatsPanel = module.createHeroStatsPanel ?? (module as unknown as { default?: (opts: unknown) => typeof heroStatsPanel }).default;
      if (typeof createHeroStatsPanel !== 'function') {
        throw new Error('Hero Stats panel module did not export createHeroStatsPanel');
      }
      heroStatsPanel = createHeroStatsPanel({
        mount: statsHost,
        client,
        onApplyRange: (side: StatsMdaApplySide, rangeText: string) => applyRange(side, rangeText),
      });
      if (statsStatus) {
        statsStatus.hidden = true;
        statsStatus.textContent = '';
      }
      void heroStatsPanel.refresh();
    } catch (error) {
      if (statsStatus) {
        statsStatus.hidden = false;
        statsStatus.textContent = `Unable to load Hero Stats & Ranges: ${error instanceof Error ? error.message : String(error)}`;
      }
    } finally {
      heroStatsLoading = false;
    }
  };

  const setTab = (tab: StatsMdaTab): void => {
    currentTab = tab;
    for (const button of tabButtons) {
      const active = button.dataset.statsMdaTab === tab;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', String(active));
    }
    for (const panel of panels) {
      panel.hidden = panel.dataset.statsMdaPanel !== tab;
    }
    if (tab === 'mda') {
      ensureMdaExplorer();
    } else {
      void ensureHeroStatsPanel();
    }
  };

  const onTabClick = (event: Event): void => {
    const target = event.target as HTMLElement | null;
    const button = target?.closest<HTMLButtonElement>('[data-stats-mda-tab]');
    if (!button?.dataset.statsMdaTab) return;
    const tab = button.dataset.statsMdaTab as StatsMdaTab;
    if (tab === 'mda' || tab === 'stats') setTab(tab);
  };

  const onJumpClick = (): void => {
    options.onJumpToSetup?.();
    window.dispatchEvent(new CustomEvent('stats-mda:jump-setup', { bubbles: true }));
  };

  element.addEventListener('click', onTabClick);
  jumpBtn?.addEventListener('click', onJumpClick);

  setTab(currentTab);

  if (options.mount) {
    options.mount.appendChild(element);
  }

  return {
    element,
    getTab: () => currentTab,
    setTab,
    destroy: () => {
      disposed = true;
      element.removeEventListener('click', onTabClick);
      jumpBtn?.removeEventListener('click', onJumpClick);
      mdaExplorer?.destroy();
      mdaExplorer = null;
      heroStatsPanel?.destroy();
      heroStatsPanel = null;
      element.remove();
    },
  };
}

export default createStatsMdaView;
