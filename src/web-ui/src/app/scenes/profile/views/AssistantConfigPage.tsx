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
  Bot,
  Brain,
  CalendarClock,
  ChevronLeft,
  ChevronRight,
  Cpu,
  FolderOpen,
  Gauge,
  Layers,
  Network,
  Pencil,
  Plug,
  Power,
  Radar,
  ShieldCheck,
  Sparkles,
  Wrench,
} from 'lucide-react';
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogHeading,
  DialogTitle,
  Input,
  OverflowText,
  ScrollArea,
  Select,
  Spinner,
  Switch,
  Textarea,
  type SelectOption,
} from '@openbitfun/ui';

import { AssistantAvatar } from '@/app/components/AssistantAvatar';
import AssistantPicturePicker from '@/app/components/AssistantAvatar/AssistantPicturePicker';
import SessionsSection from '@/app/components/NavPanel/sections/sessions/SessionsSection';
import { useMyAgentStore } from '@/app/scenes/my-agent/myAgentStore';
import {
  joinMarkdownFrontmatter,
  splitMarkdownFrontmatter,
} from '@/app/scenes/my-agent/identityDocument';
import { useAgentIdentityDocument } from '@/app/scenes/my-agent/useAgentIdentityDocument';
import { useSettingsStore } from '@/app/scenes/settings/settingsStore';
import { useSceneStore } from '@/app/stores/sceneStore';
import { memoryWorkbenchApi } from '@/features/memory-workbench/memoryWorkbenchApi';
import { countEntriesForScope } from '@/features/memory-workbench/memoryWorkbenchModel';
import { requestMemoryWorkbenchScope } from '@/features/memory-workbench/memoryWorkbenchNavigation';
import {
  ACPClientAPI,
  type AcpClientInfo,
  type AcpClientRequirementProbe,
  type AcpSessionModelOption,
} from '@/infrastructure/api/service-api/ACPClientAPI';
import { MCPAPI, type MCPServerInfo } from '@/infrastructure/api/service-api/MCPAPI';
import { workspaceAPI } from '@/infrastructure/api/service-api/WorkspaceAPI';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { filterSelectableTextChatModels } from '@/infrastructure/config/services/modelCategory';
import { getModelDisplayName } from '@/infrastructure/config/services/modelConfigs';
import type { AIModelConfig, MemoriesConfig as MemoriesConfigShape } from '@/infrastructure/config/types';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { useWorkspaceContext } from '@/infrastructure/contexts/WorkspaceContext';
import { isTauriRuntime } from '@/infrastructure/runtime';
import { notificationService } from '@/shared/notification-system';
import { WorkspaceKind } from '@/shared/types';
import { createLogger } from '@/shared/utils/logger';
import { EditArea, MEditor } from '@/tools/editor/meditor';
import { analyzeMarkdownEditability } from '@/tools/editor/meditor/utils/tiptapMarkdown';
import {
  DEFAULT_ASSISTANT_LOCAL_PROFILE_SETTINGS,
  useAssistantProfileStore,
  type AssistantPermissionMode,
  type AssistantReasoningEffort,
} from '../assistantProfileStore';
import { useNurseryStore } from '../nurseryStore';
import {
  isChiefAssistantWorkspace,
  localizeEngineLabel,
  normalizeHarnessToSuperAgentEngine,
  useSuperAgentStore,
} from '@/core/super-agent';
import './NurseryView.scss';
import './AssistantSettings.scss';
import './ChiefConfigPage.scss';

const PREFERRED_WORKER_ENGINE_OPTIONS = [
  'acp:freehand',
  'acp:antigravity',
  'acp:codex',
  'acp:claude-code',
  'acp:omp',
  'readonly',
] as const;

const log = createLogger('AssistantConfigPage');

const ScheduledJobsView = lazyWithRecovery(() => import('@/app/components/scheduled-jobs/ScheduledJobsView'));

const PERSONA_DOC_FILES = ['IDENTITY.md', 'SOUL.md', 'USER.md'] as const;
type PersonaDocFile = typeof PERSONA_DOC_FILES[number];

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

interface AutoResizeTextareaProps {
  value: string;
  onChange: (value: string) => void;
}

const AutoResizeTextarea: React.FC<AutoResizeTextareaProps> = ({
  value,
  onChange,
}) => {
  return (
    <Textarea
      autoResize
      className="acp-persona-editor__frontmatter-control"
      font="mono"
      resize="none"
      value={value}
      onValueChange={onChange}
      spellCheck={false}
      rows={1}
    />
  );
};

