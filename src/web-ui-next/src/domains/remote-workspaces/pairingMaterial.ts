import { isRelayMethod, type PairingMethod, type PairingReceipt, type PairingStatus, type RelayMethod,
  type StopScope } from '@/daemon-sdk/domains/remote-workspaces/pairing';
import { relayEndpointBase } from '../../../../shared/relay-transport/RelayEndpoint';
import { pairingImage } from './pairingImages';

type BotMethod = Exclude<PairingMethod, RelayMethod>;
export type PairingMaterial =
  | { kind: 'invite'; method: RelayMethod; link: string; image: string | null; endpoint: string }
  | { kind: 'lan-address'; method: 'lan'; link: string }
  | { kind: 'bot'; method: BotMethod; code: string; link: string | null };

function webUrl(raw: string | null): URL | null {
  if (!raw || raw.length > 2048 || /[^!-~]|\\/u.test(raw) || !/^https?:\/\//u.test(raw)) return null;
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase().replace(/\.$/u, '');
    // The offline fallback is not a deployed Relay, including when the
    // persisted relay_connected flag says it is.
    if (!host || url.username || url.password || host === 'relay.flint.local'
      || host === 'invalid' || host.endsWith('.invalid')) return null;
    return url;
  } catch { return null; }
}

function localAddress(host: string): boolean {
  return host === 'localhost' || host === '[::1]' || /^\[(?:f[cd]|fe[89ab])/u.test(host)
    || /^(?:10\.|127\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)\d+(?:\.\d+)*$/u.test(host);
}
function invitation(receipt: PairingReceipt, method: RelayMethod): PairingMaterial | null {
  // Offline standalone replies overload qr_data with the URL, not image bytes.
  const url = webUrl(receipt.qrUrl ?? receipt.qrData);
  if (!url || (url.protocol === 'http:' && !localAddress(url.hostname))) return null;
  if (method === 'lan' && !url.hash && !url.search && url.protocol === 'http:' && url.port === '18080'
    && /^\/pair\/[A-Za-z0-9_.-]{1,128}$/u.test(url.pathname)) {
    // This Rust branch only formats an address. No QR and no live claim.
    return { kind: 'lan-address', method, link: url.href };
  }
  if (!/^#\/pair\?did=[A-Za-z0-9_.-]{1,128}$/u.test(url.hash)) return null;
  const link = url.href;
  url.hash = '';
  const endpoint = relayEndpointBase(url.href);
  if (!endpoint) return null;
  return { kind: 'invite', method, link, endpoint, image: pairingImage(receipt.qrData, receipt.qrSvg) };
}

const botHosts: Record<BotMethod, readonly string[]> = {
  bot_telegram: ['t.me'],
  bot_feishu: ['applink.feishu.cn', 'applink.larksuite.com'],
  bot_weixin: ['liteapp.weixin.qq.com', 'work.weixin.qq.com'],
};

export function pairingMaterial(receipt: PairingReceipt): PairingMaterial | null {
  if (receipt.state === 'failed' || receipt.state === 'disconnected' || receipt.state === 'idle') return null;
  if (isRelayMethod(receipt.method)) return invitation(receipt, receipt.method);
  // The standalone daemon issues eight uppercase hex characters; the
  // integrations service also has a six-digit enrollment code.
  if (!receipt.botCode || !/^(?:[A-F0-9]{8}|\d{6})$/u.test(receipt.botCode)) return null;
  const url = webUrl(receipt.botLink);
  const link = url?.protocol === 'https:' && !url.port && botHosts[receipt.method].includes(url.hostname) ? url.href : null;
  return { kind: 'bot', method: receipt.method, code: receipt.botCode, link };
}

export type PairingEvidence = 'clients' | 'waiting' | 'bot-issued' | 'lan-only';
// Only a fresh read on the same route/base can attest to attached clients.
// A status event, subscription-ready, bot_connected, pairing_state='connected'
// or aggregate presence count is not evidence that this phone scanned the QR.
export function pairingEvidence(material: PairingMaterial, status: PairingStatus): PairingEvidence | null {
  if (status.allowed !== true || status.tokenExpired) return null;
  if (material.kind === 'bot') {
    return status.activeMethod === material.method && status.bot === material.method ? 'bot-issued' : null;
  }
  const route = status.routes.find(r => r.method === material.method);
  if (!route?.connected) return null;
  if (material.kind === 'lan-address') return route.url === material.link ? 'lan-only' : null;
  const endpoint = webUrl(route.url);
  if (!endpoint || relayEndpointBase(endpoint.href) !== material.endpoint) return null;
  return route.clientCount > 0 ? 'clients' : 'waiting';
}

export function pairingStopScope(method: PairingMethod, status: PairingStatus): StopScope | null {
  if (!isRelayMethod(method)) return status.bot === method || status.activeMethod === method ? 'all' : null;
  return status.routes.some(r => r.method === method && r.connected)
    ? status.scopedStop ? method : 'all' : null;
}

export function pairingStopped(scope: StopScope, status: PairingStatus): boolean {
  const active = (r: PairingStatus['routes'][number]) => r.connected || r.clientCount > 0;
  if (scope === 'all') return !status.relayConnected && !status.activeMethod && status.bot === null && !status.routes.some(active);
  return status.scopedStop && status.activeMethod !== scope && !status.routes.some(r => r.method === scope && active(r));
}
