// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  MobileGatewayStatus,
  MobilePairingQrResult,
} from '@/infrastructure/api/service-api/MobileGatewayAPI';

const apiMock = vi.hoisted(() => ({
  getStatus: vi.fn(),
  configure: vi.fn(),
  createPairingQr: vi.fn(),
  listDevices: vi.fn(),
  revokeDevice: vi.fn(),
  disconnectAll: vi.fn(),
  onStatusChanged: vi.fn(),
}));

const notifyMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}));

const confirmDangerMock = vi.hoisted(() => vi.fn());

vi.mock('@/infrastructure/api/service-api/MobileGatewayAPI', async () => {
  const actual = await vi.importActual<typeof import('@/infrastructure/api/service-api/MobileGatewayAPI')>(
    '@/infrastructure/api/service-api/MobileGatewayAPI',
  );
  return {
    ...actual,
    mobileGatewayAPI: apiMock,
  };
});

vi.mock('@/shared/notification-system', () => ({
  useNotification: () => notifyMock,
}));

vi.mock('@/infrastructure/confirm-dialog', () => ({
  confirmDanger: confirmDangerMock,
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({
    t: (_key: string, opts?: Record<string, unknown>) =>
      typeof opts?.defaultValue === 'string' ? opts.defaultValue : _key,
    formatDate: (value: Date | number) => `FMT(${typeof value === 'number' ? value : value.getTime()})`,
  }),
}));

import MobileGatewaySection, {
  formatCountdownSeconds,
  formatDeviceFingerprint,
} from './MobileGatewaySection';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeStatus(overrides: Partial<MobileGatewayStatus> = {}): MobileGatewayStatus {
  return {
    enabled: true,
    lanListening: true,
    lanPort: 18790,
    lanUrls: ['ws://192.168.1.105:18790/mobile/v1'],
    relayUrl: 'wss://relay.example.com/mobile',
    relayConnected: true,
    hostId: 'host-0123456789abcdef',
    hostName: 'Flint-Workstation',
    connectedClientIds: ['client-lan-111122223333', 'client-relay-444455556666'],
    trustedDevices: [
      {
        clientId: 'client-lan-111122223333',
        clientName: 'Pixel 9 Pro',
        pairedAt: 1700000000,
        lastSeenAt: 1700000500,
        online: true,
        transport: 'lan',
      },
      {
        clientId: 'client-relay-444455556666',
        clientName: 'iPhone 16',
        pairedAt: 1700000100,
        lastSeenAt: 1700000600,
        online: true,
        transport: 'relay',
      },
      {
        clientId: 'client-offline-777788889999',
        clientName: 'Backup Phone',
        pairedAt: 1700000200,
        lastSeenAt: 1700000300,
        online: false,
        transport: null,
      },
    ],
    lastError: null,
    ...overrides,
  };
}

function makeQr(overrides: Partial<MobilePairingQrResult> = {}): MobilePairingQrResult {
  const nowSecs = Math.floor(Date.now() / 1000);
  return {
    qrUri: 'flint://pair/v1?d=eyJ2IjoxfQ',
    qrSvg: '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240"><rect width="240" height="240" fill="#ffffff"/></svg>',
    pairToken: '0123456789abcdef0123456789abcdef',
    expiresAt: nowSecs + 185,
    lanUrls: ['ws://192.168.1.105:18790/mobile/v1'],
    relayUrl: 'wss://relay.example.com/mobile',
    ...overrides,
  };
}

function findButtonByText(rootEl: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(rootEl.querySelectorAll('button')).find((btn) =>
    btn.textContent?.includes(text),
  );
}

