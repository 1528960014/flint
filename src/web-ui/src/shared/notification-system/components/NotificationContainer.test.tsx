import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Notification } from '../types';
import { useActiveNotifications } from '../hooks/useNotificationState';
import { NotificationContainer } from './NotificationContainer';
import { Dialog } from '@openbitfun/ui';
import { notificationService } from '../services/NotificationService';

vi.mock('../hooks/useNotificationState', () => ({
  useActiveNotifications: vi.fn(),
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock('../services/NotificationService', () => ({
  notificationService: { dismiss: vi.fn() },
}));

vi.mock('./ProgressNotification', () => ({
  ProgressNotification: ({ notification }: { notification: Notification }) => (
    <div data-variant="progress">{notification.message}</div>
  ),
}));

vi.mock('./LoadingNotification', () => ({
  LoadingNotification: ({ notification }: { notification: Notification }) => (
    <div data-variant="loading">{notification.message}</div>
  ),
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const notification = (variant: Notification['variant'], message: string): Notification => ({
  id: `${variant}-${message}`,
  type: 'info',
  variant,
  title: 'Test',
  message,
  timestamp: 1,
  status: 'active',
});

describe('NotificationContainer', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { pretendToBeVisual: true });
    globalThis.window = dom.window as unknown as Window & typeof globalThis;
    globalThis.document = dom.window.document;
    container = document.getElementById('root') as HTMLDivElement;
    root = createRoot(container);
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.clearAllMocks();
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it('keeps task notifications in the notification center instead of the toast stack', () => {
    vi.mocked(useActiveNotifications).mockReturnValue([
      notification('toast', 'Saved'),
      notification('progress', 'Indexing'),
      notification('loading', 'Connecting'),
    ]);

    act(() => root.render(<NotificationContainer />));

    expect(document.querySelector('.notification-item')?.textContent).toContain('Saved');
    expect(document.querySelector('[data-variant="progress"]')).toBeNull();
    expect(document.querySelector('[data-variant="loading"]')).toBeNull();
  });

  it('keeps silent notifications out of the toast stack', () => {
    vi.mocked(useActiveNotifications).mockReturnValue([notification('silent', 'Background')]);

    act(() => root.render(<NotificationContainer />));

    expect(document.querySelector('.notification-container')).toBeNull();
  });

  it('retains a dismissed toast until its exit motion completes', () => {
    vi.useFakeTimers();
    vi.mocked(useActiveNotifications).mockReturnValue([notification('toast', 'Saved')]);

    act(() => root.render(<NotificationContainer />));
    expect(document.querySelector('.notification-item')?.textContent).toContain('Saved');

    vi.mocked(useActiveNotifications).mockReturnValue([]);
    act(() => root.render(<NotificationContainer />));

    expect(document.querySelector('.notification-container__presence--exiting')).not.toBeNull();
    expect(document.querySelector('.notification-item')?.textContent).toContain('Saved');

    act(() => vi.advanceTimersByTime(140));
    expect(document.querySelector('.notification-container')).toBeNull();
  });

  it('removes focus before making an exiting real notification item inert', () => {
    vi.useFakeTimers();
    vi.mocked(useActiveNotifications).mockReturnValue([{
      ...notification('toast', 'Action required'),
      closable: true,
      actions: [{ label: 'Retry', onClick: vi.fn() }],
    }]);

    act(() => root.render(<NotificationContainer />));
    const action = document.querySelector('.notification-item__actions [data-openbitfun-component="button"]') as HTMLButtonElement;
    action.focus();
    expect(document.activeElement).toBe(action);

    vi.mocked(useActiveNotifications).mockReturnValue([]);
    act(() => root.render(<NotificationContainer />));

    const presence = document.querySelector('.notification-container__presence--exiting');
    expect(document.activeElement).not.toBe(action);
    expect(presence?.getAttribute('aria-hidden')).toBe('true');
    expect(presence?.hasAttribute('inert')).toBe(true);
    expect(presence?.querySelector('.notification-item')).not.toBeNull();
  });

  it('presents new toasts above an open modal without inerting them and expires them normally', () => {
    vi.useFakeTimers();
    const toast = { ...notification('toast', 'Saved'), duration: 1000 };
    vi.mocked(useActiveNotifications).mockReturnValue([toast]);
    act(() => root.render(<>
      <NotificationContainer />
      <Dialog open onOpenChange={() => undefined}><button>Confirm</button></Dialog>
    </>));
    act(() => vi.advanceTimersByTime(1));
    const layer = document.querySelector<HTMLElement>('[data-openbitfun-inert-exempt="true"]');
    expect(layer).not.toBeNull();
    expect(document.querySelector('.notification-item')?.textContent).toContain('Saved');
    expect(layer?.closest('[inert], [aria-hidden="true"]')).toBeNull();
    act(() => vi.advanceTimersByTime(998));
    expect(notificationService.dismiss).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(notificationService.dismiss).toHaveBeenCalledWith(toast.id);
  });

  it('keeps an existing toast interactive and dismissible without closing the underlying modal', () => {
    const onModalChange = vi.fn();
    const toast = { ...notification('toast', 'Saved'), closable: true, duration: 5000 };
    vi.mocked(useActiveNotifications).mockReturnValue([toast]);
    const announcer = document.createElement('span');
    announcer.setAttribute('data-openbitfun-inert-exempt', 'true');
    announcer.setAttribute('aria-live', 'polite');
    container.appendChild(announcer);

    const render = (modal: boolean) => act(() => root.render(<>
      <NotificationContainer />
      <Dialog open={modal} onOpenChange={onModalChange}><button>Confirm</button></Dialog>
    </>));
    render(false);
    render(true);

    const item = document.querySelector<HTMLElement>('.notification-item')!;
    expect(item.closest('[inert], [aria-hidden="true"]')).toBeNull();
    expect(announcer.closest('[inert], [aria-hidden="true"]')).toBeNull();
    act(() => {
      item.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    });
    expect(onModalChange).not.toHaveBeenCalled();
    const closeBtn = item.querySelector<HTMLButtonElement>('[data-openbitfun-part="itemClose"] button')!;
    expect(closeBtn).not.toBeNull();
    act(() => { closeBtn.click(); });
    expect(notificationService.dismiss).toHaveBeenCalledWith(toast.id);
  });

  it('pauses toast auto-dismiss while copy feedback is active', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    const toast = { ...notification('toast', 'Connection timed out'), duration: 1000 };
    vi.mocked(useActiveNotifications).mockReturnValue([toast]);

    act(() => root.render(<NotificationContainer />));
    act(() => vi.advanceTimersByTime(400));

    const copyButton = document.querySelector<HTMLButtonElement>(
      '[data-openbitfun-part="itemCopy"] [data-openbitfun-component="icon-button"]',
    );
    expect(copyButton).not.toBeNull();

    await act(async () => {
      copyButton!.click();
      await Promise.resolve();
    });

    // Remaining time (600ms) must not elapse while copied confirmation is shown.
    act(() => vi.advanceTimersByTime(1799));
    expect(notificationService.dismiss).not.toHaveBeenCalled();

    // Copied state clears at 1800ms, then remaining 600ms resumes.
    act(() => vi.advanceTimersByTime(1));
    expect(notificationService.dismiss).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(599));
    expect(notificationService.dismiss).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1));
    expect(notificationService.dismiss).toHaveBeenCalledWith(toast.id);
  });
});
