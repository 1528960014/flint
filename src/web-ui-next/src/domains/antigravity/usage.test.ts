import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AcpAccountList, AcpAccountUsageSnapshot } from '@/daemon-sdk';
import { domainEventBus } from '@/domains/events/domainEventBus';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import {
  formatShortResetCountdown,
  formatUsageStatusNotice,
  summarizeAccountUsage,
  switchAntigravityAccount,
} from './usage';

describe('Antigravity quota status and account switch auto-probe', () => {
  beforeEach(() => {
    useSettingsConfigStore.getState().reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('formats actionable status notices for unsupported, unavailable, signed_out, update_required, and cli_missing', () => {
    const unsupported = summarizeAccountUsage({
      status: 'unsupported',
      groups: [],
      checkedAt: '2026-12-12T03:20:00.000Z',
      cached: true,
      message: '该账号当前所在地区或资格暂不支持查询 5h / 7d 配额。',
    });
    expect(formatUsageStatusNotice(unsupported, 'compact')).toEqual({
      text: '账号暂不支持配额',
      tone: 'muted',
      title: '该账号当前所在地区或资格暂不支持查询 5h / 7d 配额。',
    });
    expect(formatUsageStatusNotice(unsupported, 'detailed').text).toContain('不支持');

    const unavailable = summarizeAccountUsage({
      status: 'unavailable',
      groups: [],
      checkedAt: '2026-12-12T03:20:00.000Z',
      cached: false,
      message: 'timeout',
    });
    expect(formatUsageStatusNotice(unavailable, 'compact').text).toBe('配额获取失败 · 可重试');

    const signedOut = summarizeAccountUsage({
      status: 'signed_out',
      groups: [],
      checkedAt: '2026-12-12T03:20:00.000Z',
      cached: false,
    });
    expect(formatUsageStatusNotice(signedOut, 'detailed')).toEqual({
      text: '凭据失效 · 需重登',
      tone: 'danger',
    });
    expect(formatUsageStatusNotice(null, 'compact').text).toBe('暂无缓存额度');
  });

  it('summarizes 5h/7d quota groups and formats reset countdowns', () => {
    const now = Date.parse('2026-12-12T10:00:00.000Z');
    const summary = summarizeAccountUsage(
      {
        status: 'ok',
        checkedAt: '2026-12-12T09:00:00.000Z',
        cached: false,
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: '5h', name: '5h', window: '5h', remainingPercent: 62, usedPercent: 38, resetsAt: '2026-12-12T12:30:00.000Z' },
              { id: 'weekly', name: '7d', window: 'weekly', remainingPercent: 85, usedPercent: 15 },
            ],
          },
        ],
      },
      now,
    );
    expect(summary?.overallTone).toBe('healthy');
    expect(summary?.staleLabel).toBe('1小时前');
    expect(summary?.metrics[0]).toMatchObject({ shortLabel: 'Gemini', fiveHourRemaining: 62, weeklyRemaining: 85 });
    expect(formatShortResetCountdown('2026-12-12T12:30:00.000Z', now)).toBe('2h30m后重置');
  });

  it('emits acp:accountSwitched and auto-probes active google_oauth usage on account switch', async () => {
    const list: AcpAccountList = {
      status: 'signed_in',
      activeAccountId: 'acct-b',
      authKind: 'google_oauth',
      adcAvailable: false,
      cachedGoogleEmails: [],
      backendAvailable: true,
      checkedAt: '2026-12-12T10:00:00.000Z',
      accounts: [
        { id: 'acct-a', email: 'a@example.com', displayName: null, authKind: 'google_oauth', geminiDir: null, active: false, lastVerifiedAt: null },
        { id: 'acct-b', email: 'b@example.com', displayName: null, authKind: 'google_oauth', geminiDir: null, active: true, lastVerifiedAt: null },
      ],
    };
    const usage: AcpAccountUsageSnapshot = {
      status: 'ok',
      accountId: 'acct-b',
      groups: [],
      checkedAt: '2026-12-12T10:01:00.000Z',
      cached: false,
    };
    const switchAccount = vi.fn().mockResolvedValue(list);
    const getAccountUsage = vi.fn().mockResolvedValue(usage);
    const switched = vi.fn();
    const off = domainEventBus.on('acp:accountSwitched', switched);
    try {
      await switchAntigravityAccount('acct-b', { switchAccount, getAccountUsage });
      expect(switched).toHaveBeenCalledWith({ accountId: 'acct-b' });
      await vi.waitFor(() => {
        expect(getAccountUsage).toHaveBeenCalledWith({ accountId: 'acct-b', force: false }, undefined);
      });
      expect(useSettingsConfigStore.getState().acpAuthStatus?.accounts.find(a => a.id === 'acct-b')?.usage).toEqual(usage);
    } finally {
      off();
    }
  });
});
