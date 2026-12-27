import { invokePrepared } from './invokePrepared';
import { workspaceScopedRequest } from './legacyWorkspaceCompatibility';
 

import {
  describeConfigV2,
  getConfigHealthV2,
  patchConfigV2,
  secretClearV2,
  secretSetV2,
  secretStatusV2,
  type ConfigPatchRequest,
} from './ConfigV2API';
export type {
  ConfigDescriptorV2,
  ConfigHealthReportV2,
  ConfigPatchErrorItem,
  ConfigPatchOp,
  ConfigPatchRequest,
  ConfigPatchResponse,
  SecretStateV2,
  SecretStatusV2,
  SecretStorageV2,
} from './ConfigV2API';
import { api } from './ApiClient';
import { createTauriCommandError } from '../errors/TauriCommandError';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import type {
  AgentProfileConfigItem,
  DiagnosticsBundleInfo,
  GlobalSkillSettings,
  ModeSkillInfo,
  RuntimeLoggingInfo,
  ConfigValidationResult,
  SkillInfo,
  SkillScanReport,
  SkillLevel,
  SkillMarketBoard,
  SkillMarketCategoriesResponse,
  SkillMarketCollectionsResponse,
  SkillMarketDetail,
  SkillMarketDownloadResult,
  SkillMarketItem,
  SkillMarketResults,
  SkillValidationResult,
} from '../../config/types';

export interface SkillMarketQueryParams {
  query?: string;
  limit?: number;
  sourceId?: string;
  category?: string;
  subCategory?: string;
  sort?: SkillMarketBoard;
  tag?: string;
  featured?: boolean;
  page?: number;
}
export interface GetSkillConfigsParams {
  forceRefresh?: boolean;
  workspaceId?: string;
}

function normalizeSkillScanReport<T>(response: T[] | Omit<SkillScanReport<T>, 'diagnosticsAvailable'>): SkillScanReport<T> {
  if (Array.isArray(response)) {
    return { skills: response, diagnostics: [], diagnosticsAvailable: false };
  }
  if (!response || !Array.isArray(response.skills) || !Array.isArray(response.diagnostics)) {
    throw new Error('Invalid Skill discovery response');
  }
  return { ...response, diagnosticsAvailable: true };
}

export interface GetModeSkillConfigsParams {
  modeId: string;
  forceRefresh?: boolean;
  workspaceId?: string;
  summaryModeIds?: string[];
}

export interface SetGlobalSkillDisabledParams {
  workspaceId?: string;
  skillKey: string;
  disabled: boolean;
}

export interface SetModeSkillDisabledParams {
  modeId: string;
  skillKey: string;
  disabled: boolean;
  workspaceId?: string;
}

export interface ReplaceModeSkillSelectionParams {
  modeId: string;
  enabledSkillKeys: string[];
  workspaceId?: string;
}

export interface ResetModeSkillSelectionParams {
  modeId: string;
  workspaceId?: string;
}

export interface AddSkillParams {
  expectedSourceFingerprint?: string;
  targetName?: string;
  sourceKey?: string;
  sourcePath: string;
  level: SkillLevel;
  workspaceId?: string;
}

export interface DeleteSkillParams {
  expectedImportId?: string;
  skillKey: string;
  workspaceId?: string;
}

export interface WebSearchCredentialStatus {
  provider: string;
  configured: boolean;
}

export interface DecisionModelCredentialStatus {
  configured: boolean;
}

export interface DownloadSkillMarketParams {
  packageId: string;
  level?: SkillLevel;
  workspaceId?: string;
}

export interface LocalizeSkillInput {
  identity: string;
  name: string;
  description: string;
}

export interface LocalizeSkillsMetadataParams {
  skills: LocalizeSkillInput[];
  targetLocale?: string;
  modelId?: string;
}

export interface LocalizedSkillMetadataItem {
  identity: string;
  displayName: string;
  summary: string;
  whenToUse?: string;
  examplePrompts?: string[];
  category?: string;
}

export interface LocalizeSkillsMetadataResult {
  items: LocalizedSkillMetadataItem[];
  locale: string;
}

const SKILL_CONFIG_REQUEST_TIMEOUT_MS = 60_000;

function isMissingConfigPath(error: unknown, path: string): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  const quoted = `'${path.toLowerCase()}'`;
  return message.includes(`config path not found: ${quoted}`)
    || message.includes(`not found: config path ${quoted} not found`);
}

function isSensitiveErrorKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (
    lower === 'keyboard'
    || lower === 'hotkey'
    || lower === 'hotkeys'
    || lower === 'keyword'
    || lower === 'keywords'
    || lower === 'keybinding'
    || lower === 'keybindings'
  ) {
    return false;
  }
  const compact = lower.replace(/_/g, '');
  return compact === 'customheaders'
    || lower.includes('secret')
    || lower.includes('token')
    || lower.includes('password')
    || lower.includes('passphrase')
    || lower.includes('credential')
    || lower.includes('authorization')
    || lower.includes('bearer')
    || lower.includes('cookie')
    || lower.includes('api_key')
    || lower.includes('apikey')
    || lower.includes('webhook')
    || (lower.includes('key')
      && !lower.includes('keyboard')
      && !lower.includes('hotkey')
      && !lower.includes('keyword')
      && !lower.includes('keybinding'));
}

function redactConfigValueForError(path: string, value: unknown): unknown {
  if (path === 'app.skill_market' || path.split('.').some(seg => seg && isSensitiveErrorKey(seg))) {
    return '[redacted]';
  }
  if (Array.isArray(value)) {
    return value.map(item => redactConfigValueForError('', item));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = isSensitiveErrorKey(k) ? '[redacted]' : redactConfigValueForError('', v);
    }
    return out;
  }
  return value;
}

export class ConfigAPI {
   
  async getConfig(path?: string, options?: { skipRetryOnNotFound?: boolean; onMissing?: () => unknown }): Promise<any> {
    try {
      
      const shouldSkipRetry = options?.skipRetryOnNotFound ?? false;
      
      return await api.invoke('get_config', 
        {
          request: path
            ? { path, skipRetryOnNotFound: shouldSkipRetry }
            : { skipRetryOnNotFound: shouldSkipRetry },
        },
        shouldSkipRetry ? { retries: 0 } : undefined
      );
    } catch (error) {
      if (path && isMissingConfigPath(error, path)) {
        return options?.onMissing?.();
      }
      throw createTauriCommandError('get_config', error, { path });
    }
  }

  async getConfigs(
    paths: string[],
    options?: { skipRetryOnNotFound?: boolean }
  ): Promise<Record<string, any>> {
    const scope = getActiveSurfaceScope();
    const uniquePaths = Array.from(new Set(paths));
    if (uniquePaths.length === 0) {
      return {};
    }

    const shouldSkipRetry = options?.skipRetryOnNotFound ?? false;

    try {
      const configs = await api.invoke<Record<string, any>>('get_configs', {
        request: {
          paths: uniquePaths,
          skipRetryOnNotFound: shouldSkipRetry,
        },
      });
      scope.assertCurrent('read configuration batch');
      return configs;
    } catch (error) {
      scope.assertCurrent('retry configuration batch');
      // Older hosts fail the whole batch for an absent optional key. Reuse
      // that result, then keep the remaining keys in a single batch request.
      const missingPath = uniquePaths.find(path => isMissingConfigPath(error, path));
      if (missingPath) {
        return {
          ...await this.getConfigs(uniquePaths.filter(path => path !== missingPath), options),
          [missingPath]: undefined,
        };
      }
      const entries = await Promise.all(
        uniquePaths.map(async (path) => [
          path,
          await this.getConfig(path, options),
        ] as const)
      );
      scope.assertCurrent('read legacy configuration batch');
      return Object.fromEntries(entries);
    }
  }

   
  async setConfig(path: string, value: any, options?: { expectedModels: unknown }): Promise<void> {
    try {
      await api.invoke('set_config', { 
        request: { path, value, ...options }
      });
    } catch (error) {
      throw createTauriCommandError('set_config', error, {
        path,
        value: redactConfigValueForError(path, value),
      });
    }
  }

  async patchConfig(request: ConfigPatchRequest) {
    return await patchConfigV2(request);
  }

  async describeConfig() {
    return await describeConfigV2();
  }

  async getConfigHealth() {
    return await getConfigHealthV2();
  }

  async secretStatus(key: string) {
    return await secretStatusV2(key);
  }

  async secretSet(key: string, value: string) {
    return await secretSetV2(key, value);
  }

  async secretClear(key: string) {
    return await secretClearV2(key);
  }

  async getWebSearchCredentialStatus(provider: string): Promise<WebSearchCredentialStatus> {
    try {
      return await api.invoke('get_web_search_credential_status', {
        request: { provider },
      });
    } catch (error) {
      throw createTauriCommandError('get_web_search_credential_status', error, { provider });
    }
  }

