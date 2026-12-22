// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createInstance } from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DelegationActiveJobView, DelegationProgress } from '@/core/super-agent/types';
import { useSuperAgentStore } from '@/core/super-agent/useSuperAgentStore';
import en from '@/locales/en-US/scenes/profile.json';
import cn from '@/locales/zh-CN/scenes/profile.json';
import tw from '@/locales/zh-TW/scenes/profile.json';
import { DelegationProgressLine } from './DelegationProgressLine';

const i18n = createInstance();
const ns = 'scenes/profile';

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en-US', defaultNS: ns, resources: { 'en-US': { [ns]: en } },
  });
});

function line(progress: DelegationProgress, compact = false) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(
    <I18nextProvider i18n={i18n}>
      <DelegationProgressLine progress={progress} compact={compact} />
    </I18nextProvider>,
  ));
  return host;
}

function lineWithDelegation(progress: DelegationProgress | undefined, delegationId: string | undefined) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(
    <I18nextProvider i18n={i18n}>
      <DelegationProgressLine progress={progress} delegationId={delegationId} />
    </I18nextProvider>,
  ));
  return host;
}

const bgJob = (overrides: Partial<DelegationActiveJobView>): DelegationActiveJobView => ({
  jobId: 'job-1', title: 'cargo test', status: 'running', startedAt: '2026-12-08T10:00:00Z',
  silentSecs: 5, stalled: false, ...overrides,
});

function lineWithJobs(progress: DelegationProgress | undefined, jobs: DelegationActiveJobView[], compact = false) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(
    <I18nextProvider i18n={i18n}>
      <DelegationProgressLine progress={progress} activeJobs={jobs} compact={compact} />
    </I18nextProvider>,
  ));
  return host;
}

describe('delegation progress', () => {
  afterEach(() => {
    useSuperAgentStore.setState({ progressByDelegation: {} });
    document.body.innerHTML = '';
  });
  it('shows the round, cache rate and current tool in the canvas footprint, with full counters in the tooltip', () => {
    const progress = { roundIndex: 12, inputTokens: 800, cachedTokens: 600, lastToolName: 'Read', phase: 'tool' } as const;
    const compact = line(progress, true);
    expect(compact.textContent).toBe('Round 12 · 75% cache hit · Read');
    expect(compact.firstElementChild?.getAttribute('title')).toContain('800 input tokens · 600 cached tokens');
    expect(line({ ...progress, phase: 'thinking' }).textContent).toContain('Thinking');
    expect(line({ ...progress, phase: 'thinking' }).textContent).toContain('Last tool: Read');
  });

  it('distinguishes missing counters, zero cache hits and ACP context occupancy', () => {
    expect(line({}).textContent).toBe('');
    expect(line({ roundIndex: 1, contextTokens: 700 }).textContent).toBe('Round 1 · 700 context tokens');
    expect(line({ inputTokens: 30 }).textContent).toBe('30 input tokens');
    expect(line({ inputTokens: 30, cachedTokens: 0 }).textContent).toContain('0% cache hit');
    expect(line({ inputTokens: 0, cachedTokens: 0 }).textContent).not.toContain('%');
    expect(line({ inputTokens: 20, cachedTokens: 40 }).textContent).not.toContain('%');
  });

  it('prefers the streaming slice for the same delegation over the stale overview snapshot', () => {
    useSuperAgentStore.setState({
      progressByDelegation: {
        'dlg-live': {
          progress: { roundIndex: 7, lastToolName: 'Grep', phase: 'tool' },
          updatedAt: '2026-12-08T10:02:00Z',
        },
      },
    });
    const el = lineWithDelegation({ roundIndex: 1 }, 'dlg-live');
    expect(el.textContent).toContain('Round 7');
    expect(el.textContent).toContain('Grep');
  });

  it('falls back to the overview snapshot progress when no streaming sample exists', () => {
    const el = lineWithDelegation({ roundIndex: 3, phase: 'model' }, 'dlg-other');
    expect(el.textContent).toContain('Round 3');
  });

  it('shows the running background job tail and the wake badge, hiding healthy terminal jobs', () => {
    const host = lineWithJobs(
      { roundIndex: 2, wakeCount: 3 },
      [bgJob({ lastOutputLine: 'test result: ok. 42 passed' })],
    );
    const jobline = host.querySelector('[data-testid="sa-jobline"]')!;
    expect(jobline.textContent).toContain('cargo test');
    expect(jobline.textContent).toContain('test result: ok. 42 passed');
    expect(jobline.querySelector('.sa2-jobline__wakes')?.textContent).toBe('woke ×3');
    // Healthy terminal jobs contribute no job line at all.
    const quiet = lineWithJobs({ roundIndex: 2 }, [bgJob({ status: 'completed', lastOutputLine: 'done' })]);
    expect(quiet.querySelector('[data-testid="sa-jobline"]')).toBeNull();
    expect(quiet.textContent).toContain('Round 2');
  });

  it('raises the yellow silent badge at the host stall mark and keeps the tail single-line', () => {
    const host = lineWithJobs(
      { roundIndex: 1 },
      [bgJob({ silentSecs: 180, stalled: true, lastOutputLine: 'Compiling flint-daemon-rpc\nsecond line' })],
    );
    const stall = host.querySelector('.sa2-jobline__stall')!;
    expect(stall.textContent).toBe('Silent 3m');
    expect(host.querySelector('[data-testid="sa-jobline"]')?.textContent).not.toContain('second line');
  });

  it('prefers the running job over a failed one and compacts canvas nodes to the job line', () => {
    const host = lineWithJobs(
      { roundIndex: 4 },
      [
        bgJob({ jobId: 'job-f', title: 'old failure', status: 'failed', lastOutputLine: 'boom' }),
        bgJob({ jobId: 'job-r', title: 'vitest run', lastOutputLine: 'Test Files 12 passed' }),
      ],
      true,
    );
    expect(host.textContent).not.toContain('Round 4');
    expect(host.textContent).toContain('vitest run');
    expect(host.textContent).not.toContain('old failure');
  });

  it('stays backward compatible when the host never sends activeJobs', () => {
    const host = lineWithJobs({ roundIndex: 9, phase: 'model' }, []);
    expect(host.querySelector('[data-testid="sa-jobline"]')).toBeNull();
    expect(host.textContent).toContain('Round 9');
  });

  it('keeps the new controls and progress messages in sync across all supported locales', () => {
    for (const section of ['execution', 'progress', 'activeJobs'] as const) {
      const canonical = en.superAgent[section] as Record<string, string>;
      for (const locale of [cn, tw]) {
        const translated = locale.superAgent[section] as Record<string, string>;
        expect(Object.keys(translated).sort()).toEqual(Object.keys(canonical).sort());
        for (const [key, value] of Object.entries(canonical)) {
          expect(translated[key].trim()).not.toBe('');
          expect(translated[key].match(/{{\w+}}/g)).toEqual(value.match(/{{\w+}}/g));
        }
      }
    }
  });
});
