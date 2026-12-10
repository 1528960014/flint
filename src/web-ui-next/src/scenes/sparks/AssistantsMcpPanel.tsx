import { reportOrchestrationError } from '@/domains/stores/orchestrationStore';
import { useMemo, useState } from 'react';
import { McpTools } from './McpTools';
import { Bot, Cpu, Info, Play, RotateCw, Server, Square } from 'lucide-react';
import type { AcpAuthStatus } from '@/daemon-sdk/types/acp';
import type { WorkspaceInfo } from '@/daemon-sdk/types/workspace';
import type { McpServerItemView } from '@/domains/stores/orchestrationStore';
import { Card, Badge,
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

const online = (status: string) => ['connected', 'healthy'].includes(status.toLowerCase());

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
    } catch (error) {
      reportOrchestrationError(error);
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
            <span>助理与ACP运行时 ({assistants.length})</span>
          </div>
          <div className="flex items-center gap-2 text-xs">
            <Badge tone={acpAuth?.authenticated ? 'success' : 'neutral'} icon={<Cpu />}>
              {!acpAuth ? 'ACP状态未知' : acpAuth.authenticated ? 'ACP已认证' : 'ACP未登录'}
            </Badge>
            {acpAuth?.accounts.length ? (
              <span className="text-text-muted">{acpAuth.accounts.length}个账号</span>
            ) : null}
          </div>
        </div>

        {assistants.length === 0 ? (
          <EmptyState
            icon={<Bot className="h-5 w-5" />}
            title="暂无独立助理工作区"
            description="在侧栏创建或切换L1助理工作区后，其元数据将只读展示于此。"
          />
        ) : (
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {assistants.map(ast => (
              <Card variant="outlined"
                key={ast.id}
                className="p-3 space-y-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-xs font-semibold text-text">{ast.name}</span>
                  <Badge>
                    只读
                  </Badge>
                </div>
                <p className="truncate font-mono text-meta text-text-muted">{ast.rootPath}</p>
              </Card>
            ))}
          </div>
        )}
      </section>

      <section className="space-y-2.5">
        <div className="flex items-center gap-2 text-sm font-semibold text-text">
          <Server className="h-4 w-4 text-info" />
          <span>MCP服务管理 ({mcpServers.length})</span>
        </div>

        {mcpServers.length === 0 ? (
          <EmptyState
            icon={<Server className="h-5 w-5" />}
            title="暂无已配置MCP服务"
            description="此宿主未返回MCP服务；配置服务后可在此管理连接与查看工具。"
          />
        ) : (
          <Card variant="outlined" className="divide-y divide-border overflow-hidden">
            {mcpServers.map(server => {
              const isConnected = online(server.status);
              const isBusy = busyId !== null;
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
                      <Badge className="font-mono">
                        {server.transport}
                      </Badge>
                      <Badge>
                        {server.status}{server.toolCount != null && ' · ' + server.toolCount + ' tools'}
                      </Badge>
                    </div>
                    {server.startDisabledReason && <p className="text-xs text-text-muted">{server.startDisabledReason}</p>}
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
                        disabled={isBusy || !server.enabled || Boolean(server.startDisabledReason)}
                        title={server.startDisabledReason}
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
                      disabled={isBusy || !server.enabled || Boolean(server.startDisabledReason)}
                        title={server.startDisabledReason}
                      onClick={() => void runMcpAction(server.serverId, () => onControlMcp(server.serverId, 'restart'))}
                    >
                      <RotateCw className="h-3.5 w-3.5" />重连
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
                      ariaLabel={`启用MCP服务 ${server.name}`}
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
          </Card>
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
              <Card variant="outlined" className="space-y-1.5 p-3 text-xs">
                <div>运行状态：{detailMcp.status}</div>
                <div>启用开关：{detailMcp.enabled ? '已启用' : '已禁用'}</div>
                {detailMcp.toolCount != null && <div>可用工具数：{detailMcp.toolCount}</div>}
                {detailMcp.statusMessage ? (
                  <p className="text-text-muted break-words">信息：{detailMcp.statusMessage}</p>
                ) : null}
              </Card>
              <McpTools key={detailMcp.serverId} id={detailMcp.serverId} connected={online(detailMcp.status)} />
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
