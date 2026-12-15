import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MOBILE_GATEWAY_STATUS_CHANGED_EVENT,
  buildSafeQrSvgDataUri,
  isMobileGatewayUnavailableError,
  mobileGatewayAPI,
  type MobileGatewayStatus,
} from './MobileGatewayAPI';

const fixture = vi.hoisted(() => ({
  request: vi.fn(),
  listen: vi.fn(),
}));

vi.mock('../adapters', () => ({
  getTransportAdapter: () => ({
    request: fixture.request,
  }),
}));

vi.mock('./ApiClient', () => ({
  api: {
    listen: fixture.listen,
  },
}));

function makeStatus(overrides: Partial<MobileGatewayStatus> = {}): MobileGatewayStatus {
  return {
    enabled: true,
    lanListening: true,
    lanPort: 18790,
    lanUrls: ['ws://192.168.1.105:18790/mobile/v1'],
    relayUrl: 'wss://relay.example.com/mobile',
    relayConnected: true,
    hostId: 'host-abc12345',
    hostName: 'Flint-Desktop',
    connectedClientIds: ['client-1'],
    trustedDevices: [
      {
        clientId: 'client-1',
        clientName: 'Pixel 9 Pro',
        pairedAt: 1700000000,
        lastSeenAt: 1700000123,
        online: true,
        transport: 'lan',
      },
    ],
    lastError: null,
    ...overrides,
  };
}