const AssistantConfigPage: React.FC = () => {
  const { t } = useTranslation('scenes/profile');
  const { openGallery, openChief, activeWorkspaceId } = useNurseryStore();
  const superAgentOverview = useSuperAgentStore((s) => s.overview);
  const superAgentBusy = useSuperAgentStore((s) => s.busyAction);
  const ensureSuperAgentSubscribed = useSuperAgentStore((s) => s.ensureSubscribed);
  const updateChiefProfileCard = useSuperAgentStore((s) => s.updateProfile);
  const selectedAssistantWorkspaceId = useMyAgentStore((s) => s.selectedAssistantWorkspaceId);
  const workspaceCtx = useWorkspaceContext();
  const assistantWorkspacesList = workspaceCtx.allAssistantWorkspacesList ?? [];
  const currentWorkspace = workspaceCtx.currentWorkspace;
  const primaryAssistantWorkspaceId = workspaceCtx.primaryAssistantWorkspaceId;
  const updateWorkspaceInfo = workspaceCtx.updateWorkspaceInfo;
  const renameWorkspace = workspaceCtx.renameWorkspace;
  const closeWorkspaceById = workspaceCtx.closeWorkspaceById;
  const deleteAssistantWorkspace = workspaceCtx.deleteAssistantWorkspace;
  const resetAssistantWorkspace = workspaceCtx.resetAssistantWorkspace;

  const effectiveWorkspaceId = useMemo(() => {
    const inList = (id: string | null | undefined) =>
      id && assistantWorkspacesList.some((w) => w.id === id) ? id : null;

    return (
      inList(activeWorkspaceId) ??
      inList(selectedAssistantWorkspaceId) ??
      (currentWorkspace?.workspaceKind === WorkspaceKind.Assistant ? inList(currentWorkspace.id) : null) ??
      null
    );
  }, [
    activeWorkspaceId,
    assistantWorkspacesList,
    currentWorkspace?.id,
    currentWorkspace?.workspaceKind,
    selectedAssistantWorkspaceId,
  ]);

  const workspace = useMemo(
    () =>
      effectiveWorkspaceId
        ? assistantWorkspacesList.find((w) => w.id === effectiveWorkspaceId) ?? null
        : null,
    [assistantWorkspacesList, effectiveWorkspaceId],
  );
  const workspaceId = workspace?.id ?? '';
  const workspacePath = workspace?.rootPath ?? '';
  const isPrimaryAssistant = Boolean(workspaceId && workspaceId === primaryAssistantWorkspaceId);

  const {
    document: identityDocument,
    saveStatus: identitySaveStatus,
    updateField: updateIdentityField,
    reload: reloadIdentityDocument,
  } = useAgentIdentityDocument(workspace ? { id: workspace.id, rootPath: workspace.rootPath } : null);

  const displayIdentity = useMemo(() => {
    const api = workspace?.identity;
    return {
      name: identityDocument.name.trim() || api?.name?.trim() || '',
      avatar: identityDocument.avatar.trim() || api?.avatar?.trim() || '',
      emoji: identityDocument.emoji.trim() || api?.emoji?.trim() || '',
    };
  }, [identityDocument, workspace?.identity]);

  const identityName = displayIdentity.name || resolveAssistantName(workspace, t('shared:agents.Claw'));
  const currentHarnessType = workspace?.harnessType?.trim() || 'builtin';
  const currentHarnessModelId = workspace?.harnessModelId?.trim() || '';

  const localProfile = useAssistantProfileStore(
    (s) => (workspaceId ? s.profiles[workspaceId] : undefined) ?? DEFAULT_ASSISTANT_LOCAL_PROFILE_SETTINGS,
  );
  const updateLocalProfile = useAssistantProfileStore((s) => s.updateProfile);
  const removeLocalProfile = useAssistantProfileStore((s) => s.removeProfile);

  // Header editing state
  const [editingName, setEditingName] = useState(false);
  const [editNameValue, setEditNameValue] = useState('');
  const nameInputRef = useRef<HTMLInputElement>(null);

  const [editingDesc, setEditingDesc] = useState(false);
  const [editDescValue, setEditDescValue] = useState('');
  const descInputRef = useRef<HTMLInputElement>(null);

  const [avatarDialogOpen, setAvatarDialogOpen] = useState(false);

  // Runtime / Engine / Models state
  const [acpClients, setAcpClients] = useState<AcpClientInfo[]>([]);
  const [acpProbes, setAcpProbes] = useState<AcpClientRequirementProbe[]>([]);
  const [configuredModels, setConfiguredModels] = useState<AIModelConfig[]>([]);
  const [acpModels, setAcpModels] = useState<AcpSessionModelOption[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [savingEngine, setSavingEngine] = useState(false);
  const [savingModel, setSavingModel] = useState(false);

  // Memory maintenance + assistant memory count + MCP summary
  const [memoryMaintenanceEnabled, setMemoryMaintenanceEnabled] = useState<boolean>(true);
  const [savingMemoryMaintenance, setSavingMemoryMaintenance] = useState(false);
  const [assistantMemoryCount, setAssistantMemoryCount] = useState<number | null>(null);
  const [mcpServers, setMcpServers] = useState<MCPServerInfo[] | null>(null);

  // Super-Agent L1 Capability Profile Card draft state (synced with L2 Chief Living Table #2)
  const assistantSuperAgentId = workspace?.assistantId?.trim() || workspaceId;
  const chiefProfileCard = useMemo(
    () =>
      superAgentOverview?.profiles.find(
        (p) => p.assistantId === assistantSuperAgentId || p.assistantId === workspaceId,
      ) ?? null,
    [assistantSuperAgentId, superAgentOverview?.profiles, workspaceId],
  );
  const activeLeadWorkerCount = useMemo(
    () =>
      (superAgentOverview?.workers ?? []).filter(
        (w) =>
          (w.leadAssistantId === assistantSuperAgentId || w.leadAssistantId === workspaceId)
          && (w.status === 'starting' || w.status === 'running' || w.status === 'waiting'),
      ).length,
    [assistantSuperAgentId, superAgentOverview?.workers, workspaceId],
  );
  const [profileSpecialtiesDraft, setProfileSpecialtiesDraft] = useState('');
  const [profilePreferredEngines, setProfilePreferredEngines] = useState<string[]>([]);
  const [profileNotesDraft, setProfileNotesDraft] = useState('');
  const profileSyncedKeyRef = useRef<string | null>(null);

  useEffect(() => ensureSuperAgentSubscribed(), [ensureSuperAgentSubscribed]);

  useEffect(() => {
    const specs = (chiefProfileCard?.specialties ?? []).join(', ');
    const engines = (chiefProfileCard?.preferredWorkerEngines ?? []).join(',');
    const notes = chiefProfileCard?.notes ?? '';
    const key = `${workspaceId}|${chiefProfileCard?.assistantId ?? ''}|${specs}|${engines}|${notes}`;
    if (profileSyncedKeyRef.current === key) return;
    profileSyncedKeyRef.current = key;
    setProfileSpecialtiesDraft(specs);
    setProfilePreferredEngines(chiefProfileCard?.preferredWorkerEngines ?? []);
    setProfileNotesDraft(notes);
  }, [
    chiefProfileCard?.assistantId,
    chiefProfileCard?.notes,
    chiefProfileCard?.preferredWorkerEngines,
    chiefProfileCard?.specialties,
    workspaceId,
  ]);

  const handleTogglePreferredEngine = useCallback((engine: string) => {
    setProfilePreferredEngines((prev) =>
      prev.includes(engine) ? prev.filter((item) => item !== engine) : [...prev, engine],
    );
  }, []);

  const handleSaveSuperAgentProfile = useCallback(async () => {
    if (!assistantSuperAgentId) return;
    const specialties = profileSpecialtiesDraft
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      await updateChiefProfileCard({
        assistantId: assistantSuperAgentId,
        displayName: identityName,
        engine: normalizeHarnessToSuperAgentEngine(currentHarnessType),
        specialties,
        preferredWorkerEngines: profilePreferredEngines,
        notes: profileNotesDraft.trim(),
      });
      notificationService.success(t('settings.superAgent.profileSaved'));
    } catch {
      notificationService.error(t('settings.actions.saveFailed'));
    }
  }, [
    assistantSuperAgentId,
    currentHarnessType,
    identityName,
    profileNotesDraft,
    profilePreferredEngines,
    profileSpecialtiesDraft,
    t,
    updateChiefProfileCard,
  ]);

  const handleOpenCommandCenter = useCallback(() => {
    useSceneStore.getState().openScene('super-agent');
  }, []);

  // Footer action busy state
  const [actionBusy, setActionBusy] = useState<'hide' | 'delete' | 'reset' | null>(null);

  // Persona doc dialog state
  const [personaDoc, setPersonaDoc] = useState<PersonaDocState | null>(null);
  const [personaSaveCount, setPersonaSaveCount] = useState(0);
  const personaSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const personaSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const personaPendingRef = useRef<{ file: PersonaDocFile; content: string } | null>(null);

  // Load ACP clients & configured models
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
        .catch(() => {
          // Ignore when config backend is unavailable in tests or disconnected states.
        });

      configManager
        .getOptionalConfig<Partial<MemoriesConfigShape>>('memories')
        .then((memoriesCfg) => {
          if (!cancelled && memoriesCfg && typeof memoriesCfg === 'object') {
            setMemoryMaintenanceEnabled(memoriesCfg.generate_memories !== false);
          }
        })
        .catch(() => {
          // Keep default true on read failure.
        });
    }

    if (isTauriRuntime()) {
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

      MCPAPI.getServers()
        .then((servers) => {
          if (!cancelled && Array.isArray(servers)) {
            setMcpServers(servers);
          }
        })
        .catch(() => {
          if (!cancelled) setMcpServers(null);
        });
    }

    return () => {
      cancelled = true;
    };
  }, [workspaceId]);

  // Load ACP client models when a non-builtin harness is selected
  useEffect(() => {
    if (currentHarnessType === 'builtin' || !isTauriRuntime()) {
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

  // Load assistant-scoped memory count
  useEffect(() => {
    let cancelled = false;
    if (!workspaceId || typeof memoryWorkbenchApi?.listMemories !== 'function') {
      setAssistantMemoryCount(null);
      return;
    }
    memoryWorkbenchApi
      .listMemories({ includeSuperseded: false })
      .then((snapshot) => {
        if (cancelled) return;
        const counts = countEntriesForScope(snapshot.entries, 'assistant');
        setAssistantMemoryCount(counts.total);
      })
      .catch(() => {
        if (!cancelled) setAssistantMemoryCount(null);
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId]);

  const getHarnessLabel = useCallback((id: string): string => {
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
  }, [acpClients, t]);

  const getPersonaDocLabel = useCallback((fileName: PersonaDocFile): string => {
    const labelKey = fileName.replace(/\.md$/i, '') as 'SOUL' | 'USER' | 'IDENTITY';
    return t(`nursery.assistant.personaDocs.${labelKey}`);
  }, [t]);

  const harnessOptions = useMemo<SelectOption[]>(() => {
    const options: SelectOption[] = BUILTIN_HARNESS_IDS.map((id) => {
      const baseLabel = getHarnessLabel(id);
      if (id === 'builtin' || !isTauriRuntime()) {
        return { value: id, label: baseLabel };
      }
      const aliases = HARNESS_ACP_ALIASES[id];
      const probe = acpProbes.find((item) => aliases.includes(item.id.toLowerCase()));
      const client = acpClients.find((item) => aliases.includes(item.id.toLowerCase()));
      const installed = probe ? (probe.runnable || probe.tool?.installed) : Boolean(client?.enabled);
      const badge = probe || client
        ? ` · ${installed ? t('settings.harnesses.installed') : t('settings.harnesses.uninstalled')}`
        : '';
      return { value: id, label: `${baseLabel}${badge}` };
    });

    for (const client of acpClients) {
      if (!ALL_KNOWN_ACP_IDS.has(client.id.toLowerCase())) {
        options.push({
          value: client.id,
          label: client.name || client.id,
        });
      }
    }

    if (currentHarnessType && !options.some((opt) => opt.value === currentHarnessType)) {
      options.push({ value: currentHarnessType, label: getHarnessLabel(currentHarnessType) });
    }

    return options;
  }, [acpClients, acpProbes, currentHarnessType, getHarnessLabel, t]);

  const modelOptions = useMemo<SelectOption[]>(() => {
    const options: SelectOption[] = [
      { value: '', label: t('settings.rows.model.followGlobal') },
    ];

    if (currentHarnessType === 'builtin') {
      const selectable = filterSelectableTextChatModels(configuredModels);
      for (const model of selectable) {
        if (!model.id) continue;
        options.push({
          value: model.id,
          label: getModelDisplayName(model),
        });
      }
    } else {
      for (const model of acpModels) {
        options.push({
          value: model.id,
          label: model.name || model.id,
        });
      }
    }

    if (currentHarnessModelId && !options.some((opt) => opt.value === currentHarnessModelId)) {
      options.push({
        value: currentHarnessModelId,
        label: currentHarnessModelId,
      });
    }

    return options;
  }, [acpModels, configuredModels, currentHarnessModelId, currentHarnessType, t]);

  const reasoningOptions = useMemo<SelectOption[]>(() => [
    { value: 'default', label: t('settings.rows.reasoning.default') },
    { value: 'low', label: t('settings.rows.reasoning.low') },
    { value: 'medium', label: t('settings.rows.reasoning.medium') },
    { value: 'high', label: t('settings.rows.reasoning.high') },
  ], [t]);

  const permissionOptions = useMemo<SelectOption[]>(() => [
    { value: 'inherit', label: t('settings.rows.permission.inherit') },
    { value: 'ask', label: t('settings.rows.permission.ask') },
    { value: 'auto_approve', label: t('settings.rows.permission.auto_approve') },
    { value: 'full_access', label: t('settings.rows.permission.full_access') },
    { value: 'readonly', label: t('settings.rows.permission.readonly') },
  ], [t]);

  // Persona document persistence (identical semantics to existing contract)
  const flushPersonaWrite = useCallback((file: PersonaDocFile, content: string) => {
    if (!workspaceId || !workspacePath) return;
    const fullPath = personaDocFullPath(workspacePath, file);
    setPersonaSaveCount((count) => count + 1);
    const save = personaSaveQueueRef.current.then(async () => {
      try {
        await workspaceAPI.writeWorkspaceFile(workspaceId, fullPath, content);
        if (
          personaPendingRef.current?.file === file &&
          personaPendingRef.current?.content === content
        ) {
          personaPendingRef.current = null;
        }
        setPersonaDoc((prev) => (prev?.fileName === file ? { ...prev, originalContent: content } : prev));
        if (file === 'IDENTITY.md') {
          await reloadIdentityDocument();
        }
      } catch (e) {
        log.error('persona doc save', e);
        notificationService.error(t('nursery.assistant.personaDocSaveFailed'));
      } finally {
        setPersonaSaveCount((count) => count - 1);
      }
    });
    personaSaveQueueRef.current = save;
    return save;
  }, [workspaceId, workspacePath, reloadIdentityDocument, t]);

  const handleSavePersonaDoc = useCallback(() => {
    if (
      !personaDoc ||
      personaDoc.loading ||
      personaDoc.error ||
      personaSaveCount > 0 ||
      personaDoc.content === personaDoc.originalContent
    ) {
      return;
    }
    if (personaSaveTimerRef.current) {
      clearTimeout(personaSaveTimerRef.current);
      personaSaveTimerRef.current = null;
    }
    void flushPersonaWrite(personaDoc.fileName, personaDoc.content);
  }, [personaDoc, personaSaveCount, flushPersonaWrite]);

  const flushPersonaWriteRef = useRef(flushPersonaWrite);
  flushPersonaWriteRef.current = flushPersonaWrite;

  const closePersonaDoc = useCallback(() => {
    if (
      personaDoc &&
      personaPendingRef.current &&
      personaPendingRef.current.content !== personaDoc.originalContent
    ) {
      const { file, content } = personaPendingRef.current;
      void flushPersonaWriteRef.current(file, content);
    }
    if (personaSaveTimerRef.current) {
      clearTimeout(personaSaveTimerRef.current);
      personaSaveTimerRef.current = null;
    }
    personaPendingRef.current = null;
    setPersonaDoc(null);
  }, [personaDoc]);

  const openPersonaDoc = useCallback((fileName: PersonaDocFile) => {
    closePersonaDoc();
    if (personaDoc?.fileName === fileName) return;

    setPersonaDoc({ fileName, originalContent: '', content: '', loading: true, error: null });

    if (!workspaceId || !workspacePath) return;
    const fullPath = personaDocFullPath(workspacePath, fileName);
    workspaceAPI
      .readWorkspaceFile(workspaceId, fullPath)
      .then((content) => {
        setPersonaDoc((prev) =>
          prev?.fileName === fileName
            ? { ...prev, originalContent: content, content, loading: false }
            : prev,
        );
      })
      .catch((err) => {
        if (isFileMissingError(err)) {
          setPersonaDoc((prev) =>
            prev?.fileName === fileName
              ? { ...prev, originalContent: '', content: '', loading: false }
              : prev,
          );
        } else {
          setPersonaDoc((prev) =>
            prev?.fileName === fileName
              ? {
                  ...prev,
                  originalContent: '',
                  content: '',
                  loading: false,
                  error: err instanceof Error ? err.message : String(err),
                }
              : prev,
          );
        }
      });
  }, [personaDoc, workspaceId, workspacePath, closePersonaDoc]);

  const handlePersonaDocChange = useCallback((value: string) => {
    if (!personaDoc) return;
    const { fileName, content: previousContent } = personaDoc;
    if (value === previousContent) return;
    setPersonaDoc((prev) => (prev ? { ...prev, content: value } : prev));
    personaPendingRef.current = { file: fileName, content: value };
    if (personaSaveTimerRef.current) {
      clearTimeout(personaSaveTimerRef.current);
    }
    personaSaveTimerRef.current = setTimeout(() => {
      personaSaveTimerRef.current = null;
      const pending = personaPendingRef.current;
      if (!pending || pending.file !== fileName || !workspacePath) return;
      void flushPersonaWrite(pending.file, pending.content);
    }, 600);
  }, [personaDoc, workspacePath, flushPersonaWrite]);

  const personaDocSections = useMemo(
    () => (personaDoc ? splitMarkdownFrontmatter(personaDoc.content) : null),
    [personaDoc],
  );

  const handlePersonaDocFrontmatterChange = useCallback((frontmatter: string) => {
    if (!personaDocSections?.hasFrontmatter) return;
    handlePersonaDocChange(
      joinMarkdownFrontmatter(frontmatter, personaDocSections.body, {
        preserveFrontmatterBlock: true,
      }),
    );
  }, [handlePersonaDocChange, personaDocSections]);

  const handlePersonaDocBodyChange = useCallback((body: string) => {
    if (!personaDocSections) return;
    if (personaDocSections.hasFrontmatter) {
      handlePersonaDocChange(
        joinMarkdownFrontmatter(personaDocSections.frontmatter, body, {
          preserveFrontmatterBlock: true,
        }),
      );
      return;
    }
    handlePersonaDocChange(body);
  }, [handlePersonaDocChange, personaDocSections]);

  useEffect(() => {
    return () => {
      if (personaSaveTimerRef.current) clearTimeout(personaSaveTimerRef.current);
      const pending = personaPendingRef.current;
      if (pending && workspacePath) {
        void flushPersonaWriteRef.current(pending.file, pending.content);
      }
    };
  }, [workspacePath]);

  // Identity header handlers
  const startEditName = useCallback(() => {
    setEditingName(true);
    setEditNameValue(identityName);
    setTimeout(() => nameInputRef.current?.focus(), 10);
  }, [identityName]);

  const commitEditName = useCallback(() => {
    if (!editingName) return;
    const trimmed = editNameValue.trim();
    setEditingName(false);
    if (!trimmed) return;
    updateIdentityField('name', trimmed);
    if (workspaceId && typeof renameWorkspace === 'function') {
      void renameWorkspace(workspaceId, trimmed).catch((err) => {
        log.warn('Failed to sync renamed assistant workspace', err);
      });
    }
    if (isChiefAssistantWorkspace(workspace)) {
      void useSuperAgentStore.getState().updateChiefConfig({ displayName: trimmed }).catch(() => {});
    }
  }, [editNameValue, editingName, renameWorkspace, updateIdentityField, workspace, workspaceId]);

  const onEditNameKey = useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') commitEditName();
    if (e.key === 'Escape') setEditingName(false);
  }, [commitEditName]);

  const startEditDesc = useCallback(() => {
    setEditingDesc(true);
    setEditDescValue(workspace?.description ?? '');
    setTimeout(() => descInputRef.current?.focus(), 10);
  }, [workspace?.description]);

  const commitEditDesc = useCallback(() => {
    if (!editingDesc) return;
    const trimmed = editDescValue.trim();
    setEditingDesc(false);
    if (!workspaceId || typeof updateWorkspaceInfo !== 'function') return;
    void updateWorkspaceInfo(workspaceId, { description: trimmed || null }).catch((err) => {
      log.error('Failed to update assistant description', err);
      notificationService.error(t('settings.actions.saveFailed'));
    });
  }, [editDescValue, editingDesc, t, updateWorkspaceInfo, workspaceId]);

  const onEditDescKey = useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') commitEditDesc();
    if (e.key === 'Escape') setEditingDesc(false);
  }, [commitEditDesc]);

  // Settings row handlers
  const handleEngineChange = useCallback(async (rawValue: string | number | (string | number)[]) => {
    const nextHarness = normalizeSelectValue(rawValue).trim();
    if (!nextHarness || nextHarness === currentHarnessType || !workspaceId) return;
    if (typeof updateWorkspaceInfo !== 'function') return;
    setSavingEngine(true);
    try {
      await updateWorkspaceInfo(workspaceId, {
        harnessType: nextHarness,
        harnessModelId: '',
      });
      void import('@/flow_chat/store/FlowChatStore')
        .then(({ FlowChatStore }) => {
          FlowChatStore.getInstance().syncAssistantHarness(workspaceId, nextHarness, '');
        })
        .catch(() => {});
      if (isChiefAssistantWorkspace(workspace)) {
        void useSuperAgentStore.getState().updateChiefConfig({
          engine: normalizeHarnessToSuperAgentEngine(nextHarness),
          modelId: '',
        }).catch(() => {});
      }
      notificationService.success?.(t('settings.actions.engineSaved'));
    } catch (err) {
      log.error('Failed to update assistant engine', err);
      notificationService.error(t('settings.actions.saveFailed'));
    } finally {
      setSavingEngine(false);
    }
  }, [currentHarnessType, t, updateWorkspaceInfo, workspace, workspaceId]);

  const handleModelChange = useCallback(async (rawValue: string | number | (string | number)[]) => {
    const nextModel = normalizeSelectValue(rawValue).trim();
    if (nextModel === currentHarnessModelId || !workspaceId) return;
    if (typeof updateWorkspaceInfo !== 'function') return;
    setSavingModel(true);
    try {
      await updateWorkspaceInfo(workspaceId, {
        harnessModelId: nextModel,
      });
      void import('@/flow_chat/store/FlowChatStore')
        .then(({ FlowChatStore }) => {
          FlowChatStore.getInstance().syncAssistantHarness(workspaceId, currentHarnessType, nextModel);
        })
        .catch(() => {});
      if (isChiefAssistantWorkspace(workspace)) {
        void useSuperAgentStore.getState().updateChiefConfig({
          modelId: nextModel,
        }).catch(() => {});
      }
      notificationService.success?.(t('settings.actions.modelSaved'));
    } catch (err) {
      log.error('Failed to update assistant model', err);
      notificationService.error(t('settings.actions.saveFailed'));
    } finally {
      setSavingModel(false);
    }
  }, [currentHarnessModelId, currentHarnessType, t, updateWorkspaceInfo, workspace, workspaceId]);

  const handleReasoningChange = useCallback((rawValue: string | number | (string | number)[]) => {
    if (!workspaceId) return;
    const next = normalizeSelectValue(rawValue) as AssistantReasoningEffort;
    updateLocalProfile(workspaceId, { reasoningEffort: next });
  }, [updateLocalProfile, workspaceId]);

  const handlePermissionChange = useCallback((rawValue: string | number | (string | number)[]) => {
    if (!workspaceId) return;
    const next = normalizeSelectValue(rawValue) as AssistantPermissionMode;
    updateLocalProfile(workspaceId, { permissionMode: next });
  }, [updateLocalProfile, workspaceId]);

  const handleEnabledChange = useCallback((checked: boolean) => {
    if (!workspaceId) return;
    updateLocalProfile(workspaceId, { enabled: checked });
  }, [updateLocalProfile, workspaceId]);

  const handleOpenFolder = useCallback(async () => {
    if (!workspacePath) return;
    try {
      await workspaceAPI.revealInExplorer(workspacePath, workspaceId || undefined);
    } catch (err) {
      log.error('Failed to reveal assistant workspace directory', err);
      notificationService.error(t('settings.rows.workspace.openFolderFailed'));
    }
  }, [t, workspaceId, workspacePath]);

  const handleMemoryMaintenanceToggle = useCallback(async (enabled: boolean) => {
    const previous = memoryMaintenanceEnabled;
    setMemoryMaintenanceEnabled(enabled);
    if (typeof configManager?.updateConfig !== 'function') return;
    setSavingMemoryMaintenance(true);
    try {
      await configManager.updateConfig<Partial<MemoriesConfigShape>>('memories', (current) => ({
        ...(current ?? {}),
        generate_memories: enabled,
        use_memories: enabled,
      }));
    } catch (err) {
      log.error('Failed to toggle memory maintenance', err);
      setMemoryMaintenanceEnabled(previous);
      notificationService.error(t('settings.actions.saveFailed'));
    } finally {
      setSavingMemoryMaintenance(false);
    }
  }, [memoryMaintenanceEnabled, t]);

  const handleOpenMemoryWorkbench = useCallback(() => {
    requestMemoryWorkbenchScope('assistant');
    useSettingsStore.getState().openDestination({
      pageId: 'ai.session-memory',
      sectionId: 'memory-workbench',
    });
    useSceneStore.getState().openScene('settings');
  }, []);

  const handleOpenTools = useCallback(() => {
    useSceneStore.getState().openScene('agents');
  }, []);

  const handleOpenMcp = useCallback(() => {
    useSettingsStore.getState().openDestination({ pageId: 'tools.mcp' });
    useSceneStore.getState().openScene('settings');
  }, []);

  const handleOpenSkills = useCallback(() => {
    useSceneStore.getState().openScene('skills');
  }, []);

  const handleHideAssistant = useCallback(async () => {
    if (!workspaceId || actionBusy || typeof closeWorkspaceById !== 'function') return;
    setActionBusy('hide');
    try {
      await closeWorkspaceById(workspaceId);
      notificationService.success?.(t('settings.actions.hiddenSuccess'));
      openGallery();
      useSceneStore.getState().openScene('session');
    } catch (err) {
      log.error('Failed to hide assistant workspace', err);
      notificationService.error(t('settings.actions.hideFailed'));
    } finally {
      setActionBusy(null);
    }
  }, [actionBusy, closeWorkspaceById, openGallery, t, workspaceId]);

  const handleDeleteAssistant = useCallback(async () => {
    if (!workspaceId || isPrimaryAssistant || actionBusy || typeof deleteAssistantWorkspace !== 'function') return;
    const confirmed = await confirmDanger(
      t('nursery.card.deleteConfirmTitle'),
      t('nursery.card.deleteConfirmMessage', { name: identityName }),
      {
        confirmText: t('nursery.card.deleteConfirm'),
        cancelText: t('nursery.card.deleteCancel'),
      },
    );
    if (!confirmed) return;

    setActionBusy('delete');
    try {
      await deleteAssistantWorkspace(workspaceId);
      removeLocalProfile(workspaceId);
      openGallery();
    } catch (err) {
      log.error('Failed to delete assistant workspace', err);
      notificationService.error(t('nursery.card.deleteFailed'));
    } finally {
      setActionBusy(null);
    }
  }, [actionBusy, deleteAssistantWorkspace, identityName, isPrimaryAssistant, openGallery, removeLocalProfile, t, workspaceId]);

  const handleResetAssistant = useCallback(async () => {
    if (!workspaceId || !isPrimaryAssistant || actionBusy || typeof resetAssistantWorkspace !== 'function') return;
    const confirmed = await confirmDanger(
      t('settings.actions.resetConfirmTitle'),
      t('settings.actions.resetConfirmMessage', { name: identityName }),
      {
        confirmText: t('settings.actions.resetConfirm'),
        cancelText: t('nursery.card.deleteCancel'),
      },
    );
    if (!confirmed) return;

    setActionBusy('reset');
    try {
      await resetAssistantWorkspace(workspaceId);
      await reloadIdentityDocument();
      notificationService.success?.(t('settings.actions.resetSuccess'));
    } catch (err) {
      log.error('Failed to reset primary assistant workspace', err);
      notificationService.error(t('settings.actions.resetFailed'));
    } finally {
      setActionBusy(null);
    }
  }, [actionBusy, identityName, isPrimaryAssistant, reloadIdentityDocument, resetAssistantWorkspace, t, workspaceId]);

  const mcpSummary = useMemo(() => {
    if (!mcpServers) return '';
    if (mcpServers.length === 0) return t('settings.rows.mcp.empty');
    const enabledCount = mcpServers.filter((s) => s.enabled).length;
    return t('settings.rows.mcp.count', { enabled: enabledCount, total: mcpServers.length });
  }, [mcpServers, t]);

  const workspaceHostLabel = workspace?.sshHost?.trim() || t('settings.rows.workspace.localHost');

  const renderPersonaDocLinks = () => (
    <div
      className="acp-identity__meta"
      data-openbitfun-component="assistant-config-page"
      data-openbitfun-part="personaList"
    >
      {PERSONA_DOC_FILES.map((fileName, index) => {
        const selected = personaDoc?.fileName === fileName;
        return (
          <div
            key={fileName}
            className="acp-identity__meta-item"
            data-openbitfun-component="assistant-config-page"
            data-openbitfun-part="persona"
            data-openbitfun-state={selected ? 'selected' : undefined}
          >
            {index > 0 && <span className="acp-identity__meta-divider" aria-hidden />}
            <button
              type="button"
              data-overflow-trigger
              className="acp-identity__meta-tag"
              aria-haspopup="dialog"
              aria-expanded={selected}
              onClick={() => openPersonaDoc(fileName)}
            >
              <OverflowText>{getPersonaDocLabel(fileName)}</OverflowText>
            </button>
          </div>
        );
      })}
    </div>
  );

  const renderPersonaDocContent = () => {
    if (!personaDoc) return null;
    const { fileName, content, loading, error } = personaDoc;
    const sections = personaDocSections ?? splitMarkdownFrontmatter(content);
    const bodyEditability = analyzeMarkdownEditability(sections.body);
    const usesHybridEditor = sections.hasFrontmatter;
    const usesSourceBodyEditor = bodyEditability.mode === 'unsafe';
    return (
      <div
        className="acp-persona-editor"
        data-openbitfun-component="assistant-config-page"
        data-openbitfun-part="editor"
      >
        <div
          className="acp-persona-editor__head"
          data-openbitfun-component="assistant-config-page"
          data-openbitfun-part="editorHeader"
        >
          <DialogHeader separator>
            <DialogHeading>
              <DialogTitle>{getPersonaDocLabel(fileName)}</DialogTitle>
              <DialogDescription>{fileName}</DialogDescription>
            </DialogHeading>
            <DialogClose aria-label={t('nursery.assistant.closeDetail')} />
          </DialogHeader>
        </div>
        <DialogBody inset="none">
          <div
            className="acp-persona-editor__body"
            data-openbitfun-component="assistant-config-page"
            data-openbitfun-part="editorBody"
          >
            {error && (
              <p
                className="acp-persona-editor__error"
                data-openbitfun-component="assistant-config-page"
                data-openbitfun-part="error"
              >
                {t('nursery.assistant.personaDocLoadFailed')}: {error}
              </p>
            )}
            {loading ? (
              <div
                className="acp-loading"
                data-openbitfun-component="assistant-config-page"
                data-openbitfun-part="loading"
              >
                <Spinner size="sm" />
              </div>
            ) : usesHybridEditor ? (
              <div className="acp-persona-editor__hybrid">
                <section
                  className="acp-persona-editor__frontmatter"
                  data-openbitfun-component="assistant-config-page"
                  data-openbitfun-part="frontmatter"
                >
                  <AutoResizeTextarea
                    key={`${fileName}-frontmatter`}
                    value={sections.frontmatter}
                    onChange={handlePersonaDocFrontmatterChange}
                  />
                </section>
                <div className="acp-persona-editor__divider" aria-hidden="true" />
                <section
                  className="acp-persona-editor__body-editor"
                  data-openbitfun-component="assistant-config-page"
                  data-openbitfun-part="bodyEditor"
                >
                  {usesSourceBodyEditor ? (
                    <EditArea
                      key={`${fileName}-body-source`}
                      value={sections.body}
                      onChange={handlePersonaDocBodyChange}
                    />
                  ) : (
                    <MEditor
                      key={`${fileName}-body`}
                      value={sections.body}
                      onChange={handlePersonaDocBodyChange}
                      toolbar={false}
                      mode="ir"
                      height="100%"
                      className="acp-persona-editor__meditor"
                    />
                  )}
                </section>
              </div>
            ) : usesSourceBodyEditor ? (
              <EditArea
                key={fileName}
                value={content}
                onChange={handlePersonaDocChange}
              />
            ) : (
              <MEditor
                key={fileName}
                value={content}
                onChange={handlePersonaDocBodyChange}
                toolbar={false}
                mode="ir"
                height="100%"
                className="acp-persona-editor__meditor"
              />
            )}
          </div>
        </DialogBody>
        <DialogFooter className="acp-persona-editor__footer" separator>
          <Button
            variant="primary"
            loading={personaSaveCount > 0}
            disabled={loading || Boolean(error) || !workspaceId || content === personaDoc.originalContent}
            onClick={handleSavePersonaDoc}
          >
            {personaSaveCount > 0 ? t('common:status.saving') : t('common:actions.save')}
          </Button>
        </DialogFooter>
      </div>
    );
  };

  return (
    <div
      className="nursery-page acp-page"
      data-openbitfun-component="assistant-config-page"
      data-openbitfun-part="root"
      data-testid="assistant-settings-page"
    >
      <header
        className="acp-settings-toolbar"
        data-openbitfun-component="assistant-config-page"
        data-openbitfun-part="toolbar"
      >
        <nav className="acp-settings-breadcrumb" aria-label={t('shared:features.settings')}>
          <span data-openbitfun-component="assistant-config-page" data-openbitfun-part="back">
            <button
              type="button"
              className="acp-settings-breadcrumb__back"
              onClick={openGallery}
              aria-label={t('settings.backToList')}
            >
              <ChevronLeft size={16} aria-hidden="true" />
              <span>{identityName}</span>
            </button>
          </span>
          <span className="acp-settings-breadcrumb__sep" aria-hidden="true">/</span>
          <span className="acp-settings-breadcrumb__current">{t('shared:features.settings')}</span>
        </nav>
      </header>

      <ScrollArea className="acp-page__scroll">
        <div
          className="acp-settings-layout"
          data-openbitfun-component="assistant-config-page"
          data-openbitfun-part="layout"
        >
          {/* Header Identity Card */}
          <section
            className="acp-settings-hero"
            data-openbitfun-component="assistant-config-page"
            data-openbitfun-part="identity"
          >
            <button
              type="button"
              className="acp-settings-hero__avatar-btn"
              data-testid="assistant-settings-avatar-trigger"
              aria-label={t('identity.avatarChange')}
              onClick={() => setAvatarDialogOpen(true)}
            >
              <AssistantAvatar
                presetId={displayIdentity.avatar}
                emoji={displayIdentity.emoji}
                stableKey={workspace?.assistantId || workspace?.id}
                name={identityName}
                size={56}
              />
              <span className="acp-settings-hero__avatar-badge" aria-hidden="true">
                <Pencil size={11} />
              </span>
            </button>

            <div className="acp-settings-hero__body">
              <div className="acp-settings-hero__title-row">
                {editingName ? (
                  <Input
                    ref={nameInputRef}
                    value={editNameValue}
                    onChange={(e) => setEditNameValue(e.target.value)}
                    onBlur={commitEditName}
                    onKeyDown={onEditNameKey}
                    size="sm"
                    className="acp-settings-hero__name-input"
                    aria-label={t('hero.editNameTitle')}
                  />
                ) : (
                  <button
                    type="button"
                    data-overflow-trigger
                    className="acp-settings-hero__name-btn"
                    onClick={startEditName}
                    title={t('hero.editNameTitle')}
                  >
                    <OverflowText>{identityName}</OverflowText>
                    <Pencil size={12} className="acp-settings-hero__name-edit-icon" aria-hidden="true" />
                  </button>
                )}

                <span className="acp-settings-hero__pill">
                  {getHarnessLabel(currentHarnessType)}
                </span>

                <span className="acp-settings-hero__pill acp-settings-hero__pill--accent">
                  {t('settings.superAgent.l1TierBadge')}
                </span>

                <span className="acp-settings-hero__pill">
                  {activeLeadWorkerCount > 0
                    ? t('nursery.card.leadingBadge', { count: activeLeadWorkerCount })
                    : t('settings.superAgent.standbyBadge')}
                </span>

                {isPrimaryAssistant && (
                  <span className="acp-settings-hero__pill acp-settings-hero__pill--accent">
                    {t('nursery.card.primaryBadge')}
                  </span>
                )}
              </div>

              {editingDesc ? (
                <Input
                  ref={descInputRef}
                  value={editDescValue}
                  onChange={(e) => setEditDescValue(e.target.value)}
                  onBlur={commitEditDesc}
                  onKeyDown={onEditDescKey}
                  size="sm"
                  placeholder={t('hero.descPlaceholder')}
                  className="acp-settings-hero__desc-input"
                  aria-label={t('hero.editDescTitle')}
                />
              ) : (
                <button
                  type="button"
                  className={`acp-settings-hero__desc-btn${workspace?.description ? '' : ' is-empty'}`}
                  onClick={startEditDesc}
                  title={t('hero.editDescTitle')}
                >
                  {workspace?.description?.trim() || t('hero.descPlaceholder')}
                </button>
              )}
            </div>

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleOpenCommandCenter}
              data-testid="assistant-settings-open-dashboard"
            >
              <Radar size={14} aria-hidden="true" />
              <span>{t('chief.actions.openDashboard')}</span>
            </Button>
          </section>

          {/* Group 1: Agent runtime & engine */}
          <section className="acp-settings-group" aria-label={t('settings.groups.agent')}>
            <h3 className="acp-settings-group__title">{t('settings.groups.agent')}</h3>
            <div className="acp-settings-card">
              <div className="acp-settings-row" data-testid="assistant-settings-row-engine">
                <div className="acp-settings-row__lead">
                  <span className="acp-settings-row__icon" aria-hidden="true">
                    <Bot size={15} />
                  </span>
                  <div className="acp-settings-row__copy">
                    <span className="acp-settings-row__label">{t('settings.rows.engine.label')}</span>
                    <span className="acp-settings-row__desc">{t('settings.rows.engine.description')}</span>
                  </div>
                </div>
                <div className="acp-settings-row__control">
                  <Select
                    className="acp-settings-row__select"
                    size="sm"
                    value={currentHarnessType}
                    options={harnessOptions}
                    disabled={!workspaceId || savingEngine}
                    aria-label={t('settings.rows.engine.label')}
                    onValueChange={(value) => void handleEngineChange(value)}
                  />
                </div>
              </div>

              {currentHarnessType !== 'builtin' && (
                <div className="sa-settings-note">
                  <Network size={14} className="sa-settings-note__icon" aria-hidden="true" />
                  <span>{t('settings.superAgent.crossHarnessMcpNote', { engine: getHarnessLabel(currentHarnessType) })}</span>
                </div>
              )}

              <div className="acp-settings-row" data-testid="assistant-settings-row-model">
                <div className="acp-settings-row__lead">
                  <span className="acp-settings-row__icon" aria-hidden="true">
                    <Cpu size={15} />
                  </span>
                  <div className="acp-settings-row__copy">
                    <span className="acp-settings-row__label">{t('settings.rows.model.label')}</span>
                    <span className="acp-settings-row__desc">
                      {loadingModels ? t('settings.rows.model.loading') : t('settings.rows.model.description')}
                    </span>
                  </div>
                </div>
                <div className="acp-settings-row__control">
                  <Select
                    className="acp-settings-row__select"
                    size="sm"
                    value={currentHarnessModelId}
                    options={modelOptions}
                    disabled={!workspaceId || savingModel || loadingModels}
                    aria-label={t('settings.rows.model.label')}
                    onValueChange={(value) => void handleModelChange(value)}
                  />
                </div>
              </div>

              <div className="acp-settings-row" data-testid="assistant-settings-row-reasoning">
                <div className="acp-settings-row__lead">
                  <span className="acp-settings-row__icon" aria-hidden="true">
                    <Gauge size={15} />
                  </span>
                  <div className="acp-settings-row__copy">
                    <span className="acp-settings-row__label">{t('settings.rows.reasoning.label')}</span>
                    <span className="acp-settings-row__desc">{t('settings.rows.reasoning.description')}</span>
                  </div>
                </div>
                <div className="acp-settings-row__control">
                  <Select
                    className="acp-settings-row__select"
                    size="sm"
                    value={localProfile.reasoningEffort}
                    options={reasoningOptions}
                    disabled={!workspaceId}
                    aria-label={t('settings.rows.reasoning.label')}
                    onValueChange={handleReasoningChange}
                  />
                </div>
              </div>

              <div className="acp-settings-row" data-testid="assistant-settings-row-permission">
                <div className="acp-settings-row__lead">
                  <span className="acp-settings-row__icon" aria-hidden="true">
                    <ShieldCheck size={15} />
                  </span>
                  <div className="acp-settings-row__copy">
                    <span className="acp-settings-row__label">{t('settings.rows.permission.label')}</span>
                    <span className="acp-settings-row__desc">{t('settings.rows.permission.description')}</span>
                  </div>
                </div>
                <div className="acp-settings-row__control">
                  <Select
                    className="acp-settings-row__select"
                    size="sm"
                    value={localProfile.permissionMode}
                    options={permissionOptions}
                    disabled={!workspaceId}
                    aria-label={t('settings.rows.permission.label')}
                    onValueChange={handlePermissionChange}
                  />
                </div>
              </div>

              <div className="acp-settings-row" data-testid="assistant-settings-row-workspace">
                <div className="acp-settings-row__lead">
                  <span className="acp-settings-row__icon" aria-hidden="true">
                    <FolderOpen size={15} />
                  </span>
                  <div className="acp-settings-row__copy">
                    <span className="acp-settings-row__label">{t('settings.rows.workspace.label')}</span>
                    <span className="acp-settings-row__desc">{workspaceHostLabel}</span>
                  </div>
                </div>
                <div className="acp-settings-row__control">
                  <div className="acp-settings-row__path-wrap">
                    <span className="acp-settings-row__path" title={workspacePath}>
                      {workspacePath || '—'}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={!workspacePath}
                      onClick={() => void handleOpenFolder()}
                    >
                      {t('settings.rows.workspace.openFolder')}
                    </Button>
                  </div>
                </div>
              </div>

              <div className="acp-settings-row" data-testid="assistant-settings-row-enabled">
                <div className="acp-settings-row__lead">
                  <span className="acp-settings-row__icon" aria-hidden="true">
                    <Power size={15} />
                  </span>
                  <div className="acp-settings-row__copy">
                    <span className="acp-settings-row__label">{t('settings.rows.enabled.label')}</span>
                    <span className="acp-settings-row__desc">{t('settings.rows.enabled.description')}</span>
                  </div>
                </div>
                <div className="acp-settings-row__control">
                  <Switch
                    checked={localProfile.enabled}
                    disabled={!workspaceId}
                    aria-label={t('settings.rows.enabled.label')}
                    onCheckedChange={handleEnabledChange}
                  />
                </div>
              </div>
            </div>
          </section>

          {/* Group 1.5: Super-Agent L1 Capability Profile Card (Chief Living Table #2) */}
          <section
            className="acp-settings-group"
            aria-label={t('settings.superAgent.groupTitle')}
            data-testid="assistant-settings-group-super-agent"
          >
            <h3 className="acp-settings-group__title">{t('settings.superAgent.groupTitle')}</h3>
            <div className="acp-settings-card">
              <div className="acp-settings-row">
                <div className="acp-settings-row__lead">
                  <span className="acp-settings-row__icon" aria-hidden="true">
                    <Layers size={15} />
                  </span>
                  <div className="acp-settings-row__copy">
                    <span className="acp-settings-row__label">{t('settings.superAgent.profileTitle')}</span>
                    <span className="acp-settings-row__desc">{t('settings.superAgent.profileDescription')}</span>
                  </div>
                </div>
                <div className="acp-settings-row__control">
                  <div className="sa-stats-strip">
                    <span className="sa-stat-badge">
                      {t('chief.tables.profileMetrics', {
                        completed: chiefProfileCard?.totalCompleted ?? 0,
                        failed: chiefProfileCard?.totalFailed ?? 0,
                        rejected: chiefProfileCard?.totalRejected ?? 0,
                      })}
                    </span>
                  </div>
                </div>
              </div>

              <div className="sa-settings-grid">
                <label className="sa-settings-field sa-settings-field--full">
                  <span className="sa-settings-field__label">{t('settings.superAgent.specialtiesLabel')}</span>
                  <Input
                    size="sm"
                    value={profileSpecialtiesDraft}
                    placeholder={t('settings.superAgent.specialtiesPlaceholder')}
                    onChange={(e) => setProfileSpecialtiesDraft(e.target.value)}
                  />
                </label>

                <div className="sa-settings-field sa-settings-field--full">
                  <span className="sa-settings-field__label">{t('settings.superAgent.preferredEnginesLabel')}</span>
                  <div className="sa-chip-list">
                    {PREFERRED_WORKER_ENGINE_OPTIONS.map((engine) => {
                      const selected = profilePreferredEngines.includes(engine);
                      return (
                        <button
                          key={engine}
                          type="button"
                          className={`sa-chip${selected ? ' is-selected' : ''}`}
                          onClick={() => handleTogglePreferredEngine(engine)}
                        >
                          <span>{localizeEngineLabel(engine, t)}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <label className="sa-settings-field sa-settings-field--full">
                  <span className="sa-settings-field__label">{t('settings.superAgent.notesLabel')}</span>
                  <Textarea
                    rows={2}
                    value={profileNotesDraft}
                    placeholder={t('settings.superAgent.notesPlaceholder')}
                    onValueChange={setProfileNotesDraft}
                  />
                </label>
              </div>

              {chiefProfileCard && chiefProfileCard.recentPitfalls.length > 0 && (
                <div className="sa-settings-note">
                  <span>
                    {t('settings.superAgent.recentPitfalls', {
                      items: chiefProfileCard.recentPitfalls.join(' · '),
                    })}
                  </span>
                </div>
              )}

              <div className="sa-settings-footer-bar">
                <span className="sa-settings-field__hint">{t('settings.superAgent.profileMirrorHint')}</span>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={!assistantSuperAgentId}
                  loading={superAgentBusy === `profile:${assistantSuperAgentId}`}
                  onClick={() => void handleSaveSuperAgentProfile()}
                  data-testid="assistant-settings-save-profile"
                >
                  {t('settings.superAgent.saveProfile')}
                </Button>
              </div>
            </div>
          </section>

          {/* Group 2: Schedule & memory maintenance */}
          <section
            className="acp-settings-group acp-section--schedule"
            aria-label={t('settings.groups.scheduleAndMemory')}
          >
            <h3 className="acp-settings-group__title">{t('settings.groups.scheduleAndMemory')}</h3>
            <div className="acp-settings-card">
              <div className="acp-settings-row" data-testid="assistant-settings-row-memory-maintenance">
                <div className="acp-settings-row__lead">
                  <span className="acp-settings-row__icon" aria-hidden="true">
                    <Brain size={15} />
                  </span>
                  <div className="acp-settings-row__copy">
                    <span className="acp-settings-row__label">{t('settings.rows.memoryMaintenance.label')}</span>
                    <span className="acp-settings-row__desc">{t('settings.rows.memoryMaintenance.description')}</span>
                  </div>
                </div>
                <div className="acp-settings-row__control">
                  <Switch
                    checked={memoryMaintenanceEnabled}
                    disabled={savingMemoryMaintenance}
                    aria-label={t('settings.rows.memoryMaintenance.label')}
                    onCheckedChange={(checked) => void handleMemoryMaintenanceToggle(checked)}
                  />
                </div>
              </div>

              <div className="sa-settings-note">
                <Layers size={14} className="sa-settings-note__icon" aria-hidden="true" />
                <span>{t('settings.superAgent.threeTierMemoryNote')}</span>
              </div>

              <button
                type="button"
                className="acp-settings-row acp-settings-row--clickable"
                data-testid="assistant-settings-row-chief-memory"
                onClick={openChief}
              >
                <div className="acp-settings-row__lead">
                  <span className="acp-settings-row__icon" aria-hidden="true">
                    <Radar size={15} />
                  </span>
                  <div className="acp-settings-row__copy">
                    <span className="acp-settings-row__label">{t('settings.superAgent.chiefMemoryRowLabel')}</span>
                    <span className="acp-settings-row__desc">{t('settings.superAgent.chiefMemoryRowDesc')}</span>
                  </div>
                </div>
                <div className="acp-settings-row__control">
                  <span className="acp-settings-row__value">
                    {superAgentOverview?.vectorConfig.enabled
                      ? t('chief.metrics.vectorOn')
                      : t('chief.metrics.vectorFtsOnly')}
                  </span>
                  <ChevronRight size={15} className="acp-settings-row__chevron" aria-hidden="true" />
                </div>
              </button>

              <div className="acp-settings-row">
                <div className="acp-settings-row__lead">
                  <span className="acp-settings-row__icon" aria-hidden="true">
                    <CalendarClock size={15} />
                  </span>
                  <div className="acp-settings-row__copy">
                    <span className="acp-settings-row__label">{t('settings.rows.automations.label')}</span>
                    <span className="acp-settings-row__desc">{t('settings.rows.automations.description')}</span>
                  </div>
                </div>
              </div>

              <div className="acp-settings-schedule-host">
                {!workspace ? (
                  <p className="acp-empty">{t('nursery.assistant.scheduledSessionsNoWorkspace')}</p>
                ) : (
                  <Suspense
                    fallback={(
                      <div
                        className="acp-loading"
                        data-openbitfun-component="assistant-config-page"
                        data-openbitfun-part="loading"
                      >
                        <Spinner size="sm" />
                      </div>
                    )}
                  >
                    <ScheduledJobsView
                      workspaceId={workspace.id}
                      workspaceKind={workspace.workspaceKind}
                      assistantName={identityName}
                      headerTitle={t('nursery.assistant.scheduledSessionsTitle')}
                      assistantWorkspaceMode
                    />
                  </Suspense>
                )}
              </div>
            </div>
          </section>

          {/* Group 3: Soul & memory */}
          <section className="acp-settings-group" aria-label={t('settings.groups.soulAndMemory')}>
            <h3 className="acp-settings-group__title">{t('settings.groups.soulAndMemory')}</h3>
            <div className="acp-settings-card">
              <button
                type="button"
                className="acp-settings-row acp-settings-row--clickable"
                data-testid="assistant-settings-row-soul"
                onClick={() => openPersonaDoc('SOUL.md')}
              >
                <div className="acp-settings-row__lead">
                  <span className="acp-settings-row__icon" aria-hidden="true">
                    <Sparkles size={15} />
                  </span>
                  <div className="acp-settings-row__copy">
                    <span className="acp-settings-row__label">{t('settings.rows.soul.label')}</span>
                    <span className="acp-settings-row__desc">{t('settings.rows.soul.description')}</span>
                  </div>
                </div>
                <div className="acp-settings-row__control">
                  <span className="acp-settings-row__value">{t('settings.rows.soul.action')}</span>
                  <ChevronRight size={15} className="acp-settings-row__chevron" aria-hidden="true" />
                </div>
              </button>

              <div className="acp-settings-persona-bar">
                <span className="acp-settings-persona-bar__label">{t('settings.rows.soul.quickFiles')}</span>
                {renderPersonaDocLinks()}
              </div>

              <button
                type="button"
                className="acp-settings-row acp-settings-row--clickable"
                data-testid="assistant-settings-row-memory"
                onClick={handleOpenMemoryWorkbench}
              >
                <div className="acp-settings-row__lead">
                  <span className="acp-settings-row__icon" aria-hidden="true">
                    <Brain size={15} />
                  </span>
                  <div className="acp-settings-row__copy">
                    <span className="acp-settings-row__label">{t('settings.rows.memory.label')}</span>
                    <span className="acp-settings-row__desc">{t('settings.rows.memory.description')}</span>
                  </div>
                </div>
                <div className="acp-settings-row__control">
                  <span className="acp-settings-row__value">
                    {assistantMemoryCount !== null
                      ? t('settings.rows.memory.count', { count: assistantMemoryCount })
                      : t('settings.rows.memory.openWorkbench')}
                  </span>
                  <ChevronRight size={15} className="acp-settings-row__chevron" aria-hidden="true" />
                </div>
              </button>
            </div>
          </section>

          {/* Group 4: Tools & skills */}
          <section className="acp-settings-group" aria-label={t('settings.groups.toolsAndSkills')}>
            <h3 className="acp-settings-group__title">{t('settings.groups.toolsAndSkills')}</h3>
            <div className="acp-settings-card">
              <button
                type="button"
                className="acp-settings-row acp-settings-row--clickable"
                data-testid="assistant-settings-row-tools"
                onClick={handleOpenTools}
              >
                <div className="acp-settings-row__lead">
                  <span className="acp-settings-row__icon" aria-hidden="true">
                    <Wrench size={15} />
                  </span>
                  <div className="acp-settings-row__copy">
                    <span className="acp-settings-row__label">{t('settings.rows.tools.label')}</span>
                    <span className="acp-settings-row__desc">{t('settings.rows.tools.description')}</span>
                  </div>
                </div>
                <div className="acp-settings-row__control">
                  <ChevronRight size={15} className="acp-settings-row__chevron" aria-hidden="true" />
                </div>
              </button>

              <button
                type="button"
                className="acp-settings-row acp-settings-row--clickable"
                data-testid="assistant-settings-row-mcp"
                onClick={handleOpenMcp}
              >
                <div className="acp-settings-row__lead">
                  <span className="acp-settings-row__icon" aria-hidden="true">
                    <Plug size={15} />
                  </span>
                  <div className="acp-settings-row__copy">
                    <span className="acp-settings-row__label">{t('settings.rows.mcp.label')}</span>
                    <span className="acp-settings-row__desc">{t('settings.rows.mcp.description')}</span>
                  </div>
                </div>
                <div className="acp-settings-row__control">
                  {mcpSummary ? <span className="acp-settings-row__value">{mcpSummary}</span> : null}
                  <ChevronRight size={15} className="acp-settings-row__chevron" aria-hidden="true" />
                </div>
              </button>

              <button
                type="button"
                className="acp-settings-row acp-settings-row--clickable"
                data-testid="assistant-settings-row-skills"
                onClick={handleOpenSkills}
              >
                <div className="acp-settings-row__lead">
                  <span className="acp-settings-row__icon" aria-hidden="true">
                    <Sparkles size={15} />
                  </span>
                  <div className="acp-settings-row__copy">
                    <span className="acp-settings-row__label">{t('settings.rows.skills.label')}</span>
                    <span className="acp-settings-row__desc">{t('settings.rows.skills.description')}</span>
                  </div>
                </div>
                <div className="acp-settings-row__control">
                  <ChevronRight size={15} className="acp-settings-row__chevron" aria-hidden="true" />
                </div>
              </button>
            </div>
          </section>

          {/* Group 5: Recent sessions */}
          <section
            className="acp-settings-group acp-sessions-area"
            aria-label={t('nursery.assistant.sessionsSectionTitle')}
            data-openbitfun-component="assistant-config-page"
            data-openbitfun-part="sessions"
          >
            <h3 className="acp-settings-group__title">{t('settings.groups.sessions')}</h3>
            <div className="acp-settings-card">
              <div className="acp-settings-row acp-settings-row--stacked">
                <SessionsSection
                  workspaceId={workspace?.id}
                  workspacePath={workspacePath}
                  isActiveWorkspace
                />
              </div>
            </div>
          </section>

          {/* Footer Management Actions */}
          <section className="acp-settings-group" aria-label={t('settings.groups.manage')}>
            <h3 className="acp-settings-group__title">{t('settings.groups.manage')}</h3>
            <div className="acp-settings-card">
              <div className="acp-settings-actions">
                <span className="acp-settings-actions__hint">{t('settings.actions.hideHint')}</span>
                <div className="acp-settings-actions__buttons">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    loading={actionBusy === 'hide'}
                    disabled={!workspaceId || actionBusy !== null}
                    onClick={() => void handleHideAssistant()}
                    data-testid="assistant-settings-hide"
                  >
                    {t('settings.actions.hide')}
                  </Button>

                  {isPrimaryAssistant ? (
                    <Button
                      type="button"
                      variant="outline"
                      tone="danger"
                      size="sm"
                      loading={actionBusy === 'reset'}
                      disabled={!workspaceId || actionBusy !== null}
                      onClick={() => void handleResetAssistant()}
                      data-testid="assistant-settings-reset"
                    >
                      {t('settings.actions.reset')}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      tone="danger"
                      size="sm"
                      loading={actionBusy === 'delete'}
                      disabled={!workspaceId || actionBusy !== null}
                      onClick={() => void handleDeleteAssistant()}
                      data-testid="assistant-settings-delete"
                    >
                      {t('settings.actions.delete')}
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </section>
        </div>
      </ScrollArea>

      {/* Avatar Customization Dialog */}
      <Dialog
        open={avatarDialogOpen}
        onOpenChange={setAvatarDialogOpen}
        size="md"
        className="acp-settings-avatar-dialog"
      >
        <DialogHeader separator>
          <DialogHeading>
            <DialogTitle>{t('settings.avatarDialogTitle')}</DialogTitle>
            <DialogDescription>{t('settings.avatarDialogDescription')}</DialogDescription>
          </DialogHeading>
          <DialogClose aria-label={t('identity.avatarPickerClose')} />
        </DialogHeader>
        <DialogBody inset="none">
          <div className="acp-settings-avatar-dialog__body">
            <div className="acp-settings-avatar-dialog__preview">
              <AssistantAvatar
                presetId={displayIdentity.avatar}
                emoji={displayIdentity.emoji}
                stableKey={workspace?.assistantId || workspace?.id}
                name={identityName}
                size={52}
              />
              <div className="acp-settings-avatar-dialog__preview-meta">
                <strong>{identityName}</strong>
                <span>
                  {identitySaveStatus === 'saving'
                    ? t('identity.avatarSaving')
                    : identitySaveStatus === 'saved'
                      ? t('identity.avatarSaved')
                      : t('identity.avatarAutosave')}
                </span>
              </div>
            </div>
            <AssistantPicturePicker
              value={displayIdentity.avatar}
              stableKey={workspace?.assistantId || workspace?.id}
              assistantName={identityName}
              onChange={(nextAvatar) => updateIdentityField('avatar', nextAvatar)}
            />
          </div>
        </DialogBody>
        <DialogFooter separator>
          <Button type="button" variant="primary" size="sm" onClick={() => setAvatarDialogOpen(false)}>
            {t('shared:statuses.done')}
          </Button>
        </DialogFooter>
      </Dialog>

      {/* Persona Markdown Editor Dialog */}
      <Dialog
        open={personaDoc !== null}
        onOpenChange={(open) => {
          if (!open) closePersonaDoc();
        }}
        size="lg"
        className="acp-persona-dialog"
      >
        {renderPersonaDocContent()}
      </Dialog>
    </div>
  );
};

export default AssistantConfigPage;
