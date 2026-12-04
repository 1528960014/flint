import type { SkillInfo } from '@/infrastructure/config/types';
import { getSkillSourceId, getSkillSourceLabel } from '@/infrastructure/config/skillSourcePresentation';

/**
 * Sources within one scope share a tier, but discovery order still decides which
 * copy the runtime selects. Keep that order explicit instead of depending on the
 * order the host happened to return.
 */
const EXTERNAL_SOURCE_RANK: Record<string, number> = {
  'claude-code': 1,
  codex: 2,
  cursor: 3,
  opencode: 4,
  gemini: 5,
  'agent-skills': 6,
  'deepseek-harness': 7,
  pi: 8,
};

const NATIVE_SOURCE_ID = 'openbitfun';

/**
 * Skill identity for the installed inventory. Names are user-facing and can be
 * written as `Browser Use`, `browser-use`, or `browser_use` by different
 * ecosystems; those are the same skill for display purposes.
 */
export function skillDedupIdentity(skill: SkillInfo): string {
  const raw = skill.name?.trim() || skill.dirName?.trim() || skill.key;
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[-_\s]+/g, ' ')
    .trim();
}

/** Lower wins. Mirrors discovery precedence: project, then user, then built-in. */
export function skillSourceTier(skill: SkillInfo): number {
  if (skill.isBuiltin) return 4;
  const native = getSkillSourceId(skill) === NATIVE_SOURCE_ID;
  if (skill.level === 'project') return native ? 0 : 1;
  return native ? 2 : 3;
}

function precedence(left: SkillInfo, right: SkillInfo): number {
  const rank = (skill: SkillInfo) => (
    skill.isBuiltin || getSkillSourceId(skill) === NATIVE_SOURCE_ID
      ? 0
      : EXTERNAL_SOURCE_RANK[getSkillSourceId(skill)] ?? 99
  );
  return skillSourceTier(left) - skillSourceTier(right)
    || rank(left) - rank(right)
    || Number(Boolean(left.isShadowed)) - Number(Boolean(right.isShadowed))
    || left.key.localeCompare(right.key);
}

export interface DeduplicatedSkillsCatalog {
  skills: SkillInfo[];
  /** Secondary source labels collapsed under each winning skill key, in precedence order. */
  duplicateSourcesByKey: ReadonlyMap<string, string[]>;
}

/**
 * Collapse copies of the same skill to the winner the runtime would select while
 * recording which secondary sources also provide a copy.
 */
export function dedupeInstalledSkillsCatalog(
  skills: SkillInfo[],
  fallbackSourceLabel = 'Other source',
): DeduplicatedSkillsCatalog {
  if (skills.length < 2) {
    return { skills, duplicateSourcesByKey: new Map() };
  }

  const groups = new Map<string, SkillInfo[]>();
  for (const skill of skills) {
    const identity = skillDedupIdentity(skill);
    if (!identity) continue;
    const bucket = groups.get(identity);
    if (bucket) {
      bucket.push(skill);
    } else {
      groups.set(identity, [skill]);
    }
  }

  if (groups.size === skills.length) {
    return { skills, duplicateSourcesByKey: new Map() };
  }

  const winnerByIdentity = new Map<string, SkillInfo>();
  const duplicateSourcesByKey = new Map<string, string[]>();

  for (const [identity, candidates] of groups) {
    const ordered = [...candidates].sort(precedence);
    const winner = ordered[0];
    winnerByIdentity.set(identity, winner);

    if (ordered.length > 1) {
      const winnerLabel = getSkillSourceLabel(winner, fallbackSourceLabel);
      const secondaryLabels: string[] = [];
      const seen = new Set<string>([winnerLabel]);
      for (const candidate of ordered.slice(1)) {
        const label = getSkillSourceLabel(candidate, fallbackSourceLabel);
        if (!seen.has(label)) {
          seen.add(label);
          secondaryLabels.push(label);
        }
      }
      if (secondaryLabels.length > 0) {
        duplicateSourcesByKey.set(winner.key, secondaryLabels);
      }
    }
  }

  const emittedIdentities = new Set<string>();
  const deduped: SkillInfo[] = [];
  for (const skill of skills) {
    const identity = skillDedupIdentity(skill);
    if (!identity) {
      deduped.push(skill);
      continue;
    }
    const winner = winnerByIdentity.get(identity);
    if (winner === skill && !emittedIdentities.has(identity)) {
      emittedIdentities.add(identity);
      deduped.push(skill);
    }
  }

  return { skills: deduped, duplicateSourcesByKey };
}

/**
 * Collapse copies of the same skill to the winner the runtime would select.
 * The result keeps the host's discovery order for the winning entries, so
 * filters, groups, and pagination stay stable across scans.
 */
export function dedupeInstalledSkills(skills: SkillInfo[]): SkillInfo[] {
  return dedupeInstalledSkillsCatalog(skills).skills;
}
