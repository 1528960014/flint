/**
 * Mobile Gateway API — desktop control RPC client for `flint-daemon-rpc` mobile_gateway.
 *
 * Authoritative contract: docs/mobile/desktop-control-rpc-v1.md
 */

import { getTransportAdapter } from '../adapters';
import { api } from './ApiClient';
import { createLogger } from '@/shared/utils/logger';

const log = createLogger('MobileGatewayAPI');

export const MOBILE_GATEWAY_STATUS_CHANGED_EVENT = 'mobile-gateway://status-changed';

export type MobileGatewayTransport = 'lan' | 'relay';

export interface TrustedMobileDevice {
  clientId: string;
  clientName: string;
  pairedAt: number;       // unix seconds
  lastSeenAt: number;     // unix seconds
  online: boolean;
  transport: MobileGatewayTransport | null;
}

export interface MobileGatewayStatus {
  enabled: boolean;
  lanListening: boolean;
  lanPort: number;
  lanUrls: string[];
  relayUrl: string | null;
  relayConnected: boolean;
  hostId: string;
  hostName: string;
  connectedClientIds: string[];
  trustedDevices: TrustedMobileDevice[];
  lastError: string | null;
}

export interface MobilePairingQrResult {
  qrUri: string;
  qrSvg: string;
  pairToken: string;
  expiresAt: number;      // unix seconds
  lanUrls: string[];
  relayUrl: string | null;
}

export interface MobileGatewayConfigureParams {
  enabled?: boolean;
  lanPort?: number;
  /** Pass `null` to explicitly clear the configured Relay URL; omit to keep unchanged. */
  relayUrl?: string | null;
  hostName?: string;
}

export interface MobileCreatePairingQrParams {
  ttlSecs?: number;
  includeRelay?: boolean;
}

export interface MobileGatewayListDevicesResult {
  devices: TrustedMobileDevice[];
}

export interface MobileGatewayRevokeDeviceResult {
  ok: boolean;
  revoked: boolean;
}

export interface MobileGatewayDisconnectAllResult {
  ok: boolean;
  disconnected: number;
}

export type MobileGatewayStatusResult =
  | { state: 'available'; status: MobileGatewayStatus }
  | { state: 'unavailable'; reason: string };

