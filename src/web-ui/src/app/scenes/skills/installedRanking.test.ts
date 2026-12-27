import { describe, expect, it } from 'vitest';
import type { SkillInfo } from '@/infrastructure/config/types';
import type { ResolvedSkillPresentation, SkillCategoryId } from '@/features/skill-presentation';
import { inferSkillCategory } from '@/features/skill-presentation/skillCategories';
import {
  getInstalledRankTone,
  rankInstalledSkills,
} from './installedRanking';

function makeSkill(overrides: Partial<SkillInfo> & { key: string; name: string }): SkillInfo {
  return {
    key: overrides.key,
    name: overrides.name,
    description: overrides.description ?? 'Skill description',
    path: overrides.path ?? `/skills/${overrides.name}`,
    level: overrides.level ?? 'user',
    isBuiltin: overrides.isBuiltin ?? false,
    isShadowed: overrides.isShadowed ?? false,
  };
}

function makePresentation(
  category: SkillCategoryId,
  title: string,
  usage?: { count: number; lastUsedAt: number },
): ResolvedSkillPresentation {
  return {
    title,
    summary: `${title} summary`,
    category,
    examplePrompts: [],
    needsLocalization: false,
    usage,
  };
}

describe('installedRanking', () => {
  const now = 1_800_000_000_000;

  it('ranks enabled & frequently used skills ahead of idle and disabled skills with global and per-category ranks', () => {
    const a = makeSkill({ key: 'k-alpha', name: 'alpha', level: 'project' });
    const b = makeSkill({ key: 'k-beta', name: 'beta', level: 'user' });
    const c = makeSkill({ key: 'k-gamma', name: 'gamma', level: 'user' });
    const d = makeSkill({ key: 'k-delta', name: 'delta', level: 'user', isBuiltin: true });

    const presentations = new Map<string, ResolvedSkillPresentation>([
      [a.key, makePresentation('coding', 'Alpha', { count: 1, lastUsedAt: now - 5_000 })],
      [b.key, makePresentation('coding', 'Beta', { count: 12, lastUsedAt: now - 10_000 })],
      [c.key, makePresentation('design', 'Gamma', { count: 5, lastUsedAt: now - 1_000 })],
      [d.key, makePresentation('coding', 'Delta', { count: 20, lastUsedAt: now - 1_000 })],
    ]);
    const disabled = new Set<string>([d.key]);

    const { sorted, rankByKey } = rankInstalledSkills([a, b, c, d], presentations, disabled, 'comprehensive', now);
    expect(sorted.map((s) => s.key)).toEqual([b.key, c.key, a.key, d.key]);

    expect(rankByKey.get(b.key)?.globalRank).toBe(1);
    expect(rankByKey.get(b.key)?.categoryRank).toBe(1);
    expect(rankByKey.get(c.key)?.globalRank).toBe(2);
    expect(rankByKey.get(c.key)?.categoryRank).toBe(1);
    expect(rankByKey.get(a.key)?.globalRank).toBe(3);
    expect(rankByKey.get(a.key)?.categoryRank).toBe(2);
    expect(rankByKey.get(d.key)?.globalRank).toBe(4);
    expect(rankByKey.get(d.key)?.categoryRank).toBe(3);

    expect(getInstalledRankTone(1)).toBe('gold');
    expect(getInstalledRankTone(2)).toBe('silver');
    expect(getInstalledRankTone(3)).toBe('bronze');
    expect(getInstalledRankTone(4)).toBe('default');
  });

  it('supports usage, recent, status, and alphabetical name sorting modes', () => {
    const a = makeSkill({ key: 'k-z', name: 'zebra' });
    const b = makeSkill({ key: 'k-a', name: 'apple' });
    const c = makeSkill({ key: 'k-m', name: 'mango' });

    const presentations = new Map<string, ResolvedSkillPresentation>([
      [a.key, makePresentation('ai', 'Zebra', { count: 2, lastUsedAt: now - 1_000 })],
      [b.key, makePresentation('ai', 'Apple', { count: 10, lastUsedAt: now - 100_000 })],
      [c.key, makePresentation('ai', 'Mango', { count: 0, lastUsedAt: 0 })],
    ]);

    expect(
      rankInstalledSkills([a, b, c], presentations, new Set([b.key]), 'usage', now).sorted.map((s) => s.key),
    ).toEqual([b.key, a.key, c.key]);

    expect(
      rankInstalledSkills([a, b, c], presentations, new Set(), 'recent', now).sorted.map((s) => s.key),
    ).toEqual([a.key, b.key, c.key]);

    expect(
      rankInstalledSkills([a, b, c], presentations, new Set([b.key]), 'status', now).sorted.map((s) => s.key),
    ).toEqual([a.key, c.key, b.key]);

    expect(
      rankInstalledSkills([a, b, c], presentations, new Set(), 'name', now).sorted.map((s) => s.key),
    ).toEqual([b.key, c.key, a.key]);
  });

  it('classifies AI & Agent skills into the dedicated ai category', () => {
    expect(inferSkillCategory('find-skills', 'Discover and install agent skills for LLM workflows')).toBe('ai');
    expect(inferSkillCategory('prompt-engineer', 'Prompt optimization and RAG evaluation')).toBe('ai');
    expect(inferSkillCategory('frontend-design', 'Modern React UI design system')).toBe('design');
  });
});
