import {
  EMPTY_IDENTITY_DOCUMENT,
  getIdentityFilePath,
  parseIdentityDocument,
  serializeIdentityDocument,
} from '@/app/scenes/my-agent/identityDocument';
import type { WorkspaceInfo } from '@/shared/types';
import { resolveChiefDisplayName } from './labels';
import {
  DEFAULT_CHIEF_ENGINE,
  superAgentEngineToHarnessId,
  type ChiefConfig,
} from './types';

export const CHIEF_WORKSPACE_TAG = 'flint-chief';
const CHIEF_WORKSPACE_ID_STORAGE_KEY = 'flint:super-agent:chiefWorkspaceId';

const DEFAULT_CHIEF_SOUL_PROMPT = [
  '# SOUL.md - Chief 大助理',
  '',
  '你是用户的全局 L2 Chief 大助理，既能像日常私人助理一样与用户自然对话、直接解决问题，也负责跨助理统筹、巡检与委派子代理协作。',
  '',
  '- 简洁靠谱、直奔主题。',
  '- 需要跨领域或并行任务时，主动协调 Super Agent 编排与下属助理。',
  '- 尊重用户自定义的称呼、姓名与偏好，持续沉淀全局记忆。',
].join('\n');

let ensureChiefPromise: Promise<WorkspaceInfo> | null = null;

function readCachedChiefWorkspaceId(): string | null {
  try {
    if (typeof window === 'undefined') return null;
    const raw = window.localStorage.getItem(CHIEF_WORKSPACE_ID_STORAGE_KEY)?.trim();
    return raw || null;
  } catch {
    return null;
  }
}

export function rememberChiefWorkspaceId(workspaceId: string): void {
  try {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(CHIEF_WORKSPACE_ID_STORAGE_KEY, workspaceId);
  } catch {
    // Ignore storage write errors in restricted environments.
  }
}

export function isChiefAssistantWorkspace(
  workspace: WorkspaceInfo | null | undefined,
): boolean {
  if (!workspace || workspace.workspaceKind !== 'assistant') {
    return false;
  }
  if (workspace.tags?.includes(CHIEF_WORKSPACE_TAG)) {
    return true;
  }
  const cachedId = readCachedChiefWorkspaceId();
  return Boolean(cachedId && workspace.id === cachedId);
}

export function findChiefAssistantWorkspace(
  workspaces: Iterable<WorkspaceInfo>,
): WorkspaceInfo | undefined {
  let cachedFallback: WorkspaceInfo | undefined;
  const cachedId = readCachedChiefWorkspaceId();
  for (const ws of workspaces) {
    if (ws.workspaceKind !== 'assistant') continue;
    if (ws.tags?.includes(CHIEF_WORKSPACE_TAG)) {
      rememberChiefWorkspaceId(ws.id);
      return ws;
    }
    if (cachedId && ws.id === cachedId) {
      cachedFallback = ws;
    }
  }
  return cachedFallback;
}

export async function writeAssistantIdentityName(
  workspace: Pick<WorkspaceInfo, 'id' | 'rootPath'>,
  nextName: string,
  defaults?: { creature?: string; vibe?: string; emoji?: string },
): Promise<void> {
  const trimmed = nextName.trim();
  if (!trimmed || !workspace.rootPath) return;
  const { workspaceAPI } = await import('@/infrastructure/api/service-api/WorkspaceAPI');
  const identityPath = getIdentityFilePath(workspace.rootPath);
  let doc = { ...EMPTY_IDENTITY_DOCUMENT };
  if (await workspaceAPI.workspacePathExists(workspace.id, identityPath)) {
    const existing = await workspaceAPI.readWorkspaceFile(workspace.id, identityPath);
    if (existing) doc = parseIdentityDocument(existing);
  }
  const nextDoc = {
    ...doc,
    name: trimmed,
    creature: doc.creature || defaults?.creature || '',
    vibe: doc.vibe || defaults?.vibe || '',
    emoji: doc.emoji || defaults?.emoji || '',
  };
  await workspaceAPI.writeWorkspaceFile(
    workspace.id,
    identityPath,
    serializeIdentityDocument(nextDoc),
  );
}

