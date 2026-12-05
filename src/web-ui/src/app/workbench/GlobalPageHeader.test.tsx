// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GlobalPageHeader } from './GlobalPageHeader';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({
    currentLanguage: 'zh-CN',
    t: (key: string, opts?: { defaultValue?: string }) => {
      if (key === 'scenes.miniApps') return 'Spark 首页';
      if (key === 'sceneBar.returnToSessions') return '返回会话';
      return opts?.defaultValue ?? key;
    },
  }),
}));

describe('GlobalPageHeader', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('renders a standalone global-page topbar with back-to-sessions hint and page title', () => {
    const onReturn = vi.fn();
    act(() => {
      root.render(
        <GlobalPageHeader
          sceneId="miniapps"
          hasReturnTarget
          returnHintTitle="Spark首页优化方案"
          onReturn={onReturn}
        />,
      );
    });

    const backBtn = container.querySelector<HTMLButtonElement>('[data-testid="workbench-return-button"]')!;
    expect(backBtn).not.toBeNull();
    expect(backBtn.textContent).toContain('返回会话');
    expect(backBtn.textContent).toContain('Spark首页优化方案');
    expect(container.querySelector('[data-testid="workbench-global-page-title"]')?.textContent).toContain('Spark 首页');

    act(() => backBtn.click());
    expect(onReturn).toHaveBeenCalledOnce();
  });

  it('omits the return button when no workbench session exists yet', () => {
    act(() => {
      root.render(
        <GlobalPageHeader
          sceneId="miniapps"
          hasReturnTarget={false}
          onReturn={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('[data-testid="workbench-return-button"]')).toBeNull();
    expect(container.querySelector('[data-testid="workbench-global-page-title"]')?.textContent).toContain('Spark 首页');
  });
});
