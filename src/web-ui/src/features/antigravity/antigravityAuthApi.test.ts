/* @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  isTauriRuntime: vi.fn(() => true),
  invoke: vi.fn(),
}));

vi.mock('@/infrastructure/runtime', () => ({
  isDesktopRuntime: mocks.isTauriRuntime,
  isTauriRuntime: mocks.isTauriRuntime,
}));

vi.mock('@/infrastructure/api/service-api/ApiClient', () => ({
  api: { invoke: mocks.invoke },
}));

import {
  ANTIGRAVITY_AUTH_COMMANDS,
  fetchAntigravityAuthStatus,
  normalizeAntigravityAccountList,
  normalizeAntigravitySnapshot,
  resetAntigravityAuthApiForTests,
  startAntigravitySignIn,
} from './antigravityAuthApi';

describe('antigravityAuthApi', () => {
  beforeEach(() => {
    resetAntigravityAuthApiForTests();
    mocks.isTauriRuntime.mockReturnValue(true);
    mocks.invoke.mockReset();
  });

  it('uses exactly the six host command names', () => {
    expect(ANTIGRAVITY_AUTH_COMMANDS).toEqual({
      status: 'flint_agy_auth_status',
      listAccounts: 'flint_agy_auth_list_accounts',
      signIn: 'flint_agy_auth_sign_in',
      switchAccount: 'flint_agy_auth_switch_account',
      removeAccount: 'flint_agy_auth_remove_account',
      setApiKey: 'flint_agy_auth_set_api_key',
    });
  });

  it('degrades to unavailable and caches a permanently missing command', async () => {
    mocks.invoke.mockRejectedValue(
      new Error('Command flint_agy_auth_status not found on this host'),
    );

    const first = await fetchAntigravityAuthStatus();
    const second = await fetchAntigravityAuthStatus();

    expect(first.status).toBe('unavailable');
    expect(first.backendAvailable).toBe(false);
    expect(first.error).toBe('antigravity.backend_unavailable');
    expect(second.status).toBe('unavailable');
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });

  it('does not poison the backend cache on a transport failure', async () => {
    mocks.invoke
      .mockRejectedValueOnce(new Error('request timed out'))
      .mockResolvedValueOnce({
        status: 'signed_in',
        accounts: [{ id: 'account-1', email: 'user@example.com' }],
        activeAccountId: 'account-1',
      });

    await expect(fetchAntigravityAuthStatus()).rejects.toThrow('request timed out');
    const recovered = await fetchAntigravityAuthStatus();

    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    expect(recovered.status).toBe('signed_in');
    expect(recovered.backendAvailable).toBe(true);
    expect(recovered.activeAccountId).toBe('account-1');
  });

  it('normalizes Orca-style account aliases and sign-in request shapes', async () => {
    const snapshot = normalizeAntigravitySnapshot({
      auth: 'signedin',
      active_account_id: 'account-1',
      cli_path: '/usr/local/bin/agy',
      cli_version: '0.4.2',
      accounts: [{
        account_id: 'account-1',
        email: 'user@example.com',
        auth_method: 'api_key',
        gemini_dir: '/home/user/.gemini/antigravity/account-1',
        last_verified_at: '2026-11-28T10:00:00Z',
      }],
    });

    expect(snapshot.status).toBe('signed_in');
    expect(snapshot.agyPath).toBe('/usr/local/bin/agy');
    expect(snapshot.cliVersion).toBe('0.4.2');
    expect(snapshot.authKind).toBeUndefined();
    expect(snapshot.adcAvailable).toBeUndefined();
    expect(snapshot.accounts[0]).toMatchObject({
      id: 'account-1',
      displayName: 'user@example.com',
      authKind: 'api_key',
      active: true,
      lastVerifiedAt: '2026-11-28T10:00:00.000Z',
    });

    mocks.invoke.mockResolvedValue({
      flow_id: 'flow-1',
      phase: 'waiting',
      verification_url: 'https://accounts.google.com/o/oauth2/auth',
    });
    const result = await startAntigravitySignIn({ intent: 'add_account' });

    expect(result).toEqual({
      flowId: 'flow-1',
      phase: 'waiting',
      verificationUrl: 'https://accounts.google.com/o/oauth2/auth',
    });
    expect(mocks.invoke).toHaveBeenCalledWith(
      'flint_agy_auth_sign_in',
      { request: { action: 'start', intent: 'add_account' } },
      { timeout: 30_000 },
    );
  });

  it('preserves the host auth method, ADC probe, and native Google email independently', () => {
    const payload = {
      status: 'signed_in',
      activeAccountId: 'native',
      authKind: 'google_oauth',
      adcAvailable: true,
      accounts: [{ id: 'native', email: 'native@example.com', authKind: 'google_oauth' }],
    };
    expect(normalizeAntigravitySnapshot(payload)).toMatchObject({
      authKind: 'google_oauth',
      adcAvailable: true,
      accounts: [{ id: 'native', email: 'native@example.com', active: true }],
    });
    expect(normalizeAntigravityAccountList({ ...payload, authKind: null, adcAvailable: false }))
      .toMatchObject({ authKind: null, adcAvailable: false });
  });

  it('reports the desktop-only state without invoking the host outside Tauri', async () => {
    mocks.isTauriRuntime.mockReturnValue(false);

    const snapshot = await fetchAntigravityAuthStatus();

    expect(snapshot.status).toBe('unavailable');
    expect(snapshot.error).toBe('antigravity.backend_unavailable');
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
});
