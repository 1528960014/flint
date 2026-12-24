/**
 * TodosScene — one place for every scheduled task across all workspaces.
 *
 * Two tiers, as the panel's contract:
 *   - anything due within 24 hours is listed, soonest first;
 *   - the month calendar carries the whole remaining agenda, near-term runs
 *     included, so a day cell is never mysteriously empty.
 *
 * Todos are scheduled jobs, so this reads and writes the same cron service the
 * agent's own scheduling tool and the per-workspace editors use. Changes here
 * broadcast on the shared change event so those views stay in step.
 */

import { captureConfirmationAnchor,
  Button,
  Icon,
  ScrollArea,
  Dialog,
  DialogBody,
  DialogClose,
  DialogHeader,
} from '@openbitfun/ui';
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { CalendarDays } from 'lucide-react';
import { RetainedMountBoundary } from '@/shared/presence';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { cronAPI, type CronJob, type CreateCronJobRequest, type UpdateCronJobRequest } from '@/infrastructure/api';
import { useI18n } from '@/infrastructure/i18n';
import { useWorkspaceContext } from '@/infrastructure/contexts/WorkspaceContext';
import { notificationService } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import { WorkspaceKind } from '@/shared/types';
import {
  ASSISTANT_WORKSPACE_AGENT_TYPE,
  DEFAULT_AGENT_TYPE,
  EMPTY_VALIDATION_ERRORS,
  SCHEDULED_JOBS_CHANGED_EVENT,
  buildScheduleFromDraft,
  buildTargetFromDraft,
  buildWorkspaceRef,
  createEmptyDraft,
  hasValidationErrors,
  jobToDraft,
  notifyScheduledJobsChanged,
  validateDraft,
  type JobDraft,
  type JobDraftValidationErrors,
} from '@/app/components/scheduled-jobs/scheduledJobDraft';
import TodoCalendar from './components/TodoCalendar';
import TodoEditor from './components/TodoEditor';
import TodoItemRow from './components/TodoItemRow';
import ItemsKanbanPane from './components/ItemsKanbanPane';
import EventAutomationsPane from './components/EventAutomationsPane';
import AutomationRunsDialog from './components/AutomationRunsDialog';
import {
  automationTargetKind,
  automationToDraft,
  buildEventAutomationInput,
  buildTestEventRequest,
} from './automationModel';
import {
  automationsApi,
  type AutomationRun,
  type AutomationView,
} from './automationsApi';
import {
  buildTodoBuckets,
  groupOccurrencesByDay,
  monthRangeMs,
  type InactiveReason,
  type TodoOccurrence,
} from './todoOccurrences';
import { buildWorkspaceOptions, formatDateTime } from './todoPresentation';
import { useTodoClock } from './useTodoClock';
import './TodosScene.scss';

const log = createLogger('TodosScene');

function startOfCurrentMonthMs(nowMs: number): number {
  const now = new Date(nowMs);
  return new Date(now.getFullYear(), now.getMonth(), 1).getTime();
}

