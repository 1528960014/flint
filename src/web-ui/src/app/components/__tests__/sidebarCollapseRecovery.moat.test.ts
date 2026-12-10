// @vitest-environment jsdom
import { resolve } from 'node:path';
import postcss from 'postcss';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { compile } from 'sass';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AppLayout from '../../layout/AppLayout';
import WorkspaceBody from '../../layout/WorkspaceBody';
import { appManager } from '../../services/AppManager';
import { resetSceneStoreForTest } from '../../stores/sceneStore';
import { workbenchPaneLayoutStore } from '../../workbench/workbenchPaneLayoutStore';

const desktopDrag = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/infrastructure/runtime', async original => ({
  ...await original<typeof import('@/infrastructure/runtime')>(),
  supportsNativeWindowDragging: () => true,
  startNativeWindowDragging: desktopDrag,
}));

// Isolate host I/O and scene content, not the shortcut registry, layout stores,
// pane selection, title bars, or either end of the actual toggle callback.
vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({
  useCurrentWorkspace: () => ({ workspace: null }),
  useWorkspaceContext: () => ({ openedWorkspaces: new Map(), recentWorkspaces: [] }),
}));
vi.mock('@/infrastructure/i18n', async original => ({
  ...await original<typeof import('@/infrastructure/i18n')>(),
  useI18n: () => ({ t: (key: string) => key, currentLanguage: 'en-US' }),
}));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: { getOptionalConfig: async () => undefined, watch: () => () => {} },
}));
vi.mock('@/infrastructure/appearance', () => ({
  useAppearance: () => ({ current: null }), appearanceRuntime: {}, AppearanceBackgroundMediaLayer: () => null,
}));
vi.mock('@/features/prism-suite/lazy', () => ({ LazyPrismWallpaperLayer: () => null }));
vi.mock('@/flow_chat/services/FlowChatManager', () => ({ FlowChatManager: {} }));
vi.mock('@/flow_chat/services/sessionActivation', () => ({ openMainSession: vi.fn() }));
vi.mock('@/flow_chat/components/toolbar-mode/ToolbarModeContext', () => ({
  useToolbarModeContext: () => ({ isToolbarMode: false }),
}));
vi.mock('../../services/sessionSceneLifecycle', () => ({ startSessionSceneLifecycle: () => {} }));
vi.mock('../../hooks/usePermissionRequestNotify', () => ({ usePermissionRequestNotify: () => {} }));
vi.mock('../../hooks/useWindowControls', () => ({ useWindowControls: () => ({ canUseNativeWindowControls: false }) }));
vi.mock('../../layout/AcpSessionNotifications', () => ({ AcpSessionNotifications: () => null }));
vi.mock('../../layout/useNativeSceneBackdrop', () => ({ useNativeSceneBackdrop: () => null }));
vi.mock('../../scenes/sparks/components/SparkKeepAliveHost', () => ({ default: () => null }));
vi.mock('../../scenes/sparks/components/SparkIsland', () => ({ default: () => null }));
vi.mock('../MCPInteractionDialog/MCPInteractionDialog', () => ({ MCPInteractionDialog: () => null }));
vi.mock('../NavPanel/NavPanel', () => ({ default: () => null }));
vi.mock('../../scenes/SceneViewport', () => ({ default: () => null, preloadSessionScene: vi.fn() }));
vi.mock('../../scenes/settings/SettingsModalOverlay', () => ({ default: () => null }));
vi.mock('../../scenes/terminal/TerminalActionBridge', () => ({ default: () => null }));
vi.mock('../../scenes/session/AuxPane', () => ({ default: () => null }));
vi.mock('../SceneBar/SceneBar', () => ({ default: () => null }));
vi.mock('../../hooks/useSessionTabLabels', () => ({ useSessionTabLabels: () => ({}) }));
vi.mock('../SceneTopBar/SuperAgentShellCapsule', () => ({ default: () => null }));

