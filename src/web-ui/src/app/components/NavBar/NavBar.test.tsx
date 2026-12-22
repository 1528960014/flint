// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const runtimeMocks = vi.hoisted(() => ({
  startNativeWindowDragging: vi.fn(async () => {}),
}));

vi.mock('@/infrastructure/runtime', () => ({
  isMacOSDesktopRuntime: () => false,
  supportsNativeWindowDragging: () => true,
  startNativeWindowDragging: runtimeMocks.startNativeWindowDragging,
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({
  useWorkspaceContext: () => ({ activeWorkspace: null, openedWorkspaces: [] }),
  getWorkspaceDisplayName: () => 'Workspace',
}));

vi.mock('@/infrastructure/peer-device/deviceSurface', () => ({
  getActiveSurfaceScope: () => 'main',
  onSurfaceActivated: () => () => {},
}));

vi.mock('../../stores/navSceneStore', () => ({
  useNavSceneStore: (selector: (state: {
    showSceneNav: boolean;
    navSceneId: string | null;
    goBack: () => void;
    goForward: () => void;
    resourceWorkspace: null;
  }) => unknown) => selector({
    showSceneNav: false,
    navSceneId: null,
    goBack: () => {},
    goForward: () => {},
    resourceWorkspace: null,
  }),
  resolveResourceWorkspace: () => null,
}));

vi.mock('../../../shared/brand/FlintBrandMark', () => ({
  default: ({ variant }: { variant?: string }) => (
    <svg data-testid="brand-mark" data-variant={variant ?? 'app'} />
  ),
}));

vi.mock('@openbitfun/ui', () => ({
  Icon: () => null,
  OverflowText: (props: React.HTMLAttributes<HTMLDivElement>) => <div {...props} />,
  Tooltip: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));

import NavBar from './NavBar';

const navBarSource = readFileSync(resolve(process.cwd(), 'src/app/components/NavBar/NavBar.tsx'), 'utf8');
const navBarStyleSource = readFileSync(resolve(process.cwd(), 'src/app/components/NavBar/NavBar.scss'), 'utf8');
const sceneTopBarSource = readFileSync(resolve(process.cwd(), 'src/app/components/SceneTopBar/SceneTopBar.tsx'), 'utf8');

describe('NavBar window-drag hot zone', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  function mouseDown(target: Element): void {
    act(() => {
      target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    });
  }

  it('keeps the NavBar drag exclusions aligned with SceneTopBar', () => {
    for (const excluded of ['[role="tab"]', '[role="menu"]', '[role="dialog"]', '[draggable="true"]']) {
      expect(navBarSource).toContain(excluded);
      expect(sceneTopBarSource).toContain(excluded);
    }
  });

  it('drags from the plain brand area but not from interactive controls', async () => {
    await act(async () => root.render(<NavBar navId="nav" onToggleNav={() => {}} />));
    const brandName = container.querySelector('.openbitfun-nav-bar__brand-name')!;
    expect(brandName).not.toBeNull();

    mouseDown(brandName);
    expect(runtimeMocks.startNativeWindowDragging).toHaveBeenCalledTimes(1);

    await act(async () => { vi.advanceTimersByTime(600); });
    const button = container.querySelector('.openbitfun-nav-bar__panel-toggle')!;
    mouseDown(button);
    expect(runtimeMocks.startNativeWindowDragging).toHaveBeenCalledTimes(1);
  });

  it('centers the NavBar brand with the box-free glyph mark while keeping controls on the right', async () => {
    await act(async () => root.render(<NavBar navId="nav" onToggleNav={() => {}} />));
    const mark = container.querySelector('[data-testid="brand-mark"]');
    expect(mark?.getAttribute('data-variant')).toBe('glyph');
    expect(navBarStyleSource).toContain('&--has-brand');
    expect(navBarStyleSource).toContain('grid-template-columns: 1fr auto 1fr;');
    expect(navBarStyleSource).toContain('justify-self: center;');
  });
});
