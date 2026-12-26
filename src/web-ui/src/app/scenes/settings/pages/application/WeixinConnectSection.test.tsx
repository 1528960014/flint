// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WeixinStatus } from '@/infrastructure/api/service-api/RemoteConnectAPI';

const remoteConnectMock = vi.hoisted(() => ({
  weixinStatus: vi.fn(),
  weixinQrStart: vi.fn(),
  weixinQrPoll: vi.fn(),
  weixinUpdateConfig: vi.fn(),
  weixinStop: vi.fn(),
  onWeixinStatusChanged: vi.fn(),
}));

const globalApiMock = vi.hoisted(() => ({
  getAssistantWorkspaces: vi.fn(),
}));

const notifyMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}));

const confirmDangerMock = vi.hoisted(() => vi.fn());

vi.mock('@/infrastructure/api/service-api/RemoteConnectAPI', async () => {
  const actual = await vi.importActual<typeof import('@/infrastructure/api/service-api/RemoteConnectAPI')>(
    '@/infrastructure/api/service-api/RemoteConnectAPI',
  );
  return {
    ...actual,
    remoteConnectAPI: remoteConnectMock,
  };
});

vi.mock('@/infrastructure/api/service-api/GlobalAPI', () => ({
  globalAPI: globalApiMock,
}));

vi.mock('@/shared/notification-system', () => ({
  useNotification: () => notifyMock,
}));

vi.mock('@/infrastructure/confirm-dialog', () => ({
  confirmDanger: confirmDangerMock,
}));

const stableT = vi.hoisted(() => (key: string, opts?: Record<string, unknown>) => {
  if (key === 'remoteDevices.weixin.quotaRemainingPill') {
    return `${opts?.remaining}/${opts?.max}`;
  }
  if (key === 'remoteDevices.weixin.pendingOutboundPill') {
    return `queued:${opts?.count}`;
  }
  if (key === 'remoteDevices.weixin.ownerBoundDesc') {
    return `owner:${opts?.peer}`;
  }
  return key;
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: stableT,
  }),
}));

import WeixinConnectSection, { resolveWeixinQrImageSrc } from './WeixinConnectSection';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeStatus(overrides: Partial<WeixinStatus> = {}): WeixinStatus {
  return {
    connected: false,
    running: false,
    has_credentials: false,
    requires_login: false,
    bot_account_id: null,
    owner_bound: false,
    owner_peer_hint: null,
    default_assistant_id: null,
    active_assistant_id: null,
    active_assistant_name: null,
    active_session_id: null,
    active_session_title: null,
    proactive_push_enabled: true,
    auto_follow_new_session: false,
    quota_remaining: 0,
    quota_max: 9,
    quota_exhausted: true,
    pending_outbound_count: 0,
    last_error: null,
    last_inbound_at_ms: null,
    last_outbound_at_ms: null,
    ...overrides,
  };
}

function findButtonByText(rootEl: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(rootEl.querySelectorAll('button')).find((btn) =>
    btn.textContent?.includes(text),
  );
}

