import { create } from 'zustand';
import { CURATED_ZH_SKILL_CATALOG } from './builtinSkillCatalog';
import {
  inferSkillCategory,
  isSkillCategoryId,
  type SkillCategoryId,
} from './skillCategories';

export interface LocalizedSkillEntry {
  displayName: string;
  summary: string;
  whenToUse?: string;
  examplePrompts?: string[];
  category?: SkillCategoryId;
  locale: string;
  sourceHash: string;
  source: 'ai' | 'user';
  updatedAt: number;
}

export interface SkillUsageRecord {
  count: number;
  lastUsedAt: number;
  lastSkillName: string;
}

export interface ResolvableSkillInput {
  key?: string;
  name: string;
  dirName?: string;
  description?: string;
  groupKey?: string | null;
}

export interface ResolvedSkillPresentation {
  identity: string;
  title: string;
  originalName: string;
  subtitleSlug?: string;
  summary: string;
  originalDescription: string;
  whenToUse?: string;
  examplePrompts: string[];
  category: SkillCategoryId;
  usage: SkillUsageRecord | null;
  isLocalized: boolean;
  localizationSource: 'user' | 'ai' | 'builtin' | 'original';
  needsLocalization: boolean;
  sourceHash: string;
}

interface PersistedSkillPresentationData {
  version: 1;
  localizedByIdentity: Record<string, LocalizedSkillEntry>;
  usageByIdentity: Record<string, SkillUsageRecord>;
}

const STORAGE_KEY = 'flint.skill_presentation.v1';

/**
 * Normalize a skill name/slug/key into a stable cross-source display identity.
 * Mirrors `skillDedupIdentity` so `browser-use`, `Browser Use`, and `browser_use` match.
 */
export function normalizeSkillIdentity(rawNameOrKey: string): string {
  const trimmed = rawNameOrKey.trim();
  if (!trimmed) return '';
  // If a full skill key (`user::source::path/to/skill`) was passed, extract the tail segment.
  const keyMatch = trimmed.match(/^(?:user|project)::[^:]+::(.+)$/);
  const base = keyMatch ? (keyMatch[1].split('/').pop() || keyMatch[1]) : trimmed;
  return base
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[-_\s]+/g, ' ')
    .trim();
}

/**
 * Lightweight deterministic hash for detecting when a skill's source text changed.
 */
export function buildSkillSourceHash(name: string, description?: string): string {
  const text = `${name.trim()}\n${(description ?? '').trim()}`;
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/**
 * Returns true if the text is predominantly Latin/ASCII and lacks CJK characters,
 * indicating it would benefit from Chinese localization when UI is in a Chinese locale.
 */
export function isLikelyEnglishText(text?: string | null): boolean {
  const trimmed = text?.trim() ?? '';
  if (!trimmed) return false;
  if (/[\u4e00-\u9fff]/.test(trimmed)) return false;
  return /[a-zA-Z]{2,}/.test(trimmed);
}

export function isChineseLocale(locale?: string | null): boolean {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('zh');
}

function readPersistedData(): PersistedSkillPresentationData {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return { version: 1, localizedByIdentity: {}, usageByIdentity: {} };
    }
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return { version: 1, localizedByIdentity: {}, usageByIdentity: {} };
    }
    const parsed = JSON.parse(raw) as Partial<PersistedSkillPresentationData>;
    if (!parsed || typeof parsed !== 'object') {
      return { version: 1, localizedByIdentity: {}, usageByIdentity: {} };
    }
    return {
      version: 1,
      localizedByIdentity:
        parsed.localizedByIdentity && typeof parsed.localizedByIdentity === 'object'
          ? parsed.localizedByIdentity
          : {},
      usageByIdentity:
        parsed.usageByIdentity && typeof parsed.usageByIdentity === 'object'
          ? parsed.usageByIdentity
          : {},
    };
  } catch {
    return { version: 1, localizedByIdentity: {}, usageByIdentity: {} };
  }
}

function persistData(
  localizedByIdentity: Record<string, LocalizedSkillEntry>,
  usageByIdentity: Record<string, SkillUsageRecord>,
): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return;
    }
    const payload: PersistedSkillPresentationData = {
      version: 1,
      localizedByIdentity,
      usageByIdentity,
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or restricted environment errors.
  }
}

