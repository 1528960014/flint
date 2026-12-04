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

interface DispatchMissionModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  assistants: AssistantDispatchOption[];
  projectRepos: ProjectRepoOption[];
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
  const [mode, setMode] = useState<MissionKind>('solo');
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [doneMeans, setDoneMeans] = useState('');
  const [selectedTemplates, setSelectedTemplates] = useState<string[]>(['coder']);
  const wasOpenRef = useRef(false);

  // Only reset form state when modal transitions from closed -> open
  // so background Super-Agent overview refreshes never wipe unsaved edits.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setLeadAssistantId(defaultLeadId || assistants[0]?.id || 'assistant-default');
      setTargetRepoId(projectRepos[0]?.id ?? '');
      const initialMode = preset?.mode ?? 'solo';
      const initialTemplates = preset?.templateIds?.length
        ? preset.templateIds
        : initialMode === 'squad'
          ? ['coder', 'verifier']
          : ['coder'];
      setMode(initialMode);
      setSelectedTemplates(initialTemplates);
      setTitle('');
      setSummary('');
      setDoneMeans('');
    }
    wasOpenRef.current = open;
  }, [assistants, defaultLeadId, open, preset, projectRepos]);

  const leadOptions = useMemo<SelectOption[]>(() => {
    if (assistants.length === 0) {
      return [{ value: 'assistant-default', label: t('superAgent.dispatch.defaultLead') }];
    }
    return assistants.map((a) => ({ value: a.id, label: a.label }));
  }, [assistants, t]);

  const repoOptions = useMemo<SelectOption[]>(() => {
    if (projectRepos.length === 0) {
      return [{ value: '', label: t('superAgent.mc.targetRepoNone') }];
    }
    return projectRepos.map((repo) => ({ value: repo.id, label: repo.label }));
  }, [projectRepos, t]);

  const targetRepo = projectRepos.find((repo) => repo.id === targetRepoId);
  const missingWriteRepo = !targetRepo &&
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
    const effectiveKind: MissionKind =
      mode === 'squad' || selectedTemplates.length > 1 ? 'squad' : 'solo';
    try {
      await onSubmit({
        callerTier: defaultCallerTier,
        leadAssistantId,
        title: trimmedTitle,
        summary: summary.trim() || undefined,
        kind: effectiveKind,
        workspacePath: targetRepo?.rootPath,
        projectWorkspaceId: targetRepo?.id,
        templateIds: selectedTemplates,
        doneMeans: doneMeans.trim() || undefined,
      });
      onOpenChange(false);
    } catch {
      // Error toast is already surfaced by the caller.
    }
  }, [
    defaultCallerTier,
    doneMeans,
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
                        {!isDelegation && <span className="sa-pill">{localizeEngineLabel(tpl.engine, t)}</span>}
                      </div>
                      <span className="sa-template-card__desc">{localized.description}</span>
                    </button>
                  );
                })}
              </div>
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
