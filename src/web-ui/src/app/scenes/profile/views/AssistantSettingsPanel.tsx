import { resolveAssistantName } from '@/shared/utils/assistantName';
import { lazyWithRecovery } from '@/shared/utils/lazyWithRecovery';
import React, {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowUpRight,
  Brain,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronLeft,
  Code2,
  Copy,
  Eye,
  FileText,
  FolderOpen,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Radar,
  RefreshCw,
  RotateCcw,
  Save,
  Sliders,
  SlidersHorizontal,
  Sparkles,
  Star,
  Trash2,
  EyeOff,
  X,
} from 'lucide-react';
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogHeader,
  DialogHeading,
  DialogTitle,
  Input,
  MenuPopover,
  NumberInput,
  OverflowText,
  ScrollArea,
  SegmentedControl,
  Select,
  Spinner,
  Switch,
  TabGroup,
  Textarea,
  type MenuEntry,
  type SelectOption,
  type TabGroupItem,
} from '@openbitfun/ui';

import { AssistantAvatar } from '@/app/components/AssistantAvatar';
import AssistantPicturePicker from '@/app/components/AssistantAvatar/AssistantPicturePicker';
import { useMyAgentStore } from '@/app/scenes/my-agent/myAgentStore';
import {
  joinMarkdownFrontmatter,
  splitMarkdownFrontmatter,
} from '@/app/scenes/my-agent/identityDocument';
import {
  runWithIdentityFileLock,
  useAgentIdentityDocument,
  waitForIdentityFileIdle,
} from '@/app/scenes/my-agent/useAgentIdentityDocument';
import { useSettingsStore } from '@/app/scenes/settings/settingsStore';
import { useSceneStore } from '@/app/stores/sceneStore';
import {
  ConfigPageLayout,
  ConfigPageRow,
  ConfigPageSection,
} from '@/infrastructure/config/components/common';
import { memoryWorkbenchApi } from '@/features/memory-workbench/memoryWorkbenchApi';
import { countEntriesForScope } from '@/features/memory-workbench/memoryWorkbenchModel';
import { requestMemoryWorkbenchScope } from '@/features/memory-workbench/memoryWorkbenchNavigation';
import {
  ACPClientAPI,
  type AcpClientInfo,
  type AcpClientRequirementProbe,
  type AcpSessionModelOption,
} from '@/infrastructure/api/service-api/ACPClientAPI';
import { workspaceAPI } from '@/infrastructure/api/service-api/WorkspaceAPI';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { filterSelectableTextChatModels } from '@/infrastructure/config/services/modelCategory';
import { getModelDisplayName } from '@/infrastructure/config/services/modelConfigs';
import type { AIModelConfig } from '@/infrastructure/config/types';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { useWorkspaceContext } from '@/infrastructure/contexts/WorkspaceContext';
import {
  getActiveSurfaceScope,
  SurfaceChangedError,
} from '@/infrastructure/peer-device/deviceSurface';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { notificationService } from '@/shared/notification-system';
import { WorkspaceKind, type WorkspaceInfo } from '@/shared/types';
import { HarnessBrandIcon } from '@/shared/ui/HarnessBrandIcon';
import { createLogger } from '@/shared/utils/logger';
import { EditArea, MEditor } from '@/tools/editor/meditor';
import { analyzeMarkdownEditability } from '@/tools/editor/meditor/utils/tiptapMarkdown';
import { useAssistantProfileStore } from '../assistantProfileStore';
import {
  DEFAULT_CHIEF_ENGINE,
  ensureChiefAssistantWorkspace,
  findChiefAssistantWorkspace,
  isChiefAssistantWorkspace,
  localizeEngineLabel,
  normalizeHarnessToSuperAgentEngine,
  resolveChiefDisplayName,
  superAgentEngineToHarnessId,
  syncChiefWorkspaceWithConfig,
  useSuperAgentStore,
} from '@/core/super-agent';
import './AssistantSettingsPanel.scss';

const log = createLogger('AssistantSettingsPanel');

const ScheduledJobsView = lazyWithRecovery(
  () => import('@/app/components/scheduled-jobs/ScheduledJobsView'),
);

export type AssistantSettingsLayout = 'page' | 'drawer';
export type AssistantSettingsTab = 'general' | 'persona' | 'schedules' | 'advanced';
export type AssistantSwitchTarget =
  | { kind: 'chief' }
  | { kind: 'assistant'; workspaceId: string };

export interface AssistantSettingsPanelProps {
  /** 宿主布局模式：page（默认 880px 居中单页）或 drawer（紧凑抽屉模式）。 */
  layout?: AssistantSettingsLayout;
  /** 指定要配置的助理工作区 ID；为空时由上下文推导。 */
  workspaceId?: string | null;
  /** 强制进入总控大助理（Chief）配置视图。 */
  forceChief?: boolean;
  /** 初始激活的 Tab。 */
  defaultTab?: AssistantSettingsTab;
  /** 顶部下拉切换其他助理或 Chief 时的回调。 */
  onSelectAssistant?: (target: AssistantSwitchTarget) => void;
  /** 点击返回助理列表回调（仅 page 模式显示返回按钮）。 */
  onBack?: () => void;
  /** 点击右上角「直接对话」回调；未传时使用默认跳转会话逻辑。 */
  onStartChat?: (workspace: WorkspaceInfo | null, isChief: boolean) => void | Promise<void>;
  /** 保留既有 appearance 标识以兼容外层页面壳。 */
  componentId?: 'assistant-config-page' | 'chief-config-page';
  /** 可选自定义 data-testid。 */
  testId?: string;
}

type PersonaDocFile = 'SOUL.md' | 'USER.md' | 'IDENTITY.md';

const BUILTIN_HARNESS_IDS = [
  'builtin',
  'freehand',
  'antigravity',
  'claude-code',
  'codex',
  'omp',
  'opencode',
  'cursor',
  'dsh',
] as const;

type BuiltinHarnessId = typeof BUILTIN_HARNESS_IDS[number];

const HARNESS_ACP_ALIASES: Readonly<Record<BuiltinHarnessId, readonly string[]>> = {
  builtin: [],
  freehand: ['freehand'],
  antigravity: ['antigravity', 'agy'],
  'claude-code': ['claude-code', 'claude'],
  codex: ['codex'],
  omp: ['omp'],
  opencode: ['opencode'],
  cursor: ['cursor', 'cursor-agent'],
  dsh: ['dsh'],
};

const ALL_KNOWN_ACP_IDS = new Set(
  Object.values(HARNESS_ACP_ALIASES).flatMap((aliases) => aliases),
);

const PREFERRED_HELPER_ENGINES = [
  'acp:freehand',
  'acp:antigravity',
  'acp:codex',
  'acp:claude-code',
  'acp:omp',
  'readonly',
] as const;

function normalizeSelectValue(value: string | number | (string | number)[]): string {
  if (Array.isArray(value)) {
    return value[0] !== undefined ? String(value[0]) : '';
  }
  return String(value ?? '');
}

function personaDocFullPath(workspaceRoot: string, fileName: PersonaDocFile): string {
  const root = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  return `${root}/${fileName}`;
}

function isFileMissingError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /does not exist|no such file|not found/i.test(message);
}

interface PersonaDocState {
  fileName: PersonaDocFile;
  originalContent: string;
  content: string;
  loading: boolean;
  error: string | null;
}

