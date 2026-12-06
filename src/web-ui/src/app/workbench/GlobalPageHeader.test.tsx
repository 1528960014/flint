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

  it('deduplicates generic placeholder session titles like 新会话 so the return button stays clean', () => {
    act(() => {
      root.render(
        <GlobalPageHeader
          sceneId="super-agent"
          hasReturnTarget
          returnHintTitle="新会话"
          onReturn={vi.fn()}
        />,
      );
    });

    const backBtn = container.querySelector<HTMLButtonElement>('[data-testid="workbench-return-button"]')!;
    expect(backBtn.textContent).toBe('返回会话');
    expect(container.querySelector('.openbitfun-global-page-header__hint')).toBeNull();
  });

  it('shows compact pane count badge when returning to suspended multi-pane snap layout', () => {
    act(() => {
      root.render(
        <GlobalPageHeader
          sceneId="miniapps"
          hasReturnTarget
          returnHintTitle="页面版式与位置优化"
          suspendedPaneCount={2}
          onReturn={vi.fn()}
        />,
      );
    });

    const meta = container.querySelector('.openbitfun-global-page-header__meta');
    expect(meta?.textContent).toBe('2 栏');
    expect(container.querySelector('.openbitfun-global-page-header__hint')).toBeNull();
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

  it('exposes returning state and prewarms on hover/focus for snappy back transitions', () => {
    const onPrewarmReturn = vi.fn();
    act(() => {
      root.render(
        <GlobalPageHeader
          sceneId="super-agent"
          hasReturnTarget
          returnHintTitle="Juice 平台注册机开发"
          isReturning
          onPrewarmReturn={onPrewarmReturn}
          onReturn={vi.fn()}
        />,
      );
    });

    const backBtn = container.querySelector<HTMLButtonElement>('[data-testid="workbench-return-button"]')!;
    expect(backBtn.getAttribute('data-returning')).toBe('true');
    expect(backBtn.getAttribute('aria-busy')).toBe('true');

    act(() => {
      backBtn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(onPrewarmReturn).toHaveBeenCalledOnce();
  });
});