describe('MobileGatewayAPI', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('fetches and normalizes mobile_gateway_status', async () => {
    const sample = makeStatus();
    fixture.request.mockResolvedValueOnce(sample);

    const res = await mobileGatewayAPI.getStatus();
    expect(fixture.request).toHaveBeenCalledWith('mobile_gateway_status', {});
    expect(res).toEqual({ state: 'available', status: sample });
  });

  it('degrades gracefully to unavailable on legacy daemon command-not-found errors', async () => {
    fixture.request.mockRejectedValueOnce(new Error('Unknown command: mobile_gateway_status'));
    const res1 = await mobileGatewayAPI.getStatus();
    expect(res1.state).toBe('unavailable');

    fixture.request.mockRejectedValueOnce({ code: -32601, message: 'Method not found' });
    const res2 = await mobileGatewayAPI.getStatus();
    expect(res2.state).toBe('unavailable');

    fixture.request.mockRejectedValueOnce(new Error('Command mobile_gateway_status not found'));
    const res3 = await mobileGatewayAPI.getStatus();
    expect(res3.state).toBe('unavailable');
  });

  it('does not treat business errors as unavailable and rethrows them', async () => {
    expect(isMobileGatewayUnavailableError(new Error('Mobile gateway is disabled'))).toBe(false);
    expect(isMobileGatewayUnavailableError(new Error('Address already in use'))).toBe(false);

    fixture.request.mockRejectedValueOnce(new Error('Address already in use'));
    await expect(mobileGatewayAPI.getStatus()).rejects.toThrow('Address already in use');
  });

  it('sends mobile_gateway_configure with defined fields only, preserving explicit null relayUrl', async () => {
    const updated = makeStatus({ relayUrl: null, relayConnected: false, lanPort: 19900 });
    fixture.request.mockResolvedValueOnce(updated);

    const result = await mobileGatewayAPI.configure({
      enabled: true,
      lanPort: 19900,
      relayUrl: null,
      hostName: undefined,
    });

    expect(fixture.request).toHaveBeenCalledWith('mobile_gateway_configure', {
      request: {
        enabled: true,
        lanPort: 19900,
        relayUrl: null,
      },
    });
    expect(result).toEqual(updated);
  });

  it('calls mobile_gateway_create_pairing_qr with optional ttlSecs and includeRelay', async () => {
    const qrPayload = {
      qrUri: 'flint://pair/v1?d=abc',
      qrSvg: '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240"></svg>',
      pairToken: '0123456789abcdef',
      expiresAt: 1700000300,
      lanUrls: ['ws://192.168.1.105:18790/mobile/v1'],
      relayUrl: null,
    };
    fixture.request.mockResolvedValueOnce(qrPayload);

    const res = await mobileGatewayAPI.createPairingQr({ ttlSecs: 300, includeRelay: true });
    expect(fixture.request).toHaveBeenCalledWith('mobile_gateway_create_pairing_qr', {
      request: { ttlSecs: 300, includeRelay: true },
    });
    expect(res).toEqual(qrPayload);
  });

  it('calls mobile_gateway_list_devices and degrades to empty array on legacy daemon', async () => {
    const devices = makeStatus().trustedDevices;
    fixture.request.mockResolvedValueOnce({ devices });

    const list = await mobileGatewayAPI.listDevices();
    expect(fixture.request).toHaveBeenCalledWith('mobile_gateway_list_devices', {});
    expect(list).toEqual(devices);

    fixture.request.mockRejectedValueOnce({ code: -32601, message: 'Method not found' });
    await expect(mobileGatewayAPI.listDevices()).resolves.toEqual([]);
  });

  it('calls mobile_gateway_revoke_device and mobile_gateway_disconnect_all', async () => {
    fixture.request.mockResolvedValueOnce({ ok: true, revoked: true });
    const revokeRes = await mobileGatewayAPI.revokeDevice('client-1');
    expect(fixture.request).toHaveBeenCalledWith('mobile_gateway_revoke_device', {
      request: { clientId: 'client-1' },
    });
    expect(revokeRes).toEqual({ ok: true, revoked: true });

    fixture.request.mockResolvedValueOnce({ ok: true, disconnected: 2 });
    const discRes = await mobileGatewayAPI.disconnectAll();
    expect(fixture.request).toHaveBeenCalledWith('mobile_gateway_disconnect_all', {});
    expect(discRes).toEqual({ ok: true, disconnected: 2 });
  });

  it('subscribes to mobile-gateway://status-changed and normalizes incoming payloads', () => {
    let capturedHandler: ((payload: unknown) => void) | undefined;
    const unlisten = vi.fn();
    fixture.listen.mockImplementation((event: string, cb: (payload: unknown) => void) => {
      expect(event).toBe(MOBILE_GATEWAY_STATUS_CHANGED_EVENT);
      capturedHandler = cb;
      return unlisten;
    });

    const onChange = vi.fn();
    const stop = mobileGatewayAPI.onStatusChanged(onChange);

    expect(fixture.listen).toHaveBeenCalledTimes(1);
    capturedHandler?.({
      enabled: true,
      lanListening: true,
      lanPort: 18790,
      lanUrls: ['ws://10.0.0.5:18790/mobile/v1'],
      trustedDevices: [
        {
          clientId: 'dev-1',
          clientName: 'My Phone',
          pairedAt: 100,
          lastSeenAt: 200,
          online: true,
          transport: 'relay',
        },
      ],
    });

    expect(onChange).toHaveBeenCalledWith({
      enabled: true,
      lanListening: true,
      lanPort: 18790,
      lanUrls: ['ws://10.0.0.5:18790/mobile/v1'],
      relayUrl: null,
      relayConnected: false,
      hostId: '',
      hostName: '',
      connectedClientIds: [],
      trustedDevices: [
        {
          clientId: 'dev-1',
          clientName: 'My Phone',
          pairedAt: 100,
          lastSeenAt: 200,
          online: true,
          transport: 'relay',
        },
      ],
      lastError: null,
    });

    stop();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it('builds safe data:image/svg+xml;utf8 URIs only for valid SVG markup', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>';
    const uri = buildSafeQrSvgDataUri(svg);
    expect(uri).toBe(`data:image/svg+xml;utf8,${encodeURIComponent(svg)}`);

    const xmlSvg = '<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg"></svg>';
    expect(buildSafeQrSvgDataUri(xmlSvg)).toBe(`data:image/svg+xml;utf8,${encodeURIComponent(xmlSvg)}`);

    expect(buildSafeQrSvgDataUri('')).toBeNull();
    expect(buildSafeQrSvgDataUri(null)).toBeNull();
    expect(buildSafeQrSvgDataUri('<script>alert(1)</script>')).toBeNull();
    expect(buildSafeQrSvgDataUri('javascript:alert(1)')).toBeNull();
  });
});
