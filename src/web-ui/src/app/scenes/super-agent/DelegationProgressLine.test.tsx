// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createInstance } from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DelegationProgress } from '@/core/super-agent/types';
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

  it('keeps the new controls and progress messages in sync across all supported locales', () => {
    for (const section of ['execution', 'progress'] as const) {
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
