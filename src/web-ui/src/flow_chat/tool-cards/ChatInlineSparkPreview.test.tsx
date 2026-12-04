// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  nav: {
    pinnedAppIds: [] as string[],
    setPinned: vi.fn(),
  },
}));

vi.mock('@/app/scenes/sparks/miniAppNavigationStore', () => ({
  useMiniAppNavigation: () => mocks.nav,
}));
vi.mock('@/features/sparks-kit', () => ({
  InlineSparkCard: ({ sparkId, pinned, onPin }: {
    sparkId: string;
    pinned?: boolean;
    onPin?: (id: string) => void;
  }) => (
    <button data-testid="spark-pin" aria-pressed={pinned} onClick={() => onPin?.(sparkId)}>
      pin
    </button>
  ),
}));
vi.mock('@/infrastructure/appearance', () => ({
  useAppearance: () => ({ current: { mode: 'dark' } }),
}));
vi.mock('@/infrastructure/api/service-api/MiniAppAPI', () => ({
  miniAppAPI: {},
}));
vi.mock('@/app/stores/sceneStore', () => ({
  useSceneStore: { getState: () => ({ openScene: vi.fn() }) },
}));

import { ChatInlineSparkPreview } from './ChatInlineSparkPreview';

describe('ChatInlineSparkPreview pin', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.nav = { pinnedAppIds: [], setPinned: vi.fn() };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const render = () => act(() => root.render(
    <ChatInlineSparkPreview sparkId="spark-1" inlineHtml="<div>chart</div>" />,
  ));

  it('pins the Spark in the MiniApp navigation store, not the generic sidebar pins', () => {
    render();
    const pin = container.querySelector<HTMLButtonElement>('[data-testid="spark-pin"]')!;
    expect(pin.getAttribute('aria-pressed')).toBe('false');

    act(() => pin.click());

    expect(mocks.nav.setPinned).toHaveBeenCalledWith('spark-1', true);
  });

  it('reports an existing MiniApp navigation pin as pressed and unpins it', () => {
    mocks.nav.pinnedAppIds = ['spark-1'];
    render();
    const pin = container.querySelector<HTMLButtonElement>('[data-testid="spark-pin"]')!;
    expect(pin.getAttribute('aria-pressed')).toBe('true');

    act(() => pin.click());

    expect(mocks.nav.setPinned).toHaveBeenCalledWith('spark-1', false);
  });
});
