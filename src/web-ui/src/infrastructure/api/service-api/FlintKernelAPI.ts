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
 * Used as an instant UI fallback before `flint_kernel_list_presets` resolves or in browser/test hosts.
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
      '方案规划模式：先读代码再一问一答敲定关键决策，沉淀可执行实施方案（.flint/plans/）且绝不改业务代码；拍板后同会话热切到 Standard 或 Verify 严格照计划执行。',
    readonly: true,
    editableTranscriptProjection: false,
  },
  {
    id: 'verify',
    name: 'Verify',
    description:
      '自动验收模式：每轮改动后自动跑编译或测试检查，不通过就继续自修直到过关，适合对正确性要求高的严谨改动。',
    readonly: false,
    editableTranscriptProjection: false,
  },
  {
    id: 'debug',
    name: 'Debug',
    description:
      '科学排障模式：先登记复现与假设再动手取证，定位根因后做最小修复并跑回归验收，杜绝盲猜乱改，适合疑难 Bug 与偶发问题排查。',
    readonly: false,
    editableTranscriptProjection: false,
  },
  {
    id: 'swarm',
    name: 'Swarm',
    description:
      '多代理协同模式：主会话专注拆解任务、划定不重叠文件边界并并发派发子代理分片实现，最后做跨模块集成验收，适合跨前后端或大范围并行改动。',
    readonly: false,
    editableTranscriptProjection: false,
  },
  {
    id: 'autopilot',
    name: 'Autopilot',
    description:
      '无人值守模式：设定目标与完成标准后持续自主推进，每轮核对里程碑与验证结果，未达标不提前交差（默认 8 轮熔断），适合大规模迁移与批量修复。',
    readonly: false,
    editableTranscriptProjection: false,
  },
  {
    id: 'code',
    name: 'Code (PTC)',
    description:
      '脚本编排模式：内置轻量 TypeScript 沙箱（RunCode），一次用代码串联批量读取、分析与修改，省上下文、提速度，适合大范围重构与批处理。',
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
  {
    id: 'research',
    name: 'Research',
    description:
      '只读调研模式：严格禁止修改文件与写操作，专注读代码、查资料、理架构与排障分析，安全无副作用。',
    readonly: true,
    editableTranscriptProjection: false,
  },
  {
    id: 'review',
    name: 'Review',
    description:
      '代码审查模式：只读审阅工作区或提交差异，并发调用多视角审查与裁决子代理过滤假阳性，只报高置信度 Bug、竞态与安全隐患并给出最小修复建议。',
    readonly: true,
    editableTranscriptProjection: false,
  },
  {
    id: 'creator',
    name: 'Creator',
    description:
      '定制创作模式：专门用来创建和打磨自定义模式预设（.flint/presets）、子代理（.flint/agents）与技能（Skills）。',
    readonly: false,
    editableTranscriptProjection: false,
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
