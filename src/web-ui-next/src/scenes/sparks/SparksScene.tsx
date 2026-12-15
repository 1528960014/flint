import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { spaceThemeStyle } from '@/tokens';
import { useEffect, useState } from 'react';
import { RefreshCw, Sparkles } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useOrchestrationStore } from '@/domains/stores/orchestrationStore';
import { SlidingPill,
  Button,
  cn,
  ErrorCard,
  EmptyState,
  ScrollArea,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTrigger,
} from '@/ui';
import { AssistantsMcpPanel } from './AssistantsMcpPanel';
import { SkillsManagePanel } from './SkillsManagePanel';
import { useSparkPip } from './useSparkPip';
import { SparkRuntimeGrid } from './SparkRuntimeGrid';
import type { SparksSceneProps, SparksTabId } from './types';

export function SparksScene(props: SparksSceneProps) {
  if (props.workspaceKind === 'remote') return <EmptyState title="远程工作区不支持本机扩展管理"
    description="不会将SSH路径传给本机的Spark Worker、安装程序或窗口宿主。" />;
  return <LocalSparksScene {...props} />;
}

function LocalSparksScene({
  workspaceId,
  workspacePath,
  onOpenPreview,
  className,
}: SparksSceneProps) {
  const {
    sparks,
    sparksLoading,
    sparksError,
    skills,
    mcpServers,
    assistants,
    acpAuth,
    extensionsLoading,
    extensionsError,
    refreshSparks,
    startSpark,
    stopSpark,
    refreshExtensions,
    toggleSkill,
    toggleMcpServer,
    controlMcpServer,
    bindDaemonEvents,
  } = useOrchestrationStore(
    useShallow(s => ({
      sparks: s.sparks,
      sparksLoading: s.sparksLoading,
      sparksError: s.sparksError,
      skills: s.skills,
      mcpServers: s.mcpServers,
      assistants: s.assistants,
      acpAuth: s.acpAuth,
      extensionsLoading: s.extensionsLoading,
      extensionsError: s.extensionsError,
      refreshSparks: s.refreshSparks,
      startSpark: s.startSpark,
      stopSpark: s.stopSpark,
      refreshExtensions: s.refreshExtensions,
      toggleSkill: s.toggleSkill,
      toggleMcpServer: s.toggleMcpServer,
      controlMcpServer: s.controlMcpServer,
      bindDaemonEvents: s.bindDaemonEvents,
    })),
  );

  const space = useWorkspaceStore(state => workspaceId ? state.workspacesById[workspaceId] : undefined);
  const { pip, open, snap, close } = useSparkPip();
  const [activeTab, setActiveTab] = useState<SparksTabId>('sparks');
  const [skillsVisited, setSkillsVisited] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void refreshSparks(controller.signal);
    void refreshExtensions({ workspaceId, workspacePath }, controller.signal);
    const unbind = bindDaemonEvents('extensions');
    return () => {
      controller.abort();
      unbind();
    };
  }, [workspaceId, workspacePath, refreshSparks, refreshExtensions, bindDaemonEvents]);

  const loading = sparksLoading || extensionsLoading;
  const error = activeTab === 'sparks' ? sparksError : extensionsError;

  const handleRefreshAll = () => {
    void refreshSparks();
    void refreshExtensions({ workspaceId, workspacePath });
  };

  return (
    <div
      data-scene="sparks" style={spaceThemeStyle(workspaceId, space?.metadata?.spaceColor)}
      className={cn('flex h-full min-h-0 flex-1 flex-col overflow-hidden flint-space flint-space-canvas text-text', className)}
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b-[length:var(--flint-hairline)] border-border px-5 py-4">
        <div className="flex items-center gap-2.5">
          <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-accent/10 text-accent">
            <Sparkles className="h-4 w-4" />
          </span>
          <div>
            <h1 className="text-title font-semibold text-text">Sparks与扩展能力中心</h1>
            <p className="text-xs text-text-muted">
              {sparks.length}个Spark · {skills.length}个技能 · {mcpServers.length}个MCP服务
            </p>
          </div>
        </div>

        <Button size="sm" variant="ghost" disabled={loading} onClick={handleRefreshAll}>
          <RefreshCw className="h-3.5 w-3.5" />
          刷新
        </Button>
      </header>

      <Tabs
        value={activeTab}
        onValueChange={val => { setActiveTab(val as SparksTabId); if (val === 'skills') setSkillsVisited(true); }}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <div className="border-b-[length:var(--flint-hairline)] border-border px-5 py-2.5">
          <TabsList aria-label="扩展能力分组" className="max-w-full flex-wrap">
            <SlidingPill />
            <TabsTrigger value="sparks">Spark运行时 ({sparks.length})</TabsTrigger>
            <TabsTrigger value="skills">技能管理 ({skills.length})</TabsTrigger>
            <TabsTrigger value="assistants-mcp">助理与MCP ({mcpServers.length})</TabsTrigger>
          </TabsList>
        </div>

        <ScrollArea className="min-h-0 flex-1" viewportClassName="space-y-4 p-5 [&_input.flint-focus:focus-visible]:outline-offset-[-4px]">
          {loading && <p role="status" className="text-xs text-text-muted">正在读取扩展状态…</p>}
          {error ? (
            <ErrorCard
              title="扩展状态加载异常"
              detail={error}
              action={
                <Button size="sm" variant="secondary" onClick={handleRefreshAll}>
                  重试
                </Button>
              }
            />
          ) : null}

          <TabsPanel value="sparks" keepMounted>
            <SparkRuntimeGrid key={workspaceId}
              sparks={sparks} loading={sparksLoading} failed={!!sparksError}
              activePipSparkId={pip?.id ?? null}
              pipCorner={pip?.corner ?? 'br'}
              onChanged={refreshSparks}
              onStart={workspacePath ? id => startSpark(id, workspacePath) : startSpark}
              onStop={stopSpark}
              onOpenPip={id => open(id, sparks.find(s => s.sparkId === id)?.name ?? id)}
              onSnapPip={snap}
              onClosePip={close}
              onOpenPreview={onOpenPreview}
            />
          </TabsPanel>

          <TabsPanel value="skills" keepMounted>
            {skillsVisited && <SkillsManagePanel
              key={JSON.stringify([workspaceId, workspacePath])}
              workspaceId={workspaceId} workspacePath={workspacePath}
              onChanged={() => refreshExtensions({ workspaceId, workspacePath })}
              skills={skills}
              onToggleSkill={(key, disabled) =>
                toggleSkill(key, disabled, { workspaceId, workspacePath })
              }
            />}
          </TabsPanel>

          <TabsPanel value="assistants-mcp">
            <AssistantsMcpPanel
              assistants={assistants}
              acpAuth={acpAuth}
              mcpServers={mcpServers}
              onToggleMcp={toggleMcpServer}
              onControlMcp={controlMcpServer}
            />
          </TabsPanel>
        </ScrollArea>
      </Tabs>
    </div>
  );
}
