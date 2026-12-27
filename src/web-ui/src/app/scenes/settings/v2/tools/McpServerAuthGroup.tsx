import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Input, StatusPill } from '@openbitfun/ui';
import { KeyRound, Trash2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { MCPAPI, type MCPRemoteOAuthSessionSnapshot, type MCPServerInfo } from '@/infrastructure/api/service-api/MCPAPI';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { useNotification } from '@/shared/notification-system';
import { settingsCopy } from '../../pages/shared/settingsCopy';
import { SettingsRow } from '../primitives';
import { toolsCopy } from './copy';

interface Props {
  server: MCPServerInfo;
  busy: boolean;
  onAction: (fn: () => Promise<void>, options?: { silentSuccess?: boolean }) => Promise<void>;
}

const TERMINAL_OAUTH_STATES = new Set(['authorized', 'failed', 'cancelled']);

/** Remote OAuth polling/cancel flow and manual Bearer token editor for MCP server details. */
export function McpServerAuthGroup({ server, busy, onAction }: Props) {
  const { i18n } = useTranslation('settings/mcp');
  const copy = toolsCopy(i18n?.language);
  const s = (en: string, cn: string, tw: string) => settingsCopy(i18n?.language, en, cn, tw);
  const notification = useNotification();
  const [oauthSession, setOauthSession] = useState<MCPRemoteOAuthSessionSnapshot | null>(null);
  const [oauthLoading, setOauthLoading] = useState(false);
  const [bearerInput, setBearerInput] = useState('');
  const [showBearerEditor, setShowBearerEditor] = useState(false);
  const mountedRef = useRef(true);
  const pollTimerRef = useRef<number | null>(null);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const pollSession = useCallback(async () => {
    try {
      const snap = await MCPAPI.getRemoteOAuthSession({ serverId: server.id });
      if (!mountedRef.current) return;
      setOauthSession(snap);
      if (snap && !TERMINAL_OAUTH_STATES.has(snap.status)) {
        stopPolling();
        pollTimerRef.current = window.setTimeout(() => { void pollSession(); }, 1500);
      } else if (snap?.status === 'authorized') {
        notification.success(s('OAuth authorized', 'OAuth 授权成功', 'OAuth 授權成功'));
      }
    } catch {
      stopPolling();
    }
  }, [notification, s, server.id, stopPolling]);

  useEffect(() => {
    mountedRef.current = true;
    if (server.oauthEnabled || server.status === 'NeedsAuth') {
      void pollSession();
    }
    return () => {
      mountedRef.current = false;
      stopPolling();
    };
  }, [pollSession, server.oauthEnabled, server.status, stopPolling]);

  const handleStartOAuth = async () => {
    setOauthLoading(true);
    try {
      await onAction(async () => {
        const snap = await MCPAPI.startRemoteOAuth({ serverId: server.id });
        if (mountedRef.current) setOauthSession(snap);
        notification.info(copy.oauthOpened);
        stopPolling();
        if (snap && !TERMINAL_OAUTH_STATES.has(snap.status)) {
          pollTimerRef.current = window.setTimeout(() => { void pollSession(); }, 1500);
        }
      }, { silentSuccess: true });
    } finally {
      if (mountedRef.current) setOauthLoading(false);
    }
  };

  const handleCancelOAuth = async () => {
    stopPolling();
    await onAction(async () => {
      await MCPAPI.cancelRemoteOAuth({ serverId: server.id });
      if (mountedRef.current) setOauthSession(null);
    }, { silentSuccess: true });
  };

  const handleSaveBearer = async () => {
    const trimmed = bearerInput.trim();
    if (!trimmed) return;
    const authorizationValue = /^bearer\s+/i.test(trimmed) ? trimmed : `Bearer ${trimmed}`;
    await onAction(async () => {
      await MCPAPI.updateRemoteAuth({ serverId: server.id, authorizationValue });
      if (mountedRef.current) {
        setBearerInput('');
        setShowBearerEditor(false);
      }
    });
  };

  const handleClearAuth = async () => {
    const confirmed = await confirmDanger(
      s('Clear MCP authentication?', '清除 MCP 认证信息？', '清除 MCP 驗證資訊？'),
      s(
        `Remove saved credentials for "${server.name || server.id}"?`,
        `确定移除「${server.name || server.id}」的已保存认证凭据？`,
        `確定移除「${server.name || server.id}」的已儲存驗證憑證？`,
      ),
      { confirmText: s('Clear', '清除', '清除') },
    );
    if (!confirmed) return;
    await onAction(async () => {
      await MCPAPI.clearRemoteAuth({ serverId: server.id });
    });
  };

  const oauthPending = Boolean(oauthSession && !TERMINAL_OAUTH_STATES.has(oauthSession.status));
  const shouldShow = server.oauthEnabled
    || server.status === 'NeedsAuth'
    || server.authConfigured !== undefined
    || server.serverType === 'Remote';
  if (!shouldShow) return null;

  return (
    <>
      <SettingsRow id={`mcp.${server.id}.auth`} title={copy.auth}>
        <div className="sv-tools-actions">
          <StatusPill tone={server.authConfigured ? 'success' : server.status === 'NeedsAuth' ? 'warning' : 'neutral'}>
            {server.authSource ?? (server.authConfigured ? s('Configured', '已配置', '已設定') : s('None', '未配置', '未設定'))}
          </StatusPill>
          {oauthPending && (
            <>
              <StatusPill tone="warning">{oauthSession!.status}</StatusPill>
              <Button size="sm" variant="outline" disabled={busy} leadingIcon={<X size={13} />}
                onClick={() => void handleCancelOAuth()}>
                {s('Cancel OAuth', '取消授权', '取消授權')}
              </Button>
            </>
          )}
          {(server.oauthEnabled || server.status === 'NeedsAuth') && !oauthPending && (
            <Button size="sm" variant="outline" disabled={busy || oauthLoading} loading={oauthLoading}
              leadingIcon={<KeyRound size={13} />} onClick={() => void handleStartOAuth()}>
              {copy.oauthSignIn}
            </Button>
          )}
          {server.serverType === 'Remote' && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setShowBearerEditor(v => !v)}>
              {s('Bearer Token', 'Bearer 令牌', 'Bearer 權杖')}
            </Button>
          )}
          {server.authConfigured && (
            <Button size="sm" variant="quiet" tone="danger" disabled={busy} leadingIcon={<Trash2 size={13} />}
              onClick={() => void handleClearAuth()}>
              {s('Clear', '清除', '清除')}
            </Button>
          )}
        </div>
      </SettingsRow>
      {showBearerEditor && (
        <SettingsRow id={`mcp.${server.id}.bearer`} title={s('Manual Bearer token', '手动 Bearer 令牌', '手動 Bearer 權杖')} width="input">
          <div className="sv-tools-actions" style={{ width: '100%' }}>
            <Input
              size="sm"
              type="password"
              autoComplete="new-password"
              placeholder="sk-... / Bearer ..."
              value={bearerInput}
              disabled={busy}
              onChange={e => setBearerInput(e.target.value)}
              style={{ flex: 1 }}
            />
            <Button size="sm" variant="primary" disabled={busy || !bearerInput.trim()}
              onClick={() => void handleSaveBearer()}>
              {s('Save', '保存', '儲存')}
            </Button>
          </div>
        </SettingsRow>
      )}
    </>
  );
}