export interface SkillPresentationState {
  localizedByIdentity: Record<string, LocalizedSkillEntry>;
  usageByIdentity: Record<string, SkillUsageRecord>;
  recordSkillUsage: (skillNameOrKey: string, usedAt?: number) => void;
  mergeAiLocalizations: (
    entries: Array<{
      identity: string;
      displayName: string;
      summary: string;
      whenToUse?: string;
      examplePrompts?: string[];
      category?: SkillCategoryId;
      locale: string;
      sourceHash: string;
    }>,
  ) => void;
  setUserOverride: (
    identity: string,
    override: {
      displayName: string;
      summary: string;
      whenToUse?: string;
      examplePrompts?: string[];
      category?: SkillCategoryId;
      locale: string;
      sourceHash: string;
    },
  ) => void;
  clearUserOverride: (identity: string) => void;
  resetAllForTest: () => void;
}

const initialPersisted = readPersistedData();

export const useSkillPresentationStore = create<SkillPresentationState>((set) => ({
  localizedByIdentity: initialPersisted.localizedByIdentity,
  usageByIdentity: initialPersisted.usageByIdentity,

  recordSkillUsage: (skillNameOrKey, usedAt = Date.now()) => {
    const identity = normalizeSkillIdentity(skillNameOrKey);
    if (!identity) return;
    set((state) => {
      const prev = state.usageByIdentity[identity];
      const nextUsage: Record<string, SkillUsageRecord> = {
        ...state.usageByIdentity,
        [identity]: {
          count: (prev?.count ?? 0) + 1,
          lastUsedAt: Math.max(prev?.lastUsedAt ?? 0, usedAt),
          lastSkillName: skillNameOrKey.trim(),
        },
      };
      persistData(state.localizedByIdentity, nextUsage);
      return { usageByIdentity: nextUsage };
    });
  },

  mergeAiLocalizations: (entries) => {
    if (entries.length === 0) return;
    set((state) => {
      let changed = false;
      const nextLocalized = { ...state.localizedByIdentity };
      const now = Date.now();
      for (const entry of entries) {
        const identity = normalizeSkillIdentity(entry.identity);
        if (!identity) continue;
        // Never overwrite an explicit user customization with AI output.
        if (nextLocalized[identity]?.source === 'user') continue;
        const displayName = entry.displayName.trim();
        const summary = entry.summary.trim();
        if (!displayName && !summary) continue;
        nextLocalized[identity] = {
          displayName: displayName || nextLocalized[identity]?.displayName || entry.identity,
          summary: summary || nextLocalized[identity]?.summary || '',
          whenToUse: entry.whenToUse?.trim() || undefined,
          examplePrompts: entry.examplePrompts
            ?.map((item) => item.trim())
            .filter(Boolean)
            .slice(0, 3),
          category: isSkillCategoryId(entry.category) ? entry.category : undefined,
          locale: entry.locale,
          sourceHash: entry.sourceHash,
          source: 'ai',
          updatedAt: now,
        };
        changed = true;
      }
      if (!changed) return state;
      persistData(nextLocalized, state.usageByIdentity);
      return { localizedByIdentity: nextLocalized };
    });
  },

  setUserOverride: (rawIdentity, override) => {
    const identity = normalizeSkillIdentity(rawIdentity);
    if (!identity) return;
    set((state) => {
      const nextLocalized: Record<string, LocalizedSkillEntry> = {
        ...state.localizedByIdentity,
        [identity]: {
          displayName: override.displayName.trim(),
          summary: override.summary.trim(),
          whenToUse: override.whenToUse?.trim() || undefined,
          examplePrompts: override.examplePrompts
            ?.map((item) => item.trim())
            .filter(Boolean)
            .slice(0, 3),
          category: isSkillCategoryId(override.category)
            ? override.category
            : state.localizedByIdentity[identity]?.category,
          locale: override.locale,
          sourceHash: override.sourceHash,
          source: 'user',
          updatedAt: Date.now(),
        },
      };
      persistData(nextLocalized, state.usageByIdentity);
      return { localizedByIdentity: nextLocalized };
    });
  },

  clearUserOverride: (rawIdentity) => {
    const identity = normalizeSkillIdentity(rawIdentity);
    if (!identity) return;
    set((state) => {
      if (!(identity in state.localizedByIdentity)) return state;
      const nextLocalized = { ...state.localizedByIdentity };
      delete nextLocalized[identity];
      persistData(nextLocalized, state.usageByIdentity);
      return { localizedByIdentity: nextLocalized };
    });
  },

  resetAllForTest: () => {
    persistData({}, {});
    set({ localizedByIdentity: {}, usageByIdentity: {} });
  },
}));

