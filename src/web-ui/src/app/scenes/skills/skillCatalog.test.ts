import { describe, expect, it } from 'vitest';
import type { SkillInfo } from '@/infrastructure/config/types';
import {
  dedupeInstalledSkills,
  dedupeInstalledSkillsCatalog,
  skillDedupIdentity,
  skillSourceTier,
} from './skillCatalog';

let nextKey = 0;

function skill(overrides: Partial<SkillInfo> = {}): SkillInfo {
  const key = overrides.key ?? `skill-${nextKey += 1}`;
  return {
    key,
    name: 'browser-use',
    description: '',
    path: `/${key}/SKILL.md`,
    level: 'user',
    sourceSlot: 'openbitfun',
    sourceId: 'openbitfun',
    sourceLabel: 'Flint',
    dirName: 'browser-use',
    isBuiltin: false,
    ...overrides,
  };
}

function names(skills: SkillInfo[]): string[] {
  return skills.map((entry) => entry.key);
}

describe('skillDedupIdentity', () => {
  it('normalizes case, separators, whitespace, and compatibility characters', () => {
    expect(skillDedupIdentity(skill({ name: 'Browser Use' }))).toBe('browser use');
    expect(skillDedupIdentity(skill({ name: 'browser-use' }))).toBe('browser use');
    expect(skillDedupIdentity(skill({ name: 'browser_use' }))).toBe('browser use');
    expect(skillDedupIdentity(skill({ name: '  browser___use  ' }))).toBe('browser use');
    expect(skillDedupIdentity(skill({ name: 'Ｂｒｏｗｓｅｒ　Ｕｓｅ' }))).toBe('browser use');
  });

  it('falls back to the directory name, then the key', () => {
    expect(skillDedupIdentity(skill({ name: '  ', dirName: 'browser-use' }))).toBe('browser use');
    expect(skillDedupIdentity(skill({ name: '', dirName: '', key: 'pkg::slot::browser' })))
      .toBe('pkg::slot::browser');
  });
});

describe('skillSourceTier', () => {
  it('ranks project native, project external, user native, user external, built-in', () => {
    expect(skillSourceTier(skill({ level: 'project' }))).toBe(0);
    expect(skillSourceTier(skill({ level: 'project', sourceId: 'claude-code', sourceSlot: 'claude' }))).toBe(1);
    expect(skillSourceTier(skill({ level: 'user' }))).toBe(2);
    expect(skillSourceTier(skill({ level: 'user', sourceId: 'claude-code', sourceSlot: 'home.claude' }))).toBe(3);
    expect(skillSourceTier(skill({ level: 'user', isBuiltin: true, sourceSlot: 'openbitfun-system' }))).toBe(4);
  });
});

describe('dedupeInstalledSkills', () => {
  it('shows one entry when five sources contain the same skill', () => {
    const input = [
      skill({ key: 'builtin', isBuiltin: true, sourceSlot: 'openbitfun-system' }),
      skill({ key: 'user-external', sourceId: 'claude-code', sourceSlot: 'home.claude' }),
      skill({ key: 'project-external', level: 'project', sourceId: 'agent-skills', sourceSlot: 'agents' }),
      skill({ key: 'user-native' }),
      skill({ key: 'project-native', level: 'project' }),
    ];

    expect(names(dedupeInstalledSkills(input))).toEqual(['project-native']);
  });

  it('keeps project native over every user copy even when the user copy appears first', () => {
    const input = [
      skill({ key: 'user-native' }),
      skill({ key: 'project-native', level: 'project' }),
    ];
    expect(names(dedupeInstalledSkills(input))).toEqual(['project-native']);
  });

  it('keeps a user native copy over external copies regardless of source order', () => {
    const input = [
      skill({ key: 'claude', sourceId: 'claude-code', sourceSlot: 'home.claude' }),
      skill({ key: 'native' }),
      skill({ key: 'agents', sourceId: 'agent-skills', sourceSlot: 'home.agents' }),
    ];
    expect(names(dedupeInstalledSkills(input))).toEqual(['native']);
  });

  it('keeps a user copy over the built-in skill it shadows', () => {
    const input = [
      skill({ key: 'builtin', isBuiltin: true, sourceSlot: 'openbitfun-system' }),
      skill({ key: 'user-copy' }),
    ];
    expect(names(dedupeInstalledSkills(input))).toEqual(['user-copy']);
  });

  it('collapses names that differ only by case, dashes, underscores, or whitespace', () => {
    const input = [
      skill({ key: 'kebab', name: 'browser-use' }),
      skill({ key: 'title', name: 'Browser Use', sourceId: 'claude-code', sourceSlot: 'home.claude' }),
      skill({ key: 'snake', name: 'browser_use', isBuiltin: true, sourceSlot: 'openbitfun-system' }),
    ];
    expect(names(dedupeInstalledSkills(input))).toEqual(['kebab']);
  });

  it('uses the external discovery order to break same-tier ties', () => {
    const input = [
      skill({ key: 'pi', sourceId: 'pi', sourceSlot: 'home.pi' }),
      skill({ key: 'claude', sourceId: 'claude-code', sourceSlot: 'home.claude' }),
      skill({ key: 'codex', sourceId: 'codex', sourceSlot: 'home.codex' }),
    ];
    expect(names(dedupeInstalledSkills(input))).toEqual(['claude']);
  });

  it('prefers the unshadowed candidate before falling back to a stable key order', () => {
    const input = [
      skill({ key: 'b-shadowed', isShadowed: true, shadowedByKey: 'a-winner' }),
      skill({ key: 'z-winner' }),
    ];
    expect(names(dedupeInstalledSkills(input))).toEqual(['z-winner']);
  });

  it('preserves host order across distinct skills and pagination boundaries', () => {
    const input = [
      skill({ key: 'first' }),
      skill({ key: 'dupe-builtin', isBuiltin: true, sourceSlot: 'openbitfun-system' }),
      skill({ key: 'second', name: 'debug' }),
      skill({ key: 'third', name: 'plan' }),
    ];
    expect(names(dedupeInstalledSkills(input))).toEqual(['first', 'second', 'third']);
  });

  it('returns the original array when there is nothing to collapse', () => {
    const input = [skill({ key: 'one' }), skill({ key: 'two', name: 'debug' })];
    expect(dedupeInstalledSkills(input)).toBe(input);
    expect(dedupeInstalledSkills([])).toEqual([]);
  });

  it('does not let a record with an empty identity remove a real skill', () => {
    const input = [
      skill({ key: 'real' }),
      { ...skill({ name: '', dirName: '' }), key: '' },
    ];
    expect(dedupeInstalledSkills(input)).toEqual(input);
  });

  it('tracks secondary source labels when collapsing cross-ecosystem copies including gemini and .agents', () => {
    const input = [
      skill({ key: 'agents', sourceId: 'agent-skills', sourceSlot: 'home.agents', sourceLabel: 'Agent Skills' }),
      skill({ key: 'gemini', sourceId: 'gemini', sourceSlot: 'home.gemini', sourceLabel: '' }),
      skill({ key: 'claude', sourceId: 'claude-code', sourceSlot: 'home.claude', sourceLabel: 'Claude Code' }),
      skill({ key: 'builtin', isBuiltin: true, sourceSlot: 'openbitfun-system', sourceLabel: 'OpenBitFun' }),
    ];

    const result = dedupeInstalledSkillsCatalog(input);
    expect(names(result.skills)).toEqual(['claude']);
    expect(result.duplicateSourcesByKey.get('claude')).toEqual(['Gemini', '.agents', 'Flint']);
  });
});
