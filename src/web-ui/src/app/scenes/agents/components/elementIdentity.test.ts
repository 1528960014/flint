import { describe, expect, it } from 'vitest';
import agentLocaleEn from '@/locales/en-US/scenes/agents.json';
import agentLocaleZhCn from '@/locales/zh-CN/scenes/agents.json';
import agentLocaleZhTw from '@/locales/zh-TW/scenes/agents.json';
import {
  acquireSubagentRuntimeSlot,
  releaseSubagentRuntimeSlot,
  resolveSubagentCharacter,
  resolveSubagentCharacterFromMeta,
  resolveSubagentDisplayName,
} from './subagentCharacterIdentity';

describe('subagentCharacterIdentity built-in subagent defaults', () => {
  it('assigns deterministic character identities across built-in subagents', () => {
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
    for (const id of builtinIds) {
      const first = resolveSubagentCharacter(id);
      const second = resolveSubagentCharacter(id);
      expect(first).toEqual(second);
      expect(first.packId).toBeTruthy();
      expect(Number.isInteger(first.characterIndex)).toBe(true);
    }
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

  it('resolves built-in subagent types deterministically regardless of sessionId', () => {
    for (const subagentType of ['Explore', 'CodeReview', 'GeneralPurpose', 'SwarmWorker', 'ReviewFixer', 'ComputerUse']) {
      const a = resolveSubagentCharacterFromMeta({ subagentType, sessionId: 'session-alpha-1' });
      const b = resolveSubagentCharacterFromMeta({ subagentType, sessionId: 'session-beta-2' });
      expect(a).toEqual(b);
    }
  });

  it('assigns distinct runtime slots for concurrent instances of the same subagent type', () => {
    const slotA = acquireSubagentRuntimeSlot('GeneralPurpose', 'runtime-a');
    const slotB = acquireSubagentRuntimeSlot('GeneralPurpose', 'runtime-b');
    try {
      expect(slotA).toBe(0);
      expect(slotB).toBe(1);
    } finally {
      releaseSubagentRuntimeSlot('GeneralPurpose', 'runtime-a');
      releaseSubagentRuntimeSlot('GeneralPurpose', 'runtime-b');
    }
  });

  it('formats display names cleanly from subagent metadata', () => {
    const character = resolveSubagentCharacter('Explore');
    expect(resolveSubagentDisplayName({ subagentType: 'Explore', character })).toBe('Explore');
    expect(resolveSubagentDisplayName({ agentType: 'CodeReview', character })).toBe('CodeReview');
    expect(resolveSubagentDisplayName({ title: 'Worker', character })).toBe('Worker');
    expect(resolveSubagentDisplayName({ character })).toContain(`#${character.characterIndex + 1}`);
  });
});
