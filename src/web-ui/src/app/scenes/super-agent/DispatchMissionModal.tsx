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
        { value: '', label: '不绑定已开项目（直接委派或下方填路径）' },
        ...projectRepos.map((repo) => ({ value: repo.id, label: repo.label })),
      ];
    }
    if (projectRepos.length === 0) {
      return [{ value: '', label: t('superAgent.mc.targetRepoNone') }];
    }
    return projectRepos.map((repo) => ({ value: repo.id, label: repo.label }));
  }, [isDelegation, projectRepos, t]);

  const upstreamOptions = useMemo<SelectOption[]>(() => [
    { value: '', label: '立即启动（不等待前置任务）' },
    ...upstreamMissions.map((m) => ({ value: m.id, label: m.label })),
  ], [upstreamMissions]);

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
            label: '实现 + 独立挑刺',
            workspacePath: effectiveWorkspacePath,
            projectWorkspaceId: targetRepo?.id,
            execution: overrides,
            steps: [
              {
                leadAssistantId,
                title: `[实现] ${trimmedTitle}`,
                summary: trimmedSummary || trimmedTitle,
                doneMeans: trimmedDoneMeans || '完成实现并附带验证结果与改动摘要',
                readonly: false,
              },
              {
                leadAssistantId: revId,
                title: `[独立挑刺] ${trimmedTitle}`,
                summary: `请独立审查并挑刺上一步「${trimmedTitle}」的改动与方案${trimmedSummary ? `\n原需求：${trimmedSummary}` : ''}，重点指出边界缺陷、回归风险与可简化之处。`,
                doneMeans: '输出客观审查结论、风险清单与改进建议',
                readonly: true,
                dependsOnStepIndices: [0],
              },
            ],
          });
        } else if (playbook === 'parallel_race') {
          await onSubmitPlaybook({
            kind: 'parallel_race',
            label: `多模型赛马（${raceAssistantIds.length} 路）`,
            workspacePath: effectiveWorkspacePath,
            projectWorkspaceId: targetRepo?.id,
            execution: overrides,
            steps: raceAssistantIds.map((aid) => {
              const label = assistants.find((a) => a.id === aid)?.label ?? aid;
              return {
                leadAssistantId: aid,
                title: `[赛马 · ${label}] ${trimmedTitle}`,
                summary: trimmedSummary || trimmedTitle,
                doneMeans: trimmedDoneMeans || '给出完整可执行方案与关键理由，便于横向对比',
                readonly: delegationReadonly,
              };
            }),
          });
        } else if (playbook === 'three_stage_relay') {
          const planId = plannerAssistantId || leadAssistantId;
          const revId = reviewerAssistantId || leadAssistantId;
          await onSubmitPlaybook({
            kind: 'three_stage_relay',
            label: '三段接力（调研 → 实现 → 验收）',
            workspacePath: effectiveWorkspacePath,
            projectWorkspaceId: targetRepo?.id,
            execution: overrides,
            steps: [
              {
                leadAssistantId: planId,
                title: `[1/3 调研规划] ${trimmedTitle}`,
                summary: `请先调研现状并输出清晰实施方案：${trimmedSummary || trimmedTitle}`,
                doneMeans: '产出明确边界与落地步骤清单',
                readonly: true,
              },
              {
                leadAssistantId,
                title: `[2/3 编码实现] ${trimmedTitle}`,
                summary: `基于前置调研方案完成实现：${trimmedSummary || trimmedTitle}`,
                doneMeans: trimmedDoneMeans || '完成代码实现并通过基础检查',
                readonly: false,
                dependsOnStepIndices: [0],
              },
              {
                leadAssistantId: revId,
                title: `[3/3 独立验收] ${trimmedTitle}`,
                summary: `独立验收「${trimmedTitle}」的实现质量、边界情况与测试覆盖。`,
                doneMeans: '给出通过/打回结论与问题清单',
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
          <div className="sa-modal-form">
            {canUsePlaybooks && (
              <div className="sa-playbook-bar" role="radiogroup" aria-label="协作套路" data-testid="sa-playbook-bar">
                {([
                  ['single', '单助理委派'],
                  ['implement_review', '实现 + 独立挑刺'],
                  ['parallel_race', '多模型赛马'],
                  ['three_stage_relay', '三段接力'],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={`sa-playbook-chip${playbook === key ? ' is-active' : ''}`}
                    data-testid={`sa-playbook-${key}`}
                    onClick={() => setPlaybook(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}

            {isDelegation && playbook === 'implement_review' ? (
              <div className="sa-modal-row-2">
                <label className="sa-field">
                  <span className="sa-field__label">① 实现助理</span>
                  <Select
                    size="sm"
                    value={leadAssistantId}
                    options={leadOptions}
                    aria-label="实现助理"
                    onValueChange={(v) => setLeadAssistantId(normalizeSelect(v))}
                  />
                </label>
                <label className="sa-field">
                  <span className="sa-field__label">② 独立挑刺助理（自动接力）</span>
                  <Select
                    size="sm"
                    value={reviewerAssistantId}
                    options={leadOptions}
                    aria-label="独立挑刺助理"
                    onValueChange={(v) => setReviewerAssistantId(normalizeSelect(v))}
                  />
                </label>
              </div>
            ) : isDelegation && playbook === 'three_stage_relay' ? (
              <div className="sa-modal-row-3">
                <label className="sa-field">
                  <span className="sa-field__label">① 调研规划</span>
                  <Select
                    size="sm"
                    value={plannerAssistantId}
                    options={leadOptions}
                    aria-label="调研规划助理"
                    onValueChange={(v) => setPlannerAssistantId(normalizeSelect(v))}
                  />
                </label>
                <label className="sa-field">
                  <span className="sa-field__label">② 编码实现</span>
                  <Select
                    size="sm"
                    value={leadAssistantId}
                    options={leadOptions}
                    aria-label="编码实现助理"
                    onValueChange={(v) => setLeadAssistantId(normalizeSelect(v))}
                  />
                </label>
                <label className="sa-field">
                  <span className="sa-field__label">③ 独立验收</span>
                  <Select
                    size="sm"
                    value={reviewerAssistantId}
                    options={leadOptions}
                    aria-label="独立验收助理"
                    onValueChange={(v) => setReviewerAssistantId(normalizeSelect(v))}
                  />
                </label>
              </div>
            ) : isDelegation && playbook === 'parallel_race' ? (
              <div className="sa-field">
                <span className="sa-field__label">选择 2-3 位异构助理并行赛马（已选 {raceAssistantIds.length} 位）</span>
                <div className="sa-race-picker">
                  {assistants.map((a) => {
                    const checked = raceAssistantIds.includes(a.id);
                    return (
                      <button
                        key={a.id}
                        type="button"
                        className={`sa-playbook-chip${checked ? ' is-active' : ''}`}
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
              <div className="sa-modal-row-2">
                <label className="sa-field">
                  <span className="sa-field__label">{t('superAgent.dispatch.leadLabel')}</span>
                  <Select
                    size="sm"
                    value={leadAssistantId}
                    options={leadOptions}
                    aria-label={t('superAgent.dispatch.leadLabel')}
                    onValueChange={(v) => setLeadAssistantId(normalizeSelect(v))}
                  />
                </label>

                <label className="sa-field">
                  <span className="sa-field__label">{t('superAgent.mc.targetRepoLabel')}</span>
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
              <label className="sa-field">
                <span className="sa-field__label">{t('superAgent.mc.sessionWindowLabel')}</span>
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
              <label className="sa-field">
                <span className="sa-field__label">{t('superAgent.mc.targetRepoLabel')}</span>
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
              <p className="sa-agent-sub" role="status">{t('superAgent.mc.writeRepoRequired')}</p>
            )}

            {isDelegation && !targetRepo && (
              <label className="sa-field">
                <span className="sa-field__label">目标目录（可选，不填则直接在助理工作区推进）</span>
                <Input
                  size="sm"
                  value={customWorkspacePath}
                  placeholder="例如：C:\Workspaces\demo 或 C:\path\to\repo（可留空）"
                  onChange={(e) => setCustomWorkspacePath(e.target.value)}
                  data-testid="sa-dispatch-path-input"
                />
              </label>
            )}

            {!isDelegation && <div className="sa-mode-pick" role="radiogroup" aria-label={t('superAgent.mc.dispatchModeLabel')}>
              <span className="sa-mode-pick__label">{t('superAgent.mc.dispatchModeLabel')}：</span>
              <label className={`sa-mode-opt${mode === 'solo' ? ' is-active' : ''}`}>
                <input
                  type="radio"
                  name="sa-goal-mode"
                  value="solo"
                  checked={mode === 'solo'}
                  onChange={() => handleModeChange('solo')}
                />
                <span>{t('superAgent.mc.dispatchModeSolo')}</span>
              </label>
              <label className={`sa-mode-opt${mode === 'squad' ? ' is-active' : ''}`}>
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
              <label className="sa-field">
                <span className="sa-field__label">前置依赖（可选，前置完成后自动接力）</span>
                <Select
                  size="sm"
                  value={dependsOnMissionId}
                  options={upstreamOptions}
                  aria-label="前置依赖任务"
                  onValueChange={(v) => setDependsOnMissionId(normalizeSelect(v))}
                />
              </label>
            )}

            <label className="sa-field">
              <span className="sa-field__label">{t('superAgent.dispatch.missionTitleLabel')}</span>
              <Input
                size="sm"
                value={title}
                placeholder={preset?.titlePlaceholder || t('superAgent.dispatch.missionTitlePlaceholder')}
                onChange={(e) => setTitle(e.target.value)}
                data-testid="sa-dispatch-title-input"
              />
            </label>

            <div className="sa-modal-row-2">
              <label className="sa-field">
                <span className="sa-field__label">{t('superAgent.dispatch.doneMeansLabel')}</span>
                <Input
                  size="sm"
                  value={doneMeans}
                  placeholder={t('superAgent.dispatch.doneMeansPlaceholder')}
                  onChange={(e) => setDoneMeans(e.target.value)}
                />
              </label>
              <label className="sa-field">
                <span className="sa-field__label">{t('superAgent.dispatch.summaryLabel')}</span>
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
            <div className="sa-field">
              <span className="sa-field__label">{isDelegation ? t('superAgent.dispatch.delegateScope') : t('superAgent.dispatch.templatesLabel')}</span>
              {isDelegation ? (
                <div className="sa-template-grid">
                  <button
                    type="button"
                    className={`sa-template-card${!delegationReadonly ? ' is-selected' : ''}`}
                    onClick={() => setDelegationReadonly(false)}
                    data-testid="sa-delegate-scope-full"
                  >
                    <div className="sa-template-card__top">
                      <span className="sa-template-card__title">完整委派（推荐）</span>
                    </div>
                    <span className="sa-template-card__desc">
                      目标助理在自身会话中完整推进，支持分析、文件修改与自主调用工具，不强求已开 Git 项目
                    </span>
                  </button>
                  <button
                    type="button"
                    className={`sa-template-card${delegationReadonly ? ' is-selected' : ''}`}
                    onClick={() => setDelegationReadonly(true)}
                    data-testid="sa-delegate-scope-readonly"
                  >
                    <div className="sa-template-card__top">
                      <span className="sa-template-card__title">仅只读调研</span>
                    </div>
                    <span className="sa-template-card__desc">
                      限定助理只读排查、评审与输出方案，禁止修改任何文件或持久化状态
                    </span>
                  </button>
                </div>
              ) : (
                <div className="sa-template-grid">
                  {templates.map((tpl) => {
                    const selected = selectedTemplates.includes(tpl.id);
                    const localized = localizeTemplate(tpl, t);
                    return (
                      <button
                        key={tpl.id}
                        type="button"
                        className={`sa-template-card${selected ? ' is-selected' : ''}`}
                        onClick={() => toggleTemplate(tpl.id)}
                        data-testid={`sa-template-${tpl.id}`}
                      >
                        <div className="sa-template-card__top">
                          <span className="sa-template-card__title">{localized.label}</span>
                          <span className="sa-pill">{localizeEngineLabel(tpl.engine, t)}</span>
                        </div>
                        <span className="sa-template-card__desc">{localized.description}</span>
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
                ? '发起实现 + 挑刺（2 步）'
                : playbook === 'parallel_race'
                  ? `发起 ${raceAssistantIds.length} 路赛马`
                  : playbook === 'three_stage_relay'
                    ? '发起三段接力（3 步）'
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
