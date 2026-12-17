import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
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
  Select,
  Textarea,
  type SelectOption,
} from '@openbitfun/ui';
import {
  localizeEngineLabel,
  localizeTemplate,
  pickExecutionOptions,
  superAgentApi,
  type AgentTier,
  type AssistantSessionSummary,
  type DispatchMissionRequest,
  type ExecutionOptions,
  type MissionKind,
  type SessionReusePolicy,
  type SubagentTemplate,
} from '@/core/super-agent';

import { ExecutionSettings } from './ExecutionSettings';

export interface AssistantDispatchOption {
  id: string;
  label: string;
  engine?: string;
  workspaceId?: string;
  workspacePath?: string;
  avatar?: string;
}

export type PlaybookKind = 'single' | 'implement_review' | 'parallel_race' | 'three_stage_relay';

export interface PlaybookStepSpec {
  leadAssistantId: string;
  title: string;
  summary?: string;
  doneMeans?: string;
  readonly?: boolean;
  /** Indices into previous steps in this plan that must finish before this step launches. */
  dependsOnStepIndices?: number[];
}

export interface PlaybookDispatchPlan {
  execution: ExecutionOptions;
  kind: Exclude<PlaybookKind, 'single'>;
  label: string;
  workspacePath?: string;
  projectWorkspaceId?: string;
  steps: PlaybookStepSpec[];
}

export interface ProjectRepoOption {
  id: string;
  label: string;
  rootPath: string;
}

export interface DispatchPreset {
  mode: MissionKind;
  templateIds: string[];
  titlePlaceholder?: string;
}

export interface UpstreamMissionOption {
  id: string;
  label: string;
}

interface DispatchMissionModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  assistants: AssistantDispatchOption[];
  projectRepos: ProjectRepoOption[];
  upstreamMissions?: UpstreamMissionOption[];
  defaultLeadId: string;
  defaultCallerTier: AgentTier;
  templates: SubagentTemplate[];
  preset?: DispatchPreset | null;
  initialExecution?: ExecutionOptions;
  poolHint?: string;
  submitting: boolean;
  onSubmit: (request: DispatchMissionRequest) => Promise<void>;
  onSubmitPlaybook?: (plan: PlaybookDispatchPlan) => Promise<void>;
}

function pickDistinctAssistantId(
  assistants: AssistantDispatchOption[],
  usedIds: string[],
  preferDifferentEngineFrom?: string,
): string {
  const candidates = assistants.filter((a) => !usedIds.includes(a.id));
  if (preferDifferentEngineFrom) {
    const diffEngine = candidates.find(
      (a) => a.engine && a.engine.toLowerCase() !== preferDifferentEngineFrom.toLowerCase(),
    );
    if (diffEngine) return diffEngine.id;
  }
  return candidates[0]?.id ?? assistants[0]?.id ?? 'assistant-default';
}

function normalizeSelect(value: string | number | (string | number)[]): string {
  if (Array.isArray(value)) return value[0] !== undefined ? String(value[0]) : '';
  return String(value ?? '');
}

const SESSION_TARGET_AUTO = '__auto__';
const SESSION_TARGET_NEW = '__new__';

