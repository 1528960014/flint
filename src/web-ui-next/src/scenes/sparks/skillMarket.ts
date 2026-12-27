import { daemonSdk } from '@/daemon-sdk';
import type { WorkspaceScopeInput } from '@/domains/stores/orchestrationStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { marketCopy } from './skillMarketCopy';

const copy = () => marketCopy[useSettingsConfigStore.getState().locale];

export type InstallLevel = 'user' | 'project';
export type MarketBoard = 'hot' | 'featured' | 'stars' | 'relevance';

export interface SkillReceipt {
  key: string; level: InstallLevel; name: string; sourceSlot: string; sourceLabel?: string;
  isBuiltin: boolean; installationId?: string; installationSource?: string; importOrigin?: { importId: string };
}
export interface Inventory { skills: SkillReceipt[]; safeRemoval: boolean }

export interface MarketGuide {
  oneLiner?: string;
  whenToUse?: string[];
  highlights?: string[];
  quickStart?: string[];
  samplePrompt?: string;
}

export interface MarketItem {
  installId: string;
  name: string;
  source: string;
  description: string;
  marketName?: string;
  sourceId?: string;
  url?: string;
  installs?: number;
  oneLiner?: string;
  summaryZh?: string;
  author?: string;
  repo?: string;
  stars?: number;
  featured?: boolean;
  globalRank?: number;
  categoryRank?: number;
  featuredRank?: number;
  rankTier?: string;
  primaryCategory?: string;
  primaryCategoryName?: string;
  subCategory?: string;
  subCategoryName?: string;
  useCaseTags?: string[];
  installCmd?: string;
  boardRank?: number;
}

export interface MarketSubCategory {
  code: string;
  name: string;
  count: number;
}

export interface MarketCategoryTopSkill {
  slug: string;
  displayName: string;
  oneLiner?: string;
  stars?: number;
  globalRank?: number;
  categoryRank?: number;
  featured?: boolean;
}

export interface MarketCategory {
  code: string;
  name: string;
  enName?: string;
  icon?: string;
  color?: string;
  desc?: string;
  count: number;
  featuredCount?: number;
  staticCount?: number;
  subCategories?: MarketSubCategory[];
  topSkills?: MarketCategoryTopSkill[];
}

export interface MarketHotTag {
  tag: string;
  count: number;
}

export interface MarketCategoriesResponse {
  version?: string;
  stats?: {
    total?: number;
    featured?: number;
    primaryCategories?: number;
    subCategories?: number;
    staticPages?: number;
  };
  categories: MarketCategory[];
  hotTags: MarketHotTag[];
}

export interface MarketRelatedSkill {
  slug: string;
  displayName: string;
  author?: string;
  stars?: number;
  categoryRank?: number;
  primaryCategoryName?: string;
  oneLiner?: string;
}

export interface MarketSkillDetail {
  slug: string;
  displayName: string;
  author?: string;
  repo?: string;
  branch?: string;
  skillPath?: string;
  stars?: number;
  featured?: boolean;
  globalRank?: number;
  categoryRank?: number;
  featuredRank?: number | null;
  primaryCategory?: string;
  primaryCategoryName?: string;
  subCategoryName?: string;
  useCaseTags?: string[];
  oneLiner?: string;
  summaryZh?: string;
  summaryEn?: string;
  guide?: MarketGuide;
  installCmd?: string;
  detailUrl?: string;
  githubUrl?: string;
  relatedSkills?: MarketRelatedSkill[];
}

export interface MarketCollectionSkill {
  slug: string;
  displayName: string;
  oneLiner?: string;
  summaryZh?: string;
  author?: string;
  repo?: string;
  stars?: number;
  featured?: boolean;
  globalRank?: number;
  categoryRank?: number;
  primaryCategory?: string;
  primaryCategoryName?: string;
  useCaseTags?: string[];
  detailUrl?: string;
  installCmd?: string;
}

export interface MarketCollection {
  id: string;
  name: string;
  badge?: string;
  color?: string;
  desc?: string;
  count: number;
  skills: MarketCollectionSkill[];
}

export interface MarketCollectionsResponse {
  version?: string;
  collections: MarketCollection[];
}

export interface MarketSource { id: string; name: string }
export interface MarketResults {
  skills: MarketItem[];
  sourceErrors: string[];
  sources?: MarketSource[];
  total?: number;
  page?: number;
  hasMore?: boolean;
}
export interface SearchMarketOptions {
  signal?: AbortSignal;
  sourceId?: string;
  category?: string;
  subCategory?: string;
  sort?: MarketBoard;
  tag?: string;
  featured?: boolean;
  page?: number;
}