describe('WeixinConnectSection', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    remoteConnectMock.onWeixinStatusChanged.mockReturnValue(vi.fn());
    globalApiMock.getAssistantWorkspaces.mockResolvedValue([
      {
        id: 'ws-chief',
        assistantId: 'assistant-chief',
        name: 'Chief Assistant',
        rootPath: '/tmp/chief',
      },
      {
        id: 'ws-bear',
        assistantId: 'assistant-bear',
        name: 'Bear Assistant',
        rootPath: '/tmp/bear',
      },
    ]);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('resolves safe QR SVG or image URL cleanly', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>';
    expect(resolveWeixinQrImageSrc(svg, 'https://example.test/qr')).toMatch(/^data:image\/svg\+xml/);
    expect(resolveWeixinQrImageSrc(null, 'https://example.test/qr.png')).toBe('https://example.test/qr.png');
    expect(resolveWeixinQrImageSrc(null, 'javascript:alert(1)')).toBeNull();
  });

  it('walks through QR scan state machine: start -> scanned -> expired refresh -> confirmed auto-close', async () => {
    const disconnected = makeStatus();
    const connected = makeStatus({
      connected: true,
      running: true,
      has_credentials: true,
      bot_account_id: 'wx-bot-1',
      owner_bound: true,
      owner_peer_hint: 'wx_***1234',
      quota_remaining: 9,
      quota_exhausted: false,
    });

    remoteConnectMock.weixinStatus
      .mockResolvedValueOnce(disconnected)
      .mockResolvedValueOnce(connected);

    remoteConnectMock.weixinQrStart.mockResolvedValueOnce({
      session_key: 'sess-1',
      qr_image_url: 'https://example.test/qr-v1.png',
      qr_svg: null,
      message: 'Scan the QR code with WeChat.',
    });

    remoteConnectMock.weixinQrPoll
      .mockResolvedValueOnce({
        status: 'scanned',
        message: 'Scanned',
        qr_image_url: null,
        qr_svg: null,
        ilink_token: null,
        bot_account_id: null,
        base_url: null,
      })
      .mockResolvedValueOnce({
        status: 'expired',
        message: 'QR refreshed',
        qr_image_url: 'https://example.test/qr-v2.png',
        qr_svg: null,
        ilink_token: null,
        bot_account_id: null,
        base_url: null,
      })
      .mockResolvedValueOnce({
        status: 'confirmed',
        message: 'WeChat linked',
        qr_image_url: null,
        qr_svg: null,
        ilink_token: null,
        bot_account_id: 'wx-bot-1',
        base_url: 'https://ilinkai.weixin.qq.com',
      });

    await act(async () => {
      root.render(<WeixinConnectSection pollRetryDelayMs={15} />);
    });

    expect(container.textContent).toContain('remoteDevices.weixin.badgeDisconnected');

    const scanBtn = findButtonByText(container, 'remoteDevices.weixin.scanConnect');
    expect(scanBtn).toBeDefined();

    await act(async () => {
      scanBtn!.click();
    });

    // Wait for poll loop to advance through scanned -> expired refresh -> confirmed
    const waitForCondition = async (predicate: () => boolean, timeoutMs = 2000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (predicate()) return;
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
      }
      throw new Error('Timed out waiting for WeixinConnectSection state transition');
    };

    await waitForCondition(() => remoteConnectMock.weixinQrPoll.mock.calls.length >= 3);
    await waitForCondition(() => container.textContent?.includes('remoteDevices.weixin.badgeConnected') ?? false);

    expect(remoteConnectMock.weixinQrStart).toHaveBeenCalledTimes(1);
    expect(remoteConnectMock.weixinQrPoll).toHaveBeenNthCalledWith(1, 'sess-1', null);
    expect(remoteConnectMock.weixinQrPoll).toHaveBeenNthCalledWith(2, 'sess-1', null);
    expect(remoteConnectMock.weixinQrPoll).toHaveBeenNthCalledWith(3, 'sess-1', null);
    expect(notifyMock.success).toHaveBeenCalledWith('remoteDevices.weixin.connectedToast');
    expect(container.textContent).toContain('remoteDevices.weixin.badgeConnected');
    expect(container.textContent).toContain('9/9');
    expect(container.textContent).toContain('owner:wx_***1234');
  });

  it('displays active session title, toggles auto-follow & proactive push, and disconnects after confirmation', async () => {
    const connected = makeStatus({
      connected: true,
      running: true,
      has_credentials: true,
      bot_account_id: 'wx-bot-2',
      owner_bound: true,
      owner_peer_hint: 'wx_***8888',
      active_session_id: 'sess-b',
      active_session_title: '桌面新对话 B',
      auto_follow_new_session: false,
      proactive_push_enabled: true,
      quota_remaining: 4,
      quota_max: 9,
      quota_exhausted: false,
      pending_outbound_count: 2,
    });
    remoteConnectMock.weixinStatus.mockResolvedValueOnce(connected);
    remoteConnectMock.weixinUpdateConfig
      .mockResolvedValueOnce({
        ...connected,
        auto_follow_new_session: true,
      })
      .mockResolvedValueOnce({
        ...connected,
        auto_follow_new_session: true,
        proactive_push_enabled: false,
      });
    confirmDangerMock.mockResolvedValueOnce(true);
    remoteConnectMock.weixinStop.mockResolvedValueOnce(makeStatus());

    await act(async () => {
      root.render(<WeixinConnectSection />);
    });

    expect(container.textContent).toContain('桌面新对话 B');
    expect(container.textContent).toContain('4/9');
    expect(container.textContent).toContain('queued:2');
    expect(container.textContent).toContain('remoteDevices.weixin.quotaRefreshHint');

    // Toggle auto-follow new session switch on
    const autoFollowSwitch = container.querySelector(
      'input[aria-label="remoteDevices.weixin.autoFollowLabel"]',
    ) as HTMLInputElement | null;
    expect(autoFollowSwitch).not.toBeNull();
    await act(async () => {
      autoFollowSwitch!.click();
    });
    expect(remoteConnectMock.weixinUpdateConfig).toHaveBeenNthCalledWith(1, {
      auto_follow_new_session: true,
    });

    // Toggle proactive switch off
    const proactiveSwitch = container.querySelector(
      'input[aria-label="remoteDevices.weixin.proactivePushLabel"]',
    ) as HTMLInputElement | null;
    expect(proactiveSwitch).not.toBeNull();
    await act(async () => {
      proactiveSwitch!.click();
    });
    expect(remoteConnectMock.weixinUpdateConfig).toHaveBeenNthCalledWith(2, {
      proactive_push_enabled: false,
    });

    // Click disconnect button
    const disconnectBtn = findButtonByText(container, 'remoteDevices.weixin.disconnect');
    expect(disconnectBtn).toBeDefined();
    await act(async () => {
      disconnectBtn!.click();
    });
    expect(confirmDangerMock).toHaveBeenCalledTimes(1);
    expect(remoteConnectMock.weixinStop).toHaveBeenCalledWith(true);
    expect(container.textContent).toContain('remoteDevices.weixin.badgeDisconnected');
  });

  it('shows unbound hint when WeChat is linked without an active conversation yet', async () => {
    remoteConnectMock.weixinStatus.mockResolvedValueOnce(
      makeStatus({
        connected: true,
        running: true,
        has_credentials: true,
        active_session_id: null,
        active_session_title: null,
      }),
    );

    await act(async () => {
      root.render(<WeixinConnectSection />);
    });

    expect(container.textContent).toContain('remoteDevices.weixin.activeSessionUnbound');
  });

  it('stops polling when QR dialog closes and clears verify loading after first poll', async () => {
    remoteConnectMock.weixinStatus.mockResolvedValueOnce(makeStatus());
    remoteConnectMock.weixinQrStart.mockResolvedValueOnce({
      session_key: 'sess-verify',
      qr_image_url: 'https://example.test/qr-verify.png',
      qr_svg: null,
      message: 'Scan',
    });
    remoteConnectMock.weixinQrPoll
      .mockResolvedValueOnce({
        status: 'need_verify_code',
        message: 'Verify',
        qr_image_url: null,
        qr_svg: null,
        ilink_token: null,
        bot_account_id: null,
        base_url: null,
      })
      .mockResolvedValueOnce({
        status: 'wait',
        message: 'Waiting',
        qr_image_url: null,
        qr_svg: null,
        ilink_token: null,
        bot_account_id: null,
        base_url: null,
      });

    await act(async () => {
      root.render(<WeixinConnectSection pollRetryDelayMs={80} />);
    });

    const scanBtn = findButtonByText(container, 'remoteDevices.weixin.scanConnect');
    await act(async () => {
      scanBtn!.click();
    });

    const waitForCondition = async (predicate: () => boolean, timeoutMs = 1500) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (predicate()) return;
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
      }
      throw new Error('Timed out waiting for verify state');
    };

    await waitForCondition(() => Boolean(document.body.querySelector('input')));
    const input = document.body.querySelector('input') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, '123456');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const submitBtn = findButtonByText(document.body, 'remoteDevices.weixin.verifySubmit');
    expect(submitBtn).toBeDefined();
    await act(async () => {
      submitBtn!.click();
    });

    await waitForCondition(() => remoteConnectMock.weixinQrPoll.mock.calls.length >= 2);
    expect(remoteConnectMock.weixinQrPoll).toHaveBeenNthCalledWith(2, 'sess-verify', '123456');

    const cancelBtn = findButtonByText(document.body, 'remoteDevices.actions.cancel');
    expect(cancelBtn).toBeDefined();
    await act(async () => {
      cancelBtn!.click();
    });
    const pollsAfterClose = remoteConnectMock.weixinQrPoll.mock.calls.length;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 180));
    });
    expect(remoteConnectMock.weixinQrPoll.mock.calls.length).toBe(pollsAfterClose);
  });
});
