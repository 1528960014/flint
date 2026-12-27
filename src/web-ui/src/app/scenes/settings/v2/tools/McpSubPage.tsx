import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, SearchField, StatusPill, Switch } from '@openbitfun/ui';
import { Code2, Plug, Plus, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { MCPAPI, type MCPServerInfo } from '@/infrastructure/api/service-api/MCPAPI';
import { ConfigLoadingState, ConfigRetryState } from '@/infrastructure/config/components/common';
import { MCPServerConfigDialog, type McpEditorSession } from '@/infrastructure/config/components/MCPServerConfigDialog';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { useNotification } from '@/shared/notification-system';
import { getInteractionMotion } from '@/shared/utils/motionPreference';
import { validateMcpJsonSchema } from '../../pages/tools/McpSettingsPage';
import { SharedJsonConfigModal } from '../../pages/tools/SharedJsonConfigModal';
import { useSettingsStore } from '../../settingsStore';
import type { SettingsPageProps } from '../../settingsTypes';
import { useRoute } from '../navigation';
import { SettingsDrillRow, SettingsPageHeader, SettingsRowGroup, SettingsSubPage } from '../primitives';
import { popSubPage } from '../subPageStack';
import { toolsCopy } from './copy';
import { McpServerDetailSubPage, serverDotState } from './McpServerDetailSubPage';
import './tools.scss';

type Filter = 'all' | 'running' | 'attention' | 'stopped';

/**
 * MCP v2 sub-page: compact searchable/filterable server list -> McpServerDetailSubPage.
 * Preserves SharedJsonConfigModal dirty/Esc/leave guards and MCPServerConfigDialog.
 */
export default function McpSubPage(_props: SettingsPageProps) {
  const { t, i18n } = useTranslation('settings/mcp');
  const copy = toolsCopy(i18n?.language);
  const notification = useNotification();
  const scope = getActiveSurfaceScope();
  const supported = isDesktopRuntime() || scope.surfaceId !== 'local';
  const [servers, setServers] = useState<MCPServerInfo[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>(supported ? 'loading' : 'ready');
  const route = useRoute();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [busy, setBusy] = useState(false);
  const selectedId = route.page === 'mcp' && route.subPage?.startsWith('mcp:')
    ? route.subPage.slice('mcp:'.length)
    : null;
  const openServer = useCallback((id: string) => {
    useSettingsStore.getState().openDestination(
      { pageId: 'tools.mcp' },
      getInteractionMotion(),
      { subPage: `mcp:${id}`, rowId: `mcp.${id}` },
    );
  }, []);
  const backToList = useCallback(() => {
    popSubPage(route);
  }, [route]);

  useEffect(() => {
    if (!selectedId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[data-settings-draft="true"], [role="dialog"]')) return;
      event.preventDefault();
      event.stopPropagation();
      backToList();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [backToList, selectedId]);
  const [editor, setEditor] = useState<McpEditorSession | null>(null);
  const [editorLoad, setEditorLoad] = useState<{ loading: boolean; error: string | null; serverId?: string }>({
    loading: false, error: null,
  });
  const [jsonOpen, setJsonOpen] = useState(false);
  const [jsonState, setJsonState] = useState<{ text: string; fingerprint: string; loading: boolean; error: string | null }>({
    text: '', fingerprint: '', loading: false, error: null,
  });

  const load = useCallback(async () => {
    if (!supported) return;
    setStatus('loading');
    try {
      const list = await MCPAPI.getServers();
      if (!scope.isCurrent()) return;
      setServers(Array.isArray(list) ? list : []);
      setStatus('ready');
    } catch {
      if (scope.isCurrent()) setStatus('error');
    }
  }, [scope, supported]);

  useEffect(() => { void load(); }, [load]);

  const runAction = useCallback(async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
      await load();
      notification.success(copy.actionDone);
    } catch (error) {
      notification.error(error instanceof Error ? error.message : copy.actionFailed);
    } finally {
      setBusy(false);
    }
  }, [copy.actionDone, copy.actionFailed, load, notification]);

  const loadJson = useCallback(async () => {
    setJsonState(prev => ({ ...prev, loading: true, error: null }));
    try {
      const res = await MCPAPI.loadMCPJsonConfig();
      setJsonState({ text: res.jsonConfig, fingerprint: res.fingerprint, loading: false, error: null });
      return res;
    } catch (error) {
      setJsonState(prev => ({ ...prev, loading: false, error: error instanceof Error ? error.message : copy.loadFailed }));
      return null;
    }
  }, [copy.loadFailed]);

  const openAddOrEdit = async (serverId?: string) => {
    if (editorLoad.loading) return;
    setEditorLoad({ loading: true, error: null, serverId });
    const res = await loadJson();
    if (!res) {
      setEditorLoad({ loading: false, error: copy.loadFailed, serverId });
      return;
    }
    setEditorLoad({ loading: false, error: null });
    setEditor({ mode: serverId ? 'edit' : 'new', serverId, jsonConfig: res.jsonConfig, fingerprint: res.fingerprint });
  };

  const openJsonModal = () => {
    setJsonOpen(true);
    void loadJson();
  };

  const saveJson = async (nextText: string, fp = jsonState.fingerprint): Promise<boolean> => {
    const parsed = JSON.parse(nextText);
    const check = validateMcpJsonSchema(parsed, t);
    if (!check.valid) throw new Error(check.error);
    await MCPAPI.saveMCPJsonConfig(nextText, fp);
    await load();
    notification.success(copy.actionDone);
    return true;
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return servers.filter(server => {
      const dot = serverDotState(server);
      if (filter === 'running' && dot !== 'running') return false;
      if (filter === 'attention' && dot !== 'attention' && dot !== 'error') return false;
      if (filter === 'stopped' && dot !== 'stopped') return false;
      if (!q) return true;
      return `${server.id} ${server.name} ${server.transport} ${server.url ?? ''} ${server.command ?? ''}`.toLowerCase().includes(q);
    });
  }, [filter, query, servers]);

  const activeServer = selectedId ? servers.find(item => item.id === selectedId) : undefined;
  const filters: readonly { id: Filter; label: string }[] = [
    { id: 'all', label: copy.all },
    { id: 'running', label: copy.running },
    { id: 'attention', label: copy.attention },
    { id: 'stopped', label: copy.stopped },
  ];

  const modals = (
    <>
      {editor && (
        <MCPServerConfigDialog
          session={editor}
          saving={busy}
          onSave={async (jsonConfig, fingerprint) => {
            try { return await saveJson(jsonConfig, fingerprint); }
            catch (error) { notification.error(error instanceof Error ? error.message : copy.actionFailed); return false; }
          }}
          onClose={() => setEditor(null)}
        />
      )}
      <SharedJsonConfigModal
        open={jsonOpen}
        draftScope={{ pageId: 'tools.mcp' }}
        title={copy.advancedJson}
        description="mcpServers JSON"
        initialValue={jsonState.text}
        loading={jsonState.loading}
        loadingLabel={copy.loading}
        loadError={jsonState.error}
        saveLabel={copy.save}
        saveFailedLabel={copy.actionFailed}
        cancelLabel={copy.cancel}
        formatLabel="Format"
        revertLabel="Revert"
        retryLabel={copy.retry}
        placeholder={'{\n  "mcpServers": {}\n}'}
        validateParsed={parsed => validateMcpJsonSchema(parsed, t)}
        onSave={next => saveJson(next)}
        onClose={() => setJsonOpen(false)}
        onRetryLoad={() => void loadJson()}
        testIdPrefix="mcp-json"
      />
    </>
  );

  if (activeServer) {
    return (
      <SettingsSubPage parent="MCP" onBack={backToList}>
        <div className="sv-sheet" data-openbitfun-scene="settings" data-openbitfun-part="content">
          {editorLoad.error && (
            <div role="alert" style={{ marginBottom: 12 }}>
              <ConfigRetryState message={editorLoad.error} retryLabel={copy.retry} onRetry={() => void openAddOrEdit(editorLoad.serverId)} />
            </div>
          )}
          <McpServerDetailSubPage
            server={activeServer}
            busy={busy || editorLoad.loading}
            onAction={runAction}
            onEdit={() => void openAddOrEdit(activeServer.id)}
            onDeleted={backToList}
          />
        </div>
        {modals}
      </SettingsSubPage>
    );
  }

  return (
    <div className="sv-sheet" data-settings-v2-page="mcp" data-testid="mcp-settings-v2"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader
        title="MCP"
        description={supported ? copy.serversCount(servers.length) : copy.desktopOnly}
        actions={supported && (
          <div className="sv-tools-actions" data-openbitfun-scene="settings" data-openbitfun-part="header">
            <Button size="sm" variant="outline" leadingIcon={<RefreshCw size={13} />} disabled={busy || editorLoad.loading} onClick={() => void load()}>
              {copy.refresh}
            </Button>
            <Button size="sm" variant="outline" leadingIcon={<Code2 size={13} />} disabled={editorLoad.loading} onClick={openJsonModal}>
              {copy.advancedJson}
            </Button>
            <Button size="sm" variant="primary" leadingIcon={<Plus size={13} />} loading={editorLoad.loading} disabled={editorLoad.loading} onClick={() => void openAddOrEdit()}>
              {copy.addServer}
            </Button>
          </div>
        )}
      />

      {editorLoad.error && (
        <div role="alert" style={{ marginBottom: 12 }}>
          <ConfigRetryState message={editorLoad.error} retryLabel={copy.retry} onRetry={() => void openAddOrEdit(editorLoad.serverId)} />
        </div>
      )}

      {!supported ? (
        <div className="sv-tools-empty">{copy.desktopOnly}</div>
      ) : status === 'loading' ? (
        <ConfigLoadingState label={copy.loading} rows={4} />
      ) : status === 'error' ? (
        <ConfigRetryState message={copy.loadFailed} retryLabel={copy.retry} onRetry={() => void load()} />
      ) : (
        <>
          <div className="sv-tools-toolbar" data-openbitfun-scene="settings" data-openbitfun-part="header">
            <SearchField size="sm" className="sv-tools-toolbar__search" value={query} onValueChange={setQuery}
              placeholder={copy.searchServers} aria-label={copy.searchServers} />
          </div>
          <div className="sv-tools-filters" role="group" data-openbitfun-scene="settings" data-openbitfun-part="group">
            {filters.map(item => (
              <button key={item.id} type="button" className="sv-tools-filter" aria-pressed={filter === item.id}
                onClick={() => setFilter(item.id)}>
                {item.label}
              </button>
            ))}
          </div>
          <SettingsRowGroup count={filtered.length}>
            {filtered.length === 0 ? (
              <div className="sv-tools-empty">{copy.emptyServers}</div>
            ) : filtered.map(server => {
              const dot = serverDotState(server);
              return (
                <div key={server.id} className="sv-tools-row" data-testid="mcp-server-row"
                  data-openbitfun-scene="settings" data-openbitfun-part="row">
                  <SettingsDrillRow
                    id={`mcp.${server.id}`}
                    title={server.name || server.id}
                    summary={server.url || server.command || server.transport}
                    icon={<Plug size={16} aria-hidden="true" />}
                    status={
                      <span className="sv-tools-actions" data-openbitfun-scene="settings" data-openbitfun-part="drillRow">
                        <span className="sv-tools-dot" data-state={dot} />
                        <StatusPill tone="neutral">{server.transport || server.serverType}</StatusPill>
                      </span>
                    }
                    onClick={() => openServer(server.id)}
                  />
                  <Switch aria-label={server.name || server.id} checked={server.enabled} disabled={busy}
                    onChange={e => void runAction(async () => {
                      if (e.target.checked) await MCPAPI.enableServer(server.id);
                      else await MCPAPI.stopServer(server.id);
                    })} />
                </div>
              );
            })}
          </SettingsRowGroup>
        </>
      )}
      {modals}
    </div>
  );
}
