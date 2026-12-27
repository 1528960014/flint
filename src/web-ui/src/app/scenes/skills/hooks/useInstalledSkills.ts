import type { GlobalSkillSettings } from '@/infrastructure/config/types';
import { classifyPeerHostRefusal } from '@/infrastructure/peer-device/peerHostRefusal';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { openDesktopDialog } from '@/infrastructure/desktop-host';
import { useTranslation } from 'react-i18next';
import { configAPI } from '@/infrastructure/api';
import { globalEventBus } from '@/infrastructure/event-bus';
import { getActiveSurfaceScope, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import type { SkillInfo, SkillLevel, SkillValidationResult, SkillScanDiagnostic } from '@/infrastructure/config/types';
import { canDeleteSkill, isOpenBitFunManagedSkill, getSkillOriginSourceId, getSkillSourceLabel } from '@/infrastructure/config/skillSourcePresentation';
import { useWorkspaceManagerSync } from '@/infrastructure/hooks/useWorkspaceManagerSync';
import { isRemoteWorkspace as workspaceIsRemote, type WorkspaceInfo } from '@/shared/types';
import { useNotification } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import type { InstalledFilter } from '../skillsSceneStore';
import { dedupeInstalledSkillsCatalog } from '../skillCatalog';
import {
  resolveSkillPresentation,
  useSkillPresentationStore,
  type ResolvedSkillPresentation,
  type SkillCategoryId,
} from '@/features/skill-presentation';
import {
  rankInstalledSkills,
  type InstalledSkillRankMeta,
  type InstalledSortMode,
  type InstalledStatusFilter,
} from '../installedRanking';

export type SkillSceneCategoryFilter = 'all' | 'ranked' | 'recent' | SkillCategoryId;

const log = createLogger('SkillsScene:useInstalledSkills');
const EMPTY_SKILLS: SkillInfo[] = [];
const EMPTY_DIAGNOSTICS: SkillScanDiagnostic[] = [];
const lastScanFeedbackByContext = new Map<string, string>();

function installedSkillGroup(skill: SkillInfo): InstalledFilter {
  if (skill.isBuiltin) return 'builtin';
  const sourceId = getSkillOriginSourceId(skill);
  return sourceId === 'openbitfun' ? skill.level : `source:${sourceId}`;
}

interface UseInstalledSkillsOptions {
  workspace?: WorkspaceInfo;
  initialLevel?: SkillLevel;
  searchQuery: string;
  activeFilter: InstalledFilter;
  sceneCategory?: SkillSceneCategoryFilter;
  sortMode?: InstalledSortMode;
  statusFilter?: InstalledStatusFilter;
  locale?: string;
  enabled?: boolean;
}

export function useInstalledSkills({
  searchQuery,
  activeFilter,
  sceneCategory = 'all',
  sortMode = 'comprehensive',
  statusFilter = 'all',
  locale,
  enabled = true,
  workspace: targetWorkspace,
  initialLevel = 'user',
}: UseInstalledSkillsOptions) {
  const { t, i18n } = useTranslation('scenes/skills');
  const effectiveLocale = locale ?? i18n?.language;
  const localizedByIdentity = useSkillPresentationStore((state) => state.localizedByIdentity);
  const usageByIdentity = useSkillPresentationStore((state) => state.usageByIdentity);
  const notification = useNotification();
  const { warning: notifyScanWarning, info: notifyScanInfo } = notification;
  const current = useWorkspaceManagerSync();
  const workspace = targetWorkspace ?? current.workspace;
  const workspacePath = targetWorkspace ? targetWorkspace.rootPath : current.workspacePath;
  const hasWorkspace = targetWorkspace ? true : current.hasWorkspace;
  const isRemoteWorkspace = targetWorkspace ? workspaceIsRemote(targetWorkspace) : current.isRemoteWorkspace;

  const scope = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope, getActiveSurfaceScope);
  const [loadedContextKey, setLoadedContextKey] = useState<string | null>(null);
  const [loadedSkills, setSkills] = useState<SkillInfo[]>([]);
  const [loadedDiagnostics, setDiagnostics] = useState<SkillScanDiagnostic[]>([]);
  const [loadedDiagnosticsAvailable, setDiagnosticsAvailable] = useState(true);
  const [globallyDisabledSkillKeys, setGloballyDisabledSkillKeys] = useState<Set<string>>(new Set());
  const [directManagementSupported, setDirectManagementSupported] = useState(false);
  /** Version 0: the host lists Skills but refuses every availability change. */
  const [skillSettingsReadOnly, setSkillSettingsReadOnly] = useState(false);
  const [savingGlobalSkillKey, setSavingGlobalSkillKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [formLevel, setFormLevel] = useState<SkillLevel>(initialLevel);
  const [formPath, setFormPath] = useState('');
  const [validationResult, setValidationResult] = useState<SkillValidationResult | null>(null);
  const [isValidating, setIsValidating] = useState(false);
  const [isAdding, setIsAdding] = useState(false);
  const loadRequestIdRef = useRef(0);
  const loadedContextKeyRef = useRef<string | null>(null);
  const validationRequestIdRef = useRef(0);
  const capabilityKey = scope.key(scope.epoch, String(enabled), workspace?.id, String(isRemoteWorkspace));
  const feedbackContextKey = scope.key(workspace?.id, String(isRemoteWorkspace));
  const capabilityRef = useRef({ key: capabilityKey, epoch: 0, enabled });
  useLayoutEffect(() => {
    if (capabilityRef.current.key !== capabilityKey) {
      capabilityRef.current = {
        key: capabilityKey,
        epoch: capabilityRef.current.epoch + 1,
        enabled,
      };
    } else {
      capabilityRef.current.enabled = enabled;
    }
  }, [capabilityKey, enabled]);

  useLayoutEffect(() => () => {
    // Standalone dialogs can close while an installation or picker is pending.
    capabilityRef.current.enabled = false;
    capabilityRef.current.epoch += 1;
  }, []);

  const currentCapabilityEpoch = useCallback((): number | null => (
    capabilityRef.current.enabled ? capabilityRef.current.epoch : null
  ), []);
  const capabilityIsCurrent = useCallback((epoch: number): boolean => (
    capabilityRef.current.enabled && capabilityRef.current.epoch === epoch
  ), []);

  const loadSkills = useCallback(async (forceRefresh?: boolean, options?: { background?: boolean }) => {
    const capabilityEpoch = currentCapabilityEpoch();
    if (capabilityEpoch === null) {
      return;
    }
    const requestId = ++loadRequestIdRef.current;

    try {
      setLoading(!(options?.background && loadedContextKeyRef.current === capabilityRef.current.key));
      setError(null);
      const [list, globalSettings] = await Promise.all([
        configAPI.getSkillScanReport({
          forceRefresh,
          workspaceId: workspace?.id,
        }),
        configAPI.getGlobalSkillSettings(isRemoteWorkspace ? undefined : workspace?.id).catch((error: unknown): GlobalSkillSettings => {
          // Availability settings are optional here: a host that refuses them can
          // still list its Skills, only without direct management.
          if (!classifyPeerHostRefusal(error)) throw error;
          return { directSkillManagementVersion: 0, globallyDisabledUserSkillKeys: [], globallyDisabledProjectSkillKeys: [] };
        }),
      ]);
      if (requestId !== loadRequestIdRef.current || !capabilityIsCurrent(capabilityEpoch)) {
        return;
      }
      setLoadedContextKey(capabilityRef.current.key);
      loadedContextKeyRef.current = capabilityRef.current.key;
      setSkills(list.skills);
      setDiagnostics(list.diagnostics);
      setDiagnosticsAvailable(list.diagnosticsAvailable);
      setDirectManagementSupported(!isRemoteWorkspace && globalSettings.directSkillManagementVersion === 1);
      setSkillSettingsReadOnly(globalSettings.directSkillManagementVersion === 0);
      setGloballyDisabledSkillKeys(new Set([
        ...globalSettings.globallyDisabledUserSkillKeys,
        ...(!isRemoteWorkspace ? globalSettings.globallyDisabledProjectSkillKeys ?? [] : []),
      ]));

      const actionable = list.diagnostics.filter(item => !item.compatibilityNotice);
      const diagnosticKeys = actionable
        .map(({ sourceId, path, message, unsupportedField }) => JSON.stringify([sourceId, path, message, unsupportedField]))
        .sort();
      const feedbackKey = JSON.stringify([list.diagnosticsAvailable, diagnosticKeys]);
      // The scene and add dialog can scan the same workspace independently.
      if (lastScanFeedbackByContext.get(feedbackContextKey) !== feedbackKey) {
        if (actionable.length === 0 && list.diagnosticsAvailable) {
          lastScanFeedbackByContext.delete(feedbackContextKey);
        } else {
          lastScanFeedbackByContext.set(feedbackContextKey, feedbackKey);
        }
        const failures = actionable.filter(item => !item.unsupportedField);
        const unsupported = actionable.filter(item => item.unsupportedField);
        if (failures.length > 0) {
          const message = list.skills.length > 0 ? t('list.scanIncomplete') : t('list.loadFailed');
          notifyScanWarning(message, {
            title: t('nav.title'),
            metadata: {
              diagnostics: failures
                .map(({ path, message }) => `${path}: ${message}`)
                .join('\n'),
            },
          });
        }
        if (unsupported.length > 0) {
          notifyScanInfo(t('list.unsupportedSkills'), {
            title: t('nav.title'),
            metadata: {
              diagnostics: unsupported
                .map(item => `${item.path}: ${t('list.unsupportedField', { field: item.unsupportedField })}`)
                .join('\n'),
            },
          });
        }
        if (actionable.length === 0 && !list.diagnosticsAvailable) {
          notifyScanInfo(t('list.diagnosticsUnavailable'), { title: t('nav.title') });
        }
      }
    } catch (err) {
      if (requestId !== loadRequestIdRef.current || !capabilityIsCurrent(capabilityEpoch)) {
        return;
      }
      log.error('Failed to load skills', err);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (requestId === loadRequestIdRef.current && capabilityIsCurrent(capabilityEpoch)) {
        setLoading(false);
      }
    }
  }, [
    capabilityIsCurrent,
    currentCapabilityEpoch,
    feedbackContextKey,
    isRemoteWorkspace,
    notifyScanInfo,
    notifyScanWarning,
    t,
    workspace?.id,
  ]);

  useEffect(() => {
    const refresh = () => { void loadSkills(); };
    globalEventBus.on('mode:config:updated', refresh);
    return () => { globalEventBus.off('mode:config:updated', refresh); };
  }, [loadSkills]);

  useEffect(() => {
    loadRequestIdRef.current += 1;
    validationRequestIdRef.current += 1;
    setValidationResult(null);
    setIsValidating(false);
    setIsAdding(false);
    if (!enabled) {
      loadedContextKeyRef.current = null;
      setSkills([]);
      setDiagnostics([]);
      setDiagnosticsAvailable(true);
      setGloballyDisabledSkillKeys(new Set());
      setDirectManagementSupported(false);
      setSavingGlobalSkillKey(null);
      setError(null);
      setLoading(false);
      return;
    }
    void loadSkills();
  }, [capabilityKey, enabled, loadSkills]);

  const validatePath = useCallback(async (path: string) => {
    const capabilityEpoch = currentCapabilityEpoch();
    if (capabilityEpoch === null) {
      return;
    }
    const requestId = ++validationRequestIdRef.current;
    if (!path.trim()) {
      setValidationResult(null);
      return;
    }
    try {
      setIsValidating(true);
      const result = await configAPI.validateSkillPath(path);
      if (
        requestId !== validationRequestIdRef.current
        || !capabilityIsCurrent(capabilityEpoch)
      ) {
        return;
      }
      setValidationResult(result);
    } catch (err) {
      if (
        requestId !== validationRequestIdRef.current
        || !capabilityIsCurrent(capabilityEpoch)
      ) {
        return;
      }
      setValidationResult({
        valid: false,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (
        requestId === validationRequestIdRef.current
        && capabilityIsCurrent(capabilityEpoch)
      ) {
        setIsValidating(false);
      }
    }
  }, [capabilityIsCurrent, currentCapabilityEpoch]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      validatePath(formPath);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [capabilityKey, formPath, validatePath]);

  const handleBrowse = useCallback(async () => {
    const capabilityEpoch = currentCapabilityEpoch();
    if (capabilityEpoch === null) {
      return;
    }
    try {
      const selected = await openDesktopDialog({
        directory: true,
        multiple: false,
        title: t('form.path.label'),
      });
      if (selected && capabilityIsCurrent(capabilityEpoch)) {
        setFormPath(selected as string);
      }
    } catch (err) {
      log.error('Failed to open file dialog', err);
    }
  }, [capabilityIsCurrent, currentCapabilityEpoch, t]);

  const resetForm = useCallback(() => {
    setFormPath('');
    setFormLevel(initialLevel);
    setValidationResult(null);
  }, [initialLevel]);

  const handleAdd = useCallback(async () => {
    const capabilityEpoch = currentCapabilityEpoch();
    if (capabilityEpoch === null) {
      return false;
    }
    if (!validationResult?.valid || !formPath.trim()) {
      notification.warning(t('messages.invalidPath'));
      return false;
    }
    if (formLevel === 'project' && !hasWorkspace) {
      notification.warning(t('messages.noWorkspace'));
      return false;
    }
    if (formLevel === 'project' && isRemoteWorkspace) {
      notification.warning('Remote workspaces do not support project skill installation yet.');
      return false;
    }
    try {
      setIsAdding(true);
      await configAPI.addSkill({
        sourcePath: formPath,
        level: formLevel,
        workspaceId: workspace?.id,
      });
      if (!capabilityIsCurrent(capabilityEpoch)) {
        return false;
      }
      notification.success(t('messages.addSuccess', { name: validationResult.name }));
      resetForm();
      await loadSkills(true);
      return capabilityIsCurrent(capabilityEpoch);
    } catch (err) {
      if (!capabilityIsCurrent(capabilityEpoch)) {
        return false;
      }
      notification.error(
        t('messages.addFailed', {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return false;
    } finally {
      if (capabilityIsCurrent(capabilityEpoch)) {
        setIsAdding(false);
      }
    }
  }, [
    capabilityIsCurrent,
    currentCapabilityEpoch,
    formLevel,
    formPath,
    hasWorkspace,
    isRemoteWorkspace,
    loadSkills,
    notification,
    resetForm,
    t,
    validationResult,
    workspace?.id,
  ]);

  const handleDelete = useCallback(async (skill: SkillInfo) => {
    const capabilityEpoch = currentCapabilityEpoch();
    if (capabilityEpoch === null) {
      return false;
    }
    if (!canDeleteSkill(skill)) {
      return false;
    }
    try {
      await configAPI.deleteSkill({
        skillKey: skill.key,
        workspaceId: workspace?.id,
      });
      if (!capabilityIsCurrent(capabilityEpoch)) {
        return false;
      }
      notification.success(t('messages.deleteSuccess', { name: skill.name }));
      await loadSkills(true);
      return capabilityIsCurrent(capabilityEpoch);
    } catch (err) {
      if (!capabilityIsCurrent(capabilityEpoch)) {
        return false;
      }
      notification.error(
        t('messages.deleteFailed', {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return false;
    }
  }, [capabilityIsCurrent, currentCapabilityEpoch, loadSkills, notification, t, workspace?.id]);

  const canToggleSkill = useCallback((skill: SkillInfo) => (
    !skillSettingsReadOnly
      && (directManagementSupported || (skill.level === 'user' && isOpenBitFunManagedSkill(skill)))
  ), [directManagementSupported, skillSettingsReadOnly]);

  const handleGlobalSkillToggle = useCallback(async (skill: SkillInfo, enabled: boolean) => {
    const capabilityEpoch = currentCapabilityEpoch();
    if (capabilityEpoch === null || !canToggleSkill(skill)) {
      return false;
    }

    setSavingGlobalSkillKey(skill.key);
    try {
      const settings = await configAPI.setGlobalSkillDisabled({
        skillKey: skill.key,
        disabled: !enabled,
        ...(directManagementSupported ? { workspaceId: workspace?.id } : {}),
      });
      if (!capabilityIsCurrent(capabilityEpoch)) {
        return false;
      }

      setGloballyDisabledSkillKeys(new Set([
        ...settings.globallyDisabledUserSkillKeys,
        ...(directManagementSupported ? settings.globallyDisabledProjectSkillKeys ?? [] : []),
      ]));
      globalEventBus.emit('mode:config:updated');
      notification.success(t('messages.toggleSuccess', {
        name: skill.name,
        status: enabled ? t('messages.enabled') : t('messages.disabled'),
      }));
      return true;
    } catch (err) {
      if (!capabilityIsCurrent(capabilityEpoch)) {
        return false;
      }
      log.error('Failed to update global Skill availability', {
        skillKey: skill.key,
        enabled,
        error: err,
      });
      notification.error(t('messages.toggleFailed', {
        error: err instanceof Error ? err.message : String(err),
      }));
      return false;
    } finally {
      if (capabilityIsCurrent(capabilityEpoch)) {
        setSavingGlobalSkillKey(null);
      }
    }
  }, [
    canToggleSkill,
    capabilityIsCurrent,
    currentCapabilityEpoch,
    directManagementSupported,
    notification,
    t,
    workspace?.id,
  ]);

  const catalogCurrent = enabled && loadedContextKey === capabilityKey;
  const { skills, duplicateSourcesByKey } = useMemo(
    () => dedupeInstalledSkillsCatalog(
      catalogCurrent ? loadedSkills : EMPTY_SKILLS,
      t('list.item.unknownSource'),
    ),
    [catalogCurrent, loadedSkills, t],
  );
  const diagnostics = catalogCurrent ? loadedDiagnostics : EMPTY_DIAGNOSTICS;
  const diagnosticsAvailable = !catalogCurrent || loadedDiagnosticsAvailable;

  const presentationByKey = useMemo(() => {
    const map = new Map<string, ResolvedSkillPresentation>();
    for (const skill of skills) {
      map.set(
        skill.key,
        resolveSkillPresentation(skill, effectiveLocale, localizedByIdentity, usageByIdentity),
      );
    }
    return map;
  }, [effectiveLocale, localizedByIdentity, skills, usageByIdentity]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filterScopedSkills = useMemo(() => (
    skills.filter((skill) => {
      if (activeFilter === 'user' || activeFilter === 'project') {
        return !skill.isBuiltin && skill.level === activeFilter;
      }
      if (activeFilter !== 'all') {
        return installedSkillGroup(skill) === activeFilter;
      }
      return true;
    })
  ), [activeFilter, skills]);

  const { sceneCategoryCounts, recentCount, unlocalizedCount, enabledCount, disabledCount } = useMemo(() => {
    const categoryCounts: Partial<Record<SkillCategoryId, number>> = {};
    let recent = 0;
    let unlocalized = 0;
    let enabled = 0;
    let disabled = 0;
    for (const skill of filterScopedSkills) {
      if (globallyDisabledSkillKeys.has(skill.key)) {
        disabled += 1;
      } else {
        enabled += 1;
      }
      const presentation = presentationByKey.get(skill.key);
      if (!presentation) continue;
      categoryCounts[presentation.category] = (categoryCounts[presentation.category] ?? 0) + 1;
      if (presentation.usage && presentation.usage.count > 0) {
        recent += 1;
      }
      if (presentation.needsLocalization) {
        unlocalized += 1;
      }
    }
    return {
      sceneCategoryCounts: categoryCounts,
      recentCount: recent,
      unlocalizedCount: unlocalized,
      enabledCount: enabled,
      disabledCount: disabled,
    };
  }, [filterScopedSkills, globallyDisabledSkillKeys, presentationByKey]);

  const { filteredSkills, rankByKey } = useMemo(() => {
    const matched = filterScopedSkills.filter((skill) => {
      const presentation = presentationByKey.get(skill.key);
      const isDisabled = globallyDisabledSkillKeys.has(skill.key);

      if (statusFilter === 'enabled' && isDisabled) return false;
      if (statusFilter === 'disabled' && !isDisabled) return false;

      let matchesSceneCategory = true;
      if (sceneCategory === 'recent') {
        matchesSceneCategory = Boolean(presentation?.usage && presentation.usage.count > 0);
      } else if (sceneCategory !== 'all' && sceneCategory !== 'ranked') {
        matchesSceneCategory = presentation?.category === sceneCategory;
      }

      const matchesQuery = !normalizedQuery || [
        skill.name,
        skill.description,
        skill.path,
        presentation?.title,
        presentation?.summary,
        presentation?.whenToUse,
        ...(presentation?.examplePrompts ?? []),
      ].some((field) => field?.toLowerCase().includes(normalizedQuery));
      return matchesSceneCategory && matchesQuery;
    });

    const effectiveSort: InstalledSortMode =
      sceneCategory === 'recent' && sortMode === 'comprehensive' ? 'recent' : sortMode;
    const ranked = rankInstalledSkills(
      matched,
      presentationByKey,
      globallyDisabledSkillKeys,
      effectiveSort,
    );

    return {
      filteredSkills: ranked.sorted,
      rankByKey: ranked.rankByKey,
    };
  }, [
    filterScopedSkills,
    globallyDisabledSkillKeys,
    normalizedQuery,
    presentationByKey,
    sceneCategory,
    sortMode,
    statusFilter,
  ]);

  const { counts, sourceGroups } = useMemo(() => {
    const counts: Record<InstalledFilter, number> = {
      all: skills.length, builtin: 0, user: 0, project: 0,
    };
    const sources = new Map<`source:${string}`, string>();
    for (const skill of skills) {
      const group = installedSkillGroup(skill);
      counts[group] = (counts[group] ?? 0) + 1;
      if (group.startsWith('source:')) {
        counts[skill.level] += 1;
        sources.set(group as `source:${string}`, getSkillSourceLabel(skill, t('list.item.unknownSource')));
      }
    }
    return {
      counts,
      sourceGroups: [...sources].sort(([left], [right]) => left.localeCompare(right))
        .map(([id, label]) => ({ id, label })),
    };
  }, [skills, t]);

  return {
    catalogContextKey: capabilityKey,
    catalogReady: enabled && loadedContextKey === capabilityKey && !loading && !error,
    skills,
    presentationByKey,
    rankByKey: rankByKey as ReadonlyMap<string, InstalledSkillRankMeta>,
    sceneCategoryCounts,
    recentCount,
    unlocalizedCount,
    enabledCount,
    disabledCount,
    duplicateSourcesByKey,
    diagnostics,
    diagnosticsAvailable,
    globallyDisabledSkillKeys,
    savingGlobalSkillKey,
    filteredSkills,
    counts,
    sourceGroups,
    loading,
    error,
    loadSkills,
    handleDelete,
    handleGlobalSkillToggle,
    canToggleSkill,
    formLevel,
    setFormLevel,
    formPath,
    setFormPath,
    validationResult,
    isValidating,
    isAdding,
    handleBrowse,
    handleAdd,
    resetForm,
    workspacePath,
    hasWorkspace,
    isRemoteWorkspace,
  };
}
