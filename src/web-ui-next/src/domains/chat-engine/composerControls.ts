import { useChatStreamStore } from '../stores/chatStreamStore';
import { parseContextUsage } from './contextUsage';
import { daemonSdk, type AcpSessionOptions, type ChatModelCatalog, type ModelConfigSummary, type SessionScope } from '@/daemon-sdk';
import type { ServiceTier } from './composerDraft';
import { asRecord, readStr } from './streamEventParsers';

export interface Choice { value: string; label: string }
export interface ComposerModel extends ModelConfigSummary { efforts?: Choice[]; primary?: boolean }
type ControlSdk = Pick<typeof daemonSdk, 'chat' | 'rpc' | 'acp'>;

export function catalogModels(catalog: ChatModelCatalog): ComposerModel[] {
  return catalog.models.filter(m => !!m.id).map(m => {
    const presets = m.reasoning?.presets;
    const efforts = Array.isArray(presets) ? presets.flatMap(raw => {
      const p = asRecord(raw);
      const id = readStr(p, 'id');
      return id && !p?.disabled ? [{ value: id, label: readStr(p, 'label') ?? id }] : [];
    }) : [];
    return { id: m.id, name: m.name, modelName: m.model_name, provider: m.provider,
      enabled: m.enabled !== false, supportsVision: m.capabilities?.includes('vision'), supportsReasoning: !!efforts.length,
      efforts, primary: catalog.default_models?.primary === m.id, contextWindow: m.context_window };
  });
}

export async function readComposerModels(signal?: AbortSignal, sdk: Pick<ControlSdk, 'chat'> = daemonSdk) {
  // Older hosts only have get_model_configs; don't invent reasoning levels.
  try {
    const catalog = await sdk.chat.getModelCatalog(signal);
    if (Array.isArray(catalog?.models)) return catalogModels(catalog);
  } catch (error) {
    if (asRecord(error)?.kind !== 'METHOD_NOT_FOUND') throw error;
  }
  return sdk.chat.getModelConfigs(signal);
}

export async function loadHarnesses(workspacePath?: string | null, signal?: AbortSignal, sdk: Pick<ControlSdk, 'rpc'> = daemonSdk): Promise<Choice[]> {
  const presets = await sdk.rpc.invoke<{ id: string; name: string }[]>('flint_kernel_list_presets',
    workspacePath ? { workspacePath } : undefined, { timeoutTier: 'fast', idempotent: true, signal });
  if (!Array.isArray(presets)) throw new Error('未收到 Harness 预设目录');
  return presets.filter(p => typeof p?.id === 'string' && p.id).map(p => ({ value: p.id, label: p.name || p.id }));
}

export async function prepareKernelTurn(input: { sessionId: string; modelId?: string; mode?: string; reasoningEffort?: string; serviceTier?: ServiceTier } & SessionScope,
  sdk: Pick<ControlSdk, 'rpc'> = daemonSdk) {
  const { sessionId, modelId, mode: presetId, reasoningEffort, serviceTier, workspaceId, workspacePath } = input;
  const summary = await sdk.rpc.invoke<{ sessionId: string }>('ensure_coordinator_session', {
    request: { sessionId, workspaceId, workspacePath, modelId, presetId, reasoningEffort, serviceTier },
  }, { timeoutTier: 'long', idempotent: false });
  if (summary?.sessionId !== sessionId) throw new Error('未确认当前会话的模型档位');
}

export interface AcpTarget extends SessionScope { sessionId: string; clientId: string }
export async function loadAcpControls(target: AcpTarget, signal?: AbortSignal, observeOnly = true) {
  const before = useChatStreamStore.getState().sessionsById[target.sessionId]?.usage;
  const options = await daemonSdk.acp.getSessionOptions({ ...target, observeOnly }, signal);
  const usage = parseContextUsage({ usedTokens: options.contextUsage?.used, maxTokens: options.contextUsage?.size });
  if (!signal?.aborted && usage && useChatStreamStore.getState().sessionsById[target.sessionId]?.usage === before) {
    useChatStreamStore.getState().setSessionUsage(target.sessionId, usage);
  }
  return options;
}
export function setAcpControl(target: AcpTarget, id: string, next: boolean | string) {
  return daemonSdk.rpc.invoke<AcpSessionOptions>('set_acp_session_config_option', { request: {
    ...target, configId: id, value: { type: typeof next === 'boolean' ? 'boolean' : 'select', value: next },
  } }, { timeoutTier: 'long', idempotent: false });
}
export function setAcpModel(target: AcpTarget, modelId: string) {
  return daemonSdk.acp.setSessionModel({ ...target, modelId });
}
export function cancelAcpTurn(target: AcpTarget, turnId?: string) {
  return daemonSdk.rpc.invoke<null>('cancel_acp_dialog_turn', { request: { ...target, turnId } }, { timeoutTier: 'standard', idempotent: false });
}
