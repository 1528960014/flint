import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getStoredSubagentPedestal,
  nextSubagentPedestal,
  resolveSubagentDioramaProfile,
  saveSubagentPedestal,
  SUBAGENT_DIORAMA_KINDS,
} from './subagentDioramaConfig';

describe('subagentDioramaConfig', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('assigns individually adapted RPG pedestals and signature states to built-in subagents', () => {
    expect(resolveSubagentDioramaProfile('DeepResearch')).toMatchObject({
      kind: 'compass',
      idleState: 'read',
      hoverState: 'done',
    });
    expect(resolveSubagentDioramaProfile('Explore')).toMatchObject({
      kind: 'scout-hover',
      idleState: 'run',
      hoverState: 'done',
    });
    expect(resolveSubagentDioramaProfile('GeneralPurpose')).toMatchObject({
      kind: 'forest-stone',
      idleState: 'idle',
      hoverState: 'done',
    });
    expect(resolveSubagentDioramaProfile('PaperWriting')).toMatchObject({
      kind: 'arcane-rune',
      idleState: 'edit',
      hoverState: 'done',
    });
    expect(resolveSubagentDioramaProfile('ResearchSpecialist')).toMatchObject({
      kind: 'astral-ring',
      idleState: 'think',
      hoverState: 'done',
    });
    expect(resolveSubagentDioramaProfile('SwarmPlanner')).toMatchObject({
      kind: 'tactical',
      idleState: 'think',
      hoverState: 'help',
    });
    expect(resolveSubagentDioramaProfile('SwarmReviewer')).toMatchObject({
      kind: 'audit-stone',
      idleState: 'read',
      hoverState: 'done',
    });
    expect(resolveSubagentDioramaProfile('SwarmWorker')).toMatchObject({
      kind: 'craft-wood',
      idleState: 'edit',
      hoverState: 'run',
    });
  });

  it('falls back deterministically for custom subagents based on readonly/review hints', () => {
    const reviewCustom = resolveSubagentDioramaProfile('custom-qa-bot', {
      isReadonly: true,
      isReview: true,
    });
    expect(reviewCustom.kind).toBe('audit-stone');
    expect(reviewCustom.idleState).toBe('read');

    const writerCustom = resolveSubagentDioramaProfile('my-custom-coder', {
      isReadonly: false,
      isReview: false,
    });
    expect(SUBAGENT_DIORAMA_KINDS).toContain(writerCustom.kind);
    expect(writerCustom.idleState).toBe('idle');
  });

  it('cycles and persists per-agent pedestal overrides in localStorage', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
      },
    });

    expect(getStoredSubagentPedestal('Explore')).toBeNull();
    const next = nextSubagentPedestal('scout-hover');
    expect(next).toBe('forest-stone');
    saveSubagentPedestal('Explore', next);

    expect(getStoredSubagentPedestal('Explore')).toBe('forest-stone');
    expect(resolveSubagentDioramaProfile('Explore').kind).toBe('forest-stone');
  });
});
