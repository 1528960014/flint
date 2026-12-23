// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SubagentElementDealStrip,
  type SubagentDealStripState,
} from './SubagentElementDealStrip';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

const scssSource = readFileSync(
  resolve(process.cwd(), 'src/flow_chat/tool-cards/SubagentElementDealStrip.scss'),
  'utf8',
);

function renderStrip(state: SubagentDealStripState, overrides: {
  identity?: string;
  description?: string;
  statusLabel?: string;
} = {}) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() => {
    root.render(
      <SubagentElementDealStrip
        identity={overrides.identity ?? 'subagent-session-1'}
        agentTypeLabel="Explore"
        modelName="fast-model"
        description={overrides.description ?? 'Review frontend code'}
        state={state}
        statusLabel={overrides.statusLabel}
      />,
    );
  });
  return { host, root };
}

let mounted: Root | null = null;

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  if (mounted) {
    act(() => mounted?.unmount());
    mounted = null;
  }
  document.body.replaceChildren();
});

describe('SubagentElementDealStrip', () => {
  it('deals while dispatched and settles without leaving the dealing animation class', () => {
    const dispatch = renderStrip('running');
    mounted = dispatch.root;
    const strip = dispatch.host.querySelector('[data-openbitfun-component="subagent-element-deal-strip"]');
    expect(strip?.getAttribute('data-mode')).toBe('dealing');
    expect(strip?.getAttribute('data-openbitfun-state')).toBe('dealing');
    expect(strip?.className).toContain('flint-agent-deal-strip--dealing');
    expect(strip?.querySelector('[data-state="running"]')?.getAttribute('aria-live')).toBe('polite');

    act(() => mounted?.unmount());
    mounted = null;

    const settled = renderStrip('completed');
    mounted = settled.root;
    const settledStrip = settled.host.querySelector('[data-openbitfun-component="subagent-element-deal-strip"]');
    expect(settledStrip?.getAttribute('data-mode')).toBe('settled');
    expect(settledStrip?.getAttribute('data-openbitfun-state')).toBe('settled');
    expect(settledStrip?.className).not.toContain('flint-agent-deal-strip--dealing');
    expect(settledStrip?.querySelector('[data-state="completed"]')?.getAttribute('aria-live')).toBe('off');
  });

  it('keeps the character identity stable, surfaces the task title upfront, and toggles inline details on request', () => {
    const first = renderStrip('running');
    mounted = first.root;
    const firstTile = first.host.querySelector('[data-openbitfun-product-component="subagent-character-tile"]');
    const packId = firstTile?.getAttribute('data-character-pack');
    const charIndex = firstTile?.getAttribute('data-character-index');
    expect(packId).toBe('heroes');
    expect(charIndex).toBeTruthy();
    expect(first.host.querySelector('.flint-agent-deal-strip__title')?.textContent).toBe('Review frontend code');
    expect(first.host.querySelector('[data-openbitfun-part="details"]')).toBeNull();

    act(() => mounted?.unmount());
    mounted = null;

    const second = renderStrip('completed', { identity: 'subagent-session-1', description: 'Later task copy' });
    mounted = second.root;
    const secondTile = second.host.querySelector('[data-openbitfun-product-component="subagent-character-tile"]');
    expect(secondTile?.getAttribute('data-character-pack')).toBe(packId);
    expect(secondTile?.getAttribute('data-character-index')).toBe(charIndex);
    expect(secondTile?.getAttribute('data-character-state')).toBe('done');
    expect(second.host.querySelector('.flint-agent-deal-strip__title')?.textContent).toBe('Later task copy');
    expect(second.host.querySelector('[data-openbitfun-part="details"]')).toBeNull();

    const summary = second.host.querySelector('.flint-agent-deal-strip__summary');
    expect(summary?.getAttribute('aria-expanded')).toBe('false');
    act(() => {
      summary?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(summary?.getAttribute('aria-expanded')).toBe('true');
    expect(second.host.textContent).toContain('Later task copy');
    expect(second.host.querySelector('[data-openbitfun-part="details"]')).toBeTruthy();
  });

  it('renders live activity, completion snippet, telemetry counts, and opens agent on card click', () => {
    const onOpenAgent = vi.fn();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    mounted = root;
    act(() => {
      root.render(
        <SubagentElementDealStrip
          identity="subagent-scheme-a"
          subagentType="ResearchSpecialist"
          agentTypeLabel="ResearchSpecialist"
          modelName="openai/gpt-5.4-preview"
          description="核对主修选题与学院开题要求"
          liveActivity="正在读取 学院2026开题规范.pdf"
          stepCount={6}
          searchCount={4}
          state="running"
          onOpenAgent={onOpenAgent}
        />,
      );
    });
    expect(host.querySelector('.flint-agent-deal-strip__title')?.textContent).toBe('核对主修选题与学院开题要求');
    expect(host.querySelector('.flint-agent-deal-strip__model')?.textContent).toBe('gpt-5.4');
    expect(host.querySelector('.flint-agent-deal-strip__preview-text')?.textContent).toContain('学院2026开题规范.pdf');

    const cardRow = host.querySelector('.flint-agent-deal-strip__row')!;
    act(() => {
      cardRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenAgent).toHaveBeenCalledTimes(1);
  });

  it('uses the localized state label when the parent does not supply one', () => {
    const { host, root } = renderStrip('failed');
    mounted = root;
    expect(host.textContent).toContain('turnCheckpoint.dealStrip.stateFailed');
    const strip = host.querySelector('[data-openbitfun-component="subagent-element-deal-strip"]');
    expect(strip?.getAttribute('data-openbitfun-state')).toBe('settled failed');
  });

  it('pins the 360ms deal timing and disables animation for reduced motion', () => {
    expect(scssSource).toContain('--flint-deal-duration: 360ms');
    expect(scssSource).toContain('var(--flint-ease-spring)');
    expect(scssSource).toContain('@media (prefers-reduced-motion: reduce)');
    expect(scssSource).toContain('animation: none !important');
  });

  it('maps Explore subagents deterministically to a character tile with edit state while running', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    mounted = root;
    act(() => {
      root.render(
        <SubagentElementDealStrip
          identity="session-uuid-arbitrary-999"
          subagentType="Explore"
          agentTypeLabel="Explore"
          modelName="deepseek-chat"
          description="Inspect repository"
          state="running"
        />,
      );
    });
    const strip = host.querySelector('[data-openbitfun-component="subagent-element-deal-strip"]');
    expect(strip?.getAttribute('data-character-pack')).toBe('heroes');
    expect(strip?.getAttribute('data-character-index')).toBe('0');
    const tile = host.querySelector('[data-openbitfun-product-component="subagent-character-tile"]');
    expect(tile?.getAttribute('data-character-state')).toBe('edit');
    expect(host.querySelector('.flint-agent-deal-strip__role')?.textContent).toBe('Explore');
    expect(host.querySelector('.flint-agent-deal-strip__model')?.textContent).toBe('deepseek-chat');
  });

  it('assigns distinct characters to concurrent same-type subagents without cloning', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    mounted = root;
    act(() => {
      root.render(
        <div>
          <SubagentElementDealStrip
            identity="gp-session-a"
            subagentType="GeneralPurpose"
            agentTypeLabel="GeneralPurpose"
            state="running"
          />
          <SubagentElementDealStrip
            identity="gp-session-b"
            subagentType="GeneralPurpose"
            agentTypeLabel="GeneralPurpose"
            state="running"
          />
        </div>,
      );
    });
    const strips = [...host.querySelectorAll('[data-openbitfun-component="subagent-element-deal-strip"][data-openbitfun-part="root"]')];
    expect(strips).toHaveLength(2);
    expect(strips[0]?.getAttribute('data-character-pack')).toBe('heroes');
    expect(strips[1]?.getAttribute('data-character-pack')).toBe('heroes');
    expect(strips[0]?.getAttribute('data-character-index')).toBe('3');
    expect(strips[1]?.getAttribute('data-character-index')).toBe('4');
  });
});
