/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FlintBackgroundJob } from '@/core/orchestration/types';
import { useOrchestrationStore } from '@/core/orchestration/useOrchestrationStore';
import { BackgroundJobStrip } from './BackgroundJobStrip';

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));

function makeJob(overrides: Partial<FlintBackgroundJob> = {}): FlintBackgroundJob {
  const now = new Date().toISOString();
  return {
    id: 'job-1',
    sessionId: 'sess-1',
    workspacePath: 'C:/workspace',
    title: 'Remote 48-core cross build',
    command: 'python remote_build.py --stage',
    cwd: 'C:/workspace',
    status: 'running',
    exitCode: null,
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    logPath: 'C:/logs/job-1.log',
    lastOutputLine: 'Compiling openbitfun_core v0.1.0',
    lineCount: 12,
    onCompletePrompt: '向用户汇报构建结果',
    wakeOnComplete: true,
    dismissed: false,
    ...overrides,
  };
}

describe('BackgroundJobStrip', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useOrchestrationStore.setState({ bgJobs: [], bgJobsLoaded: false });
  });

  it('renders nothing when the session has no background jobs', async () => {
    const loadBgJobs = vi.fn(async () => {});
    useOrchestrationStore.setState({ bgJobs: [], loadBgJobs });

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<BackgroundJobStrip sessionId="sess-1" />));
      expect(container.querySelector('[data-testid="background-job-strip"]')).toBeNull();
      expect(loadBgJobs).toHaveBeenCalledWith('sess-1');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('renders running jobs for the active session, expands tail logs, and stops only that job', async () => {
    const job = makeJob();
    const otherSessionJob = makeJob({ id: 'job-other', sessionId: 'sess-2', title: 'Other session' });
    const loadBgJobs = vi.fn(async () => {});
    const cancelBgJob = vi.fn(async () => ({ ...job, status: 'cancelled' as const }));
    const readBgJobLog = vi.fn(async () => ({
      ...job,
      tailLines: ['step 1 synced', 'Compiling openbitfun_core v0.1.0'],
    }));

    useOrchestrationStore.setState({
      bgJobs: [job, otherSessionJob],
      loadBgJobs,
      cancelBgJob,
      readBgJobLog,
    });

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<BackgroundJobStrip sessionId="sess-1" />));

      expect(container.querySelector('[data-testid="background-job-strip"]')).not.toBeNull();
      expect(container.textContent).toContain('Remote 48-core cross build');
      expect(container.textContent).toContain('Compiling openbitfun_core v0.1.0');
      expect(container.textContent).toContain('backgroundJobs.chatStaysFree');
      expect(container.textContent).not.toContain('Other session');

      // Expand log drawer
      const toggle = container.querySelector<HTMLButtonElement>('[data-testid="bg-job-toggle-job-1"]')!;
      await act(async () => toggle.click());
      expect(readBgJobLog).toHaveBeenCalledWith('job-1', 80);
      expect(container.querySelector('[data-testid="bg-job-log-job-1"]')?.textContent).toContain(
        'step 1 synced',
      );

      // Stop button cancels only this job
      const stop = container.querySelector<HTMLButtonElement>('[data-testid="bg-job-stop-job-1"]')!;
      await act(async () => stop.click());
      expect(cancelBgJob).toHaveBeenCalledWith('job-1');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('allows dismissing a completed job', async () => {
    const finished = makeJob({
      id: 'job-done',
      status: 'completed',
      exitCode: 0,
      finishedAt: new Date().toISOString(),
    });
    const loadBgJobs = vi.fn(async () => {});
    const dismissBgJob = vi.fn(async () => ({ ...finished, dismissed: true }));

    useOrchestrationStore.setState({
      bgJobs: [finished],
      loadBgJobs,
      dismissBgJob,
    });

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<BackgroundJobStrip sessionId="sess-1" />));
      expect(container.querySelector('[data-testid="bg-job-stop-job-done"]')).toBeNull();
      const dismiss = container.querySelector<HTMLButtonElement>('[data-testid="bg-job-dismiss-job-done"]')!;
      await act(async () => dismiss.click());
      expect(dismissBgJob).toHaveBeenCalledWith('job-done');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('auto-dismisses finished jobs after a brief grace period and pauses while log drawer is expanded', async () => {
    vi.useFakeTimers();
    const baseNow = new Date('2026-12-06T01:40:00Z');
    vi.setSystemTime(baseNow);

    const finished = makeJob({
      id: 'job-auto',
      status: 'completed',
      exitCode: 0,
      startedAt: baseNow.toISOString(),
      updatedAt: baseNow.toISOString(),
      finishedAt: baseNow.toISOString(),
    });
    const loadBgJobs = vi.fn(async () => {});
    const dismissBgJob = vi.fn(async () => ({ ...finished, dismissed: true }));
    const readBgJobLog = vi.fn(async () => ({ ...finished, tailLines: ['done'] }));

    useOrchestrationStore.setState({
      bgJobs: [finished],
      loadBgJobs,
      dismissBgJob,
      readBgJobLog,
    });

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<BackgroundJobStrip sessionId="sess-1" />));
      expect(dismissBgJob).not.toHaveBeenCalled();

      // Expand log drawer before grace period expires -> pauses auto-dismiss
      const toggle = container.querySelector<HTMLButtonElement>('[data-testid="bg-job-toggle-job-auto"]')!;
      await act(async () => toggle.click());
      await act(async () => {
        vi.advanceTimersByTime(10_000);
      });
      expect(dismissBgJob).not.toHaveBeenCalled();

      // Collapse log drawer -> finishedAt is already past grace period, auto-dismisses right away
      await act(async () => toggle.click());
      await act(async () => {
        vi.advanceTimersByTime(50);
      });
      expect(dismissBgJob).toHaveBeenCalledWith('job-auto');
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.useRealTimers();
    }
  });
});
