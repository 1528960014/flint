import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContentRef } from '@/domains/contracts/layout';
import { useOrchestrationStore } from '@/domains/stores/orchestrationStore';
import { SparksScene } from './index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe('SparksScene runtime, PiP controls, and Tabs management', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useOrchestrationStore.getState().reset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    useOrchestrationStore.getState().reset();
    vi.restoreAllMocks();
  });

  it('filters sparks, controls runtime & PiP window, and switches Skills / Assistants-MCP tabs', async () => {
    const refreshSparks = vi.fn().mockResolvedValue(undefined);
    const refreshExtensions = vi.fn().mockResolvedValue(undefined);
    const startSpark = vi.fn().mockResolvedValue(undefined);
    const stopSpark = vi.fn().mockResolvedValue(undefined);
    const openSparkPip = vi.fn().mockImplementation(async (sparkId: string) => {
      useOrchestrationStore.setState(s => ({
        activePipSparkId: sparkId,
        sparks: s.sparks.map(sp => ({ ...sp, pipOpen: sp.sparkId === sparkId })),
      }));
    });
    const snapSparkPip = vi.fn().mockResolvedValue(undefined);
    const closeSparkPip = vi.fn().mockImplementation(async () => {
      useOrchestrationStore.setState(s => ({
        activePipSparkId: null,
        sparks: s.sparks.map(sp => ({ ...sp, pipOpen: false })),
      }));
    });
    const toggleSkill = vi.fn().mockResolvedValue(undefined);
    const toggleMcpServer = vi.fn().mockResolvedValue(undefined);
    const controlMcpServer = vi.fn().mockResolvedValue(undefined);
    const bindDaemonEvents = vi.fn().mockReturnValue(() => {});

    useOrchestrationStore.setState({
      sparks: [
        {
          sparkId: 'sp-timer',
          name: 'Focus Timer',
          description: 'Pomodoro desktop widget',
          version: '1.2.0',
          pinned: true,
          status: 'running',
          pipOpen: false,
        },
        {
          sparkId: 'sp-json',
          name: 'JSON Studio',
          description: 'Offline JSON inspector',
          version: '0.9.0',
          pinned: false,
          status: 'idle',
          pipOpen: false,
        },
      ],
      skills: [
        {
          key: 'user:code-audit',
          name: 'Code Audit',
          description: 'Architecture fence verifier',
          level: 'user',
          disabled: false,
          sourcePath: '/skills/code-audit/SKILL.md',
        },
      ],
      assistants: [
        { id: 'ast-1', name: 'Architect', rootPath: 'C:/flint/ast-1', kind: 'assistant' },
      ],
      acpAuth: {
        authenticated: true,
        activeAccountId: 'acc-1',
        accounts: [{ id: 'acc-1', email: 'dev@flint.local', active: true }],
      },
      mcpServers: [
        {
          serverId: 'flint-orch',
          name: 'Flint Orchestration',
          transport: 'stdio',
          enabled: true,
          status: 'Connected',
          toolCount: 18,
        },
      ],
      refreshSparks,
      refreshExtensions,
      startSpark,
      stopSpark,
      openSparkPip,
      snapSparkPip,
      closeSparkPip,
      toggleSkill,
      toggleMcpServer,
      controlMcpServer,
      bindDaemonEvents,
    });

    const openedPreviews: ContentRef[] = [];
    await act(async () => {
      root.render(
        <SparksScene
          sessionId="sess-1"
          workspaceId="ws-1"
          workspacePath="C:/repo/flint"
          onOpenPreview={ref => openedPreviews.push(ref)}
        />,
      );
    });

    expect(refreshSparks).toHaveBeenCalledTimes(1);
    expect(refreshExtensions).toHaveBeenCalledWith(
      { workspaceId: 'ws-1', workspacePath: 'C:/repo/flint' },
      expect.any(AbortSignal),
    );
    expect(container.querySelectorAll('[data-spark-card]')).toHaveLength(2);

    // 1. Trigger Run on idle spark & PiP on running spark
    const jsonCard = container.querySelector('[data-spark-card="sp-json"]')!;
    const runBtn = Array.from(jsonCard.querySelectorAll('button')).find(b => b.textContent?.includes('运行'));
    const previewBtn = jsonCard.querySelector<HTMLButtonElement>('button[aria-label*="工作台预览"]');
    await act(async () => {
      runBtn?.click();
      previewBtn?.click();
    });
    expect(startSpark).toHaveBeenCalledWith('sp-json');
    expect(openedPreviews[0]).toEqual({ kind: 'spark', sparkId: 'sp-json' });

    const timerCard = container.querySelector('[data-spark-card="sp-timer"]')!;
    const pipBtn = Array.from(timerCard.querySelectorAll('button')).find(b => b.textContent?.includes('独立 PiP'));
    await act(async () => {
      pipBtn?.click();
    });
    expect(openSparkPip).toHaveBeenCalledWith('sp-timer');

    // Active PiP banner appears -> snap corner -> close PiP
    const pipBanner = container.querySelector('[data-testid="active-pip-banner"]')!;
    expect(pipBanner).toBeTruthy();
    const snapTrBtn = Array.from(pipBanner.querySelectorAll('button')).find(b => b.textContent?.includes('贴边·右上'));
    const closePipBtn = Array.from(pipBanner.querySelectorAll('button')).find(b => b.textContent?.includes('关闭 PiP'));
    await act(async () => {
      snapTrBtn?.click();
      closePipBtn?.click();
    });
    expect(snapSparkPip).toHaveBeenCalledWith('tr');
    expect(closeSparkPip).toHaveBeenCalledTimes(1);

    // 2. Filter by running status
    const runningFilterBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.trim() === '运行中');
    await act(async () => {
      runningFilterBtn?.click();
    });
    expect(container.querySelectorAll('[data-spark-card]')).toHaveLength(1);

    // 3. Switch to Skills tab & toggle Switch
    const skillsTab = Array.from(container.querySelectorAll('[role="tab"]')).find(el =>
      el.textContent?.includes('技能管理'),
    ) as HTMLElement | undefined;
    await act(async () => {
      skillsTab?.click();
    });
    const skillRow = container.querySelector('[data-skill-row="user:code-audit"]')!;
    expect(skillRow).toBeTruthy();
    const skillSwitch = skillRow.querySelector<HTMLElement>('[role="switch"]');
    await act(async () => {
      skillSwitch?.click();
    });
    expect(toggleSkill).toHaveBeenCalledWith('user:code-audit', true, {
      workspaceId: 'ws-1',
      workspacePath: 'C:/repo/flint',
    });

    // 4. Switch to Assistants & MCP tab -> verify ACP badge, stop MCP, toggle Switch
    const mcpTab = Array.from(container.querySelectorAll('[role="tab"]')).find(el =>
      el.textContent?.includes('助理与 MCP'),
    ) as HTMLElement | undefined;
    await act(async () => {
      mcpTab?.click();
    });
    expect(container.textContent).toContain('Architect');
    expect(container.textContent).toContain('ACP 已认证');

    const mcpRow = container.querySelector('[data-mcp-row="flint-orch"]')!;
    const stopMcpBtn = Array.from(mcpRow.querySelectorAll('button')).find(b => b.textContent?.includes('停止'));
    const mcpSwitch = mcpRow.querySelector<HTMLElement>('[role="switch"]');
    await act(async () => {
      stopMcpBtn?.click();
      mcpSwitch?.click();
    });
    expect(controlMcpServer).toHaveBeenCalledWith('flint-orch', 'stop');
    expect(toggleMcpServer).toHaveBeenCalledWith('flint-orch', false);
  });
});
