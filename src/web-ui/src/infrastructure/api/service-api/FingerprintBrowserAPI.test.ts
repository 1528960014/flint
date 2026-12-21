import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock('./ApiClient', () => ({
  api: {
    invoke: invokeMock,
  },
}));

import { fingerprintBrowserAPI } from './FingerprintBrowserAPI';

describe('fingerprintBrowserAPI.install', () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it('disables the default 30s frontend timeout and retries for large kernel installs', async () => {
    invokeMock.mockResolvedValueOnce({ installed: true, engine: 'camoufox' });
    await fingerprintBrowserAPI.install();
    expect(invokeMock).toHaveBeenCalledWith(
      'fingerprint_browser_install',
      { request: {} },
      { timeout: 0, retries: 0 },
    );
  });

  it('forwards mirrorPrefix while preserving timeout and retry opt-out', async () => {
    invokeMock.mockResolvedValueOnce({ installed: true, engine: 'camoufox' });
    await fingerprintBrowserAPI.install('https://mirror.example.com/');
    expect(invokeMock).toHaveBeenCalledWith(
      'fingerprint_browser_install',
      { request: { mirrorPrefix: 'https://mirror.example.com/' } },
      { timeout: 0, retries: 0 },
    );
  });
});