  async saveWebSearchCredential(
    provider: string,
    secret: string,
  ): Promise<WebSearchCredentialStatus> {
    try {
      return await api.invoke('save_web_search_credential', {
        request: { provider, secret },
      });
    } catch (error) {
      throw createTauriCommandError('save_web_search_credential', error, {
        provider,
        secret: secret ? '[redacted]' : '',
      });
    }
  }

  async clearWebSearchCredential(provider: string): Promise<WebSearchCredentialStatus> {
    try {
      return await api.invoke('clear_web_search_credential', {
        request: { provider },
      });
    } catch (error) {
      throw createTauriCommandError('clear_web_search_credential', error, { provider });
    }
  }

  async getDecisionModelCredentialStatus(): Promise<DecisionModelCredentialStatus> {
    try {
      return await api.invoke('get_decision_model_credential_status', { request: {} });
    } catch (error) {
      throw createTauriCommandError('get_decision_model_credential_status', error);
    }
  }

  async saveDecisionModelCredential(secret: string): Promise<DecisionModelCredentialStatus> {
    try {
      return await api.invoke('save_decision_model_credential', { request: { secret } });
    } catch (error) {
      throw createTauriCommandError('save_decision_model_credential', error, {
        secret: secret ? '[redacted]' : '',
      });
    }
  }

  async clearDecisionModelCredential(): Promise<DecisionModelCredentialStatus> {
    try {
      return await api.invoke('clear_decision_model_credential', { request: {} });
    } catch (error) {
      throw createTauriCommandError('clear_decision_model_credential', error);
    }
  }

  async validateConfig(): Promise<ConfigValidationResult> {
    try {
      return await api.invoke('validate_config');
    } catch (error) {
      throw createTauriCommandError('validate_config', error);
    }
  }

   
  async resetConfig(path?: string): Promise<void> {
    try {
      await api.invoke('reset_config', { 
        request: path ? { path } : {} 
      });
    } catch (error) {
      throw createTauriCommandError('reset_config', error, { path });
    }
  }

   
  async exportConfig(): Promise<any> {
    try {
      return await api.invoke('export_config', { 
        request: {} 
      });
    } catch (error) {
      throw createTauriCommandError('export_config', error);
    }
  }

   
  async importConfig(configData: any): Promise<void> {
    try {
      const result = await api.invoke<{ success: boolean; errors: string[] }>('import_config', {
        request: { configData } 
      });
      if (!result?.success) {
        throw new Error(result?.errors?.join('; ') || 'Configuration import was not confirmed');
      }
    } catch (error) {
      // Imported documents can contain credentials; never attach them to errors.
      throw createTauriCommandError('import_config', error);
    }
  }

   
  async reloadConfig(): Promise<void> {
    try {
      await api.invoke('reload_config', { 
        request: {} 
      });
    } catch (error) {
      throw createTauriCommandError('reload_config', error);
    }
  }

  async getRuntimeLoggingInfo(): Promise<RuntimeLoggingInfo> {
    try {
      return await api.invoke('get_runtime_logging_info', {
        request: {},
      });
    } catch (error) {
      throw createTauriCommandError('get_runtime_logging_info', error);
    }
  }

  async exportDiagnosticsBundle(): Promise<DiagnosticsBundleInfo> {
    try {
      return await api.invoke('export_diagnostics_bundle', {
        request: {},
      });
    } catch (error) {
      throw createTauriCommandError('export_diagnostics_bundle', error);
    }
  }

   
  async getModelConfigs(): Promise<any[]> {
    try {
      return await api.invoke('get_model_configs', { 
        request: {} 
      });
    } catch (error) {
      throw createTauriCommandError('get_model_configs', error);
    }
  }

  

   
  async getAgentProfileConfigs(): Promise<Record<string, AgentProfileConfigItem>> {
    try {
      return await api.invoke<Record<string, AgentProfileConfigItem>>('get_agent_profile_configs');
    } catch (error) {
      throw createTauriCommandError('get_agent_profile_configs', error);
    }
  }

  async getAgentProfileConfig(agentId: string): Promise<AgentProfileConfigItem> {
    try {
      return await api.invoke<AgentProfileConfigItem>('get_agent_profile_config', { agentId });
    } catch (error) {
      throw createTauriCommandError('get_agent_profile_config', error, { agentId });
    }
  }

  async setAgentProfileConfig(agentId: string, config: any): Promise<string> {
    try {
      return await api.invoke('set_agent_profile_config', { agentId, config });
    } catch (error) {
      throw createTauriCommandError('set_agent_profile_config', error, { agentId, config });
    }
  }

