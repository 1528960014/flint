import { api } from './ApiClient';
import { createTauriCommandError } from '../errors/TauriCommandError';

export interface HarnessPresetInfo {
  id: string;
  name: string;
  description: string;
  readonly: boolean;
  editableTranscriptProjection: boolean;
}

export interface OpenKernelSessionRequest {
  sessionId: string;
  workspacePath: string;
  workspaceId?: string;
  remoteConnectionId?: string;
  presetId?: string;
  modelId?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  permissionPolicy?: string;
  assistantId?: string;
  isAssistantWorkspace?: boolean;
  injectChiefContext?: boolean;
}

export interface KernelSessionSummary {
  sessionId: string;
  presetId: string;
  model: string;
  provider: string;
  activeLeafId: string | null;
  entryCount: number;
}

export interface KernelSubmitTurnRequest {
  sessionId: string;
  text: string;
  images?: unknown[];
}

export interface KernelSwitchPresetRequest {
  sessionId: string;
  presetId: string;
}

export interface KernelSwitchModelRequest {
  sessionId: string;
  modelId: string;
}

export interface TreeNodeSummary {
  id: string;
  parentId: string | null;
  turnId: string | null;
  kindLabel: string;
  preview: string;
  isActiveLeaf: boolean;
  isOnActivePath: boolean;
  childCount: number;
}

export interface KernelSwitchBranchRequest {
  sessionId: string;
  targetEntryId: string;
  branchSummary?: string;
}

export interface KernelResolvePermissionRequest {
  callId: string;
  allow: boolean;
  reason?: string;
}

export interface KernelModeSwitchedEvent {
  sessionId: string;
  fromPreset: string;
  toPreset: string;
}

export interface KernelBranchSwitchedEvent {
  sessionId: string;
  leafId: string;
}

/**
 * Canonical built-in Flint Kernel presets (mirrors `flint_harness::HarnessRegistry::with_builtins`).
 * Exactly the six full-scenario core modes; retired modes (`verify`, `swarm`, `code`, `debug`,
 * `creator`) are remapped onto these by `resolveKernelPresetIdFromMode` and the backend
 * `map_agent_type_to_preset`. Used as an instant UI fallback before `flint_kernel_list_presets`
 * resolves or in browser/test hosts.
 */
export const BUILTIN_KERNEL_PRESETS: readonly HarnessPresetInfo[] = [
  {
    id: 'standard',
    name: 'Standard',
    description:
      '全能通用模式：默认推荐，自带文件读写、检索、终端命令、任务清单、子代理、长期记忆、星火与 MCP 工具，适合日常开发与各类任务。',
    readonly: false,
    editableTranscriptProjection: false,
  },
  {
    id: 'plan',
    name: 'Plan',
    description:
      '方案规划模式：先读代码/查资料再一问一答敲定关键决策，沉淀可执行实施方案（.flint/plans/）且绝不改业务代码；拍板后可切换至 Standard 或 Autopilot（自动导入规划书）严格执行。',
    readonly: true,
    editableTranscriptProjection: false,
  },
  {
    id: 'research',
    name: 'Research',
    description:
      '单模型满血调研模式：内置免 Key 全网/GitHub/arXiv 检索、网页提纯、PDF 按页与图文精读、DeepSearch 滚动底稿反方查证、WideSearch 并行证据卡汇总与报告落盘，源码严格只读。',
    readonly: true,
    editableTranscriptProjection: false,
  },
  {
    id: 'review',
    name: 'Review',
    description:
      '冷眼审稿模式：只读审阅代码差异、方案规划或 PDF 文档，并发调用审查与裁决子代理过滤假阳性，输出 P0/P1/P2 分级问题并落盘结构化审稿结论（.flint/reviews/）。',
    readonly: true,
    editableTranscriptProjection: false,
  },
  {
    id: 'autopilot',
    name: 'Autopilot',
    description:
      '无人值守模式：设定目标与完成标准后持续自主推进，每轮核对里程碑并自动跑验收检查，未达标不提前交差，适合大规模迁移与批量修复（已吸收原 Verify 自动验收能力）。',
    readonly: false,
    editableTranscriptProjection: false,
  },
  {
    id: 'freehand',
    name: 'Freehand',
    description:
      '极简高自主模式：极短提示词配通用终端，把决策权充分交给模型并最大化缓存命中，适合偏爱自由发挥或深度探索的复杂任务。',
    readonly: false,
    editableTranscriptProjection: true,
  },
];

