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
  type AgentTier,
  type DispatchMissionRequest,
  type MissionKind,
  type SubagentTemplate,
} from '@/core/super-agent';

export interface AssistantDispatchOption {
  id: string;
  label: string;
  workspaceId?: string;
  workspacePath?: string;
  avatar?: string;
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
  poolHint?: string;
  submitting: boolean;
  onSubmit: (request: DispatchMissionRequest) => Promise<void>;
}

function normalizeSelect(value: string | number | (string | number)[]): string {
  if (Array.isArray(value)) return value[0] !== undefined ? String(value[0]) : '';
  return String(value ?? '');
}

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
  poolHint,
  submitting,
  onSubmit,
}) => {
  const { t } = useTranslation('scenes/profile');
  const isDelegation = defaultCallerTier === 'chief';
  const [leadAssistantId, setLeadAssistantId] = useState(defaultLeadId);
  const [targetRepoId, setTargetRepoId] = useState('');
  const [customWorkspacePath, setCustomWorkspacePath] = useState('');
  const [mode, setMode] = useState<MissionKind>('solo');
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [doneMeans, setDoneMeans] = useState('');
  const [selectedTemplates, setSelectedTemplates] = useState<string[]>(['coder']);
  const [delegationReadonly, setDelegationReadonly] = useState(false);
  const [dependsOnMissionId, setDependsOnMissionId] = useState('');
  const wasOpenRef = useRef(false);

  // Only reset form state when modal transitions from closed -> open
  // so background Super-Agent overview refreshes never wipe unsaved edits.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setLeadAssistantId(defaultLeadId || assistants[0]?.id || 'assistant-default');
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
      setTitle('');
      setSummary('');
      setDoneMeans('');
      setDependsOnMissionId('');
    }
    wasOpenRef.current = open;
  }, [assistants, defaultLeadId, isDelegation, open, preset, projectRepos]);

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

  const handleSubmit = useCallback(async (event?: React.FormEvent) => {
    event?.preventDefault();
    const trimmedTitle = title.trim();
    if (!trimmedTitle || !leadAssistantId || submitting || missingWriteRepo) return;
    const effectiveKind: MissionKind = isDelegation
      ? 'solo'
      : mode === 'squad' || selectedTemplates.length > 1 ? 'squad' : 'solo';
    const effectiveWorkspacePath = targetRepo?.rootPath ?? (customWorkspacePath.trim() || undefined);
    const effectiveTemplates = isDelegation
      ? (delegationReadonly ? ['researcher'] : [])
      : selectedTemplates;
    try {
      await onSubmit({
        callerTier: defaultCallerTier,
        leadAssistantId,
        title: trimmedTitle,
        summary: summary.trim() || undefined,
        kind: effectiveKind,
        dependsOnMissionIds: dependsOnMissionId ? [dependsOnMissionId] : undefined,
        workspacePath: effectiveWorkspacePath,
        projectWorkspaceId: targetRepo?.id,
        templateIds: effectiveTemplates,
        doneMeans: doneMeans.trim() || undefined,
      });
      onOpenChange(false);
    } catch {
      // Error toast is already surfaced by the caller.
    }
  }, [
    customWorkspacePath,
    defaultCallerTier,
    delegationReadonly,
    dependsOnMissionId,
    doneMeans,
    isDelegation,
    leadAssistantId,
    missingWriteRepo,
    mode,
    onOpenChange,
    onSubmit,
    selectedTemplates,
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
            {missingWriteRepo && (
              <p className="sa-agent-sub" role="status">{t('superAgent.mc.writeRepoRequired')}</p>
            )}

            {isDelegation && !targetRepo && (
              <label className="sa-field">
                <span className="sa-field__label">目标目录（可选，不填则直接在助理工作区推进）</span>
                <Input
                  size="sm"
                  value={customWorkspacePath}
                  placeholder="例如：E:\Desk\prototype 或 C:\path\to\repo（可留空）"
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

            {upstreamMissions.length > 0 && (
              <label className="sa-field">
                <span className="sa-field__label">前置依赖任务（可选，前置完成后自动接力启动）</span>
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
            disabled={!title.trim() || missingWriteRepo}
            data-testid="sa-dispatch-submit-btn"
          >
            {isDelegation ? t('superAgent.dispatch.submitDelegation') : mode === 'squad' || selectedTemplates.length > 1
              ? t('superAgent.dispatch.submitSquad', { count: selectedTemplates.length })
              : t('superAgent.dispatch.submitSolo')}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
};

export default DispatchMissionModal;