describe('sidebar collapse recovery', () => {
  let host: HTMLDivElement;
  let root: Root;
  const part = (name: string) => `[data-openbitfun-part="${name}"]`;
  function one<T extends HTMLElement = HTMLElement>(selector: string): T {
    const matches = host.querySelectorAll<T>(selector);
    expect(matches, selector).toHaveLength(1);
    return matches[0];
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    resetSceneStoreForTest();
    workbenchPaneLayoutStore.setState(workbenchPaneLayoutStore.getInitialState());
    appManager.updateLayout({ leftPanelCollapsed: false });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    desktopDrag.mockClear();
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  // Check both the authoritative layout and the only control a user can reach.
  function sidebar(collapsed: boolean) {
    expect(appManager.getState().layout.leftPanelCollapsed).toBe(collapsed);
    const nav = one(part('navArea'));
    expect(nav.hasAttribute('inert')).toBe(collapsed);
    expect(nav.getAttribute('aria-hidden')).toBe(collapsed ? 'true' : null);
    const toggle = one<HTMLButtonElement>(`button${part('panelToggle')}`);
    expect(toggle.getAttribute('aria-label')).toBe(collapsed ? 'header.expandLeftPanel' : 'header.collapseLeftPanel');
    expect(toggle.getAttribute('aria-expanded')).toBe(String(!collapsed));
    expect(document.getElementById(toggle.getAttribute('aria-controls')!)).toBe(nav);
    expect(toggle.closest('[inert], [hidden], [aria-hidden="true"]')).toBeNull();
    expect(toggle.disabled).toBe(false);
    expect(nav.contains(toggle)).toBe(!collapsed);
    if (collapsed) {
      expect(one(part('topBar')).contains(one(part('collapsedNav')))).toBe(true);
      expect(one(part('collapsedNav')).contains(toggle)).toBe(true);
      expect(host.querySelector(part('navDivider'))).toBeNull();
    } else {
      expect(host.querySelector(part('collapsedNav'))).toBeNull();
      expect(one(part('navDivider')).getAttribute('aria-controls')).toBe(nav.id);
    }
    return toggle;
  }

  function pressB(modifiers: KeyboardEventInit) {
    const event = new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', bubbles: true, cancelable: true, ...modifiers });
    (document.activeElement ?? document.body).dispatchEvent(event);
    return event.defaultPrevented;
  }
  const click = (button: HTMLButtonElement) => act(() => button.click());

  it.each([
    ['Win32', { ctrlKey: true }, { metaKey: true }],
    ['MacIntel', { metaKey: true }, { ctrlKey: true }],
  ] as const)('recovers in both directions across the button and Mod+B on %s', (platform, mod, wrongMod) => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
    act(() => root.render(createElement(AppLayout)));
    act(() => { expect(pressB(wrongMod)).toBe(false); });
    click(sidebar(false));
    const reopen = sidebar(true);
    reopen.focus();
    expect(document.activeElement).toBe(reopen);
    act(() => { expect(pressB(mod)).toBe(true); });
    sidebar(false);
    act(() => { expect(pressB(mod)).toBe(true); });
    click(sidebar(true));
    sidebar(false);
    expect(appManager.getState().layout.rightPanelCollapsed).toBe(true);
  });

  it('restores a usable resize handle with Mod+B after dragging the sidebar shut', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
    act(() => root.render(createElement(AppLayout)));
    const workspace = one(part('workspace'));
    Object.defineProperty(workspace, 'clientWidth', { value: 1200 });
    const divider = one(part('navDivider'));
    const width = Number(divider.getAttribute('aria-valuenow'));
    const minimum = Number(divider.getAttribute('aria-valuemin'));
    expect(width).toBeGreaterThan(minimum);
    expect(minimum).toBeGreaterThan(0);
    function pointer(target: EventTarget, type: string, clientX: number) {
      const event = new MouseEvent(type, { button: 0, clientX, bubbles: true, cancelable: true });
      Object.defineProperty(event, 'pointerId', { value: 1 });
      act(() => { target.dispatchEvent(event); });
    }
    pointer(divider, 'pointerdown', width);
    pointer(window, 'pointermove', 0);
    expect(appManager.getState().layout.leftPanelCollapsed).toBe(false);
    pointer(window, 'pointerup', 0);
    sidebar(true);
    act(() => { expect(pressB({ ctrlKey: true })).toBe(true); });
    sidebar(false);
    const restored = one(part('navDivider'));
    expect(restored.getAttribute('aria-valuenow')).toBe(String(minimum));
    expect(workspace.style.getPropertyValue('--nav-width')).toBe(`${minimum}px`);
    act(() => { restored.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })); });
    expect(Number(restored.getAttribute('aria-valuenow'))).toBeGreaterThan(minimum);
  });

  it('recovers from a click and a shortcut before React can commit the first toggle', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
    act(() => root.render(createElement(AppLayout)));
    const collapse = sidebar(false);
    act(() => {
      collapse.click();
      expect(appManager.getState().layout.leftPanelCollapsed).toBe(true);
      expect(pressB({ ctrlKey: true })).toBe(true);
    });
    sidebar(false);
  });

  it('converges a mixed layout to both closed and restores both with Mod+Shift+B', () => {
    vi.useFakeTimers();
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
    workbenchPaneLayoutStore.getState().showContent();
    act(() => root.render(createElement(AppLayout)));
    click(sidebar(false));
    sidebar(true);
    expect(appManager.getState().layout.rightPanelCollapsed).toBe(false);
    const both = () => act(() => { expect(pressB({ ctrlKey: true, shiftKey: true })).toBe(true); });
    both();
    sidebar(true);
    expect(appManager.getState().layout.rightPanelCollapsed).toBe(true);
    both();
    act(() => { vi.runOnlyPendingTimers(); });
    sidebar(false);
    expect(appManager.getState().layout.rightPanelCollapsed).toBe(false);
    expect(one(part('topBar')).getAttribute('data-panel-open')).toBe('true');
  });

  it('keeps the entire recovery target out of the draggable caption even after pane maximization', () => {
    const maximize = vi.fn();
    act(() => root.render(createElement(WorkspaceBody, { onMaximize: maximize })));
    click(sidebar(false));
    sidebar(true);
    act(() => workbenchPaneLayoutStore.getState().maximizeContent());
    const expand = sidebar(true);
    const caption = one(part('topBar'));
    const slot = one(part('collapsedNav'));
    expect(caption.querySelector(`:scope > ${part('trailing')}`)?.firstElementChild).toBe(slot);

    // jsdom has no native caption hit test. Match the compiled Electron region
    // rules to this DOM, including the padding outside the actual button.
    const html = document.documentElement;
    const oldHost = html.getAttribute('data-openbitfun-desktop-host');
    html.setAttribute('data-openbitfun-desktop-host', 'electron');
    const renderedStyle = document.createElement('style');
    try {
      const regions: { selector: string; value: string }[] = [];
      for (const sheet of ['layout/WorkspaceBody', 'components/NavBar/NavBar', 'components/SceneTopBar/SceneTopBar']) {
        const css = compile(resolve(__dirname, '../../', `${sheet}.scss`)).css;
        renderedStyle.append(css);
        postcss.parse(css).walkDecls('-webkit-app-region', decl => {
          if (decl.parent?.type === 'rule') regions.push({ selector: decl.parent.selector, value: decl.value });
        });
      }
      document.head.append(renderedStyle);
      const buttonStyle = getComputedStyle(expand);
      expect(buttonStyle.pointerEvents).not.toBe('none');
      expect(buttonStyle.visibility).not.toMatch(/^(hidden|collapse)$/);
      for (let el: HTMLElement | null = expand; el; el = el.parentElement) {
        expect(getComputedStyle(el).display).not.toBe('none');
      }
      const region = (el: Element) => new Set(regions.filter(r => el.matches(r.selector)).map(r => r.value));
      expect(region(caption)).toEqual(new Set(['drag']));
      for (const el of [slot, one(`${part('collapsedNav')} [role="toolbar"]`), expand]) {
        expect(region(el)).toEqual(new Set(['no-drag']));
      }
    } finally {
      renderedStyle.remove();
      if (oldHost === null) html.removeAttribute('data-openbitfun-desktop-host');
      else html.setAttribute('data-openbitfun-desktop-host', oldHost);
    }

    const gesture = (el: Element) => act(() => {
      el.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true, detail: 1 }));
      el.dispatchEvent(new MouseEvent('dblclick', { button: 0, bubbles: true, detail: 2 }));
    });
    gesture(caption);
    expect(desktopDrag).toHaveBeenCalledTimes(1);
    expect(maximize).toHaveBeenCalledTimes(1);
    gesture(slot);
    gesture(expand);
    expect(desktopDrag).toHaveBeenCalledTimes(1);
    expect(maximize).toHaveBeenCalledTimes(1);
    click(expand);
    sidebar(false);
    expect(caption.getAttribute('data-panel-maximized')).toBe('true');
  });
});