describe('MobileGatewaySection', () => {
  let container: HTMLDivElement;
  let root: Root;
  let statusEventListener: ((status: MobileGatewayStatus) => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    statusEventListener = null;
    apiMock.onStatusChanged.mockImplementation((cb: (s: MobileGatewayStatus) => void) => {
      statusEventListener = cb;
      return vi.fn();
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('formats device fingerprints and countdown timers cleanly', () => {
    expect(formatDeviceFingerprint('short-id')).toBe('short-id');
    expect(formatDeviceFingerprint('client-lan-111122223333')).toBe('client…223333');
    expect(formatCountdownSeconds(185)).toBe('03:05');
    expect(formatCountdownSeconds(0)).toBe('00:00');
    expect(formatCountdownSeconds(3665)).toBe('1:01:05');
  });

  it('degrades gracefully when legacy daemon reports unavailable', async () => {
    apiMock.getStatus.mockResolvedValueOnce({
      state: 'unavailable',
      reason: 'Unknown command: mobile_gateway_status',
    });

    await act(async () => {
      root.render(<MobileGatewaySection />);
    });

    expect(container.textContent).toContain('服务未升级');
    expect(container.textContent).toContain('暂不支持手机扫码网关');
    expect(notifyMock.error).not.toHaveBeenCalled();
  });

  it('renders gateway status, LAN URLs, Relay pill, trusted device badges, and saves config', async () => {
    const initial = makeStatus();
    apiMock.getStatus.mockResolvedValueOnce({ state: 'available', status: initial });
    apiMock.configure.mockResolvedValueOnce(
      makeStatus({ hostName: 'Studio-PC', relayUrl: null, relayConnected: false }),
    );

    await act(async () => {
      root.render(<MobileGatewaySection />);
    });

    expect(container.textContent).toContain('ws://192.168.1.105:18790/mobile/v1');
    expect(container.textContent).toContain('中继已连接');
    expect(container.textContent).toContain('Pixel 9 Pro');
    expect(container.textContent).toContain('局域网');
    expect(container.textContent).toContain('iPhone 16');
    expect(container.textContent).toContain('中继');
    expect(container.textContent).toContain('Backup Phone');
    expect(container.textContent).toContain('离线');
    expect(container.textContent).toContain('FMT(1700000500000)');

    // Update hostName and clear relayUrl, then save
    const inputs = Array.from(container.querySelectorAll('input'));
    const hostInput = inputs.find((input) => input.value === 'Flint-Workstation');
    const relayInput = inputs.find((input) => input.value === 'wss://relay.example.com/mobile');
    expect(hostInput).toBeDefined();
    expect(relayInput).toBeDefined();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(hostInput, 'Studio-PC');
      hostInput!.dispatchEvent(new Event('input', { bubbles: true }));
      setter?.call(relayInput, '');
      relayInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const saveBtn = findButtonByText(container, '保存配置');
    expect(saveBtn).toBeDefined();
    expect(saveBtn!.disabled).toBe(false);

    await act(async () => {
      saveBtn!.click();
    });

    expect(apiMock.configure).toHaveBeenCalledWith({
      lanPort: 18790,
      hostName: 'Studio-PC',
      relayUrl: null,
    });
    expect(notifyMock.success).toHaveBeenCalled();
  });

  it('auto-enables disabled gateway before generating QR, renders safe <img>, copies URI, and announces newly paired device', async () => {
    const disabledStatus = makeStatus({
      enabled: false,
      lanListening: false,
      lanUrls: [],
      relayConnected: false,
      connectedClientIds: [],
      trustedDevices: [],
    });
    const enabledStatus = makeStatus({
      enabled: true,
      lanListening: true,
      connectedClientIds: [],
      trustedDevices: [],
    });
    const qr = makeQr();

    apiMock.getStatus.mockResolvedValueOnce({ state: 'available', status: disabledStatus });
    apiMock.configure.mockResolvedValueOnce(enabledStatus);
    apiMock.createPairingQr.mockResolvedValueOnce(qr);

    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    await act(async () => {
      root.render(<MobileGatewaySection />);
    });

    const pairBtn = findButtonByText(container, '配对新手机（二维码）');
    expect(pairBtn).toBeDefined();

    await act(async () => {
      pairBtn!.click();
    });

    // Must enable gateway first, then create pairing QR
    expect(apiMock.configure).toHaveBeenCalledWith({ enabled: true });
    expect(apiMock.createPairingQr).toHaveBeenCalledWith({ includeRelay: true });

    // Dialog may render in a portal under document.body
    const qrImg = document.body.querySelector<HTMLImageElement>('img.mobile-gateway__qr-image');
    expect(qrImg).not.toBeNull();
    expect(qrImg!.getAttribute('src')).toMatch(/^data:image\/svg\+xml;utf8,/);
    expect(document.body.textContent).toContain('flint://pair/v1?d=eyJ2IjoxfQ');
    expect(document.body.textContent).toContain('有效期剩余');

    // Copy pairing URI
    const copyUriBtn = findButtonByText(document.body, '复制链接');
    expect(copyUriBtn).toBeDefined();
    await act(async () => {
      copyUriBtn!.click();
    });
    expect(writeTextMock).toHaveBeenCalledWith('flint://pair/v1?d=eyJ2IjoxfQ');

    // Simulate live status event with a newly paired phone
    expect(statusEventListener).not.toBeNull();
    await act(async () => {
      statusEventListener!(
        makeStatus({
          connectedClientIds: ['new-phone-999988887777'],
          trustedDevices: [
            {
              clientId: 'new-phone-999988887777',
              clientName: 'XiaoMi 15 Ultra',
              pairedAt: 1700001000,
              lastSeenAt: 1700001001,
              online: true,
              transport: 'lan',
            },
          ],
        }),
      );
    });

    expect(document.body.textContent).toContain('配对成功！已信任并接入「XiaoMi 15 Ultra」');
    expect(notifyMock.success).toHaveBeenCalledWith('已配对新手机：XiaoMi 15 Ultra');
  });

  it('disconnects all online devices and requires confirmation before revoking a trusted device', async () => {
    const initial = makeStatus();
    apiMock.getStatus
      .mockResolvedValueOnce({ state: 'available', status: initial })
      .mockResolvedValueOnce({
        state: 'available',
        status: makeStatus({
          connectedClientIds: [],
          trustedDevices: initial.trustedDevices.map((d) => ({ ...d, online: false, transport: null })),
        }),
      });
    apiMock.disconnectAll.mockResolvedValueOnce({ ok: true, disconnected: 2 });
    apiMock.revokeDevice.mockResolvedValueOnce({ ok: true, revoked: true });

    await act(async () => {
      root.render(<MobileGatewaySection />);
    });

    // Disconnect all requires confirmation
    confirmDangerMock.mockResolvedValueOnce(true);
    const disconnectAllBtn = findButtonByText(container, '断开全部');
    expect(disconnectAllBtn).toBeDefined();
    await act(async () => {
      disconnectAllBtn!.click();
    });
    expect(confirmDangerMock).toHaveBeenCalledTimes(1);
    expect(apiMock.disconnectAll).toHaveBeenCalledTimes(1);

    // Revoke cancelled -> must not call revokeDevice
    confirmDangerMock.mockResolvedValueOnce(false);
    const revokeBtns = Array.from(container.querySelectorAll('button')).filter((btn) =>
      btn.textContent?.includes('移除信任'),
    );
    expect(revokeBtns.length).toBe(3);

    await act(async () => {
      revokeBtns[0].click();
    });
    expect(confirmDangerMock).toHaveBeenCalledTimes(2);
    expect(apiMock.revokeDevice).not.toHaveBeenCalled();

    // Revoke confirmed -> calls revokeDevice and removes device from UI
    confirmDangerMock.mockResolvedValueOnce(true);
    await act(async () => {
      revokeBtns[0].click();
    });
    expect(apiMock.revokeDevice).toHaveBeenCalledWith('client-lan-111122223333');
    expect(container.textContent).not.toContain('Pixel 9 Pro');
  });
});
