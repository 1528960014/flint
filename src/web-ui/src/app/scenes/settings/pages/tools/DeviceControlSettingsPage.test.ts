// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { formatBrowserConnectError } from './DeviceControlSettingsPage';

describe('formatBrowserConnectError', () => {
  it('unwraps JSON error payloads returned by Slipwing CLI', () => {
    const raw = JSON.stringify({
      ok: false,
      error: 'The Wisp engine refused the connection at ws://127.0.0.1:57876/session.',
    });
    expect(formatBrowserConnectError(new Error(raw), 'fallback')).toBe(
      'The Wisp engine refused the connection at ws://127.0.0.1:57876/session.',
    );
  });

  it('appends the actionable hint for refused Wisp connections and unwraps daemon prefixes', () => {
    const raw =
      'Slipwing connect failed (exit code: 1): {"ok":false,"error":"The Wisp engine refused the connection at ws://127.0.0.1:57876/session."}';
    expect(formatBrowserConnectError(new Error(raw), 'fallback', 'Stale Wisp route hint')).toBe(
      'Stale Wisp route hint (The Wisp engine refused the connection at ws://127.0.0.1:57876/session.)',
    );
  });

  it('preserves plain error messages and uses fallback when empty', () => {
    expect(formatBrowserConnectError(new Error('Edge remote debugging is off'), 'fallback')).toBe(
      'Edge remote debugging is off',
    );
    expect(formatBrowserConnectError(new Error('   '), 'fallback')).toBe('fallback');
    expect(formatBrowserConnectError(null, 'fallback')).toBe('fallback');
  });
});