const DispatchMissionModal: React.FC<DispatchMissionModalProps> = ({
  open,
  onOpenChange,
  assistants,
  projectRepos,
  upstreamMissions = [],
  defaultLeadId,
  defaultCallerTier,
  templates,
  preset,
  initialExecution,
  poolHint,
  submitting,
  onSubmit,
  onSubmitPlaybook,
}) => {
  const { t } = useTranslation('scenes/profile');
  const isDelegation = defaultCallerTier === 'chief';
  const [playbook, setPlaybook] = useState<PlaybookKind>('single');
  const [leadAssistantId, setLeadAssistantId] = useState(defaultLeadId);
  const [reviewerAssistantId, setReviewerAssistantId] = useState('');
  const [plannerAssistantId, setPlannerAssistantId] = useState('');
  const [raceAssistantIds, setRaceAssistantIds] = useState<string[]>([]);
  const [targetRepoId, setTargetRepoId] = useState('');
  const [customWorkspacePath, setCustomWorkspacePath] = useState('');
  const [mode, setMode] = useState<MissionKind>('solo');
  const [execution, setExecution] = useState<ExecutionOptions>({});
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [doneMeans, setDoneMeans] = useState('');
  const [selectedTemplates, setSelectedTemplates] = useState<string[]>(['coder']);
  const [delegationReadonly, setDelegationReadonly] = useState(false);
  const [dependsOnMissionId, setDependsOnMissionId] = useState('');
  const [sessionTarget, setSessionTarget] = useState<string>(SESSION_TARGET_AUTO);
  const [assistantSessions, setAssistantSessions] = useState<AssistantSessionSummary[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const wasOpenRef = useRef(false);

  // Only reset form state when modal transitions from closed -> open
  // so background Super-Agent overview refreshes never wipe unsaved edits.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const primaryId = defaultLeadId || assistants[0]?.id || 'assistant-default';
      const primaryEngine = assistants.find((a) => a.id === primaryId)?.engine;
      const secondaryId = pickDistinctAssistantId(assistants, [primaryId], primaryEngine);
      const tertiaryId = pickDistinctAssistantId(assistants, [primaryId, secondaryId], primaryEngine);
      setPlaybook('single');
      setLeadAssistantId(primaryId);
      setReviewerAssistantId(secondaryId);
      setPlannerAssistantId(tertiaryId);
      setRaceAssistantIds(
        Array.from(new Set([primaryId, secondaryId].filter(Boolean))),
      );
      setTargetRepoId(isDelegation ? '' : (projectRepos[0]?.id ?? ''));
      setCustomWorkspacePath('');
      const initialMode = preset?.mode ?? 'solo';
      const initialTemplates = preset?.templateIds?.length
        ? preset.templateIds
        : initialMode === 'squad'
          ? ['coder', 'verifier']
          : ['coder'];
      setMode(initialMode);
      setSelectedTemplates(initialTemplates);
      setDelegationReadonly(
        Boolean(preset?.templateIds?.length)
        && preset!.templateIds.every((id) => id === 'researcher'),
      );
      setExecution(pickExecutionOptions(initialExecution));
      setTitle('');
      setSummary('');
      setDoneMeans('');
      setDependsOnMissionId('');
      setSessionTarget(SESSION_TARGET_AUTO);
    }
    wasOpenRef.current = open;
  }, [assistants, defaultLeadId, initialExecution, isDelegation, open, preset, projectRepos]);

  useEffect(() => {
    if (!open || !isDelegation || playbook !== 'single' || !leadAssistantId) {
      setAssistantSessions([]);
      setLoadingSessions(false);
      return;
    }
    let cancelled = false;
    setLoadingSessions(true);
    setSessionTarget((prev) => (prev === SESSION_TARGET_NEW ? prev : SESSION_TARGET_AUTO));
    void superAgentApi
      .listAssistantSessions({ assistantId: leadAssistantId, limit: 15, includeArchived: false })
      .then((res) => {
        if (!cancelled) {
          setAssistantSessions(res.sessions ?? []);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setAssistantSessions([]);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingSessions(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isDelegation, leadAssistantId, open, playbook]);

  const leadOptions = useMemo<SelectOption[]>(() => {
    if (assistants.length === 0) {
      return [{ value: 'assistant-default', label: t('superAgent.dispatch.defaultLead') }];
    }
    return assistants.map((a) => ({ value: a.id, label: a.label }));
  }, [assistants, t]);

  const repoOptions = useMemo<SelectOption[]>(() => {
    if (isDelegation) {
      return [
        { value: '', label: t('superAgent.dispatch.repoNoneDelegation') },
        ...projectRepos.map((repo) => ({ value: repo.id, label: repo.label })),
      ];
    }
    if (projectRepos.length === 0) {
      return [{ value: '', label: t('superAgent.mc.targetRepoNone') }];
    }
    return projectRepos.map((repo) => ({ value: repo.id, label: repo.label }));
  }, [isDelegation, projectRepos, t]);

  const upstreamOptions = useMemo<SelectOption[]>(() => [
    { value: '', label: t('superAgent.dispatch.upstreamNone') },
    ...upstreamMissions.map((m) => ({ value: m.id, label: m.label })),
  ], [t, upstreamMissions]);

  const sessionTargetOptions = useMemo<SelectOption[]>(() => [
    {
      value: SESSION_TARGET_AUTO,
      label: loadingSessions
        ? t('superAgent.mc.sessionWindowAutoLoading')
        : t('superAgent.mc.sessionWindowAuto'),
    },
    { value: SESSION_TARGET_NEW, label: t('superAgent.mc.sessionWindowNew') },
    ...assistantSessions.map((session) => {
      const cleanTitle = session.title.trim() || session.sessionId.slice(0, 8);
      const turnsLabel = session.turnCount > 0
        ? t('superAgent.mc.sessionWindowTurns', { count: session.turnCount })
        : '';
      return {
        value: session.sessionId,
        label: `${t('superAgent.mc.sessionWindowContinue', { title: cleanTitle })}${turnsLabel}`,
      };
    }),
  ], [assistantSessions, loadingSessions, t]);

  const targetRepo = projectRepos.find((repo) => repo.id === targetRepoId);
  // Only L1 -> L0 isolated worktree write workers require an opened Git project repo.
  // L2 Chief -> L1 assistant delegations run directly inside the assistant workspace
  // and work with or without a registered project repo.
  const missingWriteRepo = !isDelegation && !targetRepo &&
    templates.some((template) => selectedTemplates.includes(template.id) && !template.readonly);

  const handleModeChange = useCallback((nextMode: MissionKind) => {
    setMode(nextMode);
    setSelectedTemplates((prev) => {
      if (nextMode === 'solo') {
        return [prev[0] || 'coder'];
      }
      if (prev.length >= 2) return prev;
      const first = prev[0] || 'coder';
      const second = first === 'verifier' ? 'coder' : 'verifier';
      return [first, second];
    });
  }, []);

  const toggleTemplate = useCallback((templateId: string) => {
    setSelectedTemplates((prev) => {
      if (mode === 'solo') {
        return [templateId];
      }
      if (prev.includes(templateId)) {
        return prev.length > 1 ? prev.filter((id) => id !== templateId) : prev;
      }
      return [...prev, templateId];
    });
  }, [mode]);

  const toggleRaceAssistant = useCallback((assistantId: string) => {
    setRaceAssistantIds((prev) => {
      if (prev.includes(assistantId)) {
        return prev.length > 2 ? prev.filter((id) => id !== assistantId) : prev;
      }
      if (prev.length >= 3) {
        return [...prev.slice(1), assistantId];
      }
      return [...prev, assistantId];
    });
  }, []);

  const canUsePlaybooks = isDelegation && Boolean(onSubmitPlaybook) && assistants.length >= 2;
  const raceInvalid = isDelegation && playbook === 'parallel_race' && raceAssistantIds.length < 2;

  const handleSubmit = useCallback(async (event?: React.FormEvent) => {
    event?.preventDefault();
    const trimmedTitle = title.trim();
    if (!trimmedTitle || !leadAssistantId || submitting || missingWriteRepo || raceInvalid) return;
    const effectiveWorkspacePath = targetRepo?.rootPath ?? (customWorkspacePath.trim() || undefined);
    const trimmedSummary = summary.trim();
    const trimmedDoneMeans = doneMeans.trim();
    const overrides = pickExecutionOptions(execution);

    if (isDelegation && playbook !== 'single' && onSubmitPlaybook) {
      try {
        if (playbook === 'implement_review') {
          const revId = reviewerAssistantId || leadAssistantId;
          await onSubmitPlaybook({
            kind: 'implement_review',
            label: t('superAgent.dispatch.planImplementReviewLabel'),
            workspacePath: effectiveWorkspacePath,
            projectWorkspaceId: targetRepo?.id,
            execution: overrides,
            steps: [
              {
                leadAssistantId,
                title: t('superAgent.dispatch.stepImplementTitle', { title: trimmedTitle }),
                summary: trimmedSummary || trimmedTitle,
                doneMeans: trimmedDoneMeans || t('superAgent.dispatch.stepImplementDoneMeans'),
                readonly: false,
              },
              {
                leadAssistantId: revId,
                title: t('superAgent.dispatch.stepReviewTitle', { title: trimmedTitle }),
                summary: t('superAgent.dispatch.stepReviewSummary', {
                  title: trimmedTitle,
                  origin: trimmedSummary ? t('superAgent.dispatch.stepReviewSummaryOrigin', { summary: trimmedSummary }) : '',
                }),
                doneMeans: t('superAgent.dispatch.stepReviewDoneMeans'),
                readonly: true,
                dependsOnStepIndices: [0],
              },
            ],
          });
        } else if (playbook === 'parallel_race') {
          await onSubmitPlaybook({
            kind: 'parallel_race',
            label: t('superAgent.dispatch.planRaceLabel', { count: raceAssistantIds.length }),
            workspacePath: effectiveWorkspacePath,
            projectWorkspaceId: targetRepo?.id,
            execution: overrides,
            steps: raceAssistantIds.map((aid) => {
              const label = assistants.find((a) => a.id === aid)?.label ?? aid;
              return {
                leadAssistantId: aid,
                title: t('superAgent.dispatch.stepRaceTitle', { assistant: label, title: trimmedTitle }),
                summary: trimmedSummary || trimmedTitle,
                doneMeans: trimmedDoneMeans || t('superAgent.dispatch.stepRaceDoneMeans'),
                readonly: delegationReadonly,
              };
            }),
          });
        } else if (playbook === 'three_stage_relay') {
          const planId = plannerAssistantId || leadAssistantId;
          const revId = reviewerAssistantId || leadAssistantId;
          await onSubmitPlaybook({
            kind: 'three_stage_relay',
            label: t('superAgent.dispatch.planRelayLabel'),
            workspacePath: effectiveWorkspacePath,
            projectWorkspaceId: targetRepo?.id,
            execution: overrides,
            steps: [
              {
                leadAssistantId: planId,
                title: t('superAgent.dispatch.stepPlanTitle', { title: trimmedTitle }),
                summary: t('superAgent.dispatch.stepPlanSummary', { detail: trimmedSummary || trimmedTitle }),
                doneMeans: t('superAgent.dispatch.stepPlanDoneMeans'),
                readonly: true,
              },
              {
                leadAssistantId,
                title: t('superAgent.dispatch.stepCodeTitle', { title: trimmedTitle }),
                summary: t('superAgent.dispatch.stepCodeSummary', { detail: trimmedSummary || trimmedTitle }),
                doneMeans: trimmedDoneMeans || t('superAgent.dispatch.stepCodeDoneMeans'),
                readonly: false,
                dependsOnStepIndices: [0],
              },
              {
                leadAssistantId: revId,
                title: t('superAgent.dispatch.stepVerifyTitle', { title: trimmedTitle }),
                summary: t('superAgent.dispatch.stepVerifySummary', { title: trimmedTitle }),
                doneMeans: t('superAgent.dispatch.stepVerifyDoneMeans'),
                readonly: true,
                dependsOnStepIndices: [1],
              },
            ],
          });
        }
        onOpenChange(false);
      } catch {
        // Error toast is already surfaced by the caller.
      }
      return;
    }

    const effectiveKind: MissionKind = isDelegation
      ? 'solo'
      : mode === 'squad' || selectedTemplates.length > 1 ? 'squad' : 'solo';
    const effectiveTemplates = isDelegation
      ? (delegationReadonly ? ['researcher'] : [])
      : selectedTemplates;
    const resolvedSessionPolicy: SessionReusePolicy | undefined = isDelegation
      ? sessionTarget === SESSION_TARGET_NEW
        ? 'new'
        : sessionTarget === SESSION_TARGET_AUTO
          ? 'auto'
          : 'reuse'
      : undefined;
    const resolvedTargetSessionId = isDelegation
      && sessionTarget !== SESSION_TARGET_AUTO
      && sessionTarget !== SESSION_TARGET_NEW
      ? sessionTarget
      : undefined;
    try {
      await onSubmit({
        ...overrides,
        callerTier: defaultCallerTier,
        leadAssistantId,
        title: trimmedTitle,
        summary: trimmedSummary || undefined,
        kind: effectiveKind,
        dependsOnMissionIds: dependsOnMissionId ? [dependsOnMissionId] : undefined,
        workspacePath: effectiveWorkspacePath,
        projectWorkspaceId: targetRepo?.id,
        templateIds: effectiveTemplates,
        doneMeans: trimmedDoneMeans || undefined,
        sessionPolicy: resolvedSessionPolicy,
        targetSessionId: resolvedTargetSessionId,
      });
      onOpenChange(false);
    } catch {
      // Error toast is already surfaced by the caller.
    }
  }, [
    assistants,
    customWorkspacePath,
    defaultCallerTier,
    delegationReadonly,
    dependsOnMissionId,
    doneMeans,
    execution,
    isDelegation,
    leadAssistantId,
    missingWriteRepo,
    mode,
    onOpenChange,
    onSubmit,
    onSubmitPlaybook,
    plannerAssistantId,
    playbook,
    raceAssistantIds,
    raceInvalid,
    reviewerAssistantId,
    selectedTemplates,
    sessionTarget,
    submitting,
    summary,
    t,
    targetRepo,
    title,
  ]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange} size="md">
      <DialogHeader separator>
        <DialogHeading>
          <DialogTitle>{isDelegation ? t('superAgent.dispatch.delegateTitle') : t('superAgent.dispatch.title')}</DialogTitle>
          <DialogDescription>
            {isDelegation ? t('superAgent.dispatch.delegateDescription') : poolHint || t('superAgent.dispatch.description')}
          </DialogDescription>
        </DialogHeading>
        <DialogClose aria-label={t('common:actions.close')} />
      </DialogHeader>
      <form onSubmit={(e) => void handleSubmit(e)}>
        <DialogBody inset="none">
          <div className="sa2-modal-form">
            {canUsePlaybooks && (
              <div className="sa2-playbook-bar" role="radiogroup" aria-label={t('superAgent.dispatch.playbookLabel')} data-testid="sa-playbook-bar">
                {([
                  ['single', t('superAgent.dispatch.playbookSingle')],
                  ['implement_review', t('superAgent.dispatch.playbookImplementReview')],
                  ['parallel_race', t('superAgent.dispatch.playbookParallelRace')],
                  ['three_stage_relay', t('superAgent.dispatch.playbookThreeStageRelay')],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={`sa2-playbook-chip${playbook === key ? ' is-active' : ''}`}
                    data-testid={`sa-playbook-${key}`}
                    onClick={() => setPlaybook(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}

            {isDelegation && playbook === 'implement_review' ? (
              <div className="sa2-modal-row-2">
                <label className="sa2-field">
                  <span className="sa2-field__label">{t('superAgent.dispatch.roleImplementer')}</span>
                  <Select
                    size="sm"
                    value={leadAssistantId}
                    options={leadOptions}
                    aria-label={t('superAgent.dispatch.ariaImplementer')}
                    onValueChange={(v) => setLeadAssistantId(normalizeSelect(v))}
                  />
                </label>
                <label className="sa2-field">
                  <span className="sa2-field__label">{t('superAgent.dispatch.roleReviewer')}</span>
                  <Select
                    size="sm"
                    value={reviewerAssistantId}
                    options={leadOptions}
                    aria-label={t('superAgent.dispatch.ariaReviewer')}
                    onValueChange={(v) => setReviewerAssistantId(normalizeSelect(v))}
                  />
                </label>
              </div>
            ) : isDelegation && playbook === 'three_stage_relay' ? (
              <div className="sa2-modal-row-3">
                <label className="sa2-field">
                  <span className="sa2-field__label">{t('superAgent.dispatch.rolePlanner')}</span>
                  <Select
                    size="sm"
                    value={plannerAssistantId}
                    options={leadOptions}
                    aria-label={t('superAgent.dispatch.ariaPlanner')}
                    onValueChange={(v) => setPlannerAssistantId(normalizeSelect(v))}
                  />
                </label>
                <label className="sa2-field">
                  <span className="sa2-field__label">{t('superAgent.dispatch.roleCoder')}</span>
                  <Select
                    size="sm"
                    value={leadAssistantId}
                    options={leadOptions}
                    aria-label={t('superAgent.dispatch.ariaCoder')}
                    onValueChange={(v) => setLeadAssistantId(normalizeSelect(v))}
                  />
                </label>
                <label className="sa2-field">
                  <span className="sa2-field__label">{t('superAgent.dispatch.roleVerifier')}</span>
                  <Select
                    size="sm"
                    value={reviewerAssistantId}
                    options={leadOptions}
                    aria-label={t('superAgent.dispatch.ariaVerifier')}
                    onValueChange={(v) => setReviewerAssistantId(normalizeSelect(v))}
                  />
                </label>
              </div>
            ) : isDelegation && playbook === 'parallel_race' ? (
              <div className="sa2-field">
                <span className="sa2-field__label">{t('superAgent.dispatch.racePickLabel', { count: raceAssistantIds.length })}</span>
                <div className="sa2-race-picker">
                  {assistants.map((a) => {
                    const checked = raceAssistantIds.includes(a.id);
                    return (
                      <button
                        key={a.id}
                        type="button"
                        className={`sa2-playbook-chip${checked ? ' is-active' : ''}`}
                        data-testid={`sa-race-pick-${a.id}`}
                        onClick={() => toggleRaceAssistant(a.id)}
                      >
                        {a.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="sa2-modal-row-2">
                <label className="sa2-field">
                  <span className="sa2-field__label">{t('superAgent.dispatch.leadLabel')}</span>
                  <Select
                    size="sm"
                    value={leadAssistantId}
                    options={leadOptions}
                    aria-label={t('superAgent.dispatch.leadLabel')}
                    onValueChange={(v) => setLeadAssistantId(normalizeSelect(v))}
                  />
                </label>

                <label className="sa2-field">
                  <span className="sa2-field__label">{t('superAgent.mc.targetRepoLabel')}</span>
                  <Select
                    size="sm"
                    value={targetRepoId}
                    options={repoOptions}
                    aria-label={t('superAgent.mc.targetRepoLabel')}
                    onValueChange={(v) => setTargetRepoId(normalizeSelect(v))}
                  />
                </label>
              </div>
            )}

            {isDelegation && playbook === 'single' && (
              <label className="sa2-field">
                <span className="sa2-field__label">{t('superAgent.mc.sessionWindowLabel')}</span>
                <Select
                  size="sm"
                  value={sessionTarget}
                  options={sessionTargetOptions}
                  aria-label={t('superAgent.mc.sessionWindowAriaLabel')}
                  onValueChange={(v) => setSessionTarget(normalizeSelect(v) || SESSION_TARGET_AUTO)}
                />
              </label>
            )}

            {isDelegation && playbook !== 'single' && (
              <label className="sa2-field">
                <span className="sa2-field__label">{t('superAgent.mc.targetRepoLabel')}</span>
                <Select
                  size="sm"
                  value={targetRepoId}
                  options={repoOptions}
                  aria-label={t('superAgent.mc.targetRepoLabel')}
                  onValueChange={(v) => setTargetRepoId(normalizeSelect(v))}
                />
              </label>
            )}
            {missingWriteRepo && (
              <p className="sa2-agent-sub" role="status">{t('superAgent.mc.writeRepoRequired')}</p>
            )}

            {isDelegation && !targetRepo && (
              <label className="sa2-field">
                <span className="sa2-field__label">{t('superAgent.dispatch.targetDirLabel')}</span>
                <Input
                  size="sm"
                  value={customWorkspacePath}
                  placeholder={t('superAgent.dispatch.targetDirPlaceholder')}
                  onChange={(e) => setCustomWorkspacePath(e.target.value)}
                  data-testid="sa-dispatch-path-input"
                />
              </label>
            )}

            {!isDelegation && <div className="sa2-mode-pick" role="radiogroup" aria-label={t('superAgent.mc.dispatchModeLabel')}>
              <span className="sa2-mode-pick__label">{t('superAgent.mc.dispatchModeLabel')}：</span>
              <label className={`sa2-mode-opt${mode === 'solo' ? ' is-active' : ''}`}>
                <input
                  type="radio"
                  name="sa-goal-mode"
                  value="solo"
                  checked={mode === 'solo'}
                  onChange={() => handleModeChange('solo')}
                />
                <span>{t('superAgent.mc.dispatchModeSolo')}</span>
              </label>
              <label className={`sa2-mode-opt${mode === 'squad' ? ' is-active' : ''}`}>
                <input
                  type="radio"
                  name="sa-goal-mode"
                  value="squad"
                  checked={mode === 'squad'}
                  onChange={() => handleModeChange('squad')}
                />
                <span>{t('superAgent.mc.dispatchModeSquad')}</span>
              </label>
            </div>}

            {upstreamMissions.length > 0 && playbook === 'single' && (
              <label className="sa2-field">
                <span className="sa2-field__label">{t('superAgent.dispatch.upstreamLabel')}</span>
                <Select
                  size="sm"
                  value={dependsOnMissionId}
                  options={upstreamOptions}
                  aria-label={t('superAgent.dispatch.upstreamAriaLabel')}
                  onValueChange={(v) => setDependsOnMissionId(normalizeSelect(v))}
                />
              </label>
            )}

            <label className="sa2-field">
              <span className="sa2-field__label">{t('superAgent.dispatch.missionTitleLabel')}</span>
              <Input
                size="sm"
                value={title}
                placeholder={preset?.titlePlaceholder || t('superAgent.dispatch.missionTitlePlaceholder')}
                onChange={(e) => setTitle(e.target.value)}
                data-testid="sa-dispatch-title-input"
              />
            </label>

            <div className="sa2-modal-row-2">
              <label className="sa2-field">
                <span className="sa2-field__label">{t('superAgent.dispatch.doneMeansLabel')}</span>
                <Input
                  size="sm"
                  value={doneMeans}
                  placeholder={t('superAgent.dispatch.doneMeansPlaceholder')}
                  onChange={(e) => setDoneMeans(e.target.value)}
                />
              </label>
              <label className="sa2-field">
                <span className="sa2-field__label">{t('superAgent.dispatch.summaryLabel')}</span>
                <Textarea
                  rows={1}
                  value={summary}
                  placeholder={t('superAgent.dispatch.summaryPlaceholder')}
                  onValueChange={setSummary}
                />
              </label>
            </div>

            <ExecutionSettings
              value={execution}
              onPatch={(patch) => setExecution((prev) => ({ ...prev, ...patch }))}
              initiallyOpen={Boolean(initialExecution)}
            />
            <div className="sa2-field">
              <span className="sa2-field__label">{isDelegation ? t('superAgent.dispatch.delegateScope') : t('superAgent.dispatch.templatesLabel')}</span>
              {isDelegation ? (
                <div className="sa2-template-grid">
                  <button
                    type="button"
                    className={`sa2-template-card${!delegationReadonly ? ' is-selected' : ''}`}
                    onClick={() => setDelegationReadonly(false)}
                    data-testid="sa-delegate-scope-full"
                  >
                    <div className="sa2-template-card__top">
                      <span className="sa2-template-card__title">{t('superAgent.dispatch.scopeFullTitle')}</span>
                    </div>
                    <span className="sa2-template-card__desc">
                      {t('superAgent.dispatch.scopeFullDesc')}
                    </span>
                  </button>
                  <button
                    type="button"
                    className={`sa2-template-card${delegationReadonly ? ' is-selected' : ''}`}
                    onClick={() => setDelegationReadonly(true)}
                    data-testid="sa-delegate-scope-readonly"
                  >
                    <div className="sa2-template-card__top">
                      <span className="sa2-template-card__title">{t('superAgent.dispatch.scopeReadonlyTitle')}</span>
                    </div>
                    <span className="sa2-template-card__desc">
                      {t('superAgent.dispatch.scopeReadonlyDesc')}
                    </span>
                  </button>
                </div>
              ) : (
                <div className="sa2-template-grid">
                  {templates.map((tpl) => {
                    const selected = selectedTemplates.includes(tpl.id);
                    const localized = localizeTemplate(tpl, t);
                    return (
                      <button
                        key={tpl.id}
                        type="button"
                        className={`sa2-template-card${selected ? ' is-selected' : ''}`}
                        onClick={() => toggleTemplate(tpl.id)}
                        data-testid={`sa-template-${tpl.id}`}
                      >
                        <div className="sa2-template-card__top">
                          <span className="sa2-template-card__title">{localized.label}</span>
                          <span className="sa-pill">{localizeEngineLabel(tpl.engine, t)}</span>
                        </div>
                        <span className="sa2-template-card__desc">{localized.description}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </DialogBody>
        <DialogFooter separator>
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            {t('common:actions.cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            loading={submitting}
            disabled={!title.trim() || missingWriteRepo || raceInvalid}
            data-testid="sa-dispatch-submit-btn"
          >
            {isDelegation
              ? playbook === 'implement_review'
                ? t('superAgent.dispatch.submitImplementReview')
                : playbook === 'parallel_race'
                  ? t('superAgent.dispatch.submitRace', { count: raceAssistantIds.length })
                  : playbook === 'three_stage_relay'
                    ? t('superAgent.dispatch.submitThreeStageRelay')
                    : t('superAgent.dispatch.submitDelegation')
              : mode === 'squad' || selectedTemplates.length > 1
                ? t('superAgent.dispatch.submitSquad', { count: selectedTemplates.length })
                : t('superAgent.dispatch.submitSolo')}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
};

export default DispatchMissionModal;