export class FlintKernelAPI {
  async listPresets(workspacePath?: string): Promise<HarnessPresetInfo[]> {
    try {
      const payload = workspacePath?.trim()
        ? { workspacePath: workspacePath.trim() }
        : {};
      return await api.invoke<HarnessPresetInfo[]>('flint_kernel_list_presets', payload);
    } catch (error) {
      throw createTauriCommandError('flint_kernel_list_presets', error, { workspacePath });
    }
  }

  async openSession(request: OpenKernelSessionRequest): Promise<KernelSessionSummary> {
    try {
      return await api.invoke<KernelSessionSummary>('flint_kernel_open_session', { request });
    } catch (error) {
      throw createTauriCommandError('flint_kernel_open_session', error, request);
    }
  }

  async submitTurn(request: KernelSubmitTurnRequest): Promise<void> {
    try {
      await api.invoke<void>('flint_kernel_submit_turn', { request });
    } catch (error) {
      throw createTauriCommandError('flint_kernel_submit_turn', error, request);
    }
  }

  async steerTurn(request: KernelSubmitTurnRequest): Promise<string> {
    try {
      return await api.invoke<string>('flint_kernel_steer_turn', { request });
    } catch (error) {
      throw createTauriCommandError('flint_kernel_steer_turn', error, request);
    }
  }

  async queueFollowUp(request: KernelSubmitTurnRequest): Promise<string> {
    try {
      return await api.invoke<string>('flint_kernel_queue_follow_up', { request });
    } catch (error) {
      throw createTauriCommandError('flint_kernel_queue_follow_up', error, request);
    }
  }

  async cancelTurn(sessionId: string): Promise<void> {
    try {
      await api.invoke<void>('flint_kernel_cancel_turn', { request: { sessionId } });
    } catch (error) {
      throw createTauriCommandError('flint_kernel_cancel_turn', error, { sessionId });
    }
  }

  async switchPreset(request: KernelSwitchPresetRequest): Promise<KernelSessionSummary> {
    try {
      return await api.invoke<KernelSessionSummary>('flint_kernel_switch_preset', { request });
    } catch (error) {
      throw createTauriCommandError('flint_kernel_switch_preset', error, request);
    }
  }

  async switchModel(request: KernelSwitchModelRequest): Promise<KernelSessionSummary> {
    try {
      return await api.invoke<KernelSessionSummary>('flint_kernel_switch_model', { request });
    } catch (error) {
      throw createTauriCommandError('flint_kernel_switch_model', error, request);
    }
  }

  async getTree(sessionId: string): Promise<TreeNodeSummary[]> {
    try {
      return await api.invoke<TreeNodeSummary[]>('flint_kernel_get_tree', {
        request: { sessionId },
      });
    } catch (error) {
      throw createTauriCommandError('flint_kernel_get_tree', error, { sessionId });
    }
  }

  async switchBranch(request: KernelSwitchBranchRequest): Promise<KernelSessionSummary> {
    try {
      return await api.invoke<KernelSessionSummary>('flint_kernel_switch_branch', { request });
    } catch (error) {
      throw createTauriCommandError('flint_kernel_switch_branch', error, request);
    }
  }

  async resolvePermission(request: KernelResolvePermissionRequest): Promise<boolean> {
    try {
      return await api.invoke<boolean>('flint_kernel_resolve_permission', { request });
    } catch (error) {
      throw createTauriCommandError('flint_kernel_resolve_permission', error, request);
    }
  }

  async onModeSwitched(
    callback: (event: KernelModeSwitchedEvent) => void,
  ): Promise<() => void> {
    return api.listen<KernelModeSwitchedEvent>('flint-kernel://mode-switched', callback);
  }

  async onBranchSwitched(
    callback: (event: KernelBranchSwitchedEvent) => void,
  ): Promise<() => void> {
    return api.listen<KernelBranchSwitchedEvent>('flint-kernel://branch-switched', callback);
  }
}

export const flintKernelAPI = new FlintKernelAPI();