  async resetAgentProfileConfig(agentId: string): Promise<string> {
    try {
      return await api.invoke('reset_agent_profile_config', { agentId });
    } catch (error) {
      throw createTauriCommandError('reset_agent_profile_config', error, { agentId });
    }
  }

  async deleteSubagent(subagentId: string): Promise<void> {
    try {
      await api.invoke('delete_subagent', {
        request: { subagentId },
      });
    } catch (error) {
      throw createTauriCommandError('delete_subagent', error, { subagentId });
    }
  }

  

   
  async getSkillConfigs({
    forceRefresh,
    workspaceId,
  }: GetSkillConfigsParams = {}): Promise<SkillInfo[]> {
    try {
      return await invokePrepared(
        'get_skill_configs',
        async () => (await workspaceScopedRequest({ forceRefresh, workspaceId })),
        { timeout: SKILL_CONFIG_REQUEST_TIMEOUT_MS },
      );
    } catch (error) {
      throw createTauriCommandError('get_skill_configs', error, { forceRefresh, workspaceId });
    }
  }

   
  async getModeSkillConfigs({
    modeId,
    forceRefresh,
    workspaceId,
  }: GetModeSkillConfigsParams): Promise<ModeSkillInfo[]> {
    try {
      return await invokePrepared(
        'get_mode_skill_configs',
        async () => (await workspaceScopedRequest({ modeId, forceRefresh, workspaceId })),
        { timeout: SKILL_CONFIG_REQUEST_TIMEOUT_MS },
      );
    } catch (error) {
      throw createTauriCommandError('get_mode_skill_configs', error, { modeId, forceRefresh, workspaceId });
    }
  }

  async getSkillScanReport({ forceRefresh, workspaceId }: GetSkillConfigsParams = {}): Promise<SkillScanReport> {
    try {
      const response = await invokePrepared<SkillInfo[] | Omit<SkillScanReport, 'diagnosticsAvailable'>>(
        'get_skill_configs', async () => (await workspaceScopedRequest({ forceRefresh, workspaceId, includeDiagnostics: true })),
        { timeout: SKILL_CONFIG_REQUEST_TIMEOUT_MS },
      );
      return normalizeSkillScanReport(response);
    } catch (error) {
      throw createTauriCommandError('get_skill_configs', error, { forceRefresh, workspaceId });
    }
  }

  async getModeSkillScanReport({ modeId, forceRefresh, workspaceId, summaryModeIds }: GetModeSkillConfigsParams): Promise<SkillScanReport<ModeSkillInfo>> {
    try {
      const response = await invokePrepared<ModeSkillInfo[] | Omit<SkillScanReport<ModeSkillInfo>, 'diagnosticsAvailable'>>(
        'get_mode_skill_configs', async () => (await workspaceScopedRequest({ modeId, forceRefresh, workspaceId, includeDiagnostics: true, ...(summaryModeIds ? { summaryModeIds } : {}) })),
        { timeout: SKILL_CONFIG_REQUEST_TIMEOUT_MS },
      );
      return normalizeSkillScanReport(response);
    } catch (error) {
      throw createTauriCommandError('get_mode_skill_configs', error, { modeId, forceRefresh, workspaceId });
    }
  }

  async getModeSkillCounts(modeIds: string[], workspaceId?: string): Promise<Record<string, number>> {
    const scope = getActiveSurfaceScope();
    const ids = [...new Set(modeIds)];
    if (ids.length === 0) return {};
    const report = await this.getModeSkillScanReport({ modeId: ids[0], summaryModeIds: ids, workspaceId });
    scope.assertCurrent('Agent skill summaries');
    if (report.skillCountsVersion === 1) {
      const counts = report.enabledSkillCounts;
      if (!counts || ids.some(id => !Number.isSafeInteger(counts[id]) || counts[id] < 0)) {
        throw new Error('Invalid Agent skill count summary');
      }
      return counts;
    }
    // Legacy hosts still return the anchor mode's normal report. Its data is
    // usable, and the remaining reads keep cross-version behavior intact.
    const entries = await Promise.all(ids.map(async (id, index) => {
      const skills = index === 0 ? report.skills : await this.getModeSkillConfigs({ modeId: id, workspaceId });
      return [id, skills.filter(skill => skill.effectiveEnabled).length] as const;
    }));
    scope.assertCurrent('Agent skill summaries');
    return Object.fromEntries(entries);
  }

