import type { SkillInfo } from '@/infrastructure/config/types';
import type { ResolvedSkillPresentation, SkillCategoryId } from '@/features/skill-presentation';

export type InstalledSortMode =
  | 'comprehensive'
  | 'usage'
  | 'recent'
  | 'status'
  | 'name';

export type InstalledStatusFilter = 'all' | 'enabled' | 'disabled';

export type InstalledRankTone = 'gold' | 'silver' | 'bronze' | 'default';

export interface InstalledSkillRankMeta {
  score: number;
  globalRank: number;
  categoryRank: number;
  usageCount: number;
  lastUsedAt: number;
  disabled: boolean;
  category: SkillCategoryId;
}

const RECENCY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export function getInstalledRankTone(rank?: number): InstalledRankTone {
  if (rank === 1) return 'gold';
  if (rank === 2) return 'silver';
  if (rank === 3) return 'bronze';
  return 'default';
}

export function computeInstalledSkillScore(
  skill: SkillInfo,
  presentation: ResolvedSkillPresentation | undefined,
  isDisabled: boolean,
  nowMs: number = Date.now(),
): number {
  let score = 0;

  if (!isDisabled) score += 1000;
  if (!skill.isShadowed) score += 200;

  if (skill.level === 'project' && !skill.isBuiltin) {
    score += 80;
  } else if (!skill.isBuiltin) {
    score += 60;
  } else {
    score += 40;
  }

  const usageCount = presentation?.usage?.count ?? 0;
  const lastUsedAt = presentation?.usage?.lastUsedAt ?? 0;
  if (usageCount > 0) {
    score += Math.min(usageCount, 200) * 120;
  }
  if (lastUsedAt > 0) {
    const ageMs = Math.max(0, nowMs - lastUsedAt);
    const recencyRatio = Math.max(0, 1 - ageMs / RECENCY_WINDOW_MS);
    score += Math.round(recencyRatio * 150);
  }

  if (presentation?.summary && presentation.summary.trim().length > 0) {
    score += 20;
  }
  if (presentation && presentation.examplePrompts.length > 0) {
    score += 10;
  }

  return score;
}

export function rankInstalledSkills(
  skills: readonly SkillInfo[],
  presentationByKey: ReadonlyMap<string, ResolvedSkillPresentation>,
  disabledSkillKeys: ReadonlySet<string>,
  sortMode: InstalledSortMode = 'comprehensive',
  nowMs: number = Date.now(),
): {
  sorted: SkillInfo[];
  rankByKey: Map<string, InstalledSkillRankMeta>;
} {
  const entries = skills.map((skill) => {
    const presentation = presentationByKey.get(skill.key);
    const disabled = disabledSkillKeys.has(skill.key);
    const usageCount = presentation?.usage?.count ?? 0;
    const lastUsedAt = presentation?.usage?.lastUsedAt ?? 0;
    const title = (presentation?.title || skill.name).trim();
    const category: SkillCategoryId = presentation?.category ?? 'general';
    const score = computeInstalledSkillScore(skill, presentation, disabled, nowMs);
    return {
      skill,
      disabled,
      usageCount,
      lastUsedAt,
      title,
      category,
      score,
    };
  });

  const compareTitle = (a: string, b: string) =>
    a.localeCompare(b, undefined, { sensitivity: 'base' });

  entries.sort((left, right) => {
    switch (sortMode) {
      case 'usage':
        return (
          right.usageCount - left.usageCount
          || right.lastUsedAt - left.lastUsedAt
          || right.score - left.score
          || compareTitle(left.title, right.title)
        );
      case 'recent':
        return (
          right.lastUsedAt - left.lastUsedAt
          || right.usageCount - left.usageCount
          || right.score - left.score
          || compareTitle(left.title, right.title)
        );
      case 'status':
        return (
          Number(left.disabled) - Number(right.disabled)
          || Number(Boolean(left.skill.isShadowed)) - Number(Boolean(right.skill.isShadowed))
          || right.score - left.score
          || compareTitle(left.title, right.title)
        );
      case 'name':
        return compareTitle(left.title, right.title) || right.score - left.score;
      case 'comprehensive':
      default:
        return (
          Number(left.disabled) - Number(right.disabled)
          || right.score - left.score
          || right.usageCount - left.usageCount
          || right.lastUsedAt - left.lastUsedAt
          || compareTitle(left.title, right.title)
        );
    }
  });

  const rankByKey = new Map<string, InstalledSkillRankMeta>();
  const categoryCounter = new Map<SkillCategoryId, number>();

  entries.forEach((entry, index) => {
    const nextCatRank = (categoryCounter.get(entry.category) ?? 0) + 1;
    categoryCounter.set(entry.category, nextCatRank);
    rankByKey.set(entry.skill.key, {
      score: entry.score,
      globalRank: index + 1,
      categoryRank: nextCatRank,
      usageCount: entry.usageCount,
      lastUsedAt: entry.lastUsedAt,
      disabled: entry.disabled,
      category: entry.category,
    });
  });

  return {
    sorted: entries.map((entry) => entry.skill),
    rankByKey,
  };
}