export const AssistantSettingsPanel: React.FC<AssistantSettingsPanelProps> = ({
  layout = 'page',
  workspaceId: requestedWorkspaceId,
  forceChief = false,
  defaultTab = 'general',
  onSelectAssistant,
  onBack,
  onStartChat,
  componentId,
  testId,
}) => {
  const { t } = useTranslation('scenes/profile');
  const superAgentOverview = useSuperAgentStore((s) => s.overview);
  const superAgentBusy = useSuperAgentStore((s) => s.busyAction);
  const superAgentBusyActions = useSuperAgentStore((s) => s.busyActions);
  const ensureSuperAgentSubscribed = useSuperAgentStore((s) => s.ensureSubscribed);
  const updateChiefConfig = useSuperAgentStore((s) => s.updateChiefConfig);
  const updateChiefProfileCard = useSuperAgentStore((s) => s.updateProfile);
  const runPatrol = useSuperAgentStore((s) => s.runPatrol);

  const selectedAssistantWorkspaceId = useMyAgentStore((s) => s.selectedAssistantWorkspaceId);
  const workspaceCtx = useWorkspaceContext();
  const assistantWorkspacesList = useMemo(
    () => workspaceCtx.allAssistantWorkspacesList ?? [],
    [workspaceCtx.allAssistantWorkspacesList],
  );
  const currentWorkspace = workspaceCtx.currentWorkspace;
  const primaryAssistantWorkspaceId = workspaceCtx.primaryAssistantWorkspaceId;
  const updateWorkspaceInfo = workspaceCtx.updateWorkspaceInfo;
  const renameWorkspace = workspaceCtx.renameWorkspace;
  const setActiveWorkspace = workspaceCtx.setActiveWorkspace;
  const setPrimaryAssistantWorkspace = workspaceCtx.setPrimaryAssistantWorkspace;
  const closeWorkspaceById = workspaceCtx.closeWorkspaceById;
  const deleteAssistantWorkspace = workspaceCtx.deleteAssistantWorkspace;
  const resetAssistantWorkspace = workspaceCtx.resetAssistantWorkspace;

  useEffect(() => ensureSuperAgentSubscribed(), [ensureSuperAgentSubscribed]);

  const chiefWorkspace = useMemo(
    () => findChiefAssistantWorkspace(assistantWorkspacesList),
    [assistantWorkspacesList],
  );

  const [ensuredChiefWorkspace, setEnsuredChiefWorkspace] = useState<WorkspaceInfo | null>(null);

  const effectiveWorkspace = useMemo<WorkspaceInfo | null>(() => {
    if (forceChief) {
      return chiefWorkspace ?? ensuredChiefWorkspace;
    }
    const findById = (id: string | null | undefined) =>
      id ? assistantWorkspacesList.find((w) => w.id === id) ?? null : null;

    return (
      findById(requestedWorkspaceId) ??
      findById(selectedAssistantWorkspaceId) ??
      (currentWorkspace?.workspaceKind === WorkspaceKind.Assistant
        ? findById(currentWorkspace.id)
        : null) ??
      null
    );
  }, [
    assistantWorkspacesList,
    chiefWorkspace,
    currentWorkspace?.id,
    currentWorkspace?.workspaceKind,
    ensuredChiefWorkspace,
    forceChief,
    requestedWorkspaceId,
    selectedAssistantWorkspaceId,
  ]);

  const isChiefMode = Boolean(forceChief || isChiefAssistantWorkspace(effectiveWorkspace));
  const chiefConfig = superAgentOverview?.chiefConfig;

  // 若进入 Chief 模式但工作区尚未在列表中同步，静默确保 Chief 工作区就绪
  useEffect(() => {
    if (!forceChief || chiefWorkspace) return;
    let cancelled = false;
    void ensureChiefAssistantWorkspace(chiefConfig)
      .then((ws) => {
        if (!cancelled && ws) setEnsuredChiefWorkspace(ws);
      })
      .catch(() => {
        // 无工作区时仍可独立编辑 Chief 引擎、模型与统筹设置
      });
    return () => {
      cancelled = true;
    };
  }, [chiefConfig, chiefWorkspace, forceChief]);

  const workspace = effectiveWorkspace;
  const workspaceId = workspace?.id ?? '';
  const workspacePath = workspace?.rootPath ?? '';
  const isPrimaryAssistant = Boolean(
    !isChiefMode && workspaceId && workspaceId === primaryAssistantWorkspaceId,
  );
  const profileStorageKey = workspaceId || (isChiefMode ? 'chief' : '');

  const {
    document: identityDocument,
    saveStatus: identitySaveStatus,
    loading: identityLoading,
    hasUnsavedChanges: identityDirty,
    updateField: updateIdentityField,
    flushSave: flushIdentitySave,
    reload: reloadIdentityDocument,
    syncFromWrittenContent: syncIdentityFromWrittenContent,
    resetPersonaFiles,
  } = useAgentIdentityDocument(
    workspace ? { id: workspace.id, rootPath: workspace.rootPath } : null,
  );

  const identityUnavailable = Boolean(
    !workspace || identityLoading || (identitySaveStatus === 'error' && !identityDirty),
  );

  const displayIdentity = useMemo(() => {
    const apiIdentity = workspace?.identity;
    return {
      name: identityDocument.name.trim() || apiIdentity?.name?.trim() || '',
      creature: identityDocument.creature.trim() || apiIdentity?.creature?.trim() || '',
      vibe: identityDocument.vibe.trim() || apiIdentity?.vibe?.trim() || '',
      avatar: identityDocument.avatar.trim() || apiIdentity?.avatar?.trim() || '',
      emoji: identityDocument.emoji.trim() || apiIdentity?.emoji?.trim() || '',
    };
  }, [identityDocument, workspace?.identity]);

  const identityName = isChiefMode
    ? resolveChiefDisplayName(
        displayIdentity.name || chiefConfig?.displayName || workspace?.name,
        t('chief.title'),
      )
    : displayIdentity.name || resolveAssistantName(workspace, t('shared:agents.Claw'));

  const currentHarnessType = useMemo(() => {
    if (isChiefMode && chiefConfig?.engine) {
      return superAgentEngineToHarnessId(chiefConfig.engine);
    }
    return workspace?.harnessType?.trim() || (isChiefMode ? superAgentEngineToHarnessId(DEFAULT_CHIEF_ENGINE) : 'builtin');
  }, [chiefConfig?.engine, isChiefMode, workspace?.harnessType]);

  const currentHarnessModelId = useMemo(() => {
    if (isChiefMode) {
      return (chiefConfig?.modelId ?? workspace?.harnessModelId ?? '').trim();
    }
    return workspace?.harnessModelId?.trim() || '';
  }, [chiefConfig?.modelId, isChiefMode, workspace?.harnessModelId]);

  const removeLocalProfile = useAssistantProfileStore((s) => s.removeProfile);
  const isActionBusy = useCallback(
    (action: string) =>
      (superAgentBusyActions?.[action] ?? 0) > 0 || superAgentBusy === action,
    [superAgentBusy, superAgentBusyActions],
  );
  const isChiefConfigBusy = isActionBusy('chiefConfig');
  const isPatrolBusy = isActionBusy('patrol');
  // 按引擎记住最近选择的模型 ID，避免切换引擎时静默清空持久化模型
  const rememberedModelsByHarnessRef = useRef<Map<string, string>>(new Map());

  // ── 顶部与 Tab 状态 ─────────────────────────────────────────────────────
  const [activeTab, setActiveTab] = useState<AssistantSettingsTab>(defaultTab);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const switcherAnchorRef = useRef<HTMLButtonElement>(null);
  const overflowAnchorRef = useRef<HTMLButtonElement>(null);

  // ── Tab 1: 身份名片自动保存字段 ─────────────────────────────────────────
  const [nameDraft, setNameDraft] = useState(identityName);
  const [creatureDraft, setCreatureDraft] = useState(displayIdentity.creature);
  const [vibeDraft, setVibeDraft] = useState(displayIdentity.vibe);
  const [descDraft, setDescDraft] = useState(workspace?.description ?? '');
  const [identityMetaStatus, setIdentityMetaStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [avatarDialogOpen, setAvatarDialogOpen] = useState(false);
  const descSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nameSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const statusClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 同步外部助理切换后的基础字段
  useEffect(() => {
    setNameDraft(identityName);
  }, [identityName, profileStorageKey]);

  useEffect(() => {
    setCreatureDraft(displayIdentity.creature);
  }, [displayIdentity.creature, profileStorageKey]);

  useEffect(() => {
    setVibeDraft(displayIdentity.vibe);
  }, [displayIdentity.vibe, profileStorageKey]);

  useEffect(() => {
    setDescDraft(workspace?.description ?? '');
  }, [workspace?.description, profileStorageKey]);

  const flashSavedIndicator = useCallback(() => {
    setIdentityMetaStatus('saved');
    if (statusClearTimerRef.current) clearTimeout(statusClearTimerRef.current);
    statusClearTimerRef.current = setTimeout(() => {
      setIdentityMetaStatus((prev) => (prev === 'saved' ? 'idle' : prev));
    }, 1800);
  }, []);

  useEffect(() => {
    return () => {
      if (descSaveTimerRef.current) clearTimeout(descSaveTimerRef.current);
      if (nameSaveTimerRef.current) clearTimeout(nameSaveTimerRef.current);
      if (statusClearTimerRef.current) clearTimeout(statusClearTimerRef.current);
    };
  }, []);

  const persistName = useCallback(
    async (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed || trimmed === identityName) return;
      if (workspace && identityLoading) return;
      const scope = getActiveSurfaceScope();
      const targetWs = workspace;
      setIdentityMetaStatus('saving');
      try {
        if (targetWs) {
          updateIdentityField('name', trimmed);
          if (typeof renameWorkspace === 'function') {
            try {
              await renameWorkspace(targetWs.id, trimmed);
            } catch (err) {
              if (err instanceof SurfaceChangedError || !scope.isCurrent()) {
                return;
              }
              log.warn('Failed to sync renamed assistant workspace', err);
            }
          }
        }
        // 设备切换后立即中止，绝不继续写入新设备的 Chief 配置
        if (!scope.isCurrent()) return;
        if (isChiefMode) {
          await updateChiefConfig({ displayName: trimmed });
        }
        if (!scope.isCurrent()) return;
        flashSavedIndicator();
      } catch (err) {
        if (err instanceof SurfaceChangedError || !scope.isCurrent()) {
          return;
        }
        log.error('Failed to persist assistant display name', err);
        setIdentityMetaStatus('error');
        notificationService.error(t('settings.actions.saveFailed'));
      }
    },
    [
      flashSavedIndicator,
      identityLoading,
      identityName,
      isChiefMode,
      renameWorkspace,
      t,
      updateChiefConfig,
      updateIdentityField,
      workspace,
    ],
  );

  const flushPendingNameAndIdentity = useCallback(async (): Promise<boolean> => {
    if (nameSaveTimerRef.current) {
      clearTimeout(nameSaveTimerRef.current);
      nameSaveTimerRef.current = null;
      await persistName(nameDraft);
    }
    const result = await flushIdentitySave();
    return result !== false;
  }, [flushIdentitySave, nameDraft, persistName]);

  // 用 ref 承载名片落盘回调与失败提示，避免 nameDraft 或 t 引用变化触发 loadPersonaDoc 重跑死循环
  const flushPendingNameAndIdentityRef = useRef(flushPendingNameAndIdentity);
  flushPendingNameAndIdentityRef.current = flushPendingNameAndIdentity;
  const identitySaveFailedLabelRef = useRef('');
  identitySaveFailedLabelRef.current = t('identity.avatarSaveFailed');

  const handleNameChange = useCallback(
    (next: string) => {
      setNameDraft(next);
      const scope = getActiveSurfaceScope();
      if (nameSaveTimerRef.current) clearTimeout(nameSaveTimerRef.current);
      nameSaveTimerRef.current = setTimeout(() => {
        if (!scope.isCurrent()) return;
        void persistName(next);
      }, 700);
    },
    [persistName],
  );

  const handleNameBlur = useCallback(() => {
    if (nameSaveTimerRef.current) {
      clearTimeout(nameSaveTimerRef.current);
      nameSaveTimerRef.current = null;
    }
    void persistName(nameDraft);
  }, [nameDraft, persistName]);

  const handleCreatureChange = useCallback(
    (next: string) => {
      setCreatureDraft(next);
      if (workspace) {
        updateIdentityField('creature', next);
      }
    },
    [updateIdentityField, workspace],
  );

  const handleVibeChange = useCallback(
    (next: string) => {
      setVibeDraft(next);
      if (workspace) {
        updateIdentityField('vibe', next);
      }
    },
    [updateIdentityField, workspace],
  );

  const persistDescription = useCallback(
    async (raw: string) => {
      const trimmed = raw.trim();
      const current = (workspace?.description ?? '').trim();
      if (!workspaceId || trimmed === current || typeof updateWorkspaceInfo !== 'function') return;
      setIdentityMetaStatus('saving');
      try {
        await updateWorkspaceInfo(workspaceId, { description: trimmed || null });
        flashSavedIndicator();
      } catch (err) {
        log.error('Failed to update assistant description', err);
        setIdentityMetaStatus('error');
        notificationService.error(t('settings.actions.saveFailed'));
      }
    },
    [flashSavedIndicator, t, updateWorkspaceInfo, workspace?.description, workspaceId],
  );

  const handleDescChange = useCallback(
    (next: string) => {
      setDescDraft(next);
      if (descSaveTimerRef.current) clearTimeout(descSaveTimerRef.current);
      descSaveTimerRef.current = setTimeout(() => {
        void persistDescription(next);
      }, 700);
    },
    [persistDescription],
  );

  const handleDescBlur = useCallback(() => {
    if (descSaveTimerRef.current) {
      clearTimeout(descSaveTimerRef.current);
      descSaveTimerRef.current = null;
    }
    void persistDescription(descDraft);
  }, [descDraft, persistDescription]);

  const combinedIdentityStatus = useMemo(() => {
    if (identityMetaStatus === 'saving' || identitySaveStatus === 'saving') return 'saving';
    if (identityMetaStatus === 'error' || identitySaveStatus === 'error') return 'error';
    if (identityMetaStatus === 'saved' || identitySaveStatus === 'saved') return 'saved';
    return 'idle';
  }, [identityMetaStatus, identitySaveStatus]);

  // ── Tab 1: 引擎、真实模型下拉、思考强度、专属记忆 ───────────────────────
  const [acpClients, setAcpClients] = useState<AcpClientInfo[]>([]);
  const [acpProbes, setAcpProbes] = useState<AcpClientRequirementProbe[]>([]);
  const [configuredModels, setConfiguredModels] = useState<AIModelConfig[]>([]);
  const [acpModels, setAcpModels] = useState<AcpSessionModelOption[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [engineModelTxCount, setEngineModelTxCount] = useState(0);
  const engineModelTxQueueRef = useRef<Promise<void>>(Promise.resolve());
  const isEngineModelBusy = engineModelTxCount > 0;
  const [assistantMemoryCount, setAssistantMemoryCount] = useState<number | null>(null);
  const [loadingMemoryCount, setLoadingMemoryCount] = useState(false);

  // 读取已配置模型与 ACP 探针
  useEffect(() => {
    let cancelled = false;
    if (typeof configManager?.getOptionalConfig === 'function') {
      configManager
        .getOptionalConfig<AIModelConfig[]>('ai.models')
        .then((models) => {
          if (!cancelled && Array.isArray(models)) {
            setConfiguredModels(models);
          }
        })
        .catch(() => {});
    }

    if (isDesktopRuntime()) {
      Promise.allSettled([
        ACPClientAPI.getClients(),
        ACPClientAPI.probeClientRequirements(),
      ]).then(([clientsRes, probesRes]) => {
        if (cancelled) return;
        if (clientsRes.status === 'fulfilled' && Array.isArray(clientsRes.value)) {
          setAcpClients(clientsRes.value);
        }
        if (probesRes.status === 'fulfilled' && Array.isArray(probesRes.value)) {
          setAcpProbes(probesRes.value);
        }
      });
    }

    return () => {
      cancelled = true;
    };
  }, [profileStorageKey]);

  // 按当前所选引擎读取 ACP 真实模型列表（Chief 与普通助理统一支持）
  useEffect(() => {
    if (currentHarnessType === 'builtin' || !isDesktopRuntime()) {
      setAcpModels([]);
      setLoadingModels(false);
      return;
    }
    let cancelled = false;
    setLoadingModels(true);
    ACPClientAPI.getClientModels(currentHarnessType)
      .then((models) => {
        if (!cancelled) setAcpModels(Array.isArray(models) ? models : []);
      })
      .catch(() => {
        if (!cancelled) setAcpModels([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingModels(false);
      });
    return () => {
      cancelled = true;
    };
  }, [currentHarnessType]);

  // 修复跨助理记忆条数错位：显式传入目标助理 workspaceId / assistantId / workspacePath 查询
  const targetMemoryAssistantId = workspace?.assistantId?.trim() || workspaceId;

  useEffect(() => {
    let cancelled = false;
    if (!workspaceId || typeof memoryWorkbenchApi?.listMemories !== 'function') {
      setAssistantMemoryCount(null);
      setLoadingMemoryCount(false);
      return;
    }
    setLoadingMemoryCount(true);
    memoryWorkbenchApi
      .listMemories({
        scope: 'assistant',
        includeSuperseded: false,
        workspaceId,
        workspacePath: workspacePath || undefined,
        assistantId: targetMemoryAssistantId || undefined,
        isAssistantWorkspace: true,
      })
      .then((snapshot) => {
        if (cancelled) return;
        const descriptor = snapshot.scopes.find((s) => s.id === 'assistant');
        const total =
          typeof descriptor?.entryCount === 'number'
            ? descriptor.entryCount
            : countEntriesForScope(snapshot.entries, 'assistant').total;
        setAssistantMemoryCount(total);
      })
      .catch(() => {
        if (!cancelled) setAssistantMemoryCount(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingMemoryCount(false);
      });
    return () => {
      cancelled = true;
    };
  }, [targetMemoryAssistantId, workspaceId, workspacePath]);

  const getHarnessLabel = useCallback(
    (id: string): string => {
      switch (id) {
        case 'builtin':
          return t('settings.harnesses.builtin');
        case 'freehand':
          return t('settings.harnesses.freehand', { defaultValue: 'Flint Freehand' });
        case 'antigravity':
          return t('settings.harnesses.antigravity');
        case 'claude-code':
          return t('settings.harnesses.claude-code');
        case 'codex':
          return t('settings.harnesses.codex');
        case 'omp':
          return t('settings.harnesses.omp');
        case 'opencode':
          return t('settings.harnesses.opencode');
        case 'cursor':
          return t('settings.harnesses.cursor');
        case 'dsh':
          return t('settings.harnesses.dsh');
        default: {
          const custom = acpClients.find((client) => client.id === id);
          return custom?.name || id;
        }
      }
    },
    [acpClients, t],
  );

  const getHarnessInstallState = useCallback(
    (id: string): 'ready' | 'missing' | 'unknown' => {
      if (id === 'builtin' || id === 'freehand') return 'ready';
      if (!isDesktopRuntime()) return 'unknown';
      const aliases = HARNESS_ACP_ALIASES[id as BuiltinHarnessId] ?? [id.toLowerCase()];
      const probe = acpProbes.find((item) => aliases.includes(item.id.toLowerCase()));
      const client = acpClients.find((item) => aliases.includes(item.id.toLowerCase()));
      if (!probe && !client) return 'unknown';
      const installed = probe
        ? Boolean(probe.runnable || probe.tool?.installed)
        : Boolean(client?.enabled);
      return installed ? 'ready' : 'missing';
    },
    [acpClients, acpProbes],
  );

  const harnessOptions = useMemo<SelectOption[]>(() => {
    const options: SelectOption[] = BUILTIN_HARNESS_IDS.map((id) => {
      const baseLabel = getHarnessLabel(id);
      if (id === 'builtin' || !isDesktopRuntime()) {
        return { value: id, label: baseLabel };
      }
      const state = getHarnessInstallState(id);
      const badge =
        state === 'ready'
          ? ` · ${t('settings.harnesses.installed')}`
          : state === 'missing'
            ? ` · ${t('settings.harnesses.uninstalled')}`
            : '';
      return { value: id, label: `${baseLabel}${badge}`, selectedLabel: baseLabel };
    });

    for (const client of acpClients) {
      if (!ALL_KNOWN_ACP_IDS.has(client.id.toLowerCase())) {
        options.push({ value: client.id, label: client.name || client.id });
      }
    }

    if (currentHarnessType && !options.some((opt) => opt.value === currentHarnessType)) {
      options.push({ value: currentHarnessType, label: getHarnessLabel(currentHarnessType) });
    }
    return options;
  }, [acpClients, currentHarnessType, getHarnessInstallState, getHarnessLabel, t]);

  // 记录当前引擎已选的非空模型，便于跨引擎切回时恢复
  useEffect(() => {
    if (!profileStorageKey || !currentHarnessType || !currentHarnessModelId) return;
    rememberedModelsByHarnessRef.current.set(
      `${profileStorageKey}:${currentHarnessType}`,
      currentHarnessModelId,
    );
  }, [currentHarnessModelId, currentHarnessType, profileStorageKey]);

  const availableModelIds = useMemo(() => {
    const ids = new Set<string>();
    if (currentHarnessType === 'builtin') {
      for (const model of filterSelectableTextChatModels(configuredModels)) {
        if (model.id) ids.add(model.id);
      }
    } else {
      for (const model of acpModels) {
        if (model.id) ids.add(model.id);
      }
    }
    return ids;
  }, [acpModels, configuredModels, currentHarnessType]);

  const isCurrentModelUnknownForEngine = Boolean(
    currentHarnessModelId &&
      !loadingModels &&
      availableModelIds.size > 0 &&
      !availableModelIds.has(currentHarnessModelId),
  );

  const modelOptions = useMemo<SelectOption[]>(() => {
    const options: SelectOption[] = [
      { value: '', label: t('settings.rows.model.followGlobal') },
    ];

    if (currentHarnessType === 'builtin') {
      const selectable = filterSelectableTextChatModels(configuredModels);
      for (const model of selectable) {
        if (!model.id) continue;
        options.push({ value: model.id, label: getModelDisplayName(model) });
      }
    } else {
      for (const model of acpModels) {
        options.push({ value: model.id, label: model.name || model.id });
      }
    }

    if (currentHarnessModelId && !options.some((opt) => opt.value === currentHarnessModelId)) {
      options.push({ value: currentHarnessModelId, label: currentHarnessModelId });
    }
    return options;
  }, [acpModels, configuredModels, currentHarnessModelId, currentHarnessType, t]);

  // 引擎与模型切换共享单一串行事务锁，覆盖 Chief 配置、工作区同步与空白会话同步
  const enqueueEngineModelTx = useCallback((task: () => Promise<void>): Promise<void> => {
    setEngineModelTxCount((count) => count + 1);
    const run = engineModelTxQueueRef.current
      .catch(() => undefined)
      .then(async () => {
        try {
          await task();
        } finally {
          setEngineModelTxCount((count) => Math.max(0, count - 1));
        }
      });
    engineModelTxQueueRef.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }, []);

  const handleEngineChange = useCallback(
    (rawValue: string | number | (string | number)[]) => {
      const nextHarness = normalizeSelectValue(rawValue).trim();
      if (!nextHarness || nextHarness === currentHarnessType) return Promise.resolve();
      const scope = getActiveSurfaceScope();
      const targetWs = workspace;
      const targetWsId = workspaceId;
      const prevHarness = currentHarnessType;
      const prevModel = currentHarnessModelId;
      const storageKey = profileStorageKey;
      const chief = isChiefMode;

      return enqueueEngineModelTx(async () => {
        if (!scope.isCurrent()) return;
        if (storageKey && prevModel) {
          rememberedModelsByHarnessRef.current.set(`${storageKey}:${prevHarness}`, prevModel);
        }
        const rememberedModel = storageKey
          ? rememberedModelsByHarnessRef.current.get(`${storageKey}:${nextHarness}`)
          : undefined;
        try {
          if (chief) {
            const nextSuperEngine = normalizeHarnessToSuperAgentEngine(nextHarness);
            // 切换引擎绝不主动发送 modelId: '' 静默清空持久化模型；仅在目标引擎有记忆模型时恢复
            const chiefPatch =
              rememberedModel !== undefined
                ? { engine: nextSuperEngine, modelId: rememberedModel }
                : { engine: nextSuperEngine };
            await updateChiefConfig(chiefPatch);
            if (!scope.isCurrent()) return;
            // Chief 工作区与空白会话同步由 syncChiefWorkspaceWithConfig 单一路径完成，不再重复调 updateWorkspaceInfo
            if (targetWs) {
              await syncChiefWorkspaceWithConfig(targetWs, chiefPatch).catch((err) => {
                log.warn('Failed to sync Chief workspace after engine change', err);
              });
            }
          } else if (targetWsId && typeof updateWorkspaceInfo === 'function') {
            const wsPatch =
              rememberedModel !== undefined
                ? { harnessType: nextHarness, harnessModelId: rememberedModel }
                : { harnessType: nextHarness };
            await updateWorkspaceInfo(targetWsId, wsPatch);
            if (!scope.isCurrent()) return;
            const nextSyncedModel = rememberedModel ?? prevModel;
            try {
              const { FlowChatStore } = await import('@/flow_chat/store/FlowChatStore');
              FlowChatStore.getInstance().syncAssistantHarness(
                targetWsId,
                nextHarness,
                nextSyncedModel,
              );
            } catch {
              // Ignore in minimal environments without FlowChatStore
            }
          }
          if (scope.isCurrent()) {
            notificationService.success?.(t('settings.actions.engineSaved'));
          }
        } catch (err) {
          if (err instanceof SurfaceChangedError || !scope.isCurrent()) return;
          log.error('Failed to update assistant engine', err);
          notificationService.error(t('settings.actions.saveFailed'));
        }
      });
    },
    [
      currentHarnessModelId,
      currentHarnessType,
      enqueueEngineModelTx,
      isChiefMode,
      profileStorageKey,
      t,
      updateChiefConfig,
      updateWorkspaceInfo,
      workspace,
      workspaceId,
    ],
  );

  const handleModelChange = useCallback(
    (rawValue: string | number | (string | number)[]) => {
      const nextModel = normalizeSelectValue(rawValue).trim();
      if (nextModel === currentHarnessModelId) return Promise.resolve();
      const scope = getActiveSurfaceScope();
      const targetWs = workspace;
      const targetWsId = workspaceId;
      const activeHarness = currentHarnessType;
      const storageKey = profileStorageKey;
      const chief = isChiefMode;

      return enqueueEngineModelTx(async () => {
        if (!scope.isCurrent()) return;
        try {
          if (chief) {
            await updateChiefConfig({ modelId: nextModel });
            if (!scope.isCurrent()) return;
            if (targetWs) {
              await syncChiefWorkspaceWithConfig(targetWs, { modelId: nextModel }).catch((err) => {
                log.warn('Failed to sync Chief workspace after model change', err);
              });
            }
          } else if (targetWsId && typeof updateWorkspaceInfo === 'function') {
            await updateWorkspaceInfo(targetWsId, { harnessModelId: nextModel });
            if (!scope.isCurrent()) return;
            try {
              const { FlowChatStore } = await import('@/flow_chat/store/FlowChatStore');
              FlowChatStore.getInstance().syncAssistantHarness(
                targetWsId,
                activeHarness,
                nextModel,
              );
            } catch {
              // Ignore in minimal environments without FlowChatStore
            }
          }
          if (storageKey) {
            if (nextModel) {
              rememberedModelsByHarnessRef.current.set(`${storageKey}:${activeHarness}`, nextModel);
            } else {
              rememberedModelsByHarnessRef.current.delete(`${storageKey}:${activeHarness}`);
            }
          }
          if (scope.isCurrent()) {
            notificationService.success?.(t('settings.actions.modelSaved'));
          }
        } catch (err) {
          if (err instanceof SurfaceChangedError || !scope.isCurrent()) return;
          log.error('Failed to update assistant model', err);
          notificationService.error(t('settings.actions.saveFailed'));
        }
      });
    },
    [
      currentHarnessModelId,
      currentHarnessType,
      enqueueEngineModelTx,
      isChiefMode,
      profileStorageKey,
      t,
      updateChiefConfig,
      updateWorkspaceInfo,
      workspace,
      workspaceId,
    ],
  );

  const handleOpenMemoryWorkbench = useCallback(() => {
    requestMemoryWorkbenchScope(
      'assistant',
      workspaceId
        ? {
            workspaceId,
            workspacePath: workspacePath || undefined,
            assistantId: targetMemoryAssistantId || undefined,
            isAssistantWorkspace: true,
          }
        : null,
    );
    useSettingsStore.getState().openDestination({
      pageId: 'ai.memory',
      sectionId: 'memory-workbench',
    });
    useSceneStore.getState().openScene('settings');
  }, [targetMemoryAssistantId, workspaceId, workspacePath]);

  const handleOpenGlobalPermissions = useCallback(() => {
    useSettingsStore.getState().openDestination({
      pageId: 'ai.execution',
      sectionId: 'permissions',
    });
    useSceneStore.getState().openScene('settings');
  }, []);

  const handleOpenGlobalMcp = useCallback(() => {
    useSettingsStore.getState().openDestination({ pageId: 'tools.mcp' });
    useSceneStore.getState().openScene('settings');
  }, []);

  const handleOpenGlobalSkills = useCallback(() => {
    useSceneStore.getState().openScene('skills');
  }, []);

  const handleOpenGlobalVector = useCallback(() => {
    useSettingsStore.getState().openDestination({
      pageId: 'ai.memory',
      sectionId: 'vector',
    });
    useSceneStore.getState().openScene('settings');
  }, []);

  // ── Tab 2: 人设与提示词就地编辑（零全屏弹窗套娃） ──────────────────────
  const [activePersonaFile, setActivePersonaFile] = useState<PersonaDocFile>('SOUL.md');
  const [personaEditorMode, setPersonaEditorMode] = useState<'preview' | 'source'>('preview');
  const [personaDoc, setPersonaDoc] = useState<PersonaDocState>({
    fileName: 'SOUL.md',
    originalContent: '',
    content: '',
    loading: false,
    error: null,
  });
  const [personaSaveCount, setPersonaSaveCount] = useState(0);
  const [personaSaveError, setPersonaSaveError] = useState(false);
  const [personaSavedFlash, setPersonaSavedFlash] = useState(false);
  const [resettingPersona, setResettingPersona] = useState(false);
  const [flushingPersona, setFlushingPersona] = useState(false);

  const personaSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const personaSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const personaSavedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const personaEditSeqRef = useRef(0);
  const personaGenerationRef = useRef(0);
  const resettingPersonaRef = useRef(false);
  const personaSaveFailedRef = useRef(false);
  const activeWorkspaceIdRef = useRef(workspaceId);
  activeWorkspaceIdRef.current = workspaceId;
  const activePersonaFileRef = useRef(activePersonaFile);
  activePersonaFileRef.current = activePersonaFile;
  const personaPendingRef = useRef<{
    workspaceId: string;
    workspacePath: string;
    file: PersonaDocFile;
    content: string;
    version: number;
    generation: number;
  } | null>(null);
  const personaLoadSeqRef = useRef(0);

  // 工作区切换时推进代际令牌，避免旧工作区异步回包污染新工作区
  useEffect(() => {
    personaGenerationRef.current += 1;
    personaSaveFailedRef.current = false;
    setPersonaSaveError(false);
  }, [workspaceId]);

  const flushPersonaWrite = useCallback(
    (
      targetWsId: string,
      targetWsPath: string,
      file: PersonaDocFile,
      content: string,
      version: number,
      generation: number,
    ): Promise<boolean> => {
      if (!targetWsId || !targetWsPath) return Promise.resolve(true);
      const fullPath = personaDocFullPath(targetWsPath, file);
      setPersonaSaveCount((count) => count + 1);
      const saveResult = personaSaveQueueRef.current
        .catch(() => undefined)
        .then(async (): Promise<boolean> => {
          // 若该写入对应的工作区已发生重置或代际过期，直接放弃写入避免回写旧内容
          if (
            targetWsId === activeWorkspaceIdRef.current &&
            generation !== personaGenerationRef.current
          ) {
            return true;
          }
          try {
            const doWrite = () => workspaceAPI.writeWorkspaceFile(targetWsId, fullPath, content);
            if (file === 'IDENTITY.md') {
              await runWithIdentityFileLock(targetWsId, fullPath, doWrite);
            } else {
              await doWrite();
            }
            // 仅在 RPC 成功后且版本匹配时清除 pending，避免误清写入期间的新输入
            if (
              personaPendingRef.current?.workspaceId === targetWsId &&
              personaPendingRef.current?.file === file &&
              personaPendingRef.current?.version === version
            ) {
              personaPendingRef.current = null;
            }
            personaSaveFailedRef.current = false;
            if (targetWsId === activeWorkspaceIdRef.current) {
              setPersonaSaveError(false);
              setPersonaDoc((prev) =>
                prev.fileName === file ? { ...prev, originalContent: content } : prev,
              );
              if (file === 'IDENTITY.md') {
                // 直接用刚落盘的内容同步 Hook 基线，避免二次回读失败导致旧基线滞留覆盖
                if (typeof syncIdentityFromWrittenContent === 'function') {
                  syncIdentityFromWrittenContent(content);
                } else {
                  await reloadIdentityDocument();
                }
              }
              setPersonaSavedFlash(true);
              if (personaSavedTimerRef.current) clearTimeout(personaSavedTimerRef.current);
              personaSavedTimerRef.current = setTimeout(() => {
                setPersonaSavedFlash(false);
              }, 1800);
            }
            return true;
          } catch (err) {
            log.error('Failed to save persona document', err);
            personaSaveFailedRef.current = true;
            if (targetWsId === activeWorkspaceIdRef.current) {
              setPersonaSaveError(true);
            }
            notificationService.error(t('nursery.assistant.personaDocSaveFailed'));
            return false;
          } finally {
            setPersonaSaveCount((count) => Math.max(0, count - 1));
          }
        });
      personaSaveQueueRef.current = saveResult.then(
        () => undefined,
        () => undefined,
      );
      return saveResult;
    },
    [reloadIdentityDocument, syncIdentityFromWrittenContent, t],
  );

  const flushPersonaWriteRef = useRef(flushPersonaWrite);
  flushPersonaWriteRef.current = flushPersonaWrite;

  const flushPendingPersonaDoc = useCallback(async (): Promise<boolean> => {
    if (resettingPersonaRef.current) return false;
    setFlushingPersona(true);
    try {
      // 循环排空 pending，确保等待旧保存期间继续输入的新草稿同样落盘，绝不丢稿
      while (true) {
        if (personaSaveTimerRef.current) {
          clearTimeout(personaSaveTimerRef.current);
          personaSaveTimerRef.current = null;
        }
        const pending = personaPendingRef.current;
        if (!pending) {
          await personaSaveQueueRef.current.catch(() => undefined);
          if (personaPendingRef.current) {
            continue;
          }
          return !personaSaveFailedRef.current;
        }
        const seqAtDispatch = personaEditSeqRef.current;
        const ok = await flushPersonaWriteRef.current(
          pending.workspaceId,
          pending.workspacePath,
          pending.file,
          pending.content,
          pending.version,
          pending.generation,
        );
        if (!ok) return false;
        if (!personaPendingRef.current && personaEditSeqRef.current === seqAtDispatch) {
          return true;
        }
      }
    } finally {
      setFlushingPersona(false);
    }
  }, []);

  const loadPersonaDoc = useCallback(
    async (fileName: PersonaDocFile) => {
      const seq = ++personaLoadSeqRef.current;
      const targetWsId = workspaceId;
      const targetWsPath = workspacePath;
      if (!targetWsId || !targetWsPath) {
        setPersonaDoc({
          fileName,
          originalContent: '',
          content: '',
          loading: false,
          error: null,
        });
        return;
      }
      setPersonaDoc({
        fileName,
        originalContent: '',
        content: '',
        loading: true,
        error: null,
      });
      const fullPath = personaDocFullPath(targetWsPath, fileName);
      try {
        // 读取 IDENTITY.md 前先等待名片自动保存落盘并检查结果，失败时禁止覆盖加载
        if (fileName === 'IDENTITY.md') {
          const identitySaved = await flushPendingNameAndIdentityRef.current();
          if (seq !== personaLoadSeqRef.current) return;
          if (!identitySaved) {
            setPersonaDoc({
              fileName,
              originalContent: '',
              content: '',
              loading: false,
              error: identitySaveFailedLabelRef.current,
            });
            return;
          }
          await waitForIdentityFileIdle(targetWsId, fullPath);
        }
        await personaSaveQueueRef.current.catch(() => undefined);
        if (seq !== personaLoadSeqRef.current) return;
        const content = await workspaceAPI.readWorkspaceFile(targetWsId, fullPath);
        if (seq !== personaLoadSeqRef.current) return;
        setPersonaDoc({
          fileName,
          originalContent: content,
          content,
          loading: false,
          error: null,
        });
      } catch (err) {
        if (seq !== personaLoadSeqRef.current) return;
        if (isFileMissingError(err)) {
          setPersonaDoc({
            fileName,
            originalContent: '',
            content: '',
            loading: false,
            error: null,
          });
        } else {
          setPersonaDoc({
            fileName,
            originalContent: '',
            content: '',
            loading: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    },
    [workspaceId, workspacePath],
  );

  // 切到人设 Tab、切换文件或切换助理时加载对应文档
  useEffect(() => {
    if (activeTab !== 'persona') return;
    void loadPersonaDoc(activePersonaFile);
  }, [activePersonaFile, activeTab, loadPersonaDoc]);

  // 组件卸载或工作区切换前自动落盘待保存内容
  useEffect(() => {
    return () => {
      if (personaSaveTimerRef.current) {
        clearTimeout(personaSaveTimerRef.current);
        personaSaveTimerRef.current = null;
      }
      if (personaSavedTimerRef.current) {
        clearTimeout(personaSavedTimerRef.current);
        personaSavedTimerRef.current = null;
      }
      const pending = personaPendingRef.current;
      if (pending) {
        void flushPersonaWriteRef.current(
          pending.workspaceId,
          pending.workspacePath,
          pending.file,
          pending.content,
          pending.version,
          pending.generation,
        );
      }
    };
  }, [workspaceId, workspacePath]);

  const handleSelectPersonaFile = useCallback(
    async (nextFileRaw: string) => {
      if (resettingPersonaRef.current) return;
      const nextFile = nextFileRaw as PersonaDocFile;
      if (nextFile === activePersonaFile) return;
      const saved = await flushPendingPersonaDoc();
      // 自动保存失败时阻止切文件并保留草稿供用户重试
      if (!saved) return;
      if (resettingPersonaRef.current) return;
      setActivePersonaFile(nextFile);
    },
    [activePersonaFile, flushPendingPersonaDoc],
  );

  const handlePersonaDocChange = useCallback(
    (value: string) => {
      if (!workspaceId || !workspacePath || resettingPersonaRef.current) return;
      if (value === personaDoc.content) return;
      const targetFile = personaDoc.fileName;
      const version = ++personaEditSeqRef.current;
      const generation = personaGenerationRef.current;
      setPersonaSavedFlash(false);
      setPersonaSaveError(false);
      personaSaveFailedRef.current = false;
      setPersonaDoc((prev) => ({ ...prev, content: value }));
      personaPendingRef.current = {
        workspaceId,
        workspacePath,
        file: targetFile,
        content: value,
        version,
        generation,
      };
      if (personaSaveTimerRef.current) clearTimeout(personaSaveTimerRef.current);
      personaSaveTimerRef.current = setTimeout(() => {
        personaSaveTimerRef.current = null;
        if (resettingPersonaRef.current) return;
        const pending = personaPendingRef.current;
        if (
          !pending ||
          pending.file !== targetFile ||
          pending.workspaceId !== workspaceId ||
          pending.version !== version
        ) {
          return;
        }
        void flushPersonaWrite(
          pending.workspaceId,
          pending.workspacePath,
          pending.file,
          pending.content,
          pending.version,
          pending.generation,
        );
      }, 600);
    },
    [flushPersonaWrite, personaDoc.content, personaDoc.fileName, workspaceId, workspacePath],
  );

  const handleManualSavePersonaDoc = useCallback(() => {
    if (
      !workspaceId ||
      !workspacePath ||
      resettingPersonaRef.current ||
      personaDoc.loading ||
      personaDoc.error ||
      personaSaveCount > 0 ||
      (personaDoc.content === personaDoc.originalContent && !personaSaveError)
    ) {
      return;
    }
    if (personaSaveTimerRef.current) {
      clearTimeout(personaSaveTimerRef.current);
      personaSaveTimerRef.current = null;
    }
    const version = ++personaEditSeqRef.current;
    const generation = personaGenerationRef.current;
    personaPendingRef.current = {
      workspaceId,
      workspacePath,
      file: personaDoc.fileName,
      content: personaDoc.content,
      version,
      generation,
    };
    void flushPersonaWrite(
      workspaceId,
      workspacePath,
      personaDoc.fileName,
      personaDoc.content,
      version,
      generation,
    );
  }, [
    flushPersonaWrite,
    personaDoc,
    personaSaveCount,
    personaSaveError,
    workspaceId,
    workspacePath,
  ]);

  // 统一的人设重置串行事务：由“恢复默认模板”和顶部菜单“重置默认助理”共同复用。
  // 单一持锁方原则：若调用 useAgentIdentityDocument.resetPersonaFiles，严禁在此处再外包 IDENTITY.md 锁以免双锁自死锁。
  const runPersonaResetTransaction = useCallback(
    async (
      performReset: (targetWsId: string, targetWsPath: string) => Promise<void>,
      options: { reloadPersonaDoc?: boolean; reloadIdentity?: boolean } = {},
    ): Promise<boolean> => {
      if (!workspaceId || resettingPersonaRef.current) return false;
      const targetWsId = workspaceId;
      const targetWsPath = workspacePath;
      const targetFile = activePersonaFileRef.current;
      const resetGeneration = ++personaGenerationRef.current;

      resettingPersonaRef.current = true;
      setResettingPersona(true);
      if (personaSaveTimerRef.current) {
        clearTimeout(personaSaveTimerRef.current);
        personaSaveTimerRef.current = null;
      }
      if (nameSaveTimerRef.current) {
        clearTimeout(nameSaveTimerRef.current);
        nameSaveTimerRef.current = null;
      }
      personaPendingRef.current = null;
      personaSaveFailedRef.current = false;
      setPersonaSaveError(false);

      const resetTask = personaSaveQueueRef.current
        .catch(() => undefined)
        .then(async () => {
          if (
            activeWorkspaceIdRef.current !== targetWsId ||
            personaGenerationRef.current !== resetGeneration
          ) {
            return;
          }
          await performReset(targetWsId, targetWsPath);
        });

      personaSaveQueueRef.current = resetTask.then(
        () => undefined,
        () => undefined,
      );

      try {
        await resetTask;
        if (
          activeWorkspaceIdRef.current === targetWsId &&
          personaGenerationRef.current === resetGeneration
        ) {
          personaGenerationRef.current += 1;
          if (options.reloadIdentity) {
            await reloadIdentityDocument();
          }
          if (options.reloadPersonaDoc) {
            await loadPersonaDoc(targetFile);
          }
        }
        return true;
      } finally {
        resettingPersonaRef.current = false;
        setResettingPersona(false);
      }
    },
    [loadPersonaDoc, reloadIdentityDocument, workspaceId, workspacePath],
  );

  const handleResetPersonaTemplate = useCallback(async () => {
    if (!workspaceId || resettingPersonaRef.current) return;
    const confirmed = await confirmDanger(
      t('identity.resetConfirmTitle'),
      t('identity.resetConfirmMessage'),
      { confirmText: t('identity.resetConfirmAction') },
    );
    if (!confirmed || resettingPersonaRef.current) return;

    try {
      const completed = await runPersonaResetTransaction(
        async (targetWsId, targetWsPath) => {
          if (typeof resetPersonaFiles === 'function') {
            // Hook 内部独占 IDENTITY.md 锁，此处绝不再外包 runWithIdentityFileLock
            await resetPersonaFiles();
            return;
          }
          const identityPath = targetWsPath
            ? personaDocFullPath(targetWsPath, 'IDENTITY.md')
            : '';
          if (identityPath) {
            await runWithIdentityFileLock(targetWsId, identityPath, () =>
              workspaceAPI.resetWorkspacePersonaFiles(targetWsId),
            );
          } else {
            await workspaceAPI.resetWorkspacePersonaFiles(targetWsId);
          }
        },
        { reloadPersonaDoc: true },
      );
      if (completed) {
        notificationService.success(t('identity.resetSuccess'));
      }
    } catch (err) {
      log.error('Failed to reset persona files', err);
      notificationService.error(t('identity.resetFailed'));
    }
  }, [resetPersonaFiles, runPersonaResetTransaction, t, workspaceId]);

  const personaDocSections = useMemo(
    () => splitMarkdownFrontmatter(personaDoc.content),
    [personaDoc.content],
  );

  const handlePersonaFrontmatterChange = useCallback(
    (frontmatter: string) => {
      if (!personaDocSections.hasFrontmatter) return;
      handlePersonaDocChange(
        joinMarkdownFrontmatter(frontmatter, personaDocSections.body, {
          preserveFrontmatterBlock: true,
        }),
      );
    },
    [handlePersonaDocChange, personaDocSections],
  );

  const handlePersonaBodyChange = useCallback(
    (body: string) => {
      if (personaDocSections.hasFrontmatter) {
        handlePersonaDocChange(
          joinMarkdownFrontmatter(personaDocSections.frontmatter, body, {
            preserveFrontmatterBlock: true,
          }),
        );
        return;
      }
      handlePersonaDocChange(body);
    },
    [handlePersonaDocChange, personaDocSections],
  );

  const personaDirty = personaDoc.content !== personaDoc.originalContent;

  const personaEditability = useMemo(
    () =>
      analyzeMarkdownEditability(
        personaDocSections.hasFrontmatter ? personaDocSections.body : personaDoc.content,
      ),
    [personaDoc.content, personaDocSections.body, personaDocSections.hasFrontmatter],
  );

  const personaDocOptions = useMemo(
    () => [
      { value: 'SOUL.md', label: t('settings.persona.tabs.soul') },
      { value: 'USER.md', label: t('settings.persona.tabs.user') },
      { value: 'IDENTITY.md', label: t('settings.persona.tabs.identity') },
    ],
    [t],
  );

  // ── Tab 4: 协作偏好（Tag 输入）+ Chief 统筹区 + 工作区与危险区 ──────────
  const assistantSuperAgentId = workspace?.assistantId?.trim() || workspaceId;
  const chiefProfileCard = useMemo(
    () =>
      superAgentOverview?.profiles.find(
        (p) => p.assistantId === assistantSuperAgentId || p.assistantId === workspaceId,
      ) ?? null,
    [assistantSuperAgentId, superAgentOverview?.profiles, workspaceId],
  );

  const [specialtyTags, setSpecialtyTags] = useState<string[]>([]);
  const [specialtyInput, setSpecialtyInput] = useState('');
  const [preferredHelperEngines, setPreferredHelperEngines] = useState<string[]>([]);
  const [collaborationNotes, setCollaborationNotes] = useState('');
  const profileSyncedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const specs = chiefProfileCard?.specialties ?? [];
    const engines = chiefProfileCard?.preferredWorkerEngines ?? [];
    const notes = chiefProfileCard?.notes ?? '';
    const key = `${workspaceId}|${chiefProfileCard?.assistantId ?? ''}|${specs.join('|')}|${engines.join('|')}|${notes}`;
    if (profileSyncedKeyRef.current === key) return;
    profileSyncedKeyRef.current = key;
    setSpecialtyTags(specs);
    setSpecialtyInput('');
    setPreferredHelperEngines(engines);
    setCollaborationNotes(notes);
  }, [
    chiefProfileCard?.assistantId,
    chiefProfileCard?.notes,
    chiefProfileCard?.preferredWorkerEngines,
    chiefProfileCard?.specialties,
    workspaceId,
  ]);

  const addSpecialtyTags = useCallback((rawText: string) => {
    const parts = rawText
      .split(/[,，\n]/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    setSpecialtyTags((prev) => {
      const next = [...prev];
      for (const part of parts) {
        if (!next.includes(part)) next.push(part);
      }
      return next;
    });
  }, []);

  const handleSpecialtyKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
        e.preventDefault();
        if (specialtyInput.trim()) {
          addSpecialtyTags(specialtyInput);
          setSpecialtyInput('');
        }
        return;
      }
      if (e.key === 'Backspace' && !specialtyInput && specialtyTags.length > 0) {
        setSpecialtyTags((prev) => prev.slice(0, -1));
      }
    },
    [addSpecialtyTags, specialtyInput, specialtyTags.length],
  );

  const handleRemoveSpecialtyTag = useCallback((tagToRemove: string) => {
    setSpecialtyTags((prev) => prev.filter((item) => item !== tagToRemove));
  }, []);

  const handleTogglePreferredEngine = useCallback((engine: string) => {
    setPreferredHelperEngines((prev) =>
      prev.includes(engine) ? prev.filter((item) => item !== engine) : [...prev, engine],
    );
  }, []);

  const handleSaveCollaborationProfile = useCallback(async () => {
    if (!assistantSuperAgentId) return;
    // 若输入框还有未回车的残留文本，保存时一并纳入
    const finalTags = [...specialtyTags];
    for (const part of specialtyInput.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean)) {
      if (!finalTags.includes(part)) finalTags.push(part);
    }
    if (specialtyInput.trim()) {
      setSpecialtyTags(finalTags);
      setSpecialtyInput('');
    }
    try {
      await updateChiefProfileCard({
        assistantId: assistantSuperAgentId,
        displayName: identityName,
        engine: normalizeHarnessToSuperAgentEngine(currentHarnessType),
        specialties: finalTags,
        preferredWorkerEngines: preferredHelperEngines,
        notes: collaborationNotes.trim(),
      });
      notificationService.success(t('settings.superAgent.profileSaved'));
    } catch {
      notificationService.error(t('settings.actions.saveFailed'));
    }
  }, [
    assistantSuperAgentId,
    collaborationNotes,
    currentHarnessType,
    identityName,
    preferredHelperEngines,
    specialtyInput,
    specialtyTags,
    t,
    updateChiefProfileCard,
  ]);

  // Chief 专属统筹参数（范围与后端 orchestrator.rs 100% 对齐：写槽 1-32、重试 0-5）
  const [chiefMaxWriteWorkers, setChiefMaxWriteWorkers] = useState(
    chiefConfig?.maxConcurrentWriteWorkers ?? 4,
  );
  const [chiefMaxRetryRounds, setChiefMaxRetryRounds] = useState(
    chiefConfig?.maxRetryRounds ?? 2,
  );
  const chiefSyncedKeyRef = useRef<string | null>(null);
  const chiefPatchSeqRef = useRef(0);
  const chiefInFlightCountRef = useRef(0);

  useEffect(() => {
    if (!chiefConfig) return;
    // 在途提交期间不被旧快照回卷本地刚输入的最新值
    if (chiefInFlightCountRef.current > 0) return;
    const key = `${chiefConfig.maxConcurrentWriteWorkers}|${chiefConfig.maxRetryRounds}|${chiefConfig.updatedAt}`;
    if (chiefSyncedKeyRef.current === key) return;
    chiefSyncedKeyRef.current = key;
    setChiefMaxWriteWorkers(chiefConfig.maxConcurrentWriteWorkers);
    setChiefMaxRetryRounds(chiefConfig.maxRetryRounds);
  }, [chiefConfig]);

  const commitChiefPatch = useCallback(
    async (
      patch: Partial<{
        maxConcurrentWriteWorkers: number;
        maxRetryRounds: number;
        proactiveEnabled: boolean;
      }>,
    ) => {
      const seq = ++chiefPatchSeqRef.current;
      chiefInFlightCountRef.current += 1;
      try {
        await updateChiefConfig(patch);
        if (seq === chiefPatchSeqRef.current) {
          notificationService.success(t('chief.actions.saved'));
        }
      } catch {
        notificationService.error(t('settings.actions.saveFailed'));
      } finally {
        chiefInFlightCountRef.current = Math.max(0, chiefInFlightCountRef.current - 1);
      }
    },
    [t, updateChiefConfig],
  );

  const handleSaveChiefWriteWorkers = useCallback(
    async (rawWorkers: number) => {
      const rounded = Number.isFinite(rawWorkers) ? Math.round(rawWorkers) : 4;
      const clampedWorkers = Math.max(1, Math.min(32, rounded));
      setChiefMaxWriteWorkers(clampedWorkers);
      await commitChiefPatch({ maxConcurrentWriteWorkers: clampedWorkers });
    },
    [commitChiefPatch],
  );

  const handleSaveChiefRetryRounds = useCallback(
    async (rawRetries: number) => {
      // 允许 0（禁用自动重试），严禁用 || 2 覆盖 0
      const rounded = Number.isFinite(rawRetries) ? Math.round(rawRetries) : 0;
      const clampedRetries = Math.max(0, Math.min(5, rounded));
      setChiefMaxRetryRounds(clampedRetries);
      await commitChiefPatch({ maxRetryRounds: clampedRetries });
    },
    [commitChiefPatch],
  );

  const handleProactiveToggle = useCallback(
    async (checked: boolean) => {
      await commitChiefPatch({ proactiveEnabled: checked });
    },
    [commitChiefPatch],
  );

  const handleRunPatrol = useCallback(async () => {
    try {
      const alerts = await runPatrol();
      notificationService.success(t('chief.actions.patrolDone', { count: alerts.length }));
    } catch {
      notificationService.error(t('chief.actions.patrolFailed'));
    }
  }, [runPatrol, t]);

  const handleOpenCommandCenter = useCallback(() => {
    useSceneStore.getState().openScene('super-agent');
  }, []);

  // ── 顶部操作：切助理、直接对话、⋯ 菜单、工作区与危险操作 ────────────────
  const [actionBusy, setActionBusy] = useState<'hide' | 'delete' | 'reset' | 'primary' | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);

  const flushAllPendingEdits = useCallback(async (): Promise<boolean> => {
    const identityOk = await flushPendingNameAndIdentity();
    const personaOk = await flushPendingPersonaDoc();
    return identityOk && personaOk;
  }, [flushPendingNameAndIdentity, flushPendingPersonaDoc]);

  const handleSwitchTarget = useCallback(
    async (target: AssistantSwitchTarget) => {
      setSwitcherOpen(false);
      const saved = await flushAllPendingEdits();
      if (!saved) return;
      onSelectAssistant?.(target);
    },
    [flushAllPendingEdits, onSelectAssistant],
  );

  const handleBackClick = useCallback(async () => {
    const saved = await flushAllPendingEdits();
    if (!saved) return;
    onBack?.();
  }, [flushAllPendingEdits, onBack]);

  const handleStartChatClick = useCallback(async () => {
    const saved = await flushAllPendingEdits();
    if (!saved) return;
    if (onStartChat) {
      await onStartChat(workspace, isChiefMode);
      return;
    }
    try {
      const targetWorkspace = isChiefMode
        ? workspace ?? (await ensureChiefAssistantWorkspace(chiefConfig))
        : workspace;
      if (!targetWorkspace || typeof setActiveWorkspace !== 'function') return;
      const { openLatestAssistantSession } = await import(
        '@/app/components/NavPanel/sections/workspaces/openLatestAssistantSession'
      );
      await openLatestAssistantSession(targetWorkspace, setActiveWorkspace);
    } catch (err) {
      log.error('Failed to open assistant chat', err);
      notificationService.error(t('nursery.card.openFailed'));
    }
  }, [chiefConfig, flushAllPendingEdits, isChiefMode, onStartChat, setActiveWorkspace, t, workspace]);

  const handleSetPrimaryAssistant = useCallback(async () => {
    if (!workspaceId || isChiefMode || isPrimaryAssistant || typeof setPrimaryAssistantWorkspace !== 'function') {
      return;
    }
    setActionBusy('primary');
    try {
      await setPrimaryAssistantWorkspace(workspaceId);
      notificationService.success(t('nursery.card.setPrimarySuccess'));
    } catch (err) {
      log.error('Failed to set primary assistant', err);
      notificationService.error(t('nursery.card.setPrimaryFailed'));
    } finally {
      setActionBusy(null);
    }
  }, [isChiefMode, isPrimaryAssistant, setPrimaryAssistantWorkspace, t, workspaceId]);

  const handleOpenFolder = useCallback(async () => {
    if (!workspacePath) return;
    try {
      await workspaceAPI.revealInExplorer(workspacePath, workspaceId || undefined);
    } catch (err) {
      log.error('Failed to reveal assistant workspace directory', err);
      notificationService.error(t('settings.rows.workspace.openFolderFailed'));
    }
  }, [t, workspaceId, workspacePath]);

  const handleCopyWorkspacePath = useCallback(async () => {
    if (!workspacePath) return;
    try {
      await navigator.clipboard?.writeText(workspacePath);
      setCopiedPath(true);
      setTimeout(() => setCopiedPath(false), 1600);
    } catch {
      notificationService.error(t('settings.actions.saveFailed'));
    }
  }, [t, workspacePath]);

  const handleHideAssistant = useCallback(async () => {
    if (!workspaceId || isChiefMode || actionBusy || typeof closeWorkspaceById !== 'function') return;
    setActionBusy('hide');
    try {
      const saved = await flushAllPendingEdits();
      if (!saved) return;
      await closeWorkspaceById(workspaceId);
      notificationService.success?.(t('settings.actions.hiddenSuccess'));
      onBack?.();
    } catch (err) {
      log.error('Failed to hide assistant', err);
      notificationService.error(t('settings.actions.hideFailed'));
    } finally {
      setActionBusy(null);
    }
  }, [actionBusy, closeWorkspaceById, flushAllPendingEdits, isChiefMode, onBack, t, workspaceId]);

  const handleDeleteOrReset = useCallback(async () => {
    if (!workspaceId || isChiefMode || actionBusy) return;
    if (isPrimaryAssistant) {
      if (typeof resetAssistantWorkspace !== 'function') return;
      const confirmed = await confirmDanger(
        t('settings.actions.resetConfirmTitle'),
        t('settings.actions.resetConfirmMessage', { name: identityName }),
        { confirmText: t('settings.actions.resetConfirm') },
      );
      if (!confirmed) return;
      setActionBusy('reset');
      try {
        await runPersonaResetTransaction(
          async (targetWsId, targetWsPath) => {
            const identityPath = targetWsPath
              ? personaDocFullPath(targetWsPath, 'IDENTITY.md')
              : '';
            if (identityPath) {
              await runWithIdentityFileLock(targetWsId, identityPath, () =>
                resetAssistantWorkspace(targetWsId),
              );
            } else {
              await resetAssistantWorkspace(targetWsId);
            }
          },
          { reloadIdentity: true, reloadPersonaDoc: activeTab === 'persona' },
        );
        notificationService.success?.(t('settings.actions.resetSuccess'));
      } catch (err) {
        log.error('Failed to reset primary assistant', err);
        notificationService.error(t('settings.actions.resetFailed'));
      } finally {
        setActionBusy(null);
      }
      return;
    }

    if (typeof deleteAssistantWorkspace !== 'function') return;
    const confirmed = await confirmDanger(
      t('nursery.card.deleteConfirmTitle'),
      t('nursery.card.deleteConfirmMessage', { name: identityName }),
      { confirmText: t('nursery.card.deleteConfirm') },
    );
    if (!confirmed) return;
    setActionBusy('delete');
    try {
      await deleteAssistantWorkspace(workspaceId);
      removeLocalProfile(workspaceId);
      onBack?.();
    } catch (err) {
      log.error('Failed to delete assistant', err);
      notificationService.error(t('nursery.card.deleteFailed'));
    } finally {
      setActionBusy(null);
    }
  }, [
    actionBusy,
    activeTab,
    deleteAssistantWorkspace,
    identityName,
    isChiefMode,
    isPrimaryAssistant,
    onBack,
    removeLocalProfile,
    resetAssistantWorkspace,
    runPersonaResetTransaction,
    t,
    workspaceId,
  ]);

  // 顶部助理切换菜单项（Chief 置顶 + 全部常规助理）
  const switcherMenuItems = useMemo<MenuEntry[]>(() => {
    const items: MenuEntry[] = [];
    const chiefLabel = resolveChiefDisplayName(
      chiefWorkspace?.identity?.name || chiefConfig?.displayName || chiefWorkspace?.name,
      t('chief.title'),
    );
    items.push({
      id: 'switch-chief',
      label: `${chiefLabel} · ${t('chief.tierBadge')}`,
      role: 'menuitemradio',
      checked: isChiefMode,
      icon: chiefWorkspace ? (
        <AssistantAvatar
          presetId={chiefWorkspace.identity?.avatar?.trim()}
          emoji={chiefWorkspace.identity?.emoji?.trim()}
          stableKey={chiefWorkspace.assistantId || chiefWorkspace.id}
          name={chiefLabel}
          size={18}
        />
      ) : (
        <Radar size={14} aria-hidden="true" />
      ),
      onSelect: () => {
        void handleSwitchTarget({ kind: 'chief' });
      },
    });

    const regularAssistants = assistantWorkspacesList.filter((w) => !isChiefAssistantWorkspace(w));
    if (regularAssistants.length > 0) {
      items.push({ id: 'switch-sep', label: '', separator: true });
      for (const item of regularAssistants) {
        const label = resolveAssistantName(item, t('shared:agents.Claw'));
        const isCurrent = !isChiefMode && item.id === workspaceId;
        items.push({
          id: `switch-${item.id}`,
          label: item.id === primaryAssistantWorkspaceId
            ? `${label} · ${t('nursery.card.primaryBadge')}`
            : label,
          role: 'menuitemradio',
          checked: isCurrent,
          icon: (
            <AssistantAvatar
              presetId={item.identity?.avatar?.trim()}
              emoji={item.identity?.emoji?.trim()}
              stableKey={item.assistantId || item.id}
              name={label}
              size={18}
            />
          ),
          onSelect: () => {
            void handleSwitchTarget({ kind: 'assistant', workspaceId: item.id });
          },
        });
      }
    }
    return items;
  }, [
    assistantWorkspacesList,
    chiefConfig?.displayName,
    chiefWorkspace,
    handleSwitchTarget,
    isChiefMode,
    primaryAssistantWorkspaceId,
    t,
    workspaceId,
  ]);

  // 顶部 `⋯` 溢出菜单项
  const overflowMenuItems = useMemo<MenuEntry[]>(() => {
    const items: MenuEntry[] = [];
    if (!isChiefMode && !isPrimaryAssistant && workspaceId && typeof setPrimaryAssistantWorkspace === 'function') {
      items.push({
        id: 'overflow-set-primary',
        label: t('nursery.card.setPrimary'),
        icon: <Star size={14} aria-hidden="true" />,
        onSelect: () => {
          void handleSetPrimaryAssistant();
        },
      });
    }
    if (workspacePath) {
      items.push({
        id: 'overflow-open-folder',
        label: t('settings.rows.workspace.openFolder'),
        icon: <FolderOpen size={14} aria-hidden="true" />,
        onSelect: () => {
          void handleOpenFolder();
        },
      });
    }
    if (!isChiefMode && workspaceId) {
      if (items.length > 0) {
        items.push({ id: 'overflow-sep', label: '', separator: true });
      }
      items.push({
        id: 'overflow-hide',
        label: t('settings.actions.hide'),
        icon: <EyeOff size={14} aria-hidden="true" />,
        onSelect: () => {
          void handleHideAssistant();
        },
      });
      items.push({
        id: isPrimaryAssistant ? 'overflow-reset' : 'overflow-delete',
        label: isPrimaryAssistant ? t('settings.actions.reset') : t('settings.actions.delete'),
        icon: isPrimaryAssistant ? (
          <RotateCcw size={14} aria-hidden="true" />
        ) : (
          <Trash2 size={14} aria-hidden="true" />
        ),
        tone: 'danger',
        onSelect: () => {
          void handleDeleteOrReset();
        },
      });
    }
    return items;
  }, [
    handleDeleteOrReset,
    handleHideAssistant,
    handleOpenFolder,
    handleSetPrimaryAssistant,
    isChiefMode,
    isPrimaryAssistant,
    setPrimaryAssistantWorkspace,
    t,
    workspaceId,
    workspacePath,
  ]);

  const tabItems = useMemo<TabGroupItem[]>(
    () => [
      {
        value: 'general',
        label: t('settings.tabs.general'),
        icon: <Sliders size={14} aria-hidden="true" />,
        tabProps: { 'data-testid': 'assistant-settings-tab-general' },
      },
      {
        value: 'persona',
        label: t('settings.tabs.persona'),
        icon: <FileText size={14} aria-hidden="true" />,
        tabProps: { 'data-testid': 'assistant-settings-tab-persona' },
      },
      {
        value: 'schedules',
        label: t('settings.tabs.schedules'),
        icon: <CalendarClock size={14} aria-hidden="true" />,
        tabProps: { 'data-testid': 'assistant-settings-tab-schedules' },
      },
      {
        value: 'advanced',
        label: t('settings.tabs.advanced'),
        icon: <SlidersHorizontal size={14} aria-hidden="true" />,
        tabProps: { 'data-testid': 'assistant-settings-tab-advanced' },
      },
    ],
    [t],
  );

  const handleTabChange = useCallback(
    async (nextTab: string) => {
      if (resettingPersonaRef.current) return;
      if (activeTab === 'persona' && nextTab !== 'persona') {
        const saved = await flushPendingPersonaDoc();
        if (!saved) return;
      }
      if (activeTab !== 'persona' && nextTab === 'persona') {
        const identitySaved = await flushPendingNameAndIdentity();
        if (!identitySaved) {
          notificationService.error(t('identity.avatarSaveFailed'));
          return;
        }
      }
      setActiveTab(nextTab as AssistantSettingsTab);
    },
    [activeTab, flushPendingNameAndIdentity, flushPendingPersonaDoc, t],
  );

  const currentInstallState = getHarnessInstallState(currentHarnessType);
  const resolvedComponentId = componentId ?? (isChiefMode ? 'chief-config-page' : 'assistant-config-page');
  const resolvedTestId = testId ?? (isChiefMode ? 'chief-config-page' : 'assistant-settings-page');

  const identityStatusText =
    combinedIdentityStatus === 'saving'
      ? t('identity.avatarSaving')
      : combinedIdentityStatus === 'saved'
        ? t('identity.avatarSaved')
        : combinedIdentityStatus === 'error'
          ? t('identity.avatarSaveFailed')
          : null;

  return (
    <div
      className={`asp-root asp-root--${layout}`}
      data-layout={layout}
      data-chief-mode={isChiefMode ? 'true' : 'false'}
      data-openbitfun-component={resolvedComponentId}
      data-openbitfun-part="root"
      data-testid={resolvedTestId}
    >
      {/* ── 顶栏：返回 / 助理切换下拉 + 直接对话 + ⋯ 溢出菜单 ── */}
      <header
        className="asp-topbar"
        data-openbitfun-component={resolvedComponentId}
        data-openbitfun-part="toolbar"
      >
        <div className="asp-topbar__inner">
          <div className="asp-topbar__left">
            {layout === 'page' && onBack ? (
              <>
                <button
                  type="button"
                  className="asp-topbar__back"
                  onClick={() => { void handleBackClick(); }}
                  data-openbitfun-component={resolvedComponentId}
                  data-openbitfun-part="back"
                  data-testid="assistant-settings-back"
                >
                  <ChevronLeft size={15} aria-hidden="true" />
                  <span>{t('settings.backToList')}</span>
                </button>
                <span className="asp-topbar__sep" aria-hidden="true">/</span>
              </>
            ) : null}

            <button
              ref={switcherAnchorRef}
              type="button"
              className="asp-switcher-trigger"
              aria-haspopup="menu"
              aria-expanded={switcherOpen}
              onClick={() => setSwitcherOpen((open) => !open)}
              disabled={!onSelectAssistant && switcherMenuItems.length <= 1}
              data-testid="assistant-settings-switcher"
            >
              <span className="asp-switcher-trigger__avatar" aria-hidden="true">
                {workspace ? (
                  <AssistantAvatar
                    presetId={displayIdentity.avatar}
                    emoji={displayIdentity.emoji}
                    stableKey={workspace.assistantId || workspace.id}
                    name={identityName}
                    size={22}
                  />
                ) : (
                  <Radar size={15} />
                )}
              </span>
              <OverflowText className="asp-switcher-trigger__name">{identityName}</OverflowText>
              {isChiefMode ? (
                <span className="asp-pill asp-pill--accent" data-testid="assistant-settings-role-badge">
                  {t('chief.tierBadge')}
                </span>
              ) : isPrimaryAssistant ? (
                <span className="asp-pill" data-testid="assistant-settings-role-badge">
                  {t('nursery.card.primaryBadge')}
                </span>
              ) : null}
              <ChevronDown size={14} className="asp-switcher-trigger__chevron" aria-hidden="true" />
            </button>

            <MenuPopover
              open={switcherOpen}
              onClose={() => setSwitcherOpen(false)}
              anchorRef={switcherAnchorRef}
              items={switcherMenuItems}
              placement="bottom"
            />
          </div>

          <div className="asp-topbar__actions">
            <Button
              type="button"
              variant="primary"
              size="sm"
              leadingIcon={<MessageSquare size={14} aria-hidden="true" />}
              onClick={() => { void handleStartChatClick(); }}
              data-testid="assistant-settings-start-chat"
            >
              {t('chief.actions.startChat')}
            </Button>

            {overflowMenuItems.length > 0 ? (
              <>
                <Button
                  ref={overflowAnchorRef}
                  type="button"
                  variant="quiet"
                  size="sm"
                  aria-label={t('settings.topbar.moreActions')}
                  aria-haspopup="menu"
                  aria-expanded={overflowOpen}
                  onClick={() => setOverflowOpen((open) => !open)}
                  data-testid="assistant-settings-overflow"
                >
                  <MoreHorizontal size={16} aria-hidden="true" />
                </Button>
                <MenuPopover
                  open={overflowOpen}
                  onClose={() => setOverflowOpen(false)}
                  anchorRef={overflowAnchorRef}
                  items={overflowMenuItems}
                  placement="bottom"
                />
              </>
            ) : null}
          </div>
        </div>

        {/* ── 4 个专注 Tab 栏 ── */}
        <div className="asp-tabs-bar">
          <div className="asp-tabs-bar__inner">
            <TabGroup
              items={tabItems}
              value={activeTab}
              onValueChange={(next) => { void handleTabChange(next); }}
              size="sm"
              aria-label={t('settings.tabs.ariaLabel')}
            />
          </div>
        </div>
      </header>

      {/* ── 内容区：一稿两用单栏 880px 居中（page）或紧凑全宽（drawer） ── */}
      {activeTab === 'general' ? (
        <ConfigPageLayout className="asp-scroll-host">
          <div className="asp-body" data-testid="assistant-settings-panel-general">
            {/* 1. 身份名片卡 */}
            <section
              className="asp-identity-card"
              data-openbitfun-component={resolvedComponentId}
              data-openbitfun-part="identity"
              data-testid="assistant-settings-identity-card"
            >
              <div className="asp-identity-card__head">
                <button
                  type="button"
                  className="asp-identity-card__avatar-btn"
                  onClick={() => setAvatarDialogOpen(true)}
                  disabled={identityUnavailable}
                  aria-label={t('identity.avatarChange')}
                  title={t('identity.avatarChange')}
                  data-testid="assistant-settings-avatar-trigger"
                >
                  {workspace ? (
                    <AssistantAvatar
                      presetId={displayIdentity.avatar}
                      emoji={displayIdentity.emoji}
                      stableKey={workspace.assistantId || workspace.id}
                      name={identityName}
                      size={52}
                    />
                  ) : (
                    <span className="asp-identity-card__avatar-fallback" aria-hidden="true">
                      <Radar size={24} />
                    </span>
                  )}
                  <span className="asp-identity-card__avatar-badge" aria-hidden="true">
                    <Pencil size={10} />
                  </span>
                </button>

                <div className="asp-identity-card__summary">
                  <div className="asp-identity-card__title-row">
                    <h2 className="asp-identity-card__name">{identityName}</h2>
                    {isChiefMode ? (
                      <span className="asp-pill asp-pill--accent">{t('chief.tierBadge')}</span>
                    ) : null}
                    {identityStatusText ? (
                      <span
                        className={`asp-save-status asp-save-status--${combinedIdentityStatus}`}
                        role="status"
                        aria-live="polite"
                        data-testid="assistant-settings-identity-status"
                      >
                        {identityStatusText}
                      </span>
                    ) : null}
                  </div>
                  <p className="asp-identity-card__hint">
                    {isChiefMode ? t('chief.subtitle') : t('settings.identityCard.subtitle')}
                  </p>
                </div>
              </div>

              <div className="asp-identity-card__grid">
                <label className="asp-field">
                  <span className="asp-field__label">{t('settings.identityCard.nameLabel')}</span>
                  <Input
                    size="sm"
                    value={nameDraft}
                    onValueChange={handleNameChange}
                    onBlur={handleNameBlur}
                    disabled={Boolean(workspace && identityLoading)}
                    placeholder={t('nursery.card.unnamed')}
                    aria-label={t('settings.identityCard.nameLabel')}
                    data-testid="assistant-settings-field-name"
                  />
                </label>

                <label className="asp-field">
                  <span className="asp-field__label">{t('identity.creature')}</span>
                  <Input
                    size="sm"
                    value={creatureDraft}
                    onValueChange={handleCreatureChange}
                    onBlur={() => { void flushIdentitySave(); }}
                    disabled={identityUnavailable}
                    placeholder={t('identity.creaturePlaceholderShort')}
                    aria-label={t('identity.creature')}
                    data-testid="assistant-settings-field-creature"
                  />
                </label>

                <label className="asp-field">
                  <span className="asp-field__label">{t('identity.vibe')}</span>
                  <Input
                    size="sm"
                    value={vibeDraft}
                    onValueChange={handleVibeChange}
                    onBlur={() => { void flushIdentitySave(); }}
                    disabled={identityUnavailable}
                    placeholder={t('identity.vibePlaceholderShort')}
                    aria-label={t('identity.vibe')}
                    data-testid="assistant-settings-field-vibe"
                  />
                </label>

                <label className="asp-field">
                  <span className="asp-field__label">{t('settings.identityCard.descLabel')}</span>
                  <Input
                    size="sm"
                    value={descDraft}
                    onValueChange={handleDescChange}
                    onBlur={handleDescBlur}
                    disabled={!workspace}
                    placeholder={t('hero.descPlaceholder')}
                    aria-label={t('settings.identityCard.descLabel')}
                    data-testid="assistant-settings-field-desc"
                  />
                </label>
              </div>
            </section>

            {/* 2. 运行引擎与模型 */}
            <ConfigPageSection
              title={t('settings.groups.engineAndModel')}
              data-testid="assistant-settings-section-engine"
            >
              <ConfigPageRow
                label={t('settings.rows.engine.label')}
                description={t('settings.rows.engine.description')}
                align="center"
                data-testid={isChiefMode ? 'chief-row-engine' : 'assistant-settings-row-engine'}
              >
                <Select
                  size="sm"
                  options={harnessOptions}
                  value={currentHarnessType}
                  onValueChange={handleEngineChange}
                  disabled={isEngineModelBusy || Boolean(isChiefMode && isChiefConfigBusy)}
                  leading={(
                    <span className="asp-engine-leading">
                      <HarnessBrandIcon
                        harnessKey={currentHarnessType}
                        label={getHarnessLabel(currentHarnessType)}
                        size={14}
                      />
                      <span
                        className={`asp-status-dot asp-status-dot--${currentInstallState}`}
                        aria-hidden="true"
                      />
                    </span>
                  )}
                  aria-label={t('settings.rows.engine.label')}
                />
              </ConfigPageRow>

              <ConfigPageRow
                label={t('settings.rows.model.label')}
                description={
                  isCurrentModelUnknownForEngine
                    ? t('settings.rows.model.incompatibleHint', { model: currentHarnessModelId })
                    : t('settings.rows.model.description')
                }
                align="center"
                data-testid="assistant-settings-row-model"
              >
                <Select
                  size="sm"
                  options={modelOptions}
                  value={currentHarnessModelId}
                  onValueChange={handleModelChange}
                  disabled={isEngineModelBusy || loadingModels || Boolean(isChiefMode && isChiefConfigBusy)}
                  placeholder={loadingModels ? t('settings.rows.model.loading') : t('settings.rows.model.followGlobal')}
                  aria-label={t('settings.rows.model.label')}
                />
              </ConfigPageRow>
            </ConfigPageSection>

            {/* 3. 专属记忆卡片 */}
            <ConfigPageSection
              title={t('settings.rows.memory.label')}
              data-testid="assistant-settings-section-memory"
            >
              <ConfigPageRow
                label={(
                  <span className="asp-memory-label">
                    <Brain size={14} aria-hidden="true" />
                    <span>{t('settings.rows.memory.cardTitle')}</span>
                    <span className="asp-memory-count" data-testid="assistant-settings-memory-count">
                      {loadingMemoryCount
                        ? '…'
                        : assistantMemoryCount !== null
                          ? t('settings.rows.memory.count', { count: assistantMemoryCount })
                          : t('empty.memory')}
                    </span>
                  </span>
                )}
                description={t('settings.rows.memory.description')}
                align="center"
                data-testid="assistant-settings-row-memory"
              >
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  trailingIcon={<ArrowUpRight size={13} aria-hidden="true" />}
                  onClick={handleOpenMemoryWorkbench}
                  data-testid="assistant-settings-open-memory"
                >
                  {t('settings.rows.memory.openWorkbench')}
                </Button>
              </ConfigPageRow>
            </ConfigPageSection>

            {/* 4. 底部极简一行全局配置入口（无假开关、无 6 行跳转占位、无 SessionsSection） */}
            <div className="asp-global-links" data-testid="assistant-settings-global-links">
              <span className="asp-global-links__prefix">{t('settings.globalLinks.prefix')}</span>
              <button
                type="button"
                className="asp-global-links__btn"
                onClick={handleOpenGlobalPermissions}
                data-testid="assistant-settings-link-permissions"
              >
                {t('settings.globalLinks.permissions')}
              </button>
              <span className="asp-global-links__dot" aria-hidden="true">·</span>
              <button
                type="button"
                className="asp-global-links__btn"
                onClick={handleOpenGlobalMcp}
                data-testid="assistant-settings-link-mcp"
              >
                {t('settings.globalLinks.mcp')}
              </button>
              <span className="asp-global-links__dot" aria-hidden="true">·</span>
              <button
                type="button"
                className="asp-global-links__btn"
                onClick={handleOpenGlobalSkills}
                data-testid="assistant-settings-link-skills"
              >
                <span>{t('settings.globalLinks.skills')}</span>
                <ArrowUpRight size={12} aria-hidden="true" />
              </button>
              {isChiefMode ? (
                <>
                  <span className="asp-global-links__dot" aria-hidden="true">·</span>
                  <button
                    type="button"
                    className="asp-global-links__btn"
                    onClick={handleOpenGlobalVector}
                    data-testid="assistant-settings-link-vector"
                  >
                    <span>{t('settings.globalLinks.vector')}</span>
                    <ArrowUpRight size={12} aria-hidden="true" />
                  </button>
                </>
              ) : null}
            </div>
          </div>
        </ConfigPageLayout>
      ) : null}

      {/* ── Tab 2: 人设与提示词（就地编辑，彻底告别弹窗套娃） ── */}
      {activeTab === 'persona' ? (
        <ScrollArea className="asp-scroll-host">
          <div className="asp-body asp-body--persona" data-testid="assistant-settings-panel-persona">
            <div className="asp-persona-toolbar">
              <SegmentedControl
                size="sm"
                options={personaDocOptions}
                value={activePersonaFile}
                disabled={resettingPersona || flushingPersona}
                onValueChange={(next) => { void handleSelectPersonaFile(next); }}
                aria-label={t('nursery.assistant.personaDocsTitle')}
                data-testid="assistant-settings-persona-switcher"
              />

              <div className="asp-persona-toolbar__right">
                <span
                  className="asp-persona-status"
                  role="status"
                  aria-live="polite"
                  data-testid="assistant-settings-persona-status"
                >
                  {personaSaveCount > 0
                    ? t('identity.avatarSaving')
                    : personaSaveError
                      ? t('identity.avatarSaveFailed')
                      : personaDirty
                        ? t('settings.persona.unsaved')
                        : personaSavedFlash
                          ? t('identity.avatarSaved')
                          : activePersonaFile}
                </span>

                <Button
                  type="button"
                  variant="quiet"
                  size="sm"
                  leadingIcon={
                    personaEditorMode === 'preview' ? (
                      <Code2 size={13} aria-hidden="true" />
                    ) : (
                      <Eye size={13} aria-hidden="true" />
                    )
                  }
                  disabled={resettingPersona}
                  onClick={() =>
                    setPersonaEditorMode((mode) => (mode === 'preview' ? 'source' : 'preview'))
                  }
                  data-testid="assistant-settings-persona-mode-toggle"
                >
                  {personaEditorMode === 'preview'
                    ? t('settings.persona.sourceMode')
                    : t('settings.persona.previewMode')}
                </Button>

                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  leadingIcon={<Save size={13} aria-hidden="true" />}
                  onClick={handleManualSavePersonaDoc}
                  disabled={
                    !workspaceId ||
                    resettingPersona ||
                    personaDoc.loading ||
                    Boolean(personaDoc.error) ||
                    (!personaDirty && !personaSaveError) ||
                    personaSaveCount > 0
                  }
                  aria-busy={personaSaveCount > 0 || undefined}
                  data-testid="assistant-settings-persona-save"
                >
                  {t('common:actions.save', { defaultValue: '保存' })}
                </Button>

                <Button
                  type="button"
                  variant="quiet"
                  size="sm"
                  leadingIcon={<RotateCcw size={13} aria-hidden="true" />}
                  onClick={() => { void handleResetPersonaTemplate(); }}
                  disabled={!workspaceId || resettingPersona}
                  data-testid="assistant-settings-persona-reset"
                >
                  {t('settings.persona.resetTemplate')}
                </Button>
              </div>
            </div>

            <div
              className="asp-persona-surface"
              data-openbitfun-component={resolvedComponentId}
              data-openbitfun-part="editor"
            >
              {!workspaceId ? (
                <div className="asp-empty-box">{t('settings.persona.noWorkspace')}</div>
              ) : personaDoc.loading ? (
                <div className="asp-empty-box">
                  <Spinner size="md" />
                </div>
              ) : personaDoc.error ? (
                <div className="asp-empty-box asp-empty-box--error">
                  <span>{personaDoc.error}</span>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => { void loadPersonaDoc(activePersonaFile); }}
                  >
                    {t('common:actions.retry', { defaultValue: '重试' })}
                  </Button>
                </div>
              ) : personaEditorMode === 'source' ? (
                <Textarea
                  className="asp-persona-source-textarea"
                  font="mono"
                  resize="none"
                  spellCheck={false}
                  disabled={resettingPersona || flushingPersona}
                  value={personaDoc.content}
                  onValueChange={handlePersonaDocChange}
                  aria-label={activePersonaFile}
                  data-testid="assistant-settings-persona-source"
                />
              ) : (
                <div className="asp-persona-preview-wrap" data-testid="assistant-settings-persona-preview">
                  {personaDocSections.hasFrontmatter ? (
                    <div className="asp-persona-frontmatter">
                      <span className="asp-persona-frontmatter__label">
                        {t('settings.persona.frontmatterLabel')}
                      </span>
                      <Textarea
                        autoResize
                        font="mono"
                        resize="none"
                        spellCheck={false}
                        rows={2}
                        disabled={resettingPersona || flushingPersona}
                        value={personaDocSections.frontmatter}
                        onValueChange={handlePersonaFrontmatterChange}
                        aria-label={t('settings.persona.frontmatterLabel')}
                      />
                    </div>
                  ) : null}

                  <div className="asp-persona-editor-body">
                    {personaEditability.mode !== 'unsafe' ? (
                      <MEditor
                        key={`${workspaceId}:${activePersonaFile}`}
                        value={
                          personaDocSections.hasFrontmatter
                            ? personaDocSections.body
                            : personaDoc.content
                        }
                        onChange={handlePersonaBodyChange}
                        mode="ir"
                        height="100%"
                        width="100%"
                        toolbar={false}
                        outline={false}
                        placeholder={t('settings.persona.placeholder')}
                        readonly={resettingPersona || flushingPersona}
                      />
                    ) : (
                      <EditArea
                        value={
                          personaDocSections.hasFrontmatter
                            ? personaDocSections.body
                            : personaDoc.content
                        }
                        onChange={handlePersonaBodyChange}
                        placeholder={t('settings.persona.placeholder')}
                        readonly={resettingPersona || flushingPersona}
                      />
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </ScrollArea>
      ) : null}

      {/* ── Tab 3: 定时任务（独立清爽 Tab） ── */}
      {activeTab === 'schedules' ? (
        <ScrollArea className="asp-scroll-host">
          <div className="asp-body" data-testid="assistant-settings-panel-schedules">
            {workspaceId ? (
              <div className="asp-schedule-card">
                <Suspense fallback={<div className="asp-empty-box"><Spinner size="md" /></div>}>
                  <ScheduledJobsView
                    workspaceId={workspaceId}
                    workspaceKind={WorkspaceKind.Assistant}
                    assistantName={identityName}
                    assistantWorkspaceMode
                  />
                </Suspense>
              </div>
            ) : (
              <div className="asp-empty-box">
                {t('nursery.assistant.scheduledSessionsNoWorkspace')}
              </div>
            )}
          </div>
        </ScrollArea>
      ) : null}

      {/* ── Tab 4: 协作与高级（说人话 + 合并 Chief） ── */}
      {activeTab === 'advanced' ? (
        <ConfigPageLayout className="asp-scroll-host">
          <div className="asp-body" data-testid="assistant-settings-panel-advanced">
            {/* Chief 专属统筹区（仅选中 Chief 时显示，彻底合并 ChiefConfigPage） */}
            {isChiefMode ? (
              <ConfigPageSection
                title={t('chief.groups.orchestration')}
                description={t('chief.groups.orchestrationDesc')}
                data-testid="chief-orchestration-section"
              >
                <ConfigPageRow
                  label={t('chief.rows.maxWriteWorkers.label')}
                  description={t('chief.rows.maxWriteWorkers.hint')}
                  align="center"
                  data-testid="chief-row-max-write-workers"
                >
                  <NumberInput
                    size="sm"
                    min={1}
                    max={32}
                    step={1}
                    value={chiefMaxWriteWorkers}
                    onValueChange={(next) => {
                      void handleSaveChiefWriteWorkers(next);
                    }}
                    disabled={isChiefConfigBusy}
                    aria-label={t('chief.rows.maxWriteWorkers.label')}
                  />
                </ConfigPageRow>

                <ConfigPageRow
                  label={t('chief.rows.maxRetryRounds.label')}
                  description={t('chief.rows.maxRetryRounds.hint')}
                  align="center"
                  data-testid="chief-row-max-retry-rounds"
                >
                  <NumberInput
                    size="sm"
                    min={0}
                    max={5}
                    step={1}
                    value={chiefMaxRetryRounds}
                    onValueChange={(next) => {
                      void handleSaveChiefRetryRounds(next);
                    }}
                    disabled={isChiefConfigBusy}
                    aria-label={t('chief.rows.maxRetryRounds.label')}
                  />
                </ConfigPageRow>

                <ConfigPageRow
                  label={t('chief.rows.proactive.label')}
                  description={t('chief.rows.proactive.description')}
                  align="center"
                  data-testid="chief-row-proactive"
                >
                  <div className="asp-inline-controls">
                    <Switch
                      checked={chiefConfig?.proactiveEnabled ?? true}
                      onCheckedChange={(checked) => { void handleProactiveToggle(checked); }}
                      disabled={isChiefConfigBusy}
                      aria-label={t('chief.rows.proactive.label')}
                    />
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      leadingIcon={<RefreshCw size={13} aria-hidden="true" />}
                      onClick={() => { void handleRunPatrol(); }}
                      disabled={isPatrolBusy}
                      data-testid="chief-run-patrol-btn"
                    >
                      {t('chief.actions.runPatrol')}
                    </Button>
                  </div>
                </ConfigPageRow>

                <ConfigPageRow
                  label={t('chief.rows.commandCenter.label')}
                  description={t('chief.rows.commandCenter.description')}
                  align="center"
                  data-testid="chief-row-command-center"
                >
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    leadingIcon={<Radar size={14} aria-hidden="true" />}
                    onClick={handleOpenCommandCenter}
                    data-testid="chief-open-command-center"
                  >
                    {t('chief.actions.openDashboard')}
                  </Button>
                </ConfigPageRow>
              </ConfigPageSection>
            ) : (
              /* 普通助理的团队分工偏好（屏蔽 Chief 给自己写备注） */
              <ConfigPageSection
                title={t('settings.superAgent.groupTitle')}
                description={t('settings.superAgent.profileDescription')}
                data-testid="assistant-settings-collaboration-section"
              >
                <ConfigPageRow
                  label={t('settings.superAgent.specialtiesLabel')}
                  description={t('settings.superAgent.specialtiesHint')}
                  multiline
                  data-testid="assistant-settings-specialties-row"
                >
                  <div className="asp-tag-input" data-testid="assistant-settings-tag-input">
                    {specialtyTags.map((tag) => (
                      <span
                        key={tag}
                        className="asp-tag-chip"
                        data-testid={`assistant-specialty-tag-${tag}`}
                      >
                        <span>{tag}</span>
                        <button
                          type="button"
                          className="asp-tag-chip__remove"
                          aria-label={t('settings.superAgent.removeTag', { tag })}
                          onClick={() => handleRemoveSpecialtyTag(tag)}
                        >
                          <X size={11} aria-hidden="true" />
                        </button>
                      </span>
                    ))}
                    <input
                      type="text"
                      className="asp-tag-input__field"
                      value={specialtyInput}
                      onChange={(e) => setSpecialtyInput(e.target.value)}
                      onKeyDown={handleSpecialtyKeyDown}
                      onBlur={() => {
                        if (specialtyInput.trim()) {
                          addSpecialtyTags(specialtyInput);
                          setSpecialtyInput('');
                        }
                      }}
                      placeholder={
                        specialtyTags.length === 0
                          ? t('settings.superAgent.specialtiesPlaceholder')
                          : t('settings.superAgent.specialtiesAddMore')
                      }
                      aria-label={t('settings.superAgent.specialtiesLabel')}
                      data-testid="assistant-settings-specialty-input"
                    />
                  </div>
                </ConfigPageRow>

                <ConfigPageRow
                  label={t('settings.superAgent.preferredEnginesLabel')}
                  multiline
                  data-testid="assistant-settings-preferred-engines-row"
                >
                  <div className="asp-chip-list">
                    {PREFERRED_HELPER_ENGINES.map((engine) => {
                      const selected = preferredHelperEngines.includes(engine);
                      return (
                        <button
                          key={engine}
                          type="button"
                          className={`asp-choice-chip ${selected ? 'is-selected' : ''}`}
                          aria-pressed={selected}
                          onClick={() => handleTogglePreferredEngine(engine)}
                          data-testid={`assistant-helper-engine-${engine}`}
                        >
                          <Sparkles size={12} aria-hidden="true" />
                          <span>{localizeEngineLabel(engine, t)}</span>
                        </button>
                      );
                    })}
                  </div>
                </ConfigPageRow>

                <ConfigPageRow
                  label={t('settings.superAgent.notesLabel')}
                  multiline
                  data-testid="assistant-settings-notes-row"
                >
                  <Textarea
                    rows={3}
                    value={collaborationNotes}
                    onValueChange={setCollaborationNotes}
                    placeholder={t('settings.superAgent.notesPlaceholder')}
                    aria-label={t('settings.superAgent.notesLabel')}
                    data-testid="assistant-settings-notes-input"
                  />
                </ConfigPageRow>

                <div className="asp-collab-footer">
                  {chiefProfileCard ? (
                    <div className="asp-stats-strip" data-testid="assistant-settings-stats-strip">
                      <span className="asp-stat-badge">
                        {t('chief.tables.profileMetrics', {
                          completed: chiefProfileCard.totalCompleted,
                          failed: chiefProfileCard.totalFailed,
                          rejected: chiefProfileCard.totalRejected,
                        })}
                      </span>
                    </div>
                  ) : (
                    <span className="asp-collab-footer__hint">
                      {t('settings.superAgent.profileSyncHint')}
                    </span>
                  )}

                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    onClick={() => { void handleSaveCollaborationProfile(); }}
                    disabled={
                      !assistantSuperAgentId ||
                      isActionBusy(`profile:${assistantSuperAgentId}`)
                    }
                    data-testid="assistant-settings-save-profile"
                  >
                    {t('settings.superAgent.saveProfile')}
                  </Button>
                </div>
              </ConfigPageSection>
            )}

            {/* 工作区与危险操作 */}
            <ConfigPageSection
              title={t('settings.groups.workspaceAndDanger')}
              data-testid="assistant-settings-workspace-section"
            >
              <ConfigPageRow
                label={t('settings.rows.workspace.label')}
                description={workspacePath || t('settings.rows.workspace.localHost')}
                align="center"
                data-testid="assistant-settings-row-workspace"
              >
                <div className="asp-inline-controls">
                  <Button
                    type="button"
                    variant="quiet"
                    size="sm"
                    leadingIcon={
                      copiedPath ? (
                        <Check size={13} aria-hidden="true" />
                      ) : (
                        <Copy size={13} aria-hidden="true" />
                      )
                    }
                    onClick={() => { void handleCopyWorkspacePath(); }}
                    disabled={!workspacePath}
                    data-testid="assistant-settings-copy-path"
                  >
                    {copiedPath
                      ? t('settings.rows.workspace.copied')
                      : t('settings.rows.workspace.copyPath')}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    leadingIcon={<FolderOpen size={13} aria-hidden="true" />}
                    onClick={() => { void handleOpenFolder(); }}
                    disabled={!workspacePath}
                    data-testid="assistant-settings-open-folder"
                  >
                    {t('settings.rows.workspace.openFolder')}
                  </Button>
                </div>
              </ConfigPageRow>

              {!isChiefMode && workspaceId ? (
                <>
                  <ConfigPageRow
                    label={t('settings.actions.hide')}
                    description={t('settings.actions.hideHint')}
                    align="center"
                  >
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => { void handleHideAssistant(); }}
                      disabled={actionBusy !== null}
                      data-testid="assistant-settings-hide"
                    >
                      {t('settings.actions.hide')}
                    </Button>
                  </ConfigPageRow>

                  <ConfigPageRow
                    label={isPrimaryAssistant ? t('settings.actions.reset') : t('settings.actions.delete')}
                    description={
                      isPrimaryAssistant
                        ? t('settings.actions.resetHint')
                        : t('settings.actions.deleteHint')
                    }
                    align="center"
                  >
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      className="asp-danger-btn"
                      onClick={() => { void handleDeleteOrReset(); }}
                      disabled={actionBusy !== null}
                      data-testid="assistant-settings-delete-or-reset"
                    >
                      {isPrimaryAssistant ? t('settings.actions.reset') : t('settings.actions.delete')}
                    </Button>
                  </ConfigPageRow>
                </>
              ) : null}
            </ConfigPageSection>
          </div>
        </ConfigPageLayout>
      ) : null}

      {/* ── 头像自定义弹窗（保留轻量换头像弹窗） ── */}
      <Dialog
        open={avatarDialogOpen}
        onOpenChange={(open) => {
          if (!open) void flushIdentitySave();
          setAvatarDialogOpen(open);
        }}
        size="md"
        className="asp-avatar-dialog"
      >
        <DialogHeader>
          <DialogHeading>
            <DialogTitle>{t('settings.avatarDialogTitle')}</DialogTitle>
            <DialogDescription>{t('settings.avatarDialogDescription')}</DialogDescription>
          </DialogHeading>
          <DialogClose aria-label={t('identity.avatarPickerClose')} />
        </DialogHeader>
        <DialogBody className="asp-avatar-dialog__body">
          {workspace ? (
            <>
              <div className="asp-avatar-dialog__preview">
                <AssistantAvatar
                  presetId={displayIdentity.avatar}
                  emoji={displayIdentity.emoji}
                  stableKey={workspace.assistantId || workspace.id}
                  name={identityName}
                  size={48}
                />
                <div className="asp-avatar-dialog__preview-meta">
                  <strong>{identityName}</strong>
                  <span>{t('identity.avatarAutosave')}</span>
                </div>
              </div>
              <AssistantPicturePicker
                value={displayIdentity.avatar}
                stableKey={workspace.assistantId || workspace.id}
                assistantName={identityName}
                disabled={identityUnavailable}
                onChange={(nextAvatar: string) => {
                  updateIdentityField('avatar', nextAvatar);
                  updateIdentityField('emoji', '');
                }}
              />
            </>
          ) : null}
        </DialogBody>
      </Dialog>
    </div>
  );
};

export default AssistantSettingsPanel;
