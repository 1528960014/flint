import { describe, expect, it } from 'vitest';
import type { PairingReceipt, PairingStatus } from '@/daemon-sdk/domains/remote-workspaces/pairing';
import { pairingEvidence, pairingMaterial } from './pairingMaterial';

const issued: PairingReceipt = { method: 'openbitfun_server', state: 'waiting_for_scan',
  qrUrl: 'https://relay.example.org/#/pair?did=fixture', qrData: null, qrSvg: null, botCode: null, botLink: null };

describe('material eligible for display and copy', () => {
  it.each(['https://relay.flint.invalid/', 'https://relay.flint.local/', 'https://user@relay.example.org/',
    'http://relay.example.org/', 'https://relay.example.org/?extra=1'])('refuses unsafe or placeholder relay %s', base => {
    expect(pairingMaterial({ ...issued, qrUrl: base + '#/pair?did=fixture' })).toBeNull();
  });

  it('never uses an image service or arbitrary markup as a QR image source', () => {
    const result = pairingMaterial({ ...issued, qrData: 'https://images.example.org/qr.png',
      qrSvg: '<svg xmlns="http://www.w3.org/2000/svg"><title>not a generated QR</title></svg>' });
    expect(result).toMatchObject({ kind: 'invite', link: issued.qrUrl, image: null });
  });

  it('labels an offline LAN receipt as address-only, even with a connected receipt and a client count', () => {
    const address = 'http://localhost:18080/pair/fixture';
    const material = pairingMaterial({ ...issued, method: 'lan', state: 'connected', qrUrl: null, qrData: address });
    expect(material).toEqual({ kind: 'lan-address', method: 'lan', link: address });
    const status: PairingStatus = { allowed: true, tokenExpired: false, scopedStop: true,
      relayConnected: true, activeMethod: 'lan', bot: null, routes: [{ method: 'lan', connected: true, url: address, clientCount: 2 }] };
    expect(pairingEvidence(material!, status)).toBe('lan-only');
    expect(pairingEvidence(material!, { ...status, routes: [] })).toBeNull();
  });
});