  async getGlobalSkillSettings(workspaceId?: string): Promise<GlobalSkillSettings> {
    try {
      return await invokePrepared('get_global_skill_settings', async () => (workspaceId !== undefined ? { request: await workspaceScopedRequest({ workspaceId }) } : undefined));
    } catch (error) {
      throw createTauriCommandError('get_global_skill_settings', error);
    }
  }

  async setGlobalSkillDisabled({
    workspaceId,
    skillKey,
    disabled,
  }: SetGlobalSkillDisabledParams): Promise<GlobalSkillSettings> {
    try {
      return await invokePrepared('set_global_skill_disabled', async () => ({
        request: await workspaceScopedRequest({ skillKey, disabled, workspaceId }),
      }));
    } catch (error) {
      throw createTauriCommandError('set_global_skill_disabled', error, { skillKey, disabled });
    }
  }

   
  async setModeSkillDisabled({
    modeId,
    skillKey,
    disabled,
    workspaceId,
  }: SetModeSkillDisabledParams): Promise<string> {
    try {
      return await invokePrepared('set_mode_skill_disabled', async () => (await workspaceScopedRequest({ modeId, skillKey, disabled, workspaceId })));
    } catch (error) {
      throw createTauriCommandError('set_mode_skill_disabled', error, { modeId, skillKey, disabled, workspaceId });
    }
  }

  async replaceModeSkillSelection({
    modeId,
    enabledSkillKeys,
    workspaceId,
  }: ReplaceModeSkillSelectionParams): Promise<string> {
    try {
      return await invokePrepared('replace_mode_skill_selection', async () => ({
        request: await workspaceScopedRequest({ modeId, enabledSkillKeys, workspaceId }),
      }));
    } catch (error) {
      throw createTauriCommandError('replace_mode_skill_selection', error, {
        modeId,
        enabledSkillKeys,
        workspaceId,
      });
    }
  }

  async resetModeSkillSelection({
    modeId,
    workspaceId,
  }: ResetModeSkillSelectionParams): Promise<string> {
    try {
      return await invokePrepared('reset_mode_skill_selection', async () => ({
        request: await workspaceScopedRequest({ modeId, workspaceId }),
      }));
    } catch (error) {
      throw createTauriCommandError('reset_mode_skill_selection', error, {
        modeId,
        workspaceId,
      });
    }
  }

   
  async validateSkillPath(path: string, source?: { sourceKey: string; workspaceId?: string }): Promise<SkillValidationResult> {
    try {
      return await invokePrepared('validate_skill_path', async () => (await workspaceScopedRequest({ path, ...source })));
    } catch (error) {
      throw createTauriCommandError('validate_skill_path', error, { path });
    }
  }

   
  async addSkill({
    expectedSourceFingerprint,
    targetName,
    sourceKey,
    sourcePath,
    level,
    workspaceId,
  }: AddSkillParams): Promise<string> {
    try {
      return await invokePrepared('add_skill', async () => (await workspaceScopedRequest({ sourcePath, level, workspaceId, ...(sourceKey ? { sourceKey } : {}), ...(targetName ? { targetName } : {}), ...(expectedSourceFingerprint !== undefined ? { expectedSourceFingerprint } : {}) })));
    } catch (error) {
      throw createTauriCommandError('add_skill', error, { sourcePath, level, workspaceId });
    }
  }

   
  async deleteSkill({
    expectedImportId,
    skillKey,
    workspaceId,
  }: DeleteSkillParams): Promise<string> {
    try {
      return await invokePrepared('delete_skill', async () => (await workspaceScopedRequest({ skillKey, workspaceId, ...(expectedImportId ? { expectedImportId } : {}) })));
    } catch (error) {
      throw createTauriCommandError('delete_skill', error, { skillKey, workspaceId });
    }
  }

  async listSkillMarket(query?: string, limit?: number): Promise<SkillMarketItem[]> {
    try {
      return await api.invoke('list_skill_market', {
        request: { query, limit }
      });
    } catch (error) {
      throw createTauriCommandError('list_skill_market', error, { query, limit });
    }
  }

  async searchSkillMarket(query: string, limit?: number): Promise<SkillMarketItem[]> {
    try {
      return await api.invoke('search_skill_market', {
        request: { query, limit }
      });
    } catch (error) {
      throw createTauriCommandError('search_skill_market', error, { query, limit });
    }
  }

