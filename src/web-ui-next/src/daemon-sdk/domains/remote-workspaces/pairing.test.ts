import { describe, expect, it, vi } from 'vitest';
import type { DaemonRpcClient } from '../../rpcClient';
import { createPairingApi, type StopScope } from './pairing';

const signal = new AbortController().signal;
const read = { signal, quiet: true, idempotent: true };
const write = { ...read, idempotent: false };
const lan = { lan: { ip: null } };
const raw = { active_method: lan, remote_control_allowed: true, bot_connected: null,
  relay_connected: true, relay_url: 'http://localhost:18080', clients: [{ id: 'client' }] };

function setup() {
  const invoke = vi.fn<DaemonRpcClient['invoke']>();
  return { api: createPairingApi({ invoke: invoke as DaemonRpcClient['invoke'] }), invoke };
}

describe('pairing RPC boundary', () => {
  it('starts only a supported method with a non-replayable request; parses the tagged LAN receipt', async () => {
    const { api, invoke } = setup();
    invoke.mockResolvedValueOnce([{ id: 'lan', available: true }, { id: 'bot_telegram', available: false },
      { id: 'unknown', available: true }]);
    await expect(api.methods(signal)).resolves.toEqual(['lan']);
    invoke.mockResolvedValueOnce({ method: lan, pairing_state: 'waiting_for_scan',
      qr_data: null, qr_svg: null, qr_url: raw.relay_url, bot_pairing_code: null, bot_link: null });
    await expect(api.start('lan', signal)).resolves.toMatchObject({ method: 'lan', qrUrl: raw.relay_url });
    expect(invoke.mock.calls).toEqual([
      ['remote_connect_get_methods', undefined, read],
      ['remote_connect_start', { request: { method: 'lan', lan_ip: null } }, write],
    ]);
  });

  it('normalizes an explicit absolute expiry, using the earlier deadline and never guessing one', async () => {
    const { api, invoke } = setup();
    const start = { method: lan, pairing_state: 'waiting_for_scan', qr_data: null, qr_svg: null,
      qr_url: raw.relay_url, bot_pairing_code: null, bot_link: null };
    const seconds = 1_800_000_000;
    for (const [fields, expected] of [
      [{}, undefined], [{ expires_at: null }, undefined], [{ expires_at_ms: 0 }, 0],
      [{ expires_at_ms: seconds * 1000 + 321 }, seconds * 1000 + 321],
      [{ expires_at: seconds }, seconds * 1000], [{ expires_at: seconds * 1000 }, seconds * 1000],
      [{ expires_at: new Date(seconds * 1000).toISOString(), expires_at_ms: seconds * 1000 + 5 }, seconds * 1000],
    ] as const) {
      invoke.mockResolvedValueOnce({ ...start, ...fields });
      expect((await api.start('lan', signal)).expiresAtMs).toBe(expected);
    }
    invoke.mockResolvedValueOnce({ ...start, expires_at: 'fixture-invite-marker' });
    await expect(api.start('lan', signal)).rejects.toThrow(/^Invalid remote pairing response$/);
  });

  it('does not borrow aggregate clients for an empty scoped list or advertise scoped stop on legacy hosts', async () => {
    const { api, invoke } = setup();
    invoke.mockResolvedValueOnce({ ...raw, connections: [] }).mockResolvedValueOnce(false);
    await expect(api.status(signal)).resolves.toMatchObject({ allowed: true, tokenExpired: false, scopedStop: true, routes: [] });
    invoke.mockResolvedValueOnce(raw).mockResolvedValueOnce(true);
    await expect(api.status(signal)).resolves.toMatchObject({ tokenExpired: true, scopedStop: false,
      routes: [{ method: 'lan', connected: true, clientCount: 1 }] });
    expect(invoke.mock.calls.slice(0, 2)).toEqual([
      ['remote_connect_status', undefined, read], ['account_token_expired', undefined, read],
    ]);
  });

  it('sends stop-all only for the explicit all scope; a malformed scope never reaches the daemon', async () => {
    const { api, invoke } = setup();
    invoke.mockResolvedValue(null);
    await expect(api.stop('bot_telegram' as StopScope, signal)).rejects.toThrow();
    await api.stop('openbitfun_server', signal); await api.stop('all', signal);
    expect(invoke.mock.calls).toEqual([
      ['remote_connect_stop', { request: { method: 'openbitfun_server' } }, write],
      ['remote_connect_stop', undefined, write],
    ]);
  });

  it('does not propagate transport errors that contain invitation data', async () => {
    const { api, invoke } = setup();
    const marker = 'fixture-invite-marker';
    invoke.mockRejectedValueOnce(Object.assign(new Error(marker), { data: marker, cause: marker }));
    await expect(api.start('lan', signal)).rejects.toMatchObject({ message: 'Remote pairing request unavailable' });
    expect(invoke).toHaveBeenCalledOnce();
  });
});
