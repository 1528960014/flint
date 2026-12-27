import { normalizeToolPermissionConfig } from '@/infrastructure/config/services/PermissionConfigService';
import type { ToolPermissionConfig } from '@/infrastructure/config/types';

export type ToolPermissionMode = 'ask' | 'auto' | 'full_access';

export const DEFAULT_APPROVAL_MODEL_ID = 'fast';
export const DEFAULT_DECISION_MODEL_NAME = 'jev-latest';
export const DEFAULT_DECISION_MODEL_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const SHOW_PERMISSION_CONTROL_PATH = 'app.flow_chat.show_permission_mode_control';
export const HOOKS_CONFIG_PATH = 'app.hooks';

export interface PermissionSnapshot {
  config: ToolPermissionConfig;
  mode: ToolPermissionMode | 'unset' | 'unrecognized';
}

export interface HooksSafetyShape {
  enabled: boolean;
  project_hooks_enabled: boolean;
  [key: string]: unknown;
}

/**
 * Read the raw preset BEFORE normalization so an absent/unknown value is never
 * silently rewritten or presented as full_access. Matches the 12/23 P1 contract.
 */
export function readPermissionSnapshot(value: unknown): PermissionSnapshot {
  const raw = value && typeof value === 'object'
    ? value as { policy?: { preset?: unknown }; approval?: { strategy?: unknown } }
    : undefined;
  const stored = raw?.policy?.preset;
  const preset = typeof stored === 'string' ? stored.trim().toLowerCase() : '';
  const fullAccess = ['full_access', 'full-access', 'allow', 'auto_allow', 'auto-allow'].includes(preset);
  const config = normalizeToolPermissionConfig({
    ...raw,
    policy: { ...raw?.policy, preset: fullAccess ? 'full_access' : 'ask' },
  });
  if (config.approval?.strategy === 'immediate_allow') config.approval.strategy = 'interactive';
  if (fullAccess) return { config, mode: 'full_access' };
  if (['auto_approve', 'auto-approve', 'auto', 'smart'].includes(preset)) {
    config.interaction.auto_approve_ask = true;
    return { config, mode: 'auto' };
  }
  if (!['ask', 'always_ask', 'always-ask'].includes(preset)) {
    config.interaction.auto_approve_ask = false;
    if (config.approval) config.approval.strategy = 'interactive';
    const unset = stored == null || (typeof stored === 'string' && !preset);
    return { config, mode: unset ? 'unset' : 'unrecognized' };
  }
  const strategy = raw?.approval?.strategy;
  if (config.approval && typeof strategy === 'string' && strategy.toLowerCase() === 'model') {
    config.approval.strategy = 'model';
  }
  const auto = config.approval?.strategy === 'model' || config.interaction.auto_approve_ask;
  return { config, mode: auto ? 'auto' : 'ask' };
}

export function buildModeUpdate(previous: ToolPermissionConfig, nextMode: ToolPermissionMode): ToolPermissionConfig {
  return {
    policy: {
      ...previous.policy,
      preset: nextMode === 'full_access' ? 'full_access' : 'ask',
    },
    interaction: {
      ...previous.interaction,
      auto_approve_ask: nextMode === 'auto',
    },
    approval: {
      ...(previous.approval ?? {
        strategy: 'interactive' as const,
        model_kind: 'chat' as const,
        chat_model_id: '',
        timeout_ms: 30_000,
        on_ask: 'user' as const,
        on_error: 'ask' as const,
      }),
      strategy: nextMode === 'auto' ? 'model' : 'interactive',
      model_kind: previous.approval?.model_kind ?? 'chat',
      chat_model_id: nextMode === 'auto'
        ? (previous.approval?.chat_model_id?.trim() || DEFAULT_APPROVAL_MODEL_ID)
        : (previous.approval?.chat_model_id ?? ''),
    },
  };
}