const UNAVAILABLE_MESSAGE_PATTERNS: RegExp[] = [
  /\bunknown\s+(?:command|method|rpc)\b/i,
  /\bmethod\s+not\s+found\b/i,
  /\bcommand\s+(?:['"`]?mobile_gateway_[a-z_]+['"`]?\s+)?not\s+found\b/i,
  /\bno\s+handler\b/i,
  /\bunregistered\s+(?:command|method)\b/i,
  /\bunsupported\s+(?:command|method)\b/i,
  /\bnot\s+implemented\b/i,
];

function extractErrorFields(error: unknown): { code?: unknown; message: string } {
  if (error instanceof Error) {
    const withMeta = error as Error & {
      code?: unknown;
      details?: { originalError?: unknown };
    };
    const original = withMeta.details?.originalError;
    if (original && typeof original === 'object') {
      const rec = original as Record<string, unknown>;
      const nestedCode = rec.code ?? withMeta.code;
      const nestedMsg = typeof rec.message === 'string' && rec.message.trim()
        ? `${error.message} ${rec.message}`
        : error.message;
      return { code: nestedCode, message: nestedMsg };
    }
    return { code: withMeta.code, message: error.message };
  }
  if (typeof error === 'string') {
    return { message: error };
  }
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    const msgCandidate = rec.message ?? rec.detail ?? rec.error;
    const message = typeof msgCandidate === 'string'
      ? msgCandidate
      : (() => {
          try {
            return JSON.stringify(error);
          } catch {
            return String(error);
          }
        })();
    return { code: rec.code, message };
  }
  return { message: String(error ?? '') };
}

/**
 * Detect whether a daemon error means the running host does not register
 * `mobile_gateway_*` RPC commands yet (older daemon build).
 */
export function isMobileGatewayUnavailableError(error: unknown): boolean {
  const { code, message } = extractErrorFields(error);
  if (code === -32601 || code === '-32601' || code === 'METHOD_NOT_FOUND') {
    return true;
  }
  if (!message) {
    return false;
  }
  return UNAVAILABLE_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * Safely encode an SVG string as an `<img>`-only data URI so script tags or
 * event handlers cannot execute in the document DOM (no `dangerouslySetInnerHTML`).
 */
export function buildSafeQrSvgDataUri(qrSvg: string | null | undefined): string | null {
  if (typeof qrSvg !== 'string') {
    return null;
  }
  const trimmed = qrSvg.trim();
  if (!trimmed) {
    return null;
  }
  if (!/^<(?:svg|\?xml)\b/i.test(trimmed) || !/<svg\b/i.test(trimmed)) {
    return null;
  }
  return `data:image/svg+xml;utf8,${encodeURIComponent(trimmed)}`;
}

export function normalizeTrustedMobileDevice(raw: unknown): TrustedMobileDevice | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const clientId = typeof rec.clientId === 'string' ? rec.clientId : '';
  if (!clientId) {
    return null;
  }
  const transportRaw = rec.transport;
  const transport: MobileGatewayTransport | null =
    transportRaw === 'lan' || transportRaw === 'relay' ? transportRaw : null;
  return {
    clientId,
    clientName: typeof rec.clientName === 'string' && rec.clientName.trim()
      ? rec.clientName
      : clientId,
    pairedAt: typeof rec.pairedAt === 'number' && Number.isFinite(rec.pairedAt) ? rec.pairedAt : 0,
    lastSeenAt: typeof rec.lastSeenAt === 'number' && Number.isFinite(rec.lastSeenAt) ? rec.lastSeenAt : 0,
    online: Boolean(rec.online),
    transport,
  };
}

export function normalizeMobileGatewayStatus(raw: unknown): MobileGatewayStatus {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const lanUrls = Array.isArray(rec.lanUrls)
    ? rec.lanUrls.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
  const connectedClientIds = Array.isArray(rec.connectedClientIds)
    ? rec.connectedClientIds.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
  const trustedDevices = Array.isArray(rec.trustedDevices)
    ? rec.trustedDevices
        .map(normalizeTrustedMobileDevice)
        .filter((item): item is TrustedMobileDevice => item !== null)
    : [];

  return {
    enabled: Boolean(rec.enabled),
    lanListening: Boolean(rec.lanListening),
    lanPort: typeof rec.lanPort === 'number' && Number.isFinite(rec.lanPort) ? rec.lanPort : 0,
    lanUrls,
    relayUrl: typeof rec.relayUrl === 'string' && rec.relayUrl.trim() ? rec.relayUrl : null,
    relayConnected: Boolean(rec.relayConnected),
    hostId: typeof rec.hostId === 'string' ? rec.hostId : '',
    hostName: typeof rec.hostName === 'string' ? rec.hostName : '',
    connectedClientIds,
    trustedDevices,
    lastError: typeof rec.lastError === 'string' && rec.lastError.trim() ? rec.lastError : null,
  };
}

function normalizePairingQrResult(raw: unknown): MobilePairingQrResult {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const lanUrls = Array.isArray(rec.lanUrls)
    ? rec.lanUrls.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
  return {
    qrUri: typeof rec.qrUri === 'string' ? rec.qrUri : '',
    qrSvg: typeof rec.qrSvg === 'string' ? rec.qrSvg : '',
    pairToken: typeof rec.pairToken === 'string' ? rec.pairToken : '',
    expiresAt: typeof rec.expiresAt === 'number' && Number.isFinite(rec.expiresAt) ? rec.expiresAt : 0,
    lanUrls,
    relayUrl: typeof rec.relayUrl === 'string' && rec.relayUrl.trim() ? rec.relayUrl : null,
  };
}

class MobileGatewayAPIService {
  private get adapter() {
    return getTransportAdapter();
  }

  /**
   * Fetch live mobile gateway status. Gracefully degrades to `{ state: 'unavailable' }`
   * when talking to an older daemon that does not register `mobile_gateway_*`.
   */
  async getStatus(): Promise<MobileGatewayStatusResult> {
    try {
      const raw = await this.adapter.request<MobileGatewayStatus>('mobile_gateway_status', {});
      return {
        state: 'available',
        status: normalizeMobileGatewayStatus(raw),
      };
    } catch (error) {
      if (isMobileGatewayUnavailableError(error)) {
        const { message } = extractErrorFields(error);
        log.debug('Mobile gateway commands are unavailable on this daemon', { reason: message });
        return {
          state: 'unavailable',
          reason: message || 'Mobile gateway command unavailable',
        };
      }
      log.error('getStatus failed', error);
      throw error;
    }
  }

  async configure(params: MobileGatewayConfigureParams): Promise<MobileGatewayStatus> {
    const request: Record<string, unknown> = {};
    if (params.enabled !== undefined) {
      request.enabled = params.enabled;
    }
    if (params.lanPort !== undefined) {
      request.lanPort = params.lanPort;
    }
    if (params.relayUrl !== undefined) {
      request.relayUrl = params.relayUrl;
    }
    if (params.hostName !== undefined) {
      request.hostName = params.hostName;
    }

    try {
      const raw = await this.adapter.request<MobileGatewayStatus>('mobile_gateway_configure', {
        request,
      });
      return normalizeMobileGatewayStatus(raw);
    } catch (error) {
      log.error('configure failed', error);
      throw error;
    }
  }

  async createPairingQr(params: MobileCreatePairingQrParams = {}): Promise<MobilePairingQrResult> {
    const request: Record<string, unknown> = {};
    if (params.ttlSecs !== undefined) {
      request.ttlSecs = params.ttlSecs;
    }
    if (params.includeRelay !== undefined) {
      request.includeRelay = params.includeRelay;
    }

    try {
      const raw = await this.adapter.request<MobilePairingQrResult>('mobile_gateway_create_pairing_qr', {
        request,
      });
      return normalizePairingQrResult(raw);
    } catch (error) {
      log.error('createPairingQr failed', error);
      throw error;
    }
  }

  async listDevices(): Promise<TrustedMobileDevice[]> {
    try {
      const raw = await this.adapter.request<MobileGatewayListDevicesResult>('mobile_gateway_list_devices', {});
      const list = raw && Array.isArray(raw.devices) ? raw.devices : [];
      return list
        .map(normalizeTrustedMobileDevice)
        .filter((item): item is TrustedMobileDevice => item !== null);
    } catch (error) {
      if (isMobileGatewayUnavailableError(error)) {
        log.debug('mobile_gateway_list_devices unavailable on this daemon');
        return [];
      }
      log.error('listDevices failed', error);
      throw error;
    }
  }

  async revokeDevice(clientId: string): Promise<MobileGatewayRevokeDeviceResult> {
    try {
      const raw = await this.adapter.request<MobileGatewayRevokeDeviceResult>('mobile_gateway_revoke_device', {
        request: { clientId },
      });
      return {
        ok: Boolean(raw?.ok),
        revoked: Boolean(raw?.revoked),
      };
    } catch (error) {
      log.error('revokeDevice failed', error);
      throw error;
    }
  }

  async disconnectAll(): Promise<MobileGatewayDisconnectAllResult> {
    try {
      const raw = await this.adapter.request<MobileGatewayDisconnectAllResult>('mobile_gateway_disconnect_all', {});
      return {
        ok: Boolean(raw?.ok),
        disconnected: typeof raw?.disconnected === 'number' && Number.isFinite(raw.disconnected)
          ? raw.disconnected
          : 0,
      };
    } catch (error) {
      log.error('disconnectAll failed', error);
      throw error;
    }
  }

  onStatusChanged(callback: (status: MobileGatewayStatus) => void): () => void {
    return api.listen<MobileGatewayStatus>(MOBILE_GATEWAY_STATUS_CHANGED_EVENT, (payload) => {
      callback(normalizeMobileGatewayStatus(payload));
    });
  }
}

export const mobileGatewayAPI = new MobileGatewayAPIService();
