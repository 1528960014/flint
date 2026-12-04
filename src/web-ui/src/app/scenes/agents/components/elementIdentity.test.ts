import { describe, expect, it } from 'vitest';
import agentLocaleEn from '@/locales/en-US/scenes/agents.json';
import agentLocaleZhCn from '@/locales/zh-CN/scenes/agents.json';
import agentLocaleZhTw from '@/locales/zh-TW/scenes/agents.json';
import {
  BUILTIN_SUBAGENT_DEFAULT_ELEMENTS,
  resolveSubagentDisplayName,
  resolveSubagentElement,
  resolveSubagentElementFromMeta,
} from './elementIdentity';

describe('elementIdentity built-in subagent defaults', () => {
  it('assigns distinct, role-fitting default elements with zero collisions across built-in subagents', () => {
    const builtinIds = [
      'Explore',
      'ResearchSpecialist',
      'ComputerUse',
      'GeneralPurpose',
      'CodeReview',
      'SwarmPlanner',
      'SwarmReviewer',
      'SwarmWorker',
      'ReviewFixer',
      'PaperWriting',
    ];
    const resolvedSymbols = builtinIds.map(id => resolveSubagentElement(id).symbol);
    expect(new Set(resolvedSymbols).size).toBe(builtinIds.length);
    expect(resolveSubagentElement('Explore').symbol).toBe('Ne');
    expect(resolveSubagentElement('ResearchSpecialist').symbol).toBe('Kr');
    expect(resolveSubagentElement('ComputerUse').symbol).toBe('Si');
    expect(resolveSubagentElement('GeneralPurpose').symbol).toBe('Ti');
    expect(resolveSubagentElement('CodeReview').symbol).toBe('F');
    expect(resolveSubagentElement('SwarmPlanner').symbol).toBe('Au');
    expect(resolveSubagentElement('SwarmReviewer').symbol).toBe('Ag');
    expect(resolveSubagentElement('SwarmWorker').symbol).toBe('Fe');
    expect(resolveSubagentElement('ReviewFixer').symbol).toBe('Cu');
    expect(new Set(Object.values(BUILTIN_SUBAGENT_DEFAULT_ELEMENTS)).size).toBe(
      Object.keys(BUILTIN_SUBAGENT_DEFAULT_ELEMENTS).length,
    );
  });

  it('provides localized Swarm subagent descriptions across en-US, zh-CN, and zh-TW', () => {
    for (const id of ['SwarmPlanner', 'SwarmReviewer', 'SwarmWorker'] as const) {
      expect(agentLocaleEn.agentDescriptions[id]).toBeTruthy();
      expect(agentLocaleZhCn.agentDescriptions[id]).toBeTruthy();
      expect(agentLocaleZhTw.agentDescriptions[id]).toBeTruthy();
      expect(agentLocaleZhCn.agentDescriptions[id]).not.toBe(agentLocaleEn.agentDescriptions[id]);
      expect(agentLocaleZhTw.agentDescriptions[id]).not.toBe(agentLocaleEn.agentDescriptions[id]);
    }
  });

  it('resolves built-in subagent types to their canonical elements regardless of sessionId', () => {
    const cases: Array<[string, string, number]> = [
      ['Explore', 'Ne', 10],
      ['CodeReview', 'F', 9],
      ['GeneralPurpose', 'Ti', 22],
      ['DeepResearch', 'Xe', 54],
      ['SwarmWorker', 'Fe', 26],
      ['ReviewFixer', 'Cu', 29],
      ['ComputerUse', 'Si', 14],
    ];
    for (const [subagentType, symbol, atomicNumber] of cases) {
      const resolved = resolveSubagentElementFromMeta({
        subagentType,
        sessionId: 'random-uuid-0000-1111-2222',
      });
      expect(resolved.symbol).toBe(symbol);
      expect(resolved.number).toBe(atomicNumber);
    }
  });

  it('formats subagent display name cleanly without duplicating element symbol', () => {
    const element = resolveSubagentElementFromMeta({
      subagentType: 'Explore',
      sessionId: 'random-uuid-1234',
    });
    const name = resolveSubagentDisplayName({
      subagentType: 'Explore',
      element,
    });
    expect(name).toBe('Explore');
    expect(name).not.toContain('Ne ·');
  });
});