  async querySkillMarkets(query?: string, limit?: number): Promise<SkillMarketResults> {
    const command = query?.trim() ? 'search_skill_market' : 'list_skill_market';
    try {
      const result = await api.invoke<SkillMarketResults | SkillMarketItem[]>(command, {
        request: { query, limit, includeDiagnostics: true },
      });
      // Older hosts ignore the additive request flag and return the original array.
      if (Array.isArray(result)) return { skills: result, sourceErrors: [] };
      if (!result || !Array.isArray(result.skills) || !Array.isArray(result.sourceErrors)) {
        throw new Error('Invalid marketplace response');
      }
      return result;
    } catch (error) {
      throw createTauriCommandError(command, error, { query, limit });
    }
  }

  async querySkillMarketsFiltered(params: SkillMarketQueryParams): Promise<SkillMarketResults> {
    const trimmedQuery = params.query?.trim() || undefined;
    const command = trimmedQuery ? 'search_skill_market' : 'list_skill_market';
    const request: Record<string, unknown> = {
      query: trimmedQuery,
      limit: params.limit ?? 36,
      includeDiagnostics: true,
    };
    const sourceId = params.sourceId?.trim();
    if (sourceId) request.sourceId = sourceId;
    if (params.category && params.category !== 'all') request.category = params.category;
    if (params.subCategory && params.subCategory !== 'all') request.subCategory = params.subCategory;
    if (params.tag?.trim()) request.tag = params.tag.trim();
    if (params.sort && params.sort !== 'hot') request.sort = params.sort;
    if (params.featured) request.featured = true;
    if (typeof params.page === 'number' && params.page > 0) request.page = params.page;
    try {
      const result = await api.invoke<SkillMarketResults | SkillMarketItem[]>(command, { request });
      if (Array.isArray(result)) return { skills: result, sourceErrors: [] };
      if (!result || !Array.isArray(result.skills) || !Array.isArray(result.sourceErrors)) {
        throw new Error('Invalid marketplace response');
      }
      return result;
    } catch (error) {
      throw createTauriCommandError(command, error, request);
    }
  }

  async getSkillMarketCategories(sourceId?: string): Promise<SkillMarketCategoriesResponse | null> {
    const trimmedSource = sourceId?.trim();
    try {
      const res = await api.invoke<SkillMarketCategoriesResponse>('get_skill_market_categories', {
        request: trimmedSource ? { sourceId: trimmedSource } : {},
      });
      if (!res || !Array.isArray(res.categories)) return null;
      return {
        ...res,
        hotTags: Array.isArray(res.hotTags) ? res.hotTags : [],
      };
    } catch {
      return null;
    }
  }

  async getSkillMarketCollections(sourceId?: string): Promise<SkillMarketCollectionsResponse | null> {
    const trimmedSource = sourceId?.trim();
    try {
      const res = await api.invoke<SkillMarketCollectionsResponse>('get_skill_market_collections', {
        request: trimmedSource ? { sourceId: trimmedSource } : {},
      });
      if (!res || !Array.isArray(res.collections)) return null;
      return res;
    } catch {
      return null;
    }
  }

  async getSkillMarketDetail(installId: string): Promise<SkillMarketDetail | null> {
    try {
      const res = await api.invoke<SkillMarketDetail>('get_skill_market_detail', {
        request: { installId },
      });
      return res && typeof res === 'object' ? res : null;
    } catch {
      return null;
    }
  }

  async downloadSkillMarket({
    packageId,
    level = 'project',
    workspaceId,
  }: DownloadSkillMarketParams): Promise<SkillMarketDownloadResult> {
    try {
      return await invokePrepared('download_skill_market', async () => ({
        request: await workspaceScopedRequest({ package: packageId, level, workspaceId })
      }));
    } catch (error) {
      throw createTauriCommandError('download_skill_market', error, {
        package: packageId,
        level,
        workspaceId,
      });
    }
  }

  async localizeSkillsMetadata({
    skills,
    targetLocale,
    modelId,
  }: LocalizeSkillsMetadataParams): Promise<LocalizeSkillsMetadataResult> {
    try {
      return await api.invoke<LocalizeSkillsMetadataResult>(
        'localize_skills_metadata',
        {
          request: {
            skills,
            targetLocale,
            modelId,
          },
        },
        { timeout: 80_000, retries: 0 },
      );
    } catch (error) {
      throw createTauriCommandError('localize_skills_metadata', error, {
        count: skills.length,
        targetLocale,
      });
    }
  }
}


export const configAPI = new ConfigAPI();
