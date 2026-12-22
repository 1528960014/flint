// @vitest-environment jsdom
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { compile } from 'sass';
import postcss from 'postcss';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BROWSER_FIXTURE_TEST_TIMEOUT_MS, cleanupBrowserFixture, runBrowserFixture } from '@/infrastructure/visual-skin/browser-fixture.test-support';
import WorkspaceBody from './WorkspaceBody';
import { appManager } from '../services/AppManager';
import { resetSceneStoreForTest, useSceneStore } from '../stores/sceneStore';
import { workbenchPaneLayoutStore } from '../workbench/workbenchPaneLayoutStore';
import { useWorkbenchSnapStore } from '../workbench/snap/workbenchSnapStore';

vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({
  useCurrentWorkspace: () => ({ workspace: null }),
  useOptionalWorkspaceContext: () => null,
  useWorkspaceContext: () => ({ activeWorkspace: null, openedWorkspaces: new Map() }),
}));
vi.mock('@/infrastructure/i18n', async original => ({
  ...await original<typeof import('@/infrastructure/i18n')>(),
  useI18n: () => ({ t: (key: string) => key, currentLanguage: 'en-US' }),
}));
vi.mock('./useNativeSceneBackdrop', () => ({ useNativeSceneBackdrop: () => null }));
// Keep the real shell, headers, layout stores and toggle; scene content is not involved.
vi.mock('../components/NavPanel/NavPanel', () => ({ default: () => <nav /> }));
vi.mock('../scenes', () => ({ SceneViewport: () => <main /> }));
vi.mock('../scenes/settings/SettingsModalOverlay', () => ({ default: () => null }));
vi.mock('../scenes/terminal/TerminalActionBridge', () => ({ default: () => null }));
vi.mock('../scenes/session/AuxPane', () => ({ default: () => null }));
vi.mock('../components/SceneBar/SceneBar', () => ({ default: () => <div role="tablist" /> }));
vi.mock('../hooks/useSessionTabLabels', () => ({ useSessionTabLabels: () => ({}) }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const browser = process.env.OPENBITFUN_TEST_BROWSER ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium',
].find(existsSync);
const chromeStylesheets = ['layout/WorkspaceBody', 'components/NavBar/NavBar', 'components/SceneTopBar/SceneTopBar']
  .map(file => resolve(`src/app/${file}.scss`));

describe('workspace sidebar recovery', () => {
  let host: HTMLDivElement;
  let root: Root;
  const part = (name: string) => host.querySelector<HTMLElement>(`[data-openbitfun-part="${name}"]`)!;
  const button = (label: 'collapseLeftPanel' | 'expandLeftPanel') =>
    host.querySelector<HTMLButtonElement>(`button[aria-label="header.${label}"]`)!;
  const render = () => act(() => root.render(<WorkspaceBody />));
  const collapse = () => act(() => button('collapseLeftPanel').click());
  const expand = () => act(() => button('expandLeftPanel').click());

  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    resetSceneStoreForTest();
    workbenchPaneLayoutStore.setState(workbenchPaneLayoutStore.getInitialState());
    useWorkbenchSnapStore.setState(useWorkbenchSnapStore.getInitialState());
    appManager.updateLayout({ leftPanelCollapsed: false });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  function expectRecoveryControl(slot: 'leading' | 'trailing') {
    const area = part('collapsedNav');
    const expandButton = button('expandLeftPanel');
    expect(host.querySelectorAll('[data-openbitfun-part="panelToggle"]')).toHaveLength(1);
    expect(part('topBar').querySelector(`:scope > [data-openbitfun-part="${slot}"]`)?.firstElementChild).toBe(area);
    expect(area.contains(expandButton)).toBe(true);
    expect(expandButton.closest('[inert], [aria-hidden="true"]')).toBeNull();
    expect(expandButton.getAttribute('aria-expanded')).toBe('false');
    expect(expandButton.getAttribute('aria-controls')).toBe(part('navArea').id);
  }

  it('reopens the empty workbench repeatedly at the last resized, visible width', () => {
    render();
    expect(part('sceneSurface').dataset.openbitfunState).toBe('empty');
    const nav = part('navArea');
    const divider = part('navDivider');
    act(() => divider.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true })));
    const minimum = divider.getAttribute('aria-valuemin')!;
    for (let cycle = 0; cycle < 3; cycle++) {
      collapse();
      expect(nav.hasAttribute('inert')).toBe(true);
      expectRecoveryControl('leading');
      expand();
      expect(nav.hasAttribute('inert')).toBe(false);
      expect(nav.classList.contains('is-collapsed')).toBe(false);
      expect(part('collapsedNav')).toBeNull();
      expect(part('navDivider').getAttribute('aria-valuenow')).toBe(minimum);
      expect(part('workspace').style.getPropertyValue('--nav-width')).toBe(`${minimum}px`);
    }
  });

  it('removes the keyboard resize handle while settings is modal, then restores it', () => {
    useSceneStore.getState().openScene('git');
    render();
    const divider = part('navDivider');
    divider.focus();
    const width = divider.getAttribute('aria-valuenow');
    act(() => useSceneStore.getState().openScene('settings'));
    expect(part('navArea').hasAttribute('inert')).toBe(true);
    expect(divider.isConnected).toBe(false);
    expect(part('navDivider')).toBeNull();

    act(() => useSceneStore.getState().activateScene('git'));
    expect(part('navDivider').getAttribute('aria-valuenow')).toBe(width);
    expect(part('navDivider').tabIndex).toBe(0);
  });

  it('excludes the whole recovery control from Electron caption regions, not just its glyph', () => {
    document.documentElement.dataset.openbitfunDesktopHost = 'electron';
    try {
      render();
      collapse();
      // jsdom has no native hit test. Match the *compiled* app-region rules against
      // the real header DOM, independently of CSS source order or visual z-index.
      const regions: { selector: string; region: string }[] = [];
      for (const file of chromeStylesheets) {
        postcss.parse(compile(file).css).walkDecls('-webkit-app-region', decl => {
          if (decl.parent?.type === 'rule') regions.push({ selector: decl.parent.selector, region: decl.value });
        });
      }
      const matching = (element: Element) => regions.filter(r => element.matches(r.selector)).map(r => r.region);
      expect(matching(part('topBar'))).toContain('drag');
      const area = part('collapsedNav');
      for (const element of [area, area.querySelector('[role="toolbar"]')!, button('expandLeftPanel')]) {
        expect(matching(element)).toContain('no-drag');
        expect(matching(element)).not.toContain('drag');
      }
    } finally {
      delete document.documentElement.dataset.openbitfunDesktopHost;
    }
  });

  it.skipIf(!browser)('keeps the button and its neighbor clear of skin corners and macOS traffic lights', async () => {
    render();
    collapse();
    const header = part('topBar').cloneNode(true) as HTMLElement;
    act(() => root.render(null));
    // Load the production Toolbar.module.css below; restore its source class names
    // on the rendered header in the standalone browser document.
    header.classList.add('root');
    for (const slot of ['leading', 'trailing']) {
      header.querySelector(`:scope > [data-openbitfun-part="${slot}"]`)?.classList.add(slot);
    }
    const css = [
      readFileSync(resolve('../../design-system/packages/design-tokens/dist/tokens.css'), 'utf8'),
      readFileSync(resolve('../../design-system/packages/ui/src/components/Toolbar/Toolbar.module.css'), 'utf8'),
      ...chromeStylesheets.map(path => compile(path).css),
    ].join('\n');
    const scratch = mkdtempSync(resolve(tmpdir(), 'sidebar-chrome-'));
    try {
      const file = resolve(scratch, 'corner.html');
      writeFileSync(file, `<!doctype html><html data-openbitfun-design-system-root data-openbitfun-desktop-host="electron"><style>${css}
        body{margin:0} #frame{height:200px;--openbitfun-layout-split-view-content-panel-radius:64px;--openbitfun-motion-duration-content-swap:0s}
        </style><body><main class="openbitfun-app-layout"><div id="frame" class="openbitfun-workspace-body__scene-surface">${header.outerHTML}</div></main><pre id="result"></pre><script>
        const app=document.querySelector('main'), nav=document.querySelector('.openbitfun-nav-bar--collapsed');
        const button=nav.querySelector('button'), neighbor=nav.closest('[data-openbitfun-part="collapsedNav"]').nextElementSibling;
        function measure(){
          const r=button.getBoundingClientRect();
          const hit=[r.left+3,r.right-3].every(x=>[r.top+3,r.bottom-3].every(y=>button.contains(document.elementFromPoint(x,y))));
          return {left:r.left,top:r.top,width:r.width,height:r.height,pad:getComputedStyle(nav).paddingLeft,toolbarHeight:getComputedStyle(nav).height,hit,gap:neighbor.getBoundingClientRect().left-r.right,region:getComputedStyle(button).webkitAppRegion};
        }
        const large=measure();app.classList.add('openbitfun-app-layout--macos');nav.classList.add('openbitfun-nav-bar--macos');
        const mac=measure();app.classList.add('openbitfun-app-layout--fullscreen-chrome');const fullscreen=measure();
        document.getElementById('frame').style.setProperty('--openbitfun-layout-split-view-content-panel-radius','16px');
        document.getElementById('result').textContent=JSON.stringify({large,mac,fullscreen,small:measure()});
        </script></body></html>`);
      const shot = await runBrowserFixture(browser!, file, { width: 920, height: 320 });
      const { large, mac, fullscreen, small } = JSON.parse(shot.text);
      for (const box of [large, mac, fullscreen, small]) {
        expect(box.hit, JSON.stringify(box)).toBe(true);
        expect(box.gap).toBeGreaterThan(0);
        expect(box.region).toBe('no-drag');
      }
      expect(mac.left).toBeGreaterThanOrEqual(72);
      expect(mac.left).toBeGreaterThan(large.left);
      expect(fullscreen.left).toBe(large.left);
      expect(small.left).toBeLessThan(large.left);
    } finally {
      await cleanupBrowserFixture(scratch);
    }
  }, BROWSER_FIXTURE_TEST_TIMEOUT_MS);

  it('applies both toggles when commands arrive before React commits', () => {
    render();
    const toggle = button('collapseLeftPanel');
    act(() => {
      toggle.click();
      expect(appManager.getState().layout.leftPanelCollapsed).toBe(true);
      toggle.click();
    });
    expect(appManager.getState().layout.leftPanelCollapsed).toBe(false);
    expect(part('navArea').hasAttribute('inert')).toBe(false);
  });

  it('keeps the control ahead of the panel tabs when maximization removes the leading slot', () => {
    render();
    collapse();
    act(() => workbenchPaneLayoutStore.getState().maximizeContent());
    expect(part('topBar').querySelector(':scope > [data-openbitfun-part="leading"]')).toBeNull();
    expectRecoveryControl('trailing');
    expand();
    expect(part('navDivider')).not.toBeNull();
  });

  it.each(['personal-overview', 'super-agent', 'collab-room', 'sparks', 'agents', 'assistant', 'skills'] as const)(
    'keeps the control outside the %s return action', id => {
      useSceneStore.getState().openScene('git');
      useSceneStore.getState().openScene(id);
      render();
      collapse();
      expectRecoveryControl('leading');
      const globalHeader = part('collapsedNav').nextElementSibling;
      expect(globalHeader?.getAttribute('data-scene-id')).toBe(id);
      expect(globalHeader?.querySelector('[data-testid="workbench-return-button"]')).not.toBeNull();
      expand();
      expect(part('navDivider')).not.toBeNull();
    },
  );

  it('keeps the control outside the horizontally scrolling Snap strip', () => {
    useSceneStore.getState().openScene('git');
    useWorkbenchSnapStore.getState().snapMember('git', 'wide-left', 0);
    render();
    collapse();
    expectRecoveryControl('leading');
    expect(part('collapsedNav').nextElementSibling?.getAttribute('data-testid')).toBe('workbench-snap-top-strip');
    expand();
    expect(part('navDivider')).not.toBeNull();
  });
});