export function recordSkillUsage(skillNameOrKey: string, usedAt?: number): void {
  useSkillPresentationStore.getState().recordSkillUsage(skillNameOrKey, usedAt);
}

/**
 * Pure presentation resolver used by SkillCard, SkillsScene detail modal,
 * chat SkillDisplay, slash picker, and context picker.
 */
export function resolveSkillPresentation(
  skill: ResolvableSkillInput,
  locale: string | undefined,
  localizedByIdentity: Record<string, LocalizedSkillEntry>,
  usageByIdentity: Record<string, SkillUsageRecord>,
): ResolvedSkillPresentation {
  const originalName = skill.name?.trim() || skill.dirName?.trim() || skill.key || '';
  const originalDescription = skill.description?.trim() || '';
  const identity = normalizeSkillIdentity(originalName || skill.key || '');
  const sourceHash = buildSkillSourceHash(originalName, originalDescription);
  const usage = identity ? usageByIdentity[identity] ?? null : null;
  const wantZh = isChineseLocale(locale);
  const stored = identity ? localizedByIdentity[identity] : undefined;
  const curatedZh = wantZh && identity ? CURATED_ZH_SKILL_CATALOG[identity] : undefined;

  const fallbackCategory = inferSkillCategory(originalName, originalDescription, skill.groupKey);

  // 1. Explicit user override always wins when it has content.
  if (stored && stored.source === 'user' && (stored.displayName || stored.summary)) {
    const title = stored.displayName || originalName;
    const summary = stored.summary || curatedZh?.summary || originalDescription;
    const category = stored.category ?? curatedZh?.category ?? fallbackCategory;
    return {
      identity,
      title,
      originalName,
      subtitleSlug: title.toLowerCase() !== originalName.toLowerCase() ? originalName : undefined,
      summary,
      originalDescription,
      whenToUse: stored.whenToUse ?? curatedZh?.whenToUse,
      examplePrompts: stored.examplePrompts?.length
        ? stored.examplePrompts
        : (curatedZh?.examplePrompts ?? []),
      category,
      usage,
      isLocalized: true,
      localizationSource: 'user',
      needsLocalization: false,
      sourceHash,
    };
  }

  // 2. AI-localized entry matching locale family & source hash.
  if (
    wantZh
    && stored
    && stored.source === 'ai'
    && isChineseLocale(stored.locale)
    && stored.sourceHash === sourceHash
    && (stored.displayName || stored.summary)
  ) {
    const title = stored.displayName || originalName;
    const summary = stored.summary || originalDescription;
    const category = stored.category ?? curatedZh?.category ?? fallbackCategory;
    return {
      identity,
      title,
      originalName,
      subtitleSlug: title.toLowerCase() !== originalName.toLowerCase() ? originalName : undefined,
      summary,
      originalDescription,
      whenToUse: stored.whenToUse ?? curatedZh?.whenToUse,
      examplePrompts: stored.examplePrompts?.length
        ? stored.examplePrompts
        : (curatedZh?.examplePrompts ?? []),
      category,
      usage,
      isLocalized: true,
      localizationSource: 'ai',
      needsLocalization: false,
      sourceHash,
    };
  }

  // 3. Curated built-in Chinese catalog.
  if (curatedZh) {
    return {
      identity,
      title: curatedZh.displayName,
      originalName,
      subtitleSlug: curatedZh.displayName.toLowerCase() !== originalName.toLowerCase()
        ? originalName
        : undefined,
      summary: curatedZh.summary,
      originalDescription,
      whenToUse: curatedZh.whenToUse,
      examplePrompts: curatedZh.examplePrompts,
      category: curatedZh.category,
      usage,
      isLocalized: true,
      localizationSource: 'builtin',
      needsLocalization: false,
      sourceHash,
    };
  }

  // 4. Original fallback. Flag `needsLocalization` in zh locale if name or desc looks English.
  const needsLocalization = wantZh
    && (isLikelyEnglishText(originalName) || isLikelyEnglishText(originalDescription));

  return {
    identity,
    title: originalName,
    originalName,
    subtitleSlug: undefined,
    summary: originalDescription,
    originalDescription,
    whenToUse: undefined,
    examplePrompts: [],
    category: fallbackCategory,
    usage,
    isLocalized: false,
    localizationSource: 'original',
    needsLocalization,
    sourceHash,
  };
}
