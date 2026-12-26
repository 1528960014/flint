import { daemonSdk } from '@/daemon-sdk';
import type { WorkspaceScopeInput } from '@/domains/stores/orchestrationStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { marketCopy } from './skillMarketCopy';

const copy = () => marketCopy[useSettingsConfigStore.getState().locale];

export type InstallLevel = 'user' | 'project';
export interface SkillReceipt {
  key: string; level: InstallLevel; name: string; sourceSlot: string; sourceLabel?: string;
  isBuiltin: boolean; installationId?: string; installationSource?: string; importOrigin?: { importId: string };
}
export interface Inventory { skills: SkillReceipt[]; safeRemoval: boolean }
export interface MarketItem {
  installId: string;
  name: string;
  source: string;
  description: string;
  marketName?: string;
  sourceId?: string;
  url?: string;
}
export interface MarketSource { id: string; name: string }
export interface MarketResults { skills: MarketItem[]; sourceErrors: string[]; sources?: MarketSource[] }
export interface SearchMarketOptions { signal?: AbortSignal; sourceId?: string }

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
  const sourceId = options instanceof AbortSignal ? undefined : options?.sourceId?.trim();
  if (sourceId === '') throw new Error(copy().missingSource);
  const trimmed = query.trim();
  const results = await daemonSdk.rpc.invoke<MarketResults>(
    trimmed ? 'search_skill_market' : 'list_skill_market',
    { request: { query: trimmed, limit: 36, includeDiagnostics: true, ...(sourceId ? { sourceId } : {}) } },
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
