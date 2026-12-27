import { useEffect, useState } from 'react';
import { Button, StatusPill, Switch } from '@openbitfun/ui';
import { KeyRound, Pencil, Play, RefreshCw, Square, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { MCPAPI, type MCPServerInfo } from '@/infrastructure/api/service-api/MCPAPI';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { useNotification } from '@/shared/notification-system';
import { SettingsRow, SettingsRowGroup } from '../primitives';
import { toolsCopy } from './copy';

export function serverDotState(server: MCPServerInfo): 'running' | 'attention' | 'error' | 'stopped' {
  if (['Connected', 'Healthy'].includes(server.status)) return 'running';
  if (['NeedsAuth', 'Starting', 'Reconnecting'].includes(server.status)) return 'attention';
  if (server.status === 'Failed') return 'error';
  return 'stopped';
}

interface Props {
  server: MCPServerInfo;
  busy: boolean;
  onAction: (fn: () => Promise<void>) => Promise<void>;
  onEdit: () => void;
  onDeleted: () => void;
}

export function McpServerDetailSubPage({ server, busy, onAction, onEdit, onDeleted }: Props) {
  const { i18n } = useTranslation('settings/mcp');
  const copy = toolsCopy(i18n?.language);
  const notification = useNotification();
  const [counts, setCounts] = useState<{ resources: number; prompts: number } | null>(null);
  const dot = serverDotState(server);
  const running = dot === 'running';

  useEffect(() => {
    if (!running) { setCounts(null); return; }
    let active = true;
    void Promise.allSettled([
      MCPAPI.listResources({ serverId: server.id }),
      MCPAPI.listPrompts({ serverId: server.id }),
    ]).then(([res, prompts]) => {
      if (!active) return;
      setCounts({
        resources: res.status === 'fulfilled' ? res.value.length : 0,
        prompts: prompts.status === 'fulfilled' ? prompts.value.length : 0,
      });
    });
    return () => { active = false; };
  }, [running, server.id]);

  const handleDelete = async () => {
    const confirmed = await confirmDanger(copy.deleteTitle(server.name || server.id), copy.deleteMsg, { confirmText: copy.delete });
    if (!confirmed) return;
    await onAction(async () => {
      await MCPAPI.deleteServer({ serverId: server.id });
      onDeleted();
    });
  };

  const handleOAuth = async () => {
    await onAction(async () => {
      await MCPAPI.startRemoteOAuth({ serverId: server.id });
      notification.info(copy.oauthOpened);
    });
  };

  return (
    <div data-settings-v2-subpage={`mcp:${server.id}`}>
      <div className="sv-tools-hero" data-openbitfun-scene="settings" data-openbitfun-part="group">
        <div>
          <div className="sv-tools-hero__title">{server.name || server.id}</div>
          <div className="sv-tools-hero__meta">
            <span className="sv-tools-dot" data-state={dot} />
            <StatusPill tone={running ? 'success' : dot === 'error' ? 'danger' : dot === 'attention' ? 'warning' : 'neutral'}>
              {server.status}
            </StatusPill>
            <StatusPill tone="neutral">{server.transport || server.serverType}</StatusPill>
            {server.statusMessage && <span>{server.statusMessage}</span>}
          </div>
        </div>
        <div className="sv-tools-actions">
          {running ? (
            <>
              <Button size="sm" variant="outline" disabled={busy} leadingIcon={<RefreshCw size={13} />}
                onClick={() => void onAction(() => MCPAPI.restartServer(server.id))}>
                {copy.restart}
              </Button>
              <Button size="sm" variant="outline" disabled={busy} leadingIcon={<Square size={13} />}
                onClick={() => void onAction(() => MCPAPI.stopServer(server.id))}>
                {copy.stop}
              </Button>
            </>
          ) : (
            <Button size="sm" variant="outline" disabled={busy || !server.startSupported} leadingIcon={<Play size={13} />}
              onClick={() => void onAction(() => MCPAPI.startServer(server.id))}>
              {copy.start}
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={busy} leadingIcon={<Pencil size={13} />} onClick={onEdit}>
            {copy.edit}
          </Button>
          <Button size="sm" variant="outline" tone="danger" disabled={busy} leadingIcon={<Trash2 size={13} />}
            onClick={() => void handleDelete()}>
            {copy.delete}
          </Button>
        </div>
      </div>

      <SettingsRowGroup title={copy.connection}>
        <SettingsRow id={`mcp.${server.id}.enabled`} title={server.name || server.id} width="switch">
          <Switch aria-label={server.name || server.id} checked={server.enabled} disabled={busy}
            onChange={e => void onAction(async () => {
              if (e.target.checked) await MCPAPI.enableServer(server.id);
              else await MCPAPI.stopServer(server.id);
            })} />
        </SettingsRow>
        <SettingsRow id={`mcp.${server.id}.target`} title={copy.target} width="block">
          <span className="sv-tools-mono">{server.url || server.command || '—'}</span>
        </SettingsRow>
        {(server.oauthEnabled || server.status === 'NeedsAuth' || server.authConfigured !== undefined) && (
          <SettingsRow id={`mcp.${server.id}.auth`} title={copy.auth}>
            <div className="sv-tools-actions">
              <StatusPill tone={server.authConfigured ? 'success' : server.status === 'NeedsAuth' ? 'warning' : 'neutral'}>
                {server.authSource ?? (server.authConfigured ? 'configured' : 'none')}
              </StatusPill>
              {(server.oauthEnabled || server.status === 'NeedsAuth') && (
                <Button size="sm" variant="outline" disabled={busy} leadingIcon={<KeyRound size={13} />}
                  onClick={() => void handleOAuth()}>
                  {copy.oauthSignIn}
                </Button>
              )}
            </div>
          </SettingsRow>
        )}
      </SettingsRowGroup>

      {counts && (
        <SettingsRowGroup title={copy.capabilities}>
          <SettingsRow id={`mcp.${server.id}.caps`} title={copy.capabilities}>
            <div className="sv-tools-actions">
              <StatusPill tone="neutral">{copy.resourcesCount(counts.resources)}</StatusPill>
              <StatusPill tone="neutral">{copy.promptsCount(counts.prompts)}</StatusPill>
            </div>
          </SettingsRow>
        </SettingsRowGroup>
      )}
    </div>
  );
}