function scopeArgs(scope: WorkspaceScopeInput) {
  return {
    ...(scope.workspacePath ? { workspacePath: scope.workspacePath } : {}),
    ...(scope.workspaceId ? { workspaceId: scope.workspaceId } : {}),
  };
}
export async function readInventory(scope: WorkspaceScopeInput, signal?: AbortSignal): Promise<Inventory> {
  const res = await daemonSdk.rpc.invoke<{ skills: SkillReceipt[]; importOperationsVersion?: number } | SkillReceipt[]>(
    'get_skill_configs', { request: { ...scopeArgs(scope), includeDiagnostics: true } }, { idempotent: true, signal });
  const skills = Array.isArray(res) ? res : res?.skills;
  if (!Array.isArray(skills) || !skills.every(s => typeof s?.key === 'string')) throw new Error(copy().invalidInventory);
  return { skills, safeRemoval: !Array.isArray(res) && (res.importOperationsVersion ?? 0) >= 3 };
}

export async function searchMarket(
  query: string,
  options?: AbortSignal | SearchMarketOptions,
): Promise<MarketResults> {
  const signal = options instanceof AbortSignal ? options : options?.signal;
  const opts: SearchMarketOptions = options instanceof AbortSignal ? {} : (options ?? {});
  const sourceId = opts.sourceId?.trim();
  if (sourceId === '') throw new Error(copy().missingSource);
  const trimmed = query.trim();
  const category = opts.category?.trim();
  const subCategory = opts.subCategory?.trim();
  const tag = opts.tag?.trim();
  const sort = opts.sort;
  const featured = opts.featured;
  const page = opts.page;

  const request: Record<string, unknown> = {
    query: trimmed,
    limit: 36,
    includeDiagnostics: true,
    ...(sourceId ? { sourceId } : {}),
    ...(category && category !== 'all' ? { category } : {}),
    ...(subCategory && subCategory !== 'all' ? { subCategory } : {}),
    ...(tag ? { tag } : {}),
    ...(sort && sort !== 'hot' ? { sort } : {}),
    ...(featured ? { featured: true } : {}),
    ...(typeof page === 'number' && page > 0 ? { page } : {}),
  };

  const results = await daemonSdk.rpc.invoke<MarketResults>(
    trimmed ? 'search_skill_market' : 'list_skill_market',
    { request },
    { idempotent: true, timeoutTier: 'heavy', signal },
  );
  if (!Array.isArray(results?.skills) || !results.skills.every(s =>
    typeof s?.installId === 'string' && typeof s.name === 'string' && typeof s.source === 'string' &&
    typeof s.description === 'string' && [s.sourceId, s.marketName, s.url].every(v => v == null || typeof v === 'string')) ||
    !Array.isArray(results.sourceErrors) || !results.sourceErrors.every(s => typeof s === 'string') ||
    (results.sources != null && (!Array.isArray(results.sources) || !results.sources.every(s =>
      typeof s?.id === 'string' && typeof s.name === 'string')))) throw new Error(copy().invalid);
  return results;
}

export async function fetchMarketCategories(sourceId?: string, signal?: AbortSignal): Promise<MarketCategoriesResponse | null> {
  const trimmedSource = sourceId?.trim();
  if (sourceId !== undefined && !trimmedSource) return null;
  try {
    const res = await daemonSdk.rpc.invoke<MarketCategoriesResponse>(
      'get_skill_market_categories',
      { request: trimmedSource ? { sourceId: trimmedSource } : {} },
      { idempotent: true, timeoutTier: 'heavy', signal },
    );
    if (!res || !Array.isArray(res.categories)) return null;
    return {
      ...res,
      hotTags: Array.isArray(res.hotTags) ? res.hotTags : [],
    };
  } catch {
    return null;
  }
}

export async function fetchMarketCollections(sourceId?: string, signal?: AbortSignal): Promise<MarketCollectionsResponse | null> {
  const trimmedSource = sourceId?.trim();
  if (sourceId !== undefined && !trimmedSource) return null;
  try {
    const res = await daemonSdk.rpc.invoke<MarketCollectionsResponse>(
      'get_skill_market_collections',
      { request: trimmedSource ? { sourceId: trimmedSource } : {} },
      { idempotent: true, timeoutTier: 'heavy', signal },
    );
    if (!res || !Array.isArray(res.collections)) return null;
    return res;
  } catch {
    return null;
  }
}

