import { memo, useEffect, useId, useMemo, useState } from 'react';
import { Bot } from 'lucide-react';
import { assistantName, summarizeAssistant, usableWorkspace } from '@/domains/assistantSummary';
import { observeSuperAgent } from '@/domains/liveOverview';
import { openAssistantChat } from '@/domains/openAssistantChat';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useOrchestrationStore } from '@/domains/stores/orchestrationStore';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import type { SessionLifecycleState, WorkspaceInfo } from '@/daemon-sdk';
import { Badge, Button, type Tone } from '@/ui';

import { LayoutList, SpringPill } from '@/ui/motion';

const priority = { idle: 0, archived: 0, error: 1, running: 2, streaming: 2, waiting_question: 3, waiting_approval: 4 };

export const SidebarAssistants = memo(function SidebarAssistants({ onNavigate, live }: { onNavigate?: () => void; live: boolean }) {
  const pill = useId();
  const assistants = useWorkspaceStore(s => s.assistantWorkspaces);
  const activeWorkspace = useWorkspaceStore(s => s.activeWorkspaceId);
  const directoryStatus = useWorkspaceStore(s => s.assistantDirectoryStatus);
  const directoryError = useWorkspaceStore(s => s.assistantDirectoryError);
  const connected = useAppShellStore(s => s.daemonState === 'ready');
  const overview = useOrchestrationStore(s => s.overview);
  const rows = useSessionCatalogStore(s => s.sessionsById);
  const activity = useSessionCatalogStore(s => s.activityBySessionId);
  const [opening, setOpening] = useState<string | null>(null);

  const hasAssistants = assistants.length > 0;
  useEffect(() => {
    if (live && hasAssistants) return observeSuperAgent();
  }, [hasAssistants, live]);

  const byWorkspace = useMemo(() => {
    const map = new Map<string, SessionLifecycleState>();
    const add = (id?: string, state?: SessionLifecycleState) => {
      if (id && state && priority[state] > priority[map.get(id) ?? 'idle']) map.set(id, state);
    };
    for (const row of Object.values(rows)) {
      if (!row.archived && !activity[row.sessionId]) add(row.workspaceId, row.state);
    }
    for (const [id, badge] of Object.entries(activity)) add(badge.workspaceId ?? rows[id]?.workspaceId, badge.state);
    return map;
  }, [rows, activity]);

  async function open(ws: WorkspaceInfo) {
    setOpening(ws.id);
    try { await openAssistantChat(ws); onNavigate?.(); }
    catch (error) {
      if (!(error instanceof Error && error.name === 'AbortError')) useAppShellStore.getState().pushToast({
        tone: 'danger', title: '未能打开助理对话', description: error instanceof Error ? error.message : String(error),
      });
    } finally { setOpening(null); }
  }

  return <section data-slot="sidebar-assistants" aria-label="助理目录" className="space-y-1">
    <h2 className="px-2 pb-0.5 text-meta font-medium tracking-[0.04em] text-text-muted">助理目录</h2>
    {directoryError && <p className="px-2 text-xs text-warning" title={directoryError}>助理目录暂不可用</p>}
    {!assistants.length && !directoryError && <p className="px-2 text-xs text-text-muted">
      {directoryStatus === 'ready' ? '暂无助理' : directoryStatus === 'loading' ? '正在读取助理…' : '尚未读取助理目录'}
    </p>}
    <LayoutList items={assistants} getKey={ws => ws.id} renderItem={ws => {
      const state = byWorkspace.get(ws.id);
      const usable = usableWorkspace(ws);
      const tasks = summarizeAssistant(ws, overview).tasks;
      let label = '状态未知';
      let tone: Tone = 'neutral';
      if (!usable) label = '不可用';
      else if (connected) {
        if (state === 'waiting_approval') { label = '待审批'; tone = 'warning'; }
        else if (state === 'waiting_question') { label = '待回答'; tone = 'warning'; }
        else if (state === 'running' || state === 'streaming' || tasks?.length) { label = '运行中'; tone = 'accent'; }
        else if (state === 'error') { label = '出错'; tone = 'danger'; }
        else if (tasks) label = '无运行任务';
      }
      return <div className="relative isolate rounded-lg"><SpringPill active={ws.id === activeWorkspace}
        layoutId={pill} className="bg-pill shadow-control ring-[length:var(--flint-hairline)] ring-inset ring-control-edge" /><Button variant="ghost" size="sm" aria-current={ws.id === activeWorkspace || undefined}
        data-assistant-workspace={ws.id} disabled={!!opening || !usable || !connected || !!directoryError}
        aria-label={`打开助理对话：${assistantName(ws)}，${label}`} aria-busy={opening === ws.id}
        onClick={() => void open(ws)} className="h-8 w-full justify-start [&_[data-slot=button-label]]:w-full" faceClassName="px-2">
        <Bot size={14} className="shrink-0" /><span className="min-w-0 flex-1 truncate text-left">{assistantName(ws)}</span>
        <Badge tone={tone} className="shrink-0">{label}</Badge>
      </Button></div>;
    }} />
  </section>;
});
