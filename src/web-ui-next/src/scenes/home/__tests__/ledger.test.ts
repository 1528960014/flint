import { describe, expect, it } from 'vitest';
import { assertFilterApplied, parseLedger, UnsupportedLedgerFilter } from '../ledger';
import { cacheSummary, priceSummary } from '../pricing';
import { topology } from '../topology';
import { wire } from './wireFixtures';

const roster = [{ id: 'agent-a', workspaceId: 'ws-a', name: 'Atlas' }, { id: 'idle', name: 'Idle' }];
describe('daemon ledger projection', () => {
  it('aggregates exact routes across legacy workspace IDs and models, not coincident display names', () => {
    const stats = parseLedger(wire());
    const view = topology(stats, roster);
    expect(stats.totalTokens).toBe(215);
    expect(view.assistants.map(a => [a.name, a.tokens])).toEqual([['Atlas', 170], ['agent-b', 25], ['Idle', 0]]);
    expect(view.channels.map(c => [c.name, c.id, c.tokens])).toEqual([
      ['Gateway', 'channel:cfg:v1', 135], ['Gateway', 'channel:cfg:v2', 60],
    ]);
    expect(view.flows).toEqual([
      { assistantId: 'agent-a', channelId: 'channel:cfg:v1', tokens: 110 },
      { assistantId: 'agent-a', channelId: 'channel:cfg:v2', tokens: 60 },
      { assistantId: 'agent-b', channelId: 'channel:cfg:v1', tokens: 25 },
    ]);
    // The remaining 20 are real, but have neither a channel nor an owner.
    expect(view.flows.reduce((s, f) => s + f.tokens, 0)).toBe(195);
  });

  it('uses reported prompt input for cache, not all prompt input', () => {
    const stats = parseLedger(wire());
    expect(cacheSummary(stats)).toEqual({ hit: 32 / 68, fresh: 32, unknown: 108 });
    expect(stats.mainTokens).toBe(180);
    expect(cacheSummary({ ...stats, totalCacheReportedInputTokens: 0 }).hit).toBeNull();
    expect(cacheSummary({ ...stats, freshInputTokens: undefined }).fresh).toBe(32);
  });

  it('sums model receipts exactly once, prefers daemon per-request prices and excludes subscription/unknown charges', () => {
    const stats = parseLedger(wire());
    const cost = priceSummary(stats);
    expect(cost.usd).toBeCloseTo(.00019 + (4 * .15 + 2 * .075 + 2 * .15 + 2 * .6) / 1e6 + .00003, 12);
    expect(cost).toMatchObject({ priced: 130, subscription: 60, unpriced: 25 });
    const sub = wire({ channelKey: 'channel:cfg:v2' });
    sub.byChannel[0]!.models[0] = { ...sub.byChannel[0]!.models[0]!, referenceCostUsd: 100 };
    expect(priceSummary(parseLedger(sub))).toEqual({ usd: null, priced: 0, subscription: 60, unpriced: 0 });
  });

  it('distinguishes unavailable dimensions and malformed results from a supported zero', () => {
    expect(() => parseLedger(null)).toThrow();
    expect(() => parseLedger({ totalTokens: 0 })).toThrow();
    const stats = parseLedger({ ...wire(), byAssistantChannel: undefined, byAssistant: undefined,
      byChannel: [{ tokens: 15 }], hourOfDay: [] });
    expect(topology(stats, roster)).toMatchObject({ channels: [], flows: [], assistants: [{ tokens: null }, { tokens: null }] });
    expect(priceSummary(parseLedger({ totalRequests: 0, totalTokens: 0 })).usd).toBe(0);
    expect(priceSummary(parseLedger({ totalRequests: 1, totalTokens: 0 })).usd).toBeNull();
  });

  it('requires proof of exact filter scope instead of labelling an old host’s global reply as focused', () => {
    const filter = { assistantId: 'agent-a', workspaceId: 'ws-a', channelKey: 'channel:cfg:v1' };
    expect(() => assertFilterApplied(parseLedger(wire(filter)), filter)).not.toThrow();
    for (const raw of [wire(), { ...wire(filter), byAssistantChannel: undefined },
      { ...wire(filter), totalRequests: 10 }, { ...wire(filter), totalTokens: 999 }]) {
      expect(() => assertFilterApplied(parseLedger(raw), filter)).toThrow(UnsupportedLedgerFilter);
    }
    const empty = { channelKey: 'no-match' };
    expect(() => assertFilterApplied(parseLedger(wire(empty)), empty)).not.toThrow();
  });
});