export const FAVORITES_STORAGE_KEY = 'flint.skillMarket.favorites.v1';

export function readFavoriteSkillItems(): MarketItem[] {
  try {
    const raw = window.localStorage?.getItem(FAVORITES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is MarketItem =>
          !!x && typeof x.installId === 'string' && qualifiedId(x.installId) &&
          typeof x.name === 'string' && typeof x.source === 'string' && typeof x.description === 'string')
      : [];
  } catch {
    return [];
  }
}

export function writeFavoriteSkillItems(items: MarketItem[]): void {
  try {
    window.localStorage?.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(items.slice(0, 120)));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export async function fetchMarketDetail(installId: string, signal?: AbortSignal): Promise<MarketSkillDetail | null> {
  if (!installId.startsWith('skillhub:') || !qualifiedId(installId)) return null;
  try {
    const res = await daemonSdk.rpc.invoke<MarketSkillDetail>(
      'get_skill_market_detail',
      { request: { installId } },
      { idempotent: true, timeoutTier: 'heavy', signal },
    );
    return res && typeof res === 'object' ? res : null;
  } catch {
    return null;
  }
}

export function formatStars(n?: number): string {
  const num = Number(n ?? 0);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(num);
}

function marketBase(id: string): URL | null {
  const match = /^(?:skillhub|skills-sh):([^#]+)#([^#?\\\s]+)$/.exec(id);
  const base = match && safeMarketUrl(match[1]);
  return base ? new URL(base) : null;
}

export function safeMarketUrl(raw?: string, installId?: string): string | null {
  if (typeof raw !== 'string' || !raw.trim() || /[\\\s?#]|%(?:2e|2f|5c|25)/i.test(raw)) return null;
  try {
    const parsed = new URL(raw);
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;
    if (installId !== undefined) {
      const base = marketBase(installId);
      if (!base || base.origin !== parsed.origin || !parsed.pathname.startsWith(`${base.pathname.replace(/\/+$/, '')}/`)) return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export function safeGithubUrl(raw?: string): string | null {
  if (typeof raw !== 'string' || !raw.trim() || /[\\\s?#]|%(?:2e|2f|5c|25)/i.test(raw)) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.origin !== 'https://github.com' ||
        parsed.username || parsed.password) return null;
    if (!/^\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._~:/@!$&'()*+,;=-]*)?$/.test(parsed.pathname)) {
      return null;
    }
    if (parsed.pathname.split('/').some(seg => seg === '.' || seg === '..')) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export const qualifiedId = (id: string) => marketBase(id) !== null;
export function canRemove(row: SkillReceipt | undefined, safeRemoval: boolean): row is SkillReceipt {
  return !!row && safeRemoval && row.isBuiltin === false && row.sourceSlot === 'openbitfun' &&
    !!(row.installationId || row.importOrigin?.importId);
}
export async function installSkill(item: MarketItem, level: InstallLevel, scope: WorkspaceScopeInput) {
  if (!qualifiedId(item.installId)) throw new Error(copy().missingSource);
  if (level === 'project' && !(scope.workspaceId || scope.workspacePath)) throw new Error(copy().missingProject);
  const receipt = await daemonSdk.rpc.invoke<{ package: string; level: string; installedSkills: string[] }>('download_skill_market',
    { request: { packageId: item.installId, level, ...(level === 'project' ? scopeArgs(scope) : {}) } }, { timeoutTier: 'long' });
  if (receipt?.package !== item.installId || receipt.level !== level || !Array.isArray(receipt.installedSkills) ||
      !receipt.installedSkills.length || !receipt.installedSkills.every(name => typeof name === 'string' && name.trim())) {
    const error = new Error(copy().invalidReceipt);
    error.name = 'InvalidSkillReceipt';
    throw error;
  }
}
export async function removeSkill(target: SkillReceipt, scope: WorkspaceScopeInput) {
  // Do not let an old confirmation remove a replacement with the same display key.
  const latest = await readInventory(scope);
  const row = latest.skills.find(s => s.key === target.key);
  if (!canRemove(row, latest.safeRemoval) || row.level !== target.level || row.installationId !== target.installationId ||
      row.importOrigin?.importId !== target.importOrigin?.importId) throw new Error(copy().changed);
  await daemonSdk.rpc.invoke('delete_skill', { request: { ...scopeArgs(scope), skillKey: row.key,
    ...(row.importOrigin ? { expectedImportId: row.importOrigin.importId } : {}) } }, { timeoutTier: 'heavy' });
}