const TodosScene: React.FC<{ isActive?: boolean }> = ({ isActive = true }) => {
  const { t, formatDate } = useI18n(['scenes/todos', 'common', 'shared']);
  const instanceIdRef = useRef(`todos-scene-${Math.random().toString(36).slice(2)}`);

  const { openedWorkspacesList, currentWorkspace, primaryAssistantWorkspaceId } = useWorkspaceContext();

  const [jobs, setJobs] = useState<CronJob[]>([]);
  const [saving, setSaving] = useState(false);
  const nowMs = useTodoClock(isActive);
  const [monthAnchorMs, setMonthAnchorMs] = useState(() => startOfCurrentMonthMs(Date.now()));
  const [selectedDayKey, setSelectedDayKey] = useState<string | null>(null);

  const [editorOpen, setEditorOpen] = useState(false);
  // The whole job, not just its id: saving has to preserve the target kind a
  // job was created with, so editing a session-bound job here never silently
  // turns it into one that launches a fresh session.
  const [editingJob, setEditingJob] = useState<CronJob | null>(null);
  // Event triggers live in the automations store, not the cron schedule store.
  // At most one of these two records is under edit.
  const [editingAutomation, setEditingAutomation] = useState<AutomationView | null>(null);
  const [eventAutomations, setEventAutomations] = useState<AutomationView[]>([]);
  const [eventAutomationsLoading, setEventAutomationsLoading] = useState(true);
  const [testingAutomationId, setTestingAutomationId] = useState<string | null>(null);
  const [runsDialog, setRunsDialog] = useState<{
    automation: AutomationView;
    runs: AutomationRun[];
    loading: boolean;
    error: string | null;
  } | null>(null);
  const [draft, setDraft] = useState<JobDraft>(() => createEmptyDraft());
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState('');
  const [validationErrors, setValidationErrors] = useState<JobDraftValidationErrors>(
    EMPTY_VALIDATION_ERRORS,
  );

  const workspaceOptions = useMemo(
    () => buildWorkspaceOptions(openedWorkspacesList),
    [openedWorkspacesList],
  );
  const webhookSecretConfigured = editingAutomation?.trigger.kind === 'event'
    && editingAutomation.trigger.event.kind === 'webhook'
    && editingAutomation.hasWebhookSecret;
  const liveEditorSnapshot = {
    editingJob,
    editingAutomation,
    webhookSecretConfigured,
    draft,
    validationErrors,
    workspaceOptions,
    selectedWorkspaceId,
    saving,
  };
  const retainedEditorSnapshotRef = useRef(liveEditorSnapshot);
  useLayoutEffect(() => {
    if (editorOpen) {
      retainedEditorSnapshotRef.current = {
        editingJob,
        editingAutomation,
        webhookSecretConfigured,
        draft,
        validationErrors,
        workspaceOptions,
        selectedWorkspaceId,
        saving,
      };
    }
  }, [
    draft,
    editingAutomation,
    editingJob,
    editorOpen,
    saving,
    selectedWorkspaceId,
    validationErrors,
    webhookSecretConfigured,
    workspaceOptions,
  ]);
  const renderedEditor = editorOpen ? liveEditorSnapshot : retainedEditorSnapshotRef.current;

  /** Where a new Todo lands by default: current workspace, else the assistant. */
  const defaultWorkspaceId = useMemo(() => {
    if (currentWorkspace && workspaceOptions.some((o) => o.value === currentWorkspace.id)) {
      return currentWorkspace.id;
    }
    if (
      primaryAssistantWorkspaceId
      && workspaceOptions.some((o) => o.value === primaryAssistantWorkspaceId)
    ) {
      return primaryAssistantWorkspaceId;
    }
    return workspaceOptions[0]?.value ?? '';
  }, [currentWorkspace, primaryAssistantWorkspaceId, workspaceOptions]);

  const loadJobs = useCallback(async () => {
    try {
      // No filters: the Todos panel is the cross-workspace view.
      const result = await cronAPI.listJobs({});
      setJobs(result);
    } catch (error) {
      log.error('Failed to load scheduled jobs for the Todos scene', { error });
      notificationService.error(
        t('messages.loadFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }, [t]);

  const loadEventAutomations = useCallback(async () => {
    try {
      const result = await automationsApi.list();
      // Schedule triggers stay on the cron service so they appear in the
      // occurrence list; this pane only owns records cron cannot represent.
      setEventAutomations((result ?? []).filter(automation => automation.trigger.kind === 'event'));
    } catch (error) {
      log.error('Failed to load event automations for the Todos scene', { error });
      notificationService.error(
        t('eventAutomations.loadFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setEventAutomationsLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadJobs();
    void loadEventAutomations();
  }, [loadEventAutomations, loadJobs]);

  // Another view (a workspace editor, or the agent's own scheduling tool)
  // changed a job — reload so the panel is never stale. Backend-originated
  // changes arrive through the cron://jobs-changed subscription owned by
  // cronJobCountsStore, which mirrors them onto this same browser event.
  useEffect(() => {
    const handleChanged = (event: Event) => {
      const sourceId = (event as CustomEvent<{ sourceId?: string }>).detail?.sourceId;
      if (sourceId === instanceIdRef.current) return;
      void loadJobs();
    };
    window.addEventListener(SCHEDULED_JOBS_CHANGED_EVENT, handleChanged);
    return () => window.removeEventListener(SCHEDULED_JOBS_CHANGED_EVENT, handleChanged);
  }, [loadJobs]);

  const calendarRange = useMemo(() => monthRangeMs(monthAnchorMs), [monthAnchorMs]);

  const buckets = useMemo(
    () => buildTodoBuckets(jobs, { nowMs, rangeEndMs: calendarRange.endMs }),
    [calendarRange.endMs, jobs, nowMs],
  );

  const selectedDayOccurrences = useMemo(() => {
    if (!selectedDayKey) return [];
    return groupOccurrencesByDay(buckets.calendar).get(selectedDayKey) ?? [];
  }, [buckets.calendar, selectedDayKey]);
  const retainedSelectedDayOccurrencesRef = useRef(selectedDayOccurrences);
  useLayoutEffect(() => {
    if (selectedDayKey) retainedSelectedDayOccurrencesRef.current = selectedDayOccurrences;
  }, [selectedDayKey, selectedDayOccurrences]);
  const renderedSelectedDayOccurrences = selectedDayKey
    ? selectedDayOccurrences
    : retainedSelectedDayOccurrencesRef.current;

  const resetEditor = useCallback(() => {
    setEditorOpen(false);
    setEditingJob(null);
    setEditingAutomation(null);
    setValidationErrors(EMPTY_VALIDATION_ERRORS);
    setDraft(createEmptyDraft());
  }, []);

  const handleCloseEditor = useCallback(() => {
    if (saving) return;
    resetEditor();
  }, [resetEditor, saving]);

  const openNewDraft = useCallback((triggerMode: JobDraft['triggerMode']) => {
    const workspace = workspaceOptions.find((option) => option.value === defaultWorkspaceId);
    const agentType = workspace?.workspace.workspaceKind === WorkspaceKind.Assistant
      ? ASSISTANT_WORKSPACE_AGENT_TYPE
      : DEFAULT_AGENT_TYPE;

    const nextDraft = createEmptyDraft('', agentType);
    nextDraft.triggerMode = triggerMode;
    setEditingJob(null);
    setEditingAutomation(null);
    setValidationErrors(EMPTY_VALIDATION_ERRORS);
    setDraft(nextDraft);
    setSelectedWorkspaceId(defaultWorkspaceId);
    setEditorOpen(true);
  }, [defaultWorkspaceId, workspaceOptions]);

  const handleCreateNew = useCallback(() => {
    openNewDraft('schedule');
  }, [openNewDraft]);

  const handleCreateEvent = useCallback(() => {
    openNewDraft('event');
  }, [openNewDraft]);

  const handleEdit = useCallback((job: CronJob) => {
    // Toggle the editor shut when the same Todo is clicked twice.
    if (editorOpen && editingJob?.id === job.id) {
      resetEditor();
      return;
    }

    const ref = job.target.workspace;
    const matchedOption = workspaceOptions.find(option => option.workspace.id === ref.workspaceId);

    setEditingJob(job);
    setEditingAutomation(null);
    setValidationErrors(EMPTY_VALIDATION_ERRORS);
    setDraft(jobToDraft(job, DEFAULT_AGENT_TYPE));
    setSelectedWorkspaceId(matchedOption?.value ?? '');
    setEditorOpen(true);
  }, [editingJob, editorOpen, resetEditor, workspaceOptions]);

  const handleEditAutomation = useCallback((automation: AutomationView) => {
    if (editorOpen && editingAutomation?.id === automation.id) {
      resetEditor();
      return;
    }

    const matchedOption = workspaceOptions.find(
      option => option.workspace.id === automation.target.workspace.workspaceId,
    );

    setEditingJob(null);
    setEditingAutomation(automation);
    setValidationErrors(EMPTY_VALIDATION_ERRORS);
    setDraft(automationToDraft(automation, DEFAULT_AGENT_TYPE));
    setSelectedWorkspaceId(matchedOption?.value ?? '');
    setEditorOpen(true);
  }, [editingAutomation, editorOpen, resetEditor, workspaceOptions]);

  const handleToggleEnabled = useCallback(async (job: CronJob, enabled: boolean) => {
    try {
      await cronAPI.updateJob(job.id, { enabled });
      await loadJobs();
      notifyScheduledJobsChanged(instanceIdRef.current);
    } catch (error) {
      log.error('Failed to toggle Todo', { jobId: job.id, error });
      notificationService.error(
        t('messages.updateFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }, [loadJobs, t]);

  const handleDelete = useCallback(async (job: CronJob, trigger?: HTMLElement) => {
    const confirmed = await confirmDanger(t('deleteDialog.title', { name: job.name }), null, { anchor: captureConfirmationAnchor(trigger) });
    if (!confirmed) return;

    try {
      await cronAPI.deleteJob(job.id);
      if (editingJob?.id === job.id) resetEditor();
      await loadJobs();
      notifyScheduledJobsChanged(instanceIdRef.current);
    } catch (error) {
      log.error('Failed to delete Todo', { jobId: job.id, error });
      notificationService.error(
        t('messages.deleteFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }, [editingJob, loadJobs, resetEditor, t]);

  const handleToggleAutomation = useCallback(async (
    automation: AutomationView,
    enabled: boolean,
  ) => {
    try {
      await automationsApi.setEnabled(automation.id, enabled);
      await loadEventAutomations();
    } catch (error) {
      log.error('Failed to toggle event automation', { automationId: automation.id, error });
      notificationService.error(
        t('eventAutomations.toggleFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }, [loadEventAutomations, t]);

  const handleDeleteAutomation = useCallback(async (
    automation: AutomationView,
    trigger?: HTMLElement,
  ) => {
    const confirmed = await confirmDanger(
      t('eventAutomations.deleteTitle', { name: automation.name }),
      null,
      { anchor: captureConfirmationAnchor(trigger) },
    );
    if (!confirmed) return;

    try {
      await automationsApi.remove(automation.id);
      if (editingAutomation?.id === automation.id) resetEditor();
      if (runsDialog?.automation.id === automation.id) setRunsDialog(null);
      await loadEventAutomations();
    } catch (error) {
      log.error('Failed to delete event automation', { automationId: automation.id, error });
      notificationService.error(
        t('eventAutomations.deleteFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }, [editingAutomation, loadEventAutomations, resetEditor, runsDialog, t]);

  const openRuns = useCallback(async (automation: AutomationView) => {
    setRunsDialog({ automation, runs: [], loading: true, error: null });
    try {
      const runs = await automationsApi.runs(automation.id, 50);
      setRunsDialog(current => (
        current?.automation.id === automation.id
          ? { automation, runs, loading: false, error: null }
          : current
      ));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error('Failed to load automation runs', { automationId: automation.id, error });
      setRunsDialog(current => (
        current?.automation.id === automation.id
          ? { automation, runs: [], loading: false, error: message }
          : current
      ));
    }
  }, []);

  const handleTestTrigger = useCallback(async (automation: AutomationView) => {
    const deliveryId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `test-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const request = buildTestEventRequest(automation, deliveryId);
    if (!request) {
      notificationService.info(t('eventAutomations.testWaitUnavailable'));
      return;
    }

    setTestingAutomationId(automation.id);
    try {
      const runs = await automationsApi.testEvent(request);
      await loadEventAutomations();
      await openRuns(automation);
      if (runs.length === 0) {
        notificationService.info(t('eventAutomations.testNoMatch'));
      } else {
        notificationService.success(t('eventAutomations.testRan', { count: runs.length }));
      }
    } catch (error) {
      log.error('Failed to test event automation', { automationId: automation.id, error });
      notificationService.error(
        t('eventAutomations.testFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setTestingAutomationId(null);
    }
  }, [loadEventAutomations, openRuns, t]);

  const handleSave = useCallback(async () => {
    // Editing an existing record keeps its execution target (workspace launch
    // vs bound session); only a brand-new automation defaults to a fresh run.
    const targetKind = editingAutomation
      ? automationTargetKind(editingAutomation)
      : editingJob?.target.kind ?? 'workspace';

    const nextErrors = validateDraft(targetKind, draft);
    setValidationErrors(nextErrors);
    if (hasValidationErrors(nextErrors)) return;

    const option = workspaceOptions.find((entry) => entry.value === selectedWorkspaceId);
    if (!option) {
      notificationService.warning(t('messages.workspaceRequired'));
      return;
    }

    const workspaceRef = buildWorkspaceRef(option.workspace.id);
    if (!workspaceRef) {
      notificationService.warning(t('messages.workspaceRequired'));
      return;
    }

    setSaving(true);
    try {
      const target = buildTargetFromDraft(targetKind, draft, workspaceRef);

      if (draft.triggerMode === 'event') {
        const input = buildEventAutomationInput(draft, target, editingAutomation);
        if (editingAutomation) {
          await automationsApi.update(editingAutomation.id, input);
        } else {
          await automationsApi.create(input);
        }
      } else {
        const schedule = buildScheduleFromDraft(draft);
        if (editingJob) {
          const request: UpdateCronJobRequest = {
            name: draft.name.trim(),
            payload: { text: draft.text.trim() },
            enabled: draft.enabled,
            ...(editingJob.reportPolicy !== undefined ? { reportPolicy: draft.reportPolicy } : {}),
            schedule,
            target,
          };
          await cronAPI.updateJob(editingJob.id, request);
        } else {
          const request: CreateCronJobRequest = {
            name: draft.name.trim(),
            payload: { text: draft.text.trim() },
            enabled: draft.enabled,
            schedule,
            target,
          };
          await cronAPI.createJob(request);
        }
      }

      // Switching the trigger kind moves the record between stores. The new
      // record is committed first; a failed cleanup is reported instead of
      // being hidden, because the old trigger would otherwise still fire.
      let cleanupError: unknown = null;
      if (draft.triggerMode === 'event' && editingJob) {
        try {
          await cronAPI.deleteJob(editingJob.id);
        } catch (error) {
          cleanupError = error;
          log.error('Failed to remove the schedule after converting it to an event trigger', {
            jobId: editingJob.id,
            error,
          });
        }
      } else if (draft.triggerMode === 'schedule' && editingAutomation) {
        try {
          await automationsApi.remove(editingAutomation.id);
        } catch (error) {
          cleanupError = error;
          log.error('Failed to remove the event automation after converting it to a schedule', {
            automationId: editingAutomation.id,
            error,
          });
        }
      }

      resetEditor();
      await Promise.all([loadJobs(), loadEventAutomations()]);
      notifyScheduledJobsChanged(instanceIdRef.current);
      if (cleanupError) {
        notificationService.error(
          t('messages.conversionCleanupFailed', {
            error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
          }),
        );
      }
    } catch (error) {
      log.error('Failed to save Todo', { error });
      notificationService.error(
        t('messages.saveFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setSaving(false);
    }
  }, [draft, editingAutomation, editingJob, loadEventAutomations, loadJobs, resetEditor, selectedWorkspaceId, t, workspaceOptions]);

  const inactiveStatusLabel = useCallback((reason: InactiveReason) => {
    switch (reason) {
      case 'disabled':
        return t('inactive.disabled');
      case 'completed':
        return t('shared:statuses.done');
      default:
        return t('inactive.invalid');
    }
  }, [t]);

  const visibleTodos = useMemo(() => {
    const nextOccurrenceByJob = new Map<string, TodoOccurrence>();

    for (const occurrence of buckets.calendar) {
      const current = nextOccurrenceByJob.get(occurrence.job.id);
      if (!current || (!current.isNextRun && occurrence.isNextRun)) {
        nextOccurrenceByJob.set(occurrence.job.id, occurrence);
      }
    }

    return [...nextOccurrenceByJob.values()].sort((left, right) => (
      left.atMs - right.atMs || left.job.name.localeCompare(right.job.name)
    ));
  }, [buckets.calendar]);

  const dueSoonTodoCount = useMemo(
    () => new Set(buckets.upcoming.map((occurrence) => occurrence.job.id)).size,
    [buckets.upcoming],
  );

  const clearSelectedDay = useCallback(() => {
    setSelectedDayKey(null);
  }, []);

  const handleSelectDay = useCallback((dayKey: string | null) => {
    if (dayKey) {
      setSelectedDayKey(dayKey);
      return;
    }
    clearSelectedDay();
  }, [clearSelectedDay]);

  const shiftMonth = useCallback((delta: number) => {
    const anchor = new Date(monthAnchorMs);
    setMonthAnchorMs(new Date(anchor.getFullYear(), anchor.getMonth() + delta, 1).getTime());
    clearSelectedDay();
  }, [clearSelectedDay, monthAnchorMs]);

  const showCurrentMonth = useCallback(() => {
    const today = new Date(nowMs);
    setMonthAnchorMs(new Date(today.getFullYear(), today.getMonth(), 1).getTime());
    clearSelectedDay();
  }, [clearSelectedDay, nowMs]);

  return (
    <ScrollArea
      className="openbitfun-todos"
      data-openbitfun-scene="todos"
      data-openbitfun-part="root"
      data-testid="todos-scene"
    >
      <div className="openbitfun-todos__content" data-testid="todos-content">
        <header className="openbitfun-todos__head" data-openbitfun-scene="todos" data-openbitfun-part="header">
          <div className="openbitfun-todos__head-main">
            <div className="openbitfun-todos__head-text">
              <h2 className="openbitfun-todos__title">{t('title')}</h2>
              <p className="openbitfun-todos__subtitle">{t('header.subtitle')}</p>
            </div>
          </div>
          <div className="openbitfun-todos__head-actions" data-openbitfun-scene="todos" data-openbitfun-part="headerActions">
            <Button
              size="sm"
              variant="primary"
              className="openbitfun-todos__new-button"
              leadingIcon={<Icon name="plus" size="lg" />}
              onClick={handleCreateNew}
              disabled={workspaceOptions.length === 0}
              data-testid="todos-new"
            >
              {t('actions.newTodo')}
            </Button>
          </div>
        </header>

        <Dialog
          open={editorOpen}
          onOpenChange={(nextOpen) => { if (!nextOpen) handleCloseEditor(); }}
          size="2xl"
          closeOnPointerOutside={!renderedEditor.saving}
          aria-label={renderedEditor.editingJob || renderedEditor.editingAutomation ? t('editor.editTitle') : t('editor.createTitle')}
          className="openbitfun-todos-editor-dialog"
          data-testid="todos-editor-modal"
        >
          <DialogHeader className="openbitfun-todos-editor-dialog__header">
            {!renderedEditor.saving && <DialogClose />}
          </DialogHeader>
          <DialogBody className="openbitfun-todos-editor-dialog__body" inset="none">
            <TodoEditor
              draft={renderedEditor.draft}
              onDraftChange={setDraft}
              validationErrors={renderedEditor.validationErrors}
              onValidationErrorsChange={setValidationErrors}
              workspaceOptions={renderedEditor.workspaceOptions}
              selectedWorkspaceId={renderedEditor.selectedWorkspaceId}
              onSelectedWorkspaceIdChange={setSelectedWorkspaceId}
              isEditing={Boolean(renderedEditor.editingJob || renderedEditor.editingAutomation)}
              boundSessionId={
                renderedEditor.editingAutomation?.target.kind === 'session'
                  ? renderedEditor.editingAutomation.target.sessionId
                  : renderedEditor.editingJob?.target.kind === 'session'
                    ? renderedEditor.editingJob.target.sessionId
                    : null
              }
              webhookSecretConfigured={renderedEditor.webhookSecretConfigured}
              saving={renderedEditor.saving}
              onSave={() => { void handleSave(); }}
              onCancel={handleCloseEditor}
            />
          </DialogBody>
        </Dialog>

        <AutomationRunsDialog
          automation={runsDialog?.automation ?? null}
          runs={runsDialog?.runs ?? []}
          loading={runsDialog?.loading ?? false}
          error={runsDialog?.error ?? null}
          onRetry={() => {
            if (runsDialog) void openRuns(runsDialog.automation);
          }}
          onClose={() => setRunsDialog(null)}
        />

        <div className="openbitfun-todos__panes" data-openbitfun-scene="todos" data-openbitfun-part="panes">
          {/* M8A: live orchestration items on the same unified store as the
              right-side inspector, so both views always agree. */}
          <ItemsKanbanPane />
          <section
            className="openbitfun-todos__pane openbitfun-todos__pane--overview"
            aria-label={t('overview.title')}
          >
            <header className="openbitfun-todos__overview-head">
              <h3 className="openbitfun-todos__pane-title">{t('overview.title')}</h3>
              <CalendarDays size={14} aria-hidden="true" />
            </header>
            <div
              className="openbitfun-todos__overview"
              data-openbitfun-scene="todos"
              data-openbitfun-part="overview"
              data-testid="todos-overview"
            >
              <div className="openbitfun-todos__overview-metrics">
                <div className="openbitfun-todos__overview-metric">
                  <p className="openbitfun-todos__overview-value">
                    <strong>{visibleTodos.length}</strong>
                    <span>{t('overview.unit')}</span>
                  </p>
                  <p className="openbitfun-todos__overview-label">{t('overview.total')}</p>
                </div>
                <div className="openbitfun-todos__overview-metric">
                  <p className="openbitfun-todos__overview-value">
                    <strong>{dueSoonTodoCount}</strong>
                    <span>{t('overview.unit')}</span>
                  </p>
                  <p className="openbitfun-todos__overview-label">{t('overview.dueSoon')}</p>
                </div>
              </div>
            </div>
          </section>

          {/* ── Tier 1: due within 24 hours ───────────────────── */}
          <section
            className="openbitfun-todos__pane openbitfun-todos__pane--list"
            aria-label={t('list.title')}
            data-openbitfun-scene="todos"
            data-openbitfun-part="listPane"
            data-testid="todos-list-pane"
            role="region"
          >
            <header className="openbitfun-todos__pane-head">
              <h3 className="openbitfun-todos__list-title">
                {t('list.countTitle', { total: visibleTodos.length })}
              </h3>
            </header>

            {visibleTodos.length === 0 ? (
              <p className="openbitfun-todos__empty" data-openbitfun-scene="todos" data-openbitfun-part="empty">
                {t('list.empty')}
              </p>
            ) : (
              <div className="openbitfun-todos__rows" data-openbitfun-scene="todos" data-openbitfun-part="rows">
                {visibleTodos.map((occurrence) => (
                  <TodoItemRow
                    key={occurrence.job.id}
                    job={occurrence.job}
                    atMs={occurrence.atMs}
                    isOverdue={occurrence.isOverdue}
                    isNextRun={occurrence.isNextRun}
                    isRunning={occurrence.isRunning}
                    nowMs={nowMs}
                    workspaces={openedWorkspacesList}
                    isSelected={editingJob?.id === occurrence.job.id}
                    onEdit={handleEdit}
                    onDelete={(job, trigger) => { void handleDelete(job, trigger); }}
                    onToggleEnabled={(job, enabled) => { void handleToggleEnabled(job, enabled); }}
                  />
                ))}
              </div>
            )}

            {buckets.inactive.length > 0 ? (
              <div className="openbitfun-todos__inactive" data-openbitfun-scene="todos" data-openbitfun-part="inactive">
                <h4 className="openbitfun-todos__inactive-title">
                  {t('inactive.title', { total: buckets.inactive.length })}
                </h4>
                <div className="openbitfun-todos__rows">
                  {buckets.inactive.map((entry) => (
                    <TodoItemRow
                      key={entry.job.id}
                      job={entry.job}
                      atMs={null}
                      nowMs={nowMs}
                      workspaces={openedWorkspacesList}
                      statusLabel={inactiveStatusLabel(entry.reason)}
                      isSelected={editingJob?.id === entry.job.id}
                      onEdit={handleEdit}
                      onDelete={(job, trigger) => { void handleDelete(job, trigger); }}
                      onToggleEnabled={(job, enabled) => { void handleToggleEnabled(job, enabled); }}
                    />
                  ))}
                </div>
              </div>
            ) : null}
          </section>

          {/* ── Tier 2: more than 24 hours out ────────────────── */}
          <div
            className="openbitfun-todos__pane openbitfun-todos__pane--calendar"
            data-openbitfun-scene="todos"
            data-openbitfun-part="calendarPane"
            data-has-selection={selectedDayKey ? 'true' : 'false'}
            data-testid="todos-calendar-pane"
          >
            <TodoCalendar
              occurrences={buckets.calendar}
              monthAnchorMs={monthAnchorMs}
              selectedDayKey={selectedDayKey}
              nowMs={nowMs}
              onSelectDay={handleSelectDay}
              onShiftMonth={shiftMonth}
              onToday={showCurrentMonth}
            />

            <RetainedMountBoundary
              present={selectedDayKey != null}
              retainForMs={160}
              minimumRetainMs={160}
            >
              <div
                className="openbitfun-todos__day-detail-presence"
                data-open={selectedDayKey ? 'true' : 'false'}
                aria-hidden={!selectedDayKey}
                {...(!selectedDayKey ? { inert: '' } : {})}
              >
                <section
                  className="openbitfun-todos__day-detail"
                  aria-label={t('calendar.dayDetailTitle')}
                  data-openbitfun-scene="todos"
                  data-openbitfun-part="dayDetail"
                  data-testid="todos-day-detail"
                >
                  <header className="openbitfun-todos__day-detail-head">
                    <h4 className="openbitfun-todos__day-detail-title">
                      {renderedSelectedDayOccurrences[0]
                        ? formatDateTime(renderedSelectedDayOccurrences[0].atMs, formatDate)
                        : t('calendar.dayDetailTitle')}
                    </h4>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={clearSelectedDay}
                      data-testid="todos-day-clear"
                    >
                      {t('calendar.clearDay')}
                    </Button>
                  </header>
                  {renderedSelectedDayOccurrences.length === 0 ? (
                    <p className="openbitfun-todos__empty" data-testid="todos-day-empty">
                      {t('calendar.dayEmpty')}
                    </p>
                  ) : (
                    <div className="openbitfun-todos__rows">
                      {renderedSelectedDayOccurrences.map((occurrence) => (
                        <TodoItemRow
                          key={`${occurrence.job.id}-${occurrence.atMs}`}
                          job={occurrence.job}
                          atMs={occurrence.atMs}
                          isNextRun={occurrence.isNextRun}
                          isRunning={occurrence.isRunning}
                          nowMs={nowMs}
                          workspaces={openedWorkspacesList}
                          isSelected={editingJob?.id === occurrence.job.id}
                          onEdit={handleEdit}
                          onDelete={(job, trigger) => { void handleDelete(job, trigger); }}
                          onToggleEnabled={(job, enabled) => { void handleToggleEnabled(job, enabled); }}
                        />
                      ))}
                    </div>
                  )}
                </section>
              </div>
            </RetainedMountBoundary>
          </div>

          <EventAutomationsPane
            automations={eventAutomations}
            loading={eventAutomationsLoading}
            onCreate={handleCreateEvent}
            onEdit={handleEditAutomation}
            onDelete={(automation, trigger) => { void handleDeleteAutomation(automation, trigger); }}
            onToggleEnabled={(automation, enabled) => { void handleToggleAutomation(automation, enabled); }}
            onShowRuns={(automation) => { void openRuns(automation); }}
            onTestTrigger={(automation) => { void handleTestTrigger(automation); }}
            testingId={testingAutomationId}
          />
        </div>
      </div>
    </ScrollArea>
  );
};

export default TodosScene;