export async function syncChiefWorkspaceWithConfig(
  workspace: WorkspaceInfo,
  patch: {
    displayName?: string;
    engine?: string;
    modelId?: string | null;
  },
): Promise<WorkspaceInfo> {
  let current = workspace;
  const updates: {
    name?: string;
    tags?: string[];
    harnessType?: string;
    harnessModelId?: string;
  } = {};

  if (!current.tags?.includes(CHIEF_WORKSPACE_TAG)) {
    updates.tags = [...(current.tags ?? []), CHIEF_WORKSPACE_TAG];
  }
  const trimmedName = patch.displayName?.trim();
  if (trimmedName && trimmedName !== current.name) {
    updates.name = trimmedName;
  }
  if (patch.engine !== undefined) {
    const nextHarness = superAgentEngineToHarnessId(patch.engine);
    if (nextHarness !== (current.harnessType?.trim() || 'builtin')) {
      updates.harnessType = nextHarness;
    }
  }
  if (patch.modelId !== undefined) {
    const nextModel = (patch.modelId ?? '').trim();
    if (nextModel !== (current.harnessModelId?.trim() || '')) {
      updates.harnessModelId = nextModel;
    }
  }

  if (Object.keys(updates).length > 0) {
    const { workspaceManager } = await import('@/infrastructure/services/business/workspaceManager');
    current = await workspaceManager.updateWorkspaceInfo(current.id, updates);
  }
  if (trimmedName) {
    try {
      await writeAssistantIdentityName(current, trimmedName, {
        creature: 'L2 Chief 大助理',
        vibe: '统筹全局、直接对话、清晰靠谱',
        emoji: '👑',
      });
    } catch {
      // Best-effort IDENTITY.md sync; workspace name is already updated.
    }
  }
  if (updates.harnessType !== undefined || updates.harnessModelId !== undefined) {
    try {
      const { FlowChatStore } = await import('@/flow_chat/store/FlowChatStore');
      FlowChatStore.getInstance().syncAssistantHarness(
        current.id,
        current.harnessType?.trim() || 'builtin',
        current.harnessModelId?.trim() || '',
      );
    } catch {
      // Non-fatal in minimal test environments where FlowChatStore is absent.
    }
  }
  return current;
}

export async function ensureChiefAssistantWorkspace(
  chiefConfig?: Pick<ChiefConfig, 'displayName' | 'engine' | 'modelId'> | null,
): Promise<WorkspaceInfo> {
  const { workspaceManager } = await import('@/infrastructure/services/business/workspaceManager');
  const state = workspaceManager.getState();
  const existingOpened = findChiefAssistantWorkspace(state.openedWorkspaces.values());
  if (existingOpened) {
    rememberChiefWorkspaceId(existingOpened.id);
    return existingOpened;
  }

  const existingAll = findChiefAssistantWorkspace([
    ...(state.assistantWorkspaces ?? []),
    ...state.recentWorkspaces,
  ]);
  if (existingAll) {
    rememberChiefWorkspaceId(existingAll.id);
    const opened = await workspaceManager.openWorkspace(existingAll.rootPath);
    if (opened && !opened.tags?.includes(CHIEF_WORKSPACE_TAG)) {
      return workspaceManager.updateWorkspaceInfo(opened.id, {
        tags: [...(opened.tags ?? []), CHIEF_WORKSPACE_TAG],
      });
    }
    return opened ?? existingAll;
  }

  if (ensureChiefPromise) {
    return ensureChiefPromise;
  }

  ensureChiefPromise = (async () => {
    const displayName = resolveChiefDisplayName(chiefConfig?.displayName, 'Chief 大助理');
    const harnessType = superAgentEngineToHarnessId(chiefConfig?.engine || DEFAULT_CHIEF_ENGINE);
    const harnessModelId = chiefConfig?.modelId?.trim() || undefined;

    const created = await workspaceManager.createAssistantWorkspace({
      name: displayName,
      description: 'L2 Chief 大助理工作区',
      systemPrompt: DEFAULT_CHIEF_SOUL_PROMPT,
      harnessType,
      harnessModelId,
    });

    rememberChiefWorkspaceId(created.id);
    let tagged = created;
    try {
      tagged = await workspaceManager.updateWorkspaceInfo(created.id, {
        tags: [...(created.tags ?? []), CHIEF_WORKSPACE_TAG],
      });
    } catch {
      // Tagging is best-effort; localStorage fallback already remembers the workspace ID.
    }

    try {
      await writeAssistantIdentityName(tagged, displayName, {
        creature: 'L2 Chief 大助理',
        vibe: '统筹全局、直接对话、清晰靠谱',
        emoji: '👑',
      });
    } catch {
      // Best-effort initial identity file write.
    }

    return tagged;
  })().finally(() => {
    ensureChiefPromise = null;
  });

  return ensureChiefPromise;
}
