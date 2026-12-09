import { useMemo, useState } from 'react';
import { Bot, Cpu, Info, Play, RotateCw, Server, Square } from 'lucide-react';
import type { AcpAuthStatus } from '@/daemon-sdk/types/acp';
import type { WorkspaceInfo } from '@/daemon-sdk/types/workspace';
import type { McpServerItemView } from '@/domains/stores/orchestrationStore';
import {
  Button,
  cn,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  EmptyState,
  Switch,
} from '@/ui';

export interface AssistantsMcpPanelProps {
  assistants: readonly WorkspaceInfo[];
  acpAuth: AcpAuthStatus | null;
  mcpServers: readonly McpServerItemView[];
  onToggleMcp: (serverId: string, enabled: boolean) => Promise<void>;
  onControlMcp: (serverId: string, action: 'start' | 'stop' | 'restart') => Promise<void>;
}

export function AssistantsMcpPanel({
  assistants,
  acpAuth,
  mcpServers,
  onToggleMcp,
  onControlMcp,
}: AssistantsMcpPanelProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [detailMcpId, setDetailMcpId] = useState<string | null>(null);

  const detailMcp = useMemo(
    () => (detailMcpId ? mcpServers.find(m => m.serverId === detailMcpId) ?? null : null),
    [mcpServers, detailMcpId],
  );

  const runMcpAction = async (serverId: string, fn: () => Promise<void>) => {
    setBusyId(serverId);
    try {
      await fn();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div data-testid="assistants-mcp-panel" className="space-y-5">
      <section className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-semibold text-text">
            <Bot className="h-4 w-4 text-accent" />
            <span>助理与 ACP 运行时 ({assistants.length})</span>
          </div>
          <div className="flex items-center gap-2 text-xs">
            <span
              className={cn(
                'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px]',
                acpAuth?.authenticated
                  ? 'border-success/35 bg-success/15 text-success'
                  : 'border-border bg-surface text-text-muted',
              )}
            >
              <Cpu className="h-3 w-3" />
              {acpAuth?.authenticated ? 'ACP 已认证' : 'ACP 未登录'}
            </span>
            {acpAuth?.accounts.length ? (
              <span className="text-text-muted">{acpAuth.accounts.length} 个账号</span>
            ) : null}
          </div>
        </div>

        {assistants.length === 0 ? (
          <EmptyState
            icon={<Bot className="h-5 w-5" />}
            title="暂无独立助理工作区"
            description="在侧栏创建或切换 L1 助理工作区后，其元数据将只读展示于此。"
          />
        ) : (
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {assistants.map(ast => (
              <div
                key={ast.id}
                className="rounded-xl border border-border bg-surface p-3 space-y-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-xs font-semibold text-text">{ast.name}</span>
                  <span className="rounded bg-canvas px-1.5 py-0.5 text-[10px] text-text-muted">
                    只读
                  </span>
                </div>
                <p className="truncate font-mono text-[11px] text-text-muted">{ast.rootPath}</p>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="space-y-2.5">
        <div className="flex items-center gap-2 text-sm font-semibold text-text">
          <Server className="h-4 w-4 text-info" />
          <span>MCP 服务管理 ({mcpServers.length})</span>
        </div>

        {mcpServers.length === 0 ? (
          <EmptyState
            icon={<Server className="h-5 w-5" />}
            title="暂无已配置 MCP 服务"
            description="可在设置页配置 mcp.json，随后在此启停与检查工具连接状态。"
          />
        ) : (
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
            {mcpServers.map(server => {
              const isConnected = server.status.toLowerCase() === 'connected';
              const isBusy = busyId === server.serverId;
              return (
                <div
                  key={server.serverId}
                  data-mcp-row={server.serverId}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span
                        className={cn(
                          'h-2 w-2 shrink-0 rounded-full',
                          isConnected ? 'bg-success' : 'bg-text-muted/50',
                        )}
                      />
                      <span className="truncate text-sm font-medium text-text">{server.name}</span>
                      <span className="rounded bg-canvas px-1.5 py-0.5 text-[10px] font-mono text-text-muted">
                        {server.transport}
                      </span>
                      <span className="rounded bg-canvas px-1.5 py-0.5 text-[10px] text-text-muted">
                        {server.status} · {server.toolCount} tools
                      </span>
                    </div>
                    {server.statusMessage ? (
                      <p className="truncate text-xs text-text-muted">{server.statusMessage}</p>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {isConnected ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={isBusy}
                        onClick={() => void runMcpAction(server.serverId, () => onControlMcp(server.serverId, 'stop'))}
                      >
                        <Square className="h-3 w-3" />
                        停止
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={isBusy || !server.enabled}
                        onClick={() => void runMcpAction(server.serverId, () => onControlMcp(server.serverId, 'start'))}
                      >
                        <Play className="h-3 w-3" />
                        启动
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`重启 ${server.name}`}
                      disabled={isBusy || !server.enabled}
                      onClick={() => void runMcpAction(server.serverId, () => onControlMcp(server.serverId, 'restart'))}
                    >
                      <RotateCw className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`查看 ${server.name} 详情`}
                      onClick={() => setDetailMcpId(server.serverId)}
                    >
                      <Info className="h-3.5 w-3.5" />
                    </Button>
                    <Switch
                      ariaLabel={`启用 MCP 服务 ${server.name}`}
                      checked={server.enabled}
                      disabled={isBusy}
                      onCheckedChange={checked =>
                        void runMcpAction(server.serverId, () => onToggleMcp(server.serverId, checked))
                      }
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <Dialog open={Boolean(detailMcp)} onOpenChange={open => !open && setDetailMcpId(null)}>
        <DialogContent className="p-5 space-y-3">
          {detailMcp ? (
            <>
              <DialogTitle>{detailMcp.name}</DialogTitle>
              <DialogDescription>
                ID: {detailMcp.serverId} · Transport: {detailMcp.transport}
              </DialogDescription>
              <div className="space-y-1.5 rounded-lg border border-border bg-surface p-3 text-xs">
                <div>运行状态：{detailMcp.status}</div>
                <div>启用开关：{detailMcp.enabled ? '已启用' : '已禁用'}</div>
                <div>可用工具数：{detailMcp.toolCount}</div>
                {detailMcp.statusMessage ? (
                  <p className="text-text-muted break-words">信息：{detailMcp.statusMessage}</p>
                ) : null}
              </div>
              <div className="flex justify-end">
                <DialogClose render={<Button size="sm" variant="secondary">关闭</Button>} />
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
