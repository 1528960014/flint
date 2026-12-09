import { useEffect, useState } from 'react';
import { RefreshCw, Sparkles } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useOrchestrationStore } from '@/domains/stores/orchestrationStore';
import {
  Button,
  cn,
  ErrorCard,
  ScrollArea,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTrigger,
} from '@/ui';
import { AssistantsMcpPanel } from './AssistantsMcpPanel';
import { SkillsManagePanel } from './SkillsManagePanel';
import { SparkRuntimeGrid } from './SparkRuntimeGrid';
import type { SparksSceneProps, SparksTabId } from './types';

export function SparksScene({
  workspaceId,
  workspacePath,
  onOpenPreview,
  className,
}: SparksSceneProps) {
  const {
    sparks,
    activePipSparkId,
    pipCorner,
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
    openSparkPip,
    snapSparkPip,
    closeSparkPip,
    refreshExtensions,
    toggleSkill,
    toggleMcpServer,
    controlMcpServer,
    bindDaemonEvents,
  } = useOrchestrationStore(
    useShallow(s => ({
      sparks: s.sparks,
      activePipSparkId: s.activePipSparkId,
      pipCorner: s.pipCorner,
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
      openSparkPip: s.openSparkPip,
      snapSparkPip: s.snapSparkPip,
      closeSparkPip: s.closeSparkPip,
      refreshExtensions: s.refreshExtensions,
      toggleSkill: s.toggleSkill,
      toggleMcpServer: s.toggleMcpServer,
      controlMcpServer: s.controlMcpServer,
      bindDaemonEvents: s.bindDaemonEvents,
    })),
  );

  const [activeTab, setActiveTab] = useState<SparksTabId>('sparks');

  useEffect(() => {
    const controller = new AbortController();
    void refreshSparks(controller.signal);
    void refreshExtensions({ workspaceId, workspacePath }, controller.signal);
    const unbind = bindDaemonEvents();
    return () => {
      controller.abort();
      unbind();
    };
  }, [workspaceId, workspacePath, refreshSparks, refreshExtensions, bindDaemonEvents]);

  const loading = sparksLoading || extensionsLoading;
  const error = sparksError ?? extensionsError;

  const handleRefreshAll = () => {
    void refreshSparks();
    void refreshExtensions({ workspaceId, workspacePath });
  };

  return (
    <div
      data-scene="sparks"
      className={cn('flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-canvas text-text', className)}
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-surface/40 px-5 py-4">
        <div className="flex items-center gap-2.5">
          <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-accent/15 text-accent">
            <Sparkles className="h-4 w-4" />
          </span>
          <div>
            <h1 className="text-base font-semibold text-text">Sparks 与扩展能力中心</h1>
            <p className="text-xs text-text-muted">
              {sparks.length} 个 Spark · {skills.length} 个技能 · {mcpServers.length} 个 MCP 服务
            </p>
          </div>
        </div>

        <Button size="sm" variant="ghost" disabled={loading} onClick={handleRefreshAll}>
          <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
          刷新
        </Button>
      </header>

      <Tabs
        value={activeTab}
        onValueChange={val => setActiveTab(val as SparksTabId)}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <div className="border-b border-border px-5 py-2.5">
          <TabsList>
            <TabsTrigger value="sparks">Spark 运行时 ({sparks.length})</TabsTrigger>
            <TabsTrigger value="skills">技能管理 ({skills.length})</TabsTrigger>
            <TabsTrigger value="assistants-mcp">助理与 MCP ({mcpServers.length})</TabsTrigger>
          </TabsList>
        </div>

        <ScrollArea className="min-h-0 flex-1" viewportClassName="p-5 space-y-4">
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

          <TabsPanel value="sparks">
            <SparkRuntimeGrid
              sparks={sparks}
              activePipSparkId={activePipSparkId}
              pipCorner={pipCorner}
              onStart={startSpark}
              onStop={stopSpark}
              onOpenPip={openSparkPip}
              onSnapPip={snapSparkPip}
              onClosePip={closeSparkPip}
              onOpenPreview={onOpenPreview}
            />
          </TabsPanel>

          <TabsPanel value="skills">
            <SkillsManagePanel
              skills={skills}
              onToggleSkill={(key, disabled) =>
                toggleSkill(key, disabled, { workspaceId, workspacePath })
              }
            />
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
