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
      'Full-featured software engineering & assistant preset with structured file tools, search, shell, checklist, subagents, Memory 2.0, Spark, Skills, and MCP.',
    readonly: false,
    editableTranscriptProjection: false,
  },
  {
    id: 'freehand',
    name: 'Freehand',
    description:
      'Minimal high-autonomy Bitter Lesson harness: 7-line immutable prompt + universal bash tool + editable transcript.json.',
    readonly: false,
    editableTranscriptProjection: true,
  },
  {
    id: 'code',
    name: 'Code (PTC)',
    description:
      'Programmatic Tool Calling mode with embedded oxc + QuickJS TypeScript sandbox (`RunCode`) for low-context batch analysis and orchestrated edits.',
    readonly: false,
    editableTranscriptProjection: false,
  },
  {
    id: 'verify',
    name: 'Verify',
    description:
      'Verification-gated engineering mode with automated post-turn test/build checks (`VerifyLoop`) and self-healing retry loop.',
    readonly: false,
    editableTranscriptProjection: false,
  },
  {
    id: 'research',
    name: 'Research',
    description:
      'Strictly read-only deep codebase exploration and web research mode with defense-in-depth mutation guard.',
    readonly: true,
    editableTranscriptProjection: false,
  },
  {
    id: 'creator',
    name: 'Creator',
    description:
      'Authoring mode for designing custom Flint Harness Presets (`.flint/presets`), Subagents (`.flint/agents`), and Skills.',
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
