import React, { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogHeading,
  DialogTitle,
  Icon,
  IconButton,
  Input,
  SearchField,
  SegmentedControl,
  StatusPill,
  Tooltip,
  captureConfirmationAnchor,
} from '@openbitfun/ui';
import { ToolProcessingDots } from '@openbitfun/ui/flow-chat';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  FileJson,
  KeyRound,
  MinusCircle,
  Play,
  Square,
} from 'lucide-react';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import {
  ConfigLoadingState,
  ConfigPageContent,
  ConfigPageHeader,
  ConfigPageLayout,
  ConfigPageSection,
} from '@/infrastructure/config/components/common';
import {
  MCPServerConfigDialog,
  type McpEditorSession,
} from '@/infrastructure/config/components/MCPServerConfigDialog';
import { parseMcpConfigDocument } from '@/infrastructure/config/components/mcpConfigForm';
import { getEcosystemSourceLabel } from '@/infrastructure/config/skillSourcePresentation';
import {
  MCPAPI,
  type MCPPrompt,
  type MCPRemoteOAuthSessionSnapshot,
  type MCPResource,
  type MCPServerInfo,
} from '@/infrastructure/api/service-api/MCPAPI';
import { systemAPI } from '@/infrastructure/api/service-api/SystemAPI';
import { globalEventBus } from '@/infrastructure/event-bus';
import { MCP_CONFIG_CHANGED, type MCPConfigChanged } from '@/infrastructure/mcp/configEvents';
import { isLocalSurface } from '@/infrastructure/peer-device/deviceSurface';
import { usePeerDeviceModeOptional } from '@/infrastructure/peer-device/peerDeviceContextState';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { useNotification } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import { useSettingsSectionAnchor } from '../shared/useSettingsSectionAnchor';
import {
  SharedJsonConfigModal,
  type SharedJsonConfigValidationResult,
} from './SharedJsonConfigModal';
import './McpSettingsPage.scss';

const LazyWebSearchSettingsSection = lazy(() =>
  import('./WebSearchSettingsPage').then((mod) => ({ default: mod.WebSearchSettingsSection })),
);
const LazyModulesPanelsSection = lazy(() =>
  import('./ModulesPanelsSettingsPage').then((mod) => ({ default: mod.ModulesPanelsSection })),
);

const log = createLogger('McpSettingsPage');

type MCPServerLifecycleAction = 'start' | 'stop' | 'restart';

interface ServerCapabilitiesSnapshot {
  loading: boolean;
  resources: MCPResource[];
  prompts: MCPPrompt[];
  loaded: boolean;
}

const LOAD_SERVERS_TIMEOUT_MS = 15_000;

export function validateMcpJsonSchema(
  parsed: unknown,
  tMcp: (key: string, options?: Record<string, unknown>) => string,
): SharedJsonConfigValidationResult {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, error: tMcp('errors.mcpServersRequired') };
  }

  const record = parsed as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, 'mcpServers')) {
    return { valid: false, error: tMcp('errors.mcpServersRequired') };
  }

  const servers = record.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    return { valid: false, error: tMcp('errors.mcpServersMustBeObject') };
  }

  for (const [serverId, entry] of Object.entries(servers as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { valid: false, error: `Server '${serverId}' config must be an object.` };
    }
    const obj = entry as Record<string, unknown>;
    const hasCommand = typeof obj.command === 'string' && obj.command.trim().length > 0;
    const hasUrl = typeof obj.url === 'string' && obj.url.trim().length > 0;

    if (hasCommand && hasUrl) {
      return {
        valid: false,
        error: `Server '${serverId}' must not set both 'command' and 'url' fields.`,
      };
    }
    if (!hasCommand && !hasUrl) {
      return {
        valid: false,
        error: `Server '${serverId}' must provide either 'command' (stdio) or 'url' (streamable-http).`,
      };
    }
    if (obj.args !== undefined && !Array.isArray(obj.args)) {
      return { valid: false, error: `Server '${serverId}' 'args' field must be an array.` };
    }
    if (obj.env !== undefined && (!obj.env || typeof obj.env !== 'object' || Array.isArray(obj.env))) {
      return { valid: false, error: `Server '${serverId}' 'env' field must be an object.` };
    }
    if (
      obj.headers !== undefined &&
      (!obj.headers || typeof obj.headers !== 'object' || Array.isArray(obj.headers))
    ) {
      return { valid: false, error: `Server '${serverId}' 'headers' field must be an object.` };
    }
  }

  return { valid: true };
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isLikelyRemoteAuthError(error: unknown): boolean {
  const message = getErrorMessage(error).toLowerCase();
  return [
    'auth required',
    'authorization required',
    'authorization failed',
    'authorization forbidden',
    'authentication required',
    'www-authenticate',
    'invalid_token',
    'insufficient_scope',
    're-authorize',
    'status code: 401',
    'status code: 403',
    'http 401',
    'http 403',
    'unauthorized',
    'forbidden',
  ].some((pattern) => message.includes(pattern));
}

const McpSettingsPage: React.FC = () => {
  const { t: tPage } = useTranslation('settings/mcp-tools');
  const { t: tMcp } = useTranslation('settings/mcp');
  const { t: tSettings } = useTranslation('settings');
  const notification = useNotification();
  const peerDevice = usePeerDeviceModeOptional();
  const remoteConnectionActive = peerDevice?.peerMode.active === true;
  const desktopConfigAvailable = isDesktopRuntime() && !remoteConnectionActive;

  const oauthPollTimerRef = useRef<number | null>(null);
  const authGenerationRef = useRef(0);
  const startingOAuthServerRef = useRef<string | null>(null);
  const serverLoadRequestIdRef = useRef(0);
  const jsonLoadRequestIdRef = useRef(0);
  const serverLifecycleActionsRef = useRef(new Map<string, MCPServerLifecycleAction>());
  const capabilityRef = useRef({ available: desktopConfigAvailable, epoch: 0 });
  const mcpSavingRef = useRef(false);

  const [cachedServers] = useState(() =>
    desktopConfigAvailable ? MCPAPI.getCachedServers() : undefined,
  );
  const hasLoadedServersRef = useRef(cachedServers !== undefined);
  const [servers, setServers] = useState<MCPServerInfo[]>(cachedServers ?? []);
  const [mcpLoading, setMcpLoading] = useState(true);
  const [serverLoadFailed, setServerLoadFailed] = useState(false);

  const [expandedServerIds, setExpandedServerIds] = useState<Set<string>>(() => new Set());
  const [capabilitiesByServer, setCapabilitiesByServer] = useState<
    Record<string, ServerCapabilitiesSnapshot>
  >({});

  const [jsonModalOpen, setJsonModalOpen] = useState(false);
  const [jsonSavedConfig, setJsonSavedConfig] = useState('');
  const [jsonConfigFingerprint, setJsonConfigFingerprint] = useState('');
  const [jsonLoading, setJsonLoading] = useState(true);
  const [jsonLoadFailed, setJsonLoadFailed] = useState(false);
  const [jsonDirty, setJsonDirty] = useState(false);

  const [serverEditor, setServerEditor] = useState<McpEditorSession | null>(null);
  const [mcpSaving, setMcpSaving] = useState(false);
  const [serverLifecycleActions, setServerLifecycleActions] = useState<
    Record<string, MCPServerLifecycleAction>
  >({});

  const [authDialogServer, setAuthDialogServer] = useState<MCPServerInfo | null>(null);
  const [authDialogOpen, setAuthDialogOpen] = useState(false);
  const [serverQuery, setServerQuery] = useState('');
  const [serverFilter, setServerFilter] = useState<'all' | 'running' | 'attention' | 'stopped'>('all');
  const [authValue, setAuthValue] = useState('');
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [oauthSession, setOauthSession] = useState<MCPRemoteOAuthSessionSnapshot | null>(null);
  const [oauthStarting, setOauthStarting] = useState(false);
  const [oauthCancelling, setOauthCancelling] = useState(false);

  const editableConfig = useMemo(() => {
    try {
      return parseMcpConfigDocument(jsonSavedConfig);
    } catch {
      return null;
    }
  }, [jsonSavedConfig]);

  const canEditConfig =
    !jsonLoading && !jsonLoadFailed && !mcpSaving && Boolean(jsonConfigFingerprint) && editableConfig !== null;

  const invalidateAuthRequest = useCallback(() => {
    if (oauthPollTimerRef.current !== null) {
      window.clearTimeout(oauthPollTimerRef.current);
      oauthPollTimerRef.current = null;
    }
    startingOAuthServerRef.current = null;
    return ++authGenerationRef.current;
  }, []);

  useLayoutEffect(() => {
    capabilityRef.current.available = desktopConfigAvailable;
    return () => {
      capabilityRef.current = { available: false, epoch: capabilityRef.current.epoch + 1 };
      invalidateAuthRequest();
    };
  }, [desktopConfigAvailable, invalidateAuthRequest]);

  const currentCapabilityEpoch = useCallback(
    (): number | null => (capabilityRef.current.available ? capabilityRef.current.epoch : null),
    [],
  );
  const capabilityIsCurrent = useCallback(
    (epoch: number): boolean =>
      capabilityRef.current.available && capabilityRef.current.epoch === epoch,
    [],
  );

  // Every dialog operation owns its continuations, including reads for the same server.
  const beginAuthRequest = (capabilityEpoch: number) => {
    const generation = invalidateAuthRequest();
    return () => authGenerationRef.current === generation && capabilityIsCurrent(capabilityEpoch);
  };

  const closeAuthDialog = useCallback(() => {
    invalidateAuthRequest();
    setAuthDialogOpen(false);
    setAuthValue('');
    setAuthSubmitting(false);
    setOauthStarting(false);
    setOauthCancelling(false);
  }, [invalidateAuthRequest]);

  const serverActionPending = (serverId: string) =>
    startingOAuthServerRef.current === serverId || serverLifecycleActionsRef.current.has(serverId);

  const beginServerLifecycleAction = (
    serverId: string,
    action: MCPServerLifecycleAction,
  ): boolean => {
    if (serverActionPending(serverId)) return false;
    serverLifecycleActionsRef.current.set(serverId, action);
    setServerLifecycleActions((current) => ({ ...current, [serverId]: action }));
    return true;
  };

  const endServerLifecycleAction = (serverId: string, action: MCPServerLifecycleAction) => {
    if (serverLifecycleActionsRef.current.get(serverId) !== action) return;
    serverLifecycleActionsRef.current.delete(serverId);
    setServerLifecycleActions((current) => {
      const next = { ...current };
      delete next[serverId];
      return next;
    });
  };

  const loadServers = useCallback(async (): Promise<boolean> => {
    const capabilityEpoch = currentCapabilityEpoch();
    if (capabilityEpoch === null) return false;
    const requestId = ++serverLoadRequestIdRef.current;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      setMcpLoading(true);
      const serverList = await Promise.race([
        MCPAPI.getServers(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error('MCP servers load timed out')),
            LOAD_SERVERS_TIMEOUT_MS,
          );
        }),
      ]);
      if (requestId !== serverLoadRequestIdRef.current || !capabilityIsCurrent(capabilityEpoch)) {
        return false;
      }
      setServers(serverList);
      hasLoadedServersRef.current = true;
      setServerLoadFailed(false);
      return true;
    } catch (error) {
      if (requestId !== serverLoadRequestIdRef.current || !capabilityIsCurrent(capabilityEpoch)) {
        return false;
      }
      log.error('Failed to load MCP servers', error);
      setServerLoadFailed(true);
      return false;
    } finally {
      clearTimeout(timeout);
      if (requestId === serverLoadRequestIdRef.current && capabilityIsCurrent(capabilityEpoch)) {
        setMcpLoading(false);
      }
    }
  }, [capabilityIsCurrent, currentCapabilityEpoch]);

  const loadJsonConfig = useCallback(async (): Promise<boolean> => {
    const capabilityEpoch = currentCapabilityEpoch();
    if (capabilityEpoch === null) return false;
    const requestId = ++jsonLoadRequestIdRef.current;
    setJsonLoading(true);
    setJsonLoadFailed(false);
    try {
      const config = await MCPAPI.loadMCPJsonConfig();
      if (requestId !== jsonLoadRequestIdRef.current || !capabilityIsCurrent(capabilityEpoch)) {
        return false;
      }
      setJsonSavedConfig(config.jsonConfig);
      setJsonConfigFingerprint(config.fingerprint);
      setJsonLoadFailed(false);
      return true;
    } catch (error) {
      if (requestId !== jsonLoadRequestIdRef.current || !capabilityIsCurrent(capabilityEpoch)) {
        return false;
      }
      log.error('Failed to load MCP JSON configuration', error);
      setJsonLoadFailed(true);
      return false;
    } finally {
      if (requestId === jsonLoadRequestIdRef.current && capabilityIsCurrent(capabilityEpoch)) {
        setJsonLoading(false);
      }
    }
  }, [capabilityIsCurrent, currentCapabilityEpoch]);

  useEffect(() => {
    serverLoadRequestIdRef.current += 1;
    jsonLoadRequestIdRef.current += 1;
    if (!desktopConfigAvailable) {
      serverLifecycleActionsRef.current.clear();
      setServerLifecycleActions({});
      setServers([]);
      hasLoadedServersRef.current = false;
      setMcpLoading(false);
      setServerLoadFailed(false);
      setJsonModalOpen(false);
      setServerEditor(null);
      setJsonConfigFingerprint('');
      setJsonLoading(false);
      setJsonLoadFailed(false);
      setAuthDialogServer(null);
      closeAuthDialog();
      return;
    }
    void loadServers();
    void loadJsonConfig();
  }, [desktopConfigAvailable, loadJsonConfig, loadServers, closeAuthDialog]);

  useEffect(() => {
    if (!desktopConfigAvailable) return;
    return globalEventBus.on<MCPConfigChanged>(MCP_CONFIG_CHANGED, ({ surfaceId }) => {
      if (!isLocalSurface(surfaceId)) return;
      void loadServers();
      if (!jsonDirty && !serverEditor && !mcpSavingRef.current) {
        void loadJsonConfig();
      }
    });
  }, [desktopConfigAvailable, jsonDirty, serverEditor, loadJsonConfig, loadServers]);

  useEffect(() => {
    if (!desktopConfigAvailable || mcpLoading) return;
    const hasPendingAutoStart = servers.some((server) => {
      if (!server.enabled || !server.autoStart) return false;
      const status = server.status.trim().toLowerCase();
      return ['uninitialized', 'starting', 'reconnecting', 'stopping'].includes(status);
    });
    if (!hasPendingAutoStart) return;

    const timer = window.setTimeout(() => {
      void loadServers();
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [desktopConfigAvailable, loadServers, mcpLoading, servers]);

  const loadServerCapabilities = useCallback(async (server: MCPServerInfo) => {
    const status = server.status.toLowerCase();
    if (!status.includes('healthy') && !status.includes('connected')) {
      return;
    }
    setCapabilitiesByServer((prev) => ({
      ...prev,
      [server.id]: {
        loading: true,
        resources: prev[server.id]?.resources ?? [],
        prompts: prev[server.id]?.prompts ?? [],
        loaded: prev[server.id]?.loaded ?? false,
      },
    }));
    try {
      const [resources, prompts] = await Promise.all([
        typeof MCPAPI.listResources === 'function'
          ? MCPAPI.listResources({ serverId: server.id }).catch(() => [] as MCPResource[])
          : Promise.resolve([] as MCPResource[]),
        typeof MCPAPI.listPrompts === 'function'
          ? MCPAPI.listPrompts({ serverId: server.id }).catch(() => [] as MCPPrompt[])
          : Promise.resolve([] as MCPPrompt[]),
      ]);
      setCapabilitiesByServer((prev) => ({
        ...prev,
        [server.id]: {
          loading: false,
          resources: Array.isArray(resources) ? resources : [],
          prompts: Array.isArray(prompts) ? prompts : [],
          loaded: true,
        },
      }));
    } catch {
      setCapabilitiesByServer((prev) => ({
        ...prev,
        [server.id]: {
          loading: false,
          resources: [],
          prompts: [],
          loaded: true,
        },
      }));
    }
  }, []);

  const toggleExpanded = useCallback(
    (server: MCPServerInfo) => {
      setExpandedServerIds((prev) => {
        const next = new Set(prev);
        if (next.has(server.id)) {
          next.delete(server.id);
        } else {
          next.add(server.id);
          void loadServerCapabilities(server);
        }
        return next;
      });
    },
    [loadServerCapabilities],
  );

  const persistJsonConfig = async (nextJson: string, fingerprint: string): Promise<boolean> => {
    const capabilityEpoch = currentCapabilityEpoch();
    if (capabilityEpoch === null || mcpSavingRef.current) return false;

    let parsedConfig: unknown;
    try {
      parsedConfig = JSON.parse(nextJson);
    } catch (parseError) {
      throw new Error(
        tMcp('errors.jsonParseError', {
          message: parseError instanceof Error ? parseError.message : 'Invalid JSON',
        }),
      );
    }

    const schemaResult = validateMcpJsonSchema(parsedConfig, tMcp);
    if (!schemaResult.valid) {
      throw new Error(schemaResult.error || tMcp('errors.serverConfigError'));
    }

    if (!fingerprint) {
      throw new Error('MCP configuration snapshot is unavailable; reload before saving');
    }

    mcpSavingRef.current = true;
    setMcpSaving(true);
    try {
      const result = await MCPAPI.saveMCPJsonConfig(nextJson, fingerprint);
      if (!capabilityIsCurrent(capabilityEpoch)) return false;

      setJsonSavedConfig(nextJson);
      setJsonConfigFingerprint('');

      // If the user cleared mcpServers (deleted the last entry), reflect empty list immediately
      // before the async getServers() round-trip settles.
      const savedServers = (parsedConfig as { mcpServers?: Record<string, unknown> }).mcpServers;
      if (savedServers && Object.keys(savedServers).length === 0) {
        setServers([]);
        setExpandedServerIds(new Set());
      }

      if (result.runtimeApplied) {
        notification.success(tMcp('messages.saveSuccess'), {
          title: tMcp('notifications.saveSuccess'),
          duration: 3000,
        });
      } else {
        notification.warning(tMcp('messages.partialStartFailed'), {
          title: tMcp('messages.saveSuccess'),
          duration: 10000,
        });
      }

      setServerEditor(null);
      await loadServers();
      if (capabilityIsCurrent(capabilityEpoch)) {
        await loadJsonConfig();
      }
      return true;
    } finally {
      mcpSavingRef.current = false;
      setMcpSaving(false);
    }
  };

  const handleSaveFromModal = async (nextJson: string): Promise<boolean> => {
    return persistJsonConfig(nextJson, jsonConfigFingerprint);
  };

  const handleSaveFromVisualDialog = async (
    nextJson: string,
    fingerprint: string,
  ): Promise<boolean> => {
    try {
      return await persistJsonConfig(nextJson, fingerprint);
    } catch (error) {
      notification.error(getErrorMessage(error), {
        title: tMcp('notifications.saveFailed'),
        duration: 8000,
      });
      return false;
    }
  };

  // Schedule the next poll only after the previous read settles. A slow host
  // cannot deliver an older snapshot after a terminal result for this request.
  const pollOAuthSession = (serverId: string, isCurrent: () => boolean) => {
    if (!isCurrent()) return;
    oauthPollTimerRef.current = window.setTimeout(async () => {
      if (!isCurrent()) return;
      oauthPollTimerRef.current = null;
      try {
        const session = await MCPAPI.getRemoteOAuthSession({ serverId });
        if (!isCurrent()) return;
        setOauthSession(session);
        switch (session?.status) {
          case 'authorized':
            notification.success(session.message || tMcp('messages.remoteOAuthAuthorized', { serverId }), {
              title: tMcp('notifications.saveSuccess'),
              duration: 4000,
            });
            await loadServers();
            if (isCurrent()) closeAuthDialog();
            break;
          case 'failed':
            notification.error(session.message || tMcp('messages.remoteOAuthFailed', { serverId }), {
              title: tMcp('notifications.operationFailed'),
              duration: 6000,
            });
            break;
          case 'cancelled':
            break;
          default:
            pollOAuthSession(serverId, isCurrent);
        }
      } catch (error) {
        if (!isCurrent()) return;
        notification.error(getErrorMessage(error), {
          title: tMcp('notifications.operationFailed'),
          duration: 5000,
        });
      }
    }, 1000);
  };

  const isCommandDrivenServer = (server: MCPServerInfo) =>
    server.transport.toLowerCase() === 'stdio';
  const isRemoteServer = (server: MCPServerInfo) =>
    server.serverType.toLowerCase().includes('remote');
  const canStartServer = (server: MCPServerInfo) => {
    if (server.startSupported === false) return false;
    if (!isCommandDrivenServer(server)) return true;
    return server.commandAvailable !== false;
  };
  const isStopped = (status: string) => {
    const s = status.toLowerCase();
    return (
      s.includes('uninitialized') ||
      s.includes('stopped') ||
      s.includes('failed') ||
      s.includes('auth')
    );
  };
  const isNeedsAuth = (status: string) => status.trim().toLowerCase().includes('auth');

  function getStartDisabledReasonLabel(server: MCPServerInfo): string {
    if (server.transport.toLowerCase() === 'sse' && server.startSupported === false) {
      return tMcp('server.runtime.unsupportedRemoteSse');
    }
    return server.startDisabledReason || '';
  }

  function handleOpenAuthDialog(server: MCPServerInfo, loadExistingOAuthSession = true) {
    const capabilityEpoch = currentCapabilityEpoch();
    if (capabilityEpoch === null) return;
    const isCurrent = beginAuthRequest(capabilityEpoch);
    setAuthDialogServer(server);
    setAuthSubmitting(false);
    setAuthDialogOpen(true);
    setAuthValue('');
    setOauthSession(null);
    setOauthStarting(false);
    setOauthCancelling(false);

    if (server.oauthEnabled && loadExistingOAuthSession) {
      void (async () => {
        try {
          const session = await MCPAPI.getRemoteOAuthSession({ serverId: server.id });
          if (!isCurrent()) return;
          setOauthSession(session);
          if (session && !['authorized', 'failed', 'cancelled'].includes(session.status)) {
            pollOAuthSession(server.id, isCurrent);
          }
        } catch (error) {
          if (!isCurrent()) return;
          log.warn('Failed to load remote OAuth session', { serverId: server.id, error });
        }
      })();
    }
  }

  async function startRemoteOAuthFlow(server: MCPServerInfo) {
    const capabilityEpoch = currentCapabilityEpoch();
    if (capabilityEpoch === null) return;
    if (serverActionPending(server.id)) return;
    const isCurrent = beginAuthRequest(capabilityEpoch);
    startingOAuthServerRef.current = server.id;
    setOauthStarting(true);
    try {
      const session = await MCPAPI.startRemoteOAuth({ serverId: server.id });
      if (!isCurrent()) return;
      setOauthSession(session);
      if (session.authorizationUrl) {
        await systemAPI.openExternal(session.authorizationUrl);
        if (!isCurrent()) return;
      }
      pollOAuthSession(server.id, isCurrent);
      notification.success(
        session.message || tMcp('messages.remoteOAuthStarted', { serverId: server.id }),
        { title: tMcp('notifications.startSuccess'), duration: 3000 },
      );
    } catch (error) {
      if (!isCurrent()) return;
      const msg = getErrorMessage(error);
      setOauthSession({
        serverId: server.id,
        status: 'failed',
        message: msg,
      });
      notification.error(msg, {
        title: tMcp('notifications.operationFailed'),
        duration: 8000,
      });
    } finally {
      if (isCurrent()) {
        startingOAuthServerRef.current = null;
        setOauthStarting(false);
      }
    }
  }

  const handleCloseAuthDialog = () => {
    if (!authDialogOpen || authSubmitting || oauthCancelling) return;
    const capabilityEpoch = currentCapabilityEpoch();
    if (capabilityEpoch === null) {
      closeAuthDialog();
      return;
    }

    if (
      authDialogServer &&
      oauthSession &&
      !['authorized', 'failed', 'cancelled'].includes(oauthSession.status)
    ) {
      const isCurrent = beginAuthRequest(capabilityEpoch);
      setOauthCancelling(true);
      void (async () => {
        try {
          await MCPAPI.cancelRemoteOAuth({ serverId: authDialogServer.id });
        } catch (error) {
          if (!isCurrent()) return;
          log.warn('Failed to cancel remote OAuth session', {
            serverId: authDialogServer.id,
            error,
          });
        } finally {
          if (isCurrent()) {
            setOauthCancelling(false);
            closeAuthDialog();
          }
        }
      })();
      return;
    }

    closeAuthDialog();
  };

  const handleSaveRemoteAuth = async () => {
    if (!authDialogOpen || !authDialogServer || authSubmitting) return;
    const capabilityEpoch = currentCapabilityEpoch();
    if (capabilityEpoch === null) return;

    const trimmed = authValue.trim();
    if (!trimmed) {
      notification.warning(tMcp('messages.remoteAuthRequired'), {
        title: tMcp('notifications.operationFailed'),
        duration: 5000,
      });
      return;
    }

    const isCurrent = beginAuthRequest(capabilityEpoch);
    setAuthSubmitting(true);
    try {
      await MCPAPI.updateRemoteAuth({
        serverId: authDialogServer.id,
        authorizationValue: trimmed,
      });
      if (!isCurrent()) return;
      notification.success(
        tMcp('messages.remoteAuthUpdated', { serverId: authDialogServer.id }),
        { title: tMcp('notifications.saveSuccess'), duration: 3000 },
      );
      closeAuthDialog();
      await loadServers();
    } catch (error) {
      if (!isCurrent()) return;
      notification.error(getErrorMessage(error), {
        title: tMcp('notifications.saveFailed'),
        duration: 8000,
      });
    } finally {
      if (isCurrent()) {
        setAuthSubmitting(false);
      }
    }
  };

  const handleStartServer = async (server: MCPServerInfo) => {
    const capabilityEpoch = currentCapabilityEpoch();
    if (capabilityEpoch === null) return;
    if (!canStartServer(server)) {
      notification.warning(
        server.startDisabledReason
          ? getStartDisabledReasonLabel(server)
          : tMcp('messages.commandUnavailable', { serverId: server.id }),
        { title: tMcp('notifications.startFailed'), duration: 5000 },
      );
      return;
    }

    if (isRemoteServer(server) && server.oauthEnabled === true && server.authConfigured === false) {
      if (serverActionPending(server.id)) return;
      handleOpenAuthDialog(server, false);
      void startRemoteOAuthFlow(server);
      return;
    }

    const authGeneration = authGenerationRef.current;
    let shouldStartOAuth = false;
    if (!beginServerLifecycleAction(server.id, 'start')) return;
    try {
      if (!server.enabled) {
        const result = await MCPAPI.enableServer(server.id);
        if (!capabilityIsCurrent(capabilityEpoch)) return;
        if (!result.runtimeApplied) {
          notification.warning(tMcp('messages.partialStartFailed'));
          await loadServers();
          return;
        }
      }
      await MCPAPI.startServer(server.id);
      if (!capabilityIsCurrent(capabilityEpoch)) return;
      notification.success(tMcp('messages.startSuccess', { serverId: server.id }), {
        title: tMcp('notifications.startSuccess'),
        duration: 3000,
      });
      await loadServers();
    } catch (error) {
      if (!capabilityIsCurrent(capabilityEpoch)) return;
      if (isRemoteServer(server) && isLikelyRemoteAuthError(error)) {
        if (authGeneration !== authGenerationRef.current) return;
        handleOpenAuthDialog(server, false);
        shouldStartOAuth = server.oauthEnabled === true;
      } else {
        notification.error(
          `${tMcp('messages.startFailed', { serverId: server.id })}: ${getErrorMessage(error)}`,
          { title: tMcp('notifications.startFailed'), duration: 5000 },
        );
      }
    } finally {
      if (capabilityIsCurrent(capabilityEpoch)) endServerLifecycleAction(server.id, 'start');
    }
    if (shouldStartOAuth && capabilityIsCurrent(capabilityEpoch)) {
      void startRemoteOAuthFlow(server);
    }
  };

  const handleStopServer = async (serverId: string) => {
    const capabilityEpoch = currentCapabilityEpoch();
    if (capabilityEpoch === null) return;
    if (!beginServerLifecycleAction(serverId, 'stop')) return;
    try {
      await MCPAPI.stopServer(serverId);
      if (!capabilityIsCurrent(capabilityEpoch)) return;
      notification.success(tMcp('messages.stopSuccess', { serverId }), {
        title: tMcp('notifications.stopSuccess'),
        duration: 3000,
      });
      await loadServers();
    } catch (error) {
      if (!capabilityIsCurrent(capabilityEpoch)) return;
      notification.error(
        `${tMcp('messages.stopFailed', { serverId })}: ${getErrorMessage(error)}`,
        { title: tMcp('notifications.stopFailed'), duration: 5000 },
      );
    } finally {
      endServerLifecycleAction(serverId, 'stop');
    }
  };

  const handleRestartServer = async (server: MCPServerInfo) => {
    const capabilityEpoch = currentCapabilityEpoch();
    if (capabilityEpoch === null) return;
    if (!canStartServer(server)) {
      notification.warning(
        server.startDisabledReason
          ? getStartDisabledReasonLabel(server)
          : tMcp('messages.commandUnavailable', { serverId: server.id }),
        { title: tMcp('notifications.restartFailed'), duration: 5000 },
      );
      return;
    }

    if (isRemoteServer(server) && server.oauthEnabled === true && server.authConfigured === false) {
      if (serverActionPending(server.id)) return;
      handleOpenAuthDialog(server, false);
      void startRemoteOAuthFlow(server);
      return;
    }

    const authGeneration = authGenerationRef.current;
    let shouldStartOAuth = false;
    if (!beginServerLifecycleAction(server.id, 'restart')) return;
    try {
      await MCPAPI.restartServer(server.id);
      if (!capabilityIsCurrent(capabilityEpoch)) return;
      notification.success(tMcp('messages.restartSuccess', { serverId: server.id }), {
        title: tMcp('notifications.restartSuccess'),
        duration: 3000,
      });
      await loadServers();
    } catch (error) {
      if (!capabilityIsCurrent(capabilityEpoch)) return;
      if (isRemoteServer(server) && isLikelyRemoteAuthError(error)) {
        if (authGeneration !== authGenerationRef.current) return;
        handleOpenAuthDialog(server, false);
        shouldStartOAuth = server.oauthEnabled === true;
      } else {
        notification.error(
          `${tMcp('messages.restartFailed', { serverId: server.id })}: ${getErrorMessage(error)}`,
          { title: tMcp('notifications.restartFailed'), duration: 5000 },
        );
      }
    } finally {
      if (capabilityIsCurrent(capabilityEpoch)) endServerLifecycleAction(server.id, 'restart');
    }
    if (shouldStartOAuth && capabilityIsCurrent(capabilityEpoch)) {
      void startRemoteOAuthFlow(server);
    }
  };

  const handleDeleteServer = async (server: MCPServerInfo, trigger?: HTMLElement) => {
    const capabilityEpoch = currentCapabilityEpoch();
    if (capabilityEpoch === null) return;
    const confirmed = await confirmDanger(
      tMcp('actions.delete'),
      tMcp('messages.deleteConfirm'),
      {
        anchor: captureConfirmationAnchor(trigger),
        confirmText: tMcp('actions.delete'),
        cancelText: tMcp('actions.cancel'),
      },
    );
    if (!confirmed || !capabilityIsCurrent(capabilityEpoch)) return;

    try {
      await MCPAPI.deleteServer({ serverId: server.id });
      if (!capabilityIsCurrent(capabilityEpoch)) return;
      if (authDialogServer?.id === server.id) {
        closeAuthDialog();
      }
      setServers((prev) => prev.filter((item) => item.id !== server.id));
      notification.success(tMcp('messages.deleteSuccess'), {
        title: tMcp('notifications.saveSuccess'),
        duration: 3000,
      });
      await loadServers();
      if (capabilityIsCurrent(capabilityEpoch)) {
        await loadJsonConfig();
      }
    } catch (error) {
      if (!capabilityIsCurrent(capabilityEpoch)) return;
      notification.error(
        tMcp('errors.deleteServerFailed', {
          serverId: server.id,
          message: getErrorMessage(error),
        }),
        { title: tMcp('messages.deleteFailed'), duration: 8000 },
      );
    }
  };

  const getStatusClass = (server: MCPServerInfo): string => {
    if (!server.enabled) return 'is-muted';
    const s = server.status.toLowerCase();
    if (s.includes('healthy') || s.includes('connected')) return 'is-healthy';
    if (s.includes('starting') || s.includes('reconnecting')) return 'is-pending';
    if (s.includes('failed') || s.includes('stopped') || s.includes('auth')) return 'is-error';
    return 'is-muted';
  };

  const getStatusIcon = (server: MCPServerInfo): React.ReactNode => {
    if (!server.enabled) return <MinusCircle size={10} aria-hidden="true" />;
    const s = server.status.toLowerCase();
    if (s.includes('healthy') || s.includes('connected')) return <Icon name="check-circle" size="2xs" />;
    if (s.includes('starting') || s.includes('reconnecting')) return <ToolProcessingDots size={10} />;
    if (s.includes('failed') || s.includes('stopped') || s.includes('auth')) {
      return <AlertTriangle size={10} aria-hidden="true" />;
    }
    return <MinusCircle size={10} aria-hidden="true" />;
  };

  const getServerStatusLabel = (status: string) => {
    switch (status.trim().toLowerCase()) {
      case 'uninitialized':
        return tMcp('status.uninitialized');
      case 'starting':
        return tMcp('status.starting');
      case 'connected':
        return tMcp('status.connected');
      case 'healthy':
        return tMcp('status.healthy');
      case 'needsauth':
        return tMcp('status.needsAuth');
      case 'reconnecting':
        return tMcp('status.reconnecting');
      case 'failed':
        return tMcp('status.failed');
      case 'stopping':
        return tMcp('status.stopping');
      case 'stopped':
        return tMcp('status.stopped');
      default:
        return status;
    }
  };

  const getOAuthStatusLabel = (session: MCPRemoteOAuthSessionSnapshot | null) => {
    if (!session) return tMcp('server.remoteOAuthIdle');
    switch (session.status) {
      case 'awaitingBrowser':
        return tMcp('server.remoteOAuthAwaitingBrowser');
      case 'awaitingCallback':
        return tMcp('server.remoteOAuthAwaitingCallback');
      case 'exchangingToken':
        return tMcp('server.remoteOAuthExchangingToken');
      case 'authorized':
        return tMcp('server.remoteOAuthAuthorized');
      case 'failed':
        return tMcp('server.remoteOAuthFailed');
      case 'cancelled':
        return tMcp('server.remoteOAuthCancelled');
      default:
        return session.status;
    }
  };

  const getAuthSourceLabel = (authSource?: MCPServerInfo['authSource']) => {
    if (!authSource) return '';
    switch (authSource) {
      case 'headers':
        return tMcp('server.authSource.headers');
      case 'env':
        return tMcp('server.authSource.env');
      case 'oauth':
        return tMcp('server.authSource.oauth');
      default:
        return authSource;
    }
  };

  const getRemoteAuthSummary = (server: MCPServerInfo) => {
    if (server.authConfigured) {
      if (server.authSource) {
        return tMcp('server.remoteAuthConfiguredWithSource', {
          source: getAuthSourceLabel(server.authSource),
        });
      }
      return tMcp('server.remoteAuthConfigured');
    }
    if (server.oauthEnabled) return tMcp('server.remoteOAuthReady');
    return tMcp('server.remoteAuthMissing');
  };

  const getRuntimeSourceLabel = (server: MCPServerInfo) => {
    if (!server.commandSource) return tMcp('server.runtime.unknown');
    return server.commandSource === 'managed'
      ? tMcp('server.runtime.managed')
      : tMcp('server.runtime.system');
  };

  const isOAuthFlowActive =
    !!oauthSession && !['authorized', 'failed', 'cancelled'].includes(oauthSession.status);

  const openServerEditor = (mode: McpEditorSession['mode'], serverId?: string) => {
    if (!desktopConfigAvailable || !canEditConfig) return;
    setServerEditor({
      mode,
      serverId,
      jsonConfig: jsonSavedConfig,
      fingerprint: jsonConfigFingerprint,
    });
  };

  const mcpJsonExamples = useMemo(
    () => [
      {
        title: tMcp('jsonEditor.localProcess'),
        code: `{\n  "mcpServers": {\n    "zai-mcp-server": {\n      "command": "npx",\n      "args": ["-y", "@z_ai/mcp-server"],\n      "env": { "Z_AI_API_KEY": "your_api_key" }\n    }\n  }\n}`,
      },
      {
        title: tMcp('jsonEditor.remoteService'),
        code: `{\n  "mcpServers": {\n    "remote-mcp": {\n      "url": "https://example.com/mcp",\n      "transport": "streamable-http"\n    }\n  }\n}`,
      },
    ],
    [tMcp],
  );

  const visibleServers = useMemo(() => {
    const q = serverQuery.trim().toLowerCase();
    return servers.filter((server) => {
      if (serverFilter === 'running' && (isStopped(server.status) || isNeedsAuth(server.status))) {
        return false;
      }
      if (serverFilter === 'attention' && !isNeedsAuth(server.status) && !/fail|error/i.test(server.status)) {
        return false;
      }
      if (serverFilter === 'stopped' && !isStopped(server.status)) {
        return false;
      }
      if (!q) return true;
      return (
        server.name.toLowerCase().includes(q) ||
        server.id.toLowerCase().includes(q) ||
        server.transport.toLowerCase().includes(q) ||
        (server.url ?? '').toLowerCase().includes(q) ||
        (server.command ?? '').toLowerCase().includes(q)
      );
    });
  }, [serverFilter, serverQuery, servers]);

  const serverFilterCounts = useMemo(() => {
    let running = 0;
    let attention = 0;
    let stopped = 0;
    for (const s of servers) {
      if (isNeedsAuth(s.status) || /fail|error/i.test(s.status)) attention += 1;
      if (isStopped(s.status)) stopped += 1;
      else if (!isNeedsAuth(s.status)) running += 1;
    }
    return { all: servers.length, running, attention, stopped };
  }, [servers]);

  const sectionExtra = (
    <div className="mcp-settings-page__header-actions">
      <Button
        size="sm"
        variant="primary"
        data-testid="mcp-add-server"
        disabled={!canEditConfig}
        onClick={() => openServerEditor('new')}
      >
        {tMcp('visual.addTitle')}
      </Button>
      <Button
        size="sm"
        variant="outline"
        data-testid="mcp-import-config"
        disabled={!canEditConfig}
        onClick={() => openServerEditor('import')}
      >
        {tMcp('visual.importTitle')}
      </Button>
      {serverLoadFailed && (
        <Tooltip content={tMcp('actions.refresh')}>
          <IconButton
            size="sm"
            onClick={() => void loadServers()}
            aria-label={tMcp('actions.refresh')}
            icon={<Icon name="refresh" size="md" aria-hidden="true" />}
          />
        </Tooltip>
      )}
      <Button
        data-testid="mcp-json-toggle"
        variant="outline"
        size="sm"
        leadingIcon={<FileJson size={14} aria-hidden="true" />}
        onClick={() => setJsonModalOpen(true)}
      >
        {tMcp('actions.jsonConfig')}
      </Button>
    </div>
  );

  const mcpAnchor = useSettingsSectionAnchor('mcp');

  return (
    <ConfigPageLayout
      className="mcp-settings-page"
      data-openbitfun-component="mcp-tools-config"
      data-openbitfun-part="root"
    >
      <ConfigPageHeader
        title={tSettings('navigation.pages.mcp.label', { defaultValue: tPage('title') })}
        subtitle={tSettings('navigation.pages.mcp.description', { defaultValue: '' }) || undefined}
      />

      <ConfigPageContent data-openbitfun-component="mcp-tools-config" data-openbitfun-part="content">
        <div id={mcpAnchor} />
        <ConfigPageSection
          title={tMcp('section.serverList.title')}
          extra={desktopConfigAvailable ? sectionExtra : undefined}
        >
          {!desktopConfigAvailable && (
            <div className="mcp-settings-page__empty" data-testid="mcp-management-unavailable">
              <p>
                {tMcp(
                  remoteConnectionActive
                    ? 'section.serverList.remoteUnavailable'
                    : 'section.serverList.desktopUnavailable',
                )}
              </p>
            </div>
          )}

          {desktopConfigAvailable && mcpLoading && !hasLoadedServersRef.current && (
            <ConfigLoadingState label={tMcp('loading')} variant="list" />
          )}

          {desktopConfigAvailable && !mcpLoading && serverLoadFailed && servers.length === 0 && (
            <div className="mcp-settings-page__empty" role="status">
              <p>{tMcp('section.serverList.loadFailed')}</p>
            </div>
          )}

          {desktopConfigAvailable && !mcpLoading && !serverLoadFailed && servers.length === 0 && (
            <div className="mcp-settings-page__empty" data-testid="mcp-empty-state">
              <p>{tMcp('visual.emptyHint')}</p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => openServerEditor('new')}
                disabled={!canEditConfig}
              >
                {tMcp('visual.addTitle')}
              </Button>
            </div>
          )}

          {desktopConfigAvailable && servers.length > 0 && (
            <>
              {servers.length >= 2 && (
                <div className="mcp-settings-page__toolbar" data-testid="mcp-filter-toolbar">
                  <SearchField
                    size="sm"
                    value={serverQuery}
                    onChange={(event) => setServerQuery(event.target.value)}
                    placeholder={tMcp('actions.searchPlaceholder', { defaultValue: '搜索服务名 / ID / 传输方式…' })}
                    aria-label={tMcp('actions.searchPlaceholder', { defaultValue: '搜索服务名 / ID / 传输方式…' })}
                  />
                  <SegmentedControl
                    variant="pills"
                    tone="neutral"
                    size="sm"
                    aria-label={tMcp('section.serverList.title')}
                    value={serverFilter}
                    onValueChange={(value) => setServerFilter(value as 'all' | 'running' | 'attention' | 'stopped')}
                    options={[
                      { value: 'all', label: tMcp('filter.all', { count: serverFilterCounts.all, defaultValue: `全部 (${serverFilterCounts.all})` }) },
                      { value: 'running', label: tMcp('filter.running', { count: serverFilterCounts.running, defaultValue: `运行中 (${serverFilterCounts.running})` }) },
                      ...(serverFilterCounts.attention > 0
                        ? [{ value: 'attention', label: tMcp('filter.attention', { count: serverFilterCounts.attention, defaultValue: `待处理 (${serverFilterCounts.attention})` }) }]
                        : []),
                      { value: 'stopped', label: tMcp('filter.stopped', { count: serverFilterCounts.stopped, defaultValue: `已停用 (${serverFilterCounts.stopped})` }) },
                    ]}
                  />
                </div>
              )}
              {visibleServers.length === 0 ? (
                <div className="mcp-settings-page__empty" data-testid="mcp-filter-empty">
                  <p>{tMcp('filter.noMatches', { defaultValue: '没有匹配的 MCP 服务' })}</p>
                  <Button size="sm" variant="outline" onClick={() => { setServerQuery(''); setServerFilter('all'); }}>
                    {tMcp('filter.clear', { defaultValue: '清除筛选' })}
                  </Button>
                </div>
              ) : (
                <div className="mcp-settings-page__list" data-testid="mcp-server-list">
                  {visibleServers.map((server) => {
                const isExpanded = expandedServerIds.has(server.id);
                const pendingAction = authDialogOpen && authDialogServer?.id === server.id && oauthStarting
                  ? 'authorize'
                  : serverLifecycleActions[server.id];
                const oauthPending =
                  authDialogOpen &&
                  authDialogServer?.id === server.id &&
                  oauthSession !== null &&
                  !['authorized', 'failed', 'cancelled'].includes(oauthSession.status);
                const lifecyclePending = pendingAction !== undefined || oauthPending;
                const startLabel = tMcp(server.enabled ? 'actions.start' : 'actions.enableAndStart');
                const capabilities = capabilitiesByServer[server.id];
                const isEditable =
                  editableConfig !== null &&
                  Object.prototype.hasOwnProperty.call(editableConfig.mcpServers, server.id);

                return (
                  <div
                    key={server.id}
                    className={`mcp-settings-page__item${isExpanded ? ' is-expanded' : ''}`}
                    data-testid="mcp-server-item"
                    data-server-id={server.id}
                  >
                    <div className="mcp-settings-page__row">
                      <button
                        type="button"
                        className="mcp-settings-page__row-toggle"
                        data-testid={`mcp-server-expand-${server.id}`}
                        aria-expanded={isExpanded}
                        aria-label={isExpanded ? tMcp('actions.hideDetails') : tMcp('actions.showDetails')}
                        onClick={() => toggleExpanded(server)}
                      >
                        <span className="mcp-settings-page__chevron" aria-hidden="true">
                          {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        </span>
                        <span className="mcp-settings-page__name">{server.name}</span>
                        <span className="mcp-settings-page__transport-chip">{server.transport}</span>
                        {server.importOrigin && (
                          <StatusPill tone="neutral">
                            {getEcosystemSourceLabel(server.importOrigin.sourceId ?? undefined) ||
                              tMcp('server.importedSource')}
                          </StatusPill>
                        )}
                      </button>

                      <div className="mcp-settings-page__row-meta">
                        <span
                          className={`mcp-settings-page__status-badge ${getStatusClass(server)}`}
                          data-testid={`mcp-server-status-${server.id}`}
                        >
                          {getStatusIcon(server)}
                          <span>
                            {server.enabled
                              ? getServerStatusLabel(server.status)
                              : tMcp('status.disabled')}
                          </span>
                        </span>

                        <div className="mcp-settings-page__actions">
                          {isStopped(server.status) ? (
                            <Tooltip
                              content={
                                canStartServer(server)
                                  ? startLabel
                                  : tMcp('messages.commandUnavailable', { serverId: server.id })
                              }
                            >
                              <IconButton
                                size="xs"
                                variant="primary"
                                onClick={() => void handleStartServer(server)}
                                disabled={lifecyclePending}
                                data-testid="mcp-server-start"
                                aria-label={startLabel}
                                icon={
                                  pendingAction === 'start' ? (
                                    <ToolProcessingDots size={10} />
                                  ) : (
                                    <Play size={13} />
                                  )
                                }
                              />
                            </Tooltip>
                          ) : (
                            <Tooltip content={tMcp('actions.stop')}>
                              <IconButton
                                size="xs"
                                tone="danger"
                                onClick={() => void handleStopServer(server.id)}
                                disabled={lifecyclePending}
                                data-testid="mcp-server-stop"
                                aria-label={tMcp('actions.stop')}
                                icon={
                                  pendingAction === 'stop' ? (
                                    <ToolProcessingDots size={10} />
                                  ) : (
                                    <Square size={13} />
                                  )
                                }
                              />
                            </Tooltip>
                          )}

                          <Tooltip content={tMcp('actions.restart')}>
                            <IconButton
                              size="xs"
                              onClick={() => void handleRestartServer(server)}
                              disabled={lifecyclePending}
                              data-testid="mcp-server-restart"
                              aria-label={tMcp('actions.restart')}
                              icon={
                                pendingAction === 'restart' ? (
                                  <ToolProcessingDots size={10} />
                                ) : (
                                  <Icon name="refresh" size="sm" />
                                )
                              }
                            />
                          </Tooltip>

                          {isRemoteServer(server) && (
                            <Tooltip
                              content={
                                isNeedsAuth(server.status)
                                  ? tMcp('actions.reauthorize')
                                  : tMcp('actions.remoteAuth')
                              }
                            >
                              <IconButton
                                size="xs"
                                variant={isNeedsAuth(server.status) ? 'primary' : 'quiet'}
                                onClick={() => handleOpenAuthDialog(server)}
                                disabled={lifecyclePending}
                                data-testid="mcp-server-auth"
                                aria-label={tMcp('actions.remoteAuth')}
                                icon={
                                  pendingAction === 'authorize' ? (
                                    <ToolProcessingDots size={10} />
                                  ) : (
                                    <KeyRound size={13} />
                                  )
                                }
                              />
                            </Tooltip>
                          )}

                          {isEditable && (
                            <Tooltip content={tMcp('actions.edit')}>
                              <IconButton
                                size="xs"
                                onClick={() => openServerEditor('edit', server.id)}
                                disabled={!canEditConfig || lifecyclePending}
                                data-testid="mcp-edit-server"
                                aria-label={tMcp('actions.edit')}
                                icon={<Icon name="edit" size="sm" />}
                              />
                            </Tooltip>
                          )}

                          <Tooltip content={tMcp('actions.delete')}>
                            <IconButton
                              size="xs"
                              onClick={(event) => void handleDeleteServer(server, event.currentTarget)}
                              disabled={lifecyclePending}
                              data-testid="mcp-server-delete"
                              aria-label={tMcp('actions.delete')}
                              icon={<Icon name="delete" size="sm" />}
                            />
                          </Tooltip>
                        </div>
                      </div>
                    </div>

                    {isExpanded && (
                      <div
                        className="mcp-settings-page__details"
                        data-testid={`mcp-server-details-${server.id}`}
                      >
                        {(server.statusMessage || server.startDisabledReason) && (
                          <div
                            className="mcp-settings-page__error-notice"
                            role="status"
                            data-testid={`mcp-server-notice-${server.id}`}
                          >
                            <div className="mcp-settings-page__error-notice-body">
                              {server.statusMessage || getStartDisabledReasonLabel(server)}
                            </div>
                            {isRemoteServer(server) && isNeedsAuth(server.status) && (
                              <Button
                                size="sm"
                                variant="primary"
                                onClick={() => handleOpenAuthDialog(server)}
                              >
                                {tMcp('actions.reauthorize')}
                              </Button>
                            )}
                          </div>
                        )}

                        <div className="mcp-settings-page__detail-grid">
                          <div className="mcp-settings-page__detail-item">
                            <span className="mcp-settings-page__detail-label">
                              {tMcp('server.transport')}:
                            </span>
                            <code className="mcp-settings-page__detail-value">
                              {server.transport}
                            </code>
                          </div>

                          {isRemoteServer(server) ? (
                            <>
                              <div className="mcp-settings-page__detail-item">
                                <span className="mcp-settings-page__detail-label">
                                  {tMcp('server.remoteUrl')}:
                                </span>
                                <code className="mcp-settings-page__detail-value">
                                  {server.url || '-'}
                                </code>
                              </div>
                              <div className="mcp-settings-page__detail-item">
                                <span className="mcp-settings-page__detail-label">
                                  {tMcp('server.remoteAuth')}:
                                </span>
                                <span className="mcp-settings-page__detail-value">
                                  {getRemoteAuthSummary(server)}
                                </span>
                              </div>
                            </>
                          ) : (
                            <>
                              <div className="mcp-settings-page__detail-item">
                                <span className="mcp-settings-page__detail-label">
                                  {tMcp('server.command')}:
                                </span>
                                <code className="mcp-settings-page__detail-value">
                                  {server.command || '-'}
                                </code>
                              </div>
                              <div className="mcp-settings-page__detail-item">
                                <span className="mcp-settings-page__detail-label">
                                  {tMcp('server.runtime.source')}:
                                </span>
                                <span className="mcp-settings-page__detail-value">
                                  {getRuntimeSourceLabel(server)}
                                </span>
                              </div>
                              {server.commandResolvedPath && (
                                <div className="mcp-settings-page__detail-item">
                                  <span className="mcp-settings-page__detail-label">
                                    {tMcp('server.runtime.path')}:
                                  </span>
                                  <code className="mcp-settings-page__detail-value">
                                    {server.commandResolvedPath}
                                  </code>
                                </div>
                              )}
                            </>
                          )}
                        </div>

                        {capabilities && (
                          <div className="mcp-settings-page__capabilities">
                            {capabilities.loading ? (
                              <span className="mcp-settings-page__detail-label">
                                {tMcp('server.capabilitiesLoading')}
                              </span>
                            ) : capabilities.resources.length > 0 || capabilities.prompts.length > 0 ? (
                              <div className="mcp-settings-page__capability-pills">
                                {capabilities.resources.length > 0 && (
                                  <StatusPill tone="neutral">
                                    {tMcp('server.resourcesCount', {
                                      count: capabilities.resources.length,
                                    })}
                                  </StatusPill>
                                )}
                                {capabilities.prompts.length > 0 && (
                                  <StatusPill tone="neutral">
                                    {tMcp('server.promptsCount', {
                                      count: capabilities.prompts.length,
                                    })}
                                  </StatusPill>
                                )}
                              </div>
                            ) : capabilities.loaded ? (
                              <span className="mcp-settings-page__detail-label">
                                {tMcp('server.capabilitiesEmpty')}
                              </span>
                            ) : null}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
                </div>
              )}
            </>
          )}
        </ConfigPageSection>
        <Suspense fallback={null}>
          <LazyWebSearchSettingsSection />
          <LazyModulesPanelsSection />
        </Suspense>
      </ConfigPageContent>

      {desktopConfigAvailable && (
        <SharedJsonConfigModal
          open={jsonModalOpen}
          draftScope={{ pageId: 'tools.mcp' }}
          title={tMcp('jsonEditor.title')}
          description={`${tMcp('jsonEditor.hint1')} ${tMcp('jsonEditor.hint2')}`}
          secretWarning={tMcp('jsonEditor.secretWarning')}
          initialValue={jsonSavedConfig}
          loading={jsonLoading}
          loadingLabel={tMcp('loading')}
          loadError={jsonLoadFailed ? tMcp('jsonEditor.loadFailed') : null}
          saving={mcpSaving}
          saveLabel={tMcp('actions.saveConfig')}
          saveFailedLabel={tMcp('notifications.saveFailed')}
          cancelLabel={tMcp('actions.cancel')}
          formatLabel={tMcp('actions.formatJson')}
          revertLabel={tMcp('actions.revert')}
          retryLabel={tMcp('actions.refresh')}
          placeholder={`{\n  "mcpServers": {\n    "server-name": {\n      "command": "npx",\n      "args": ["-y", "@package/name"],\n      "env": {}\n    }\n  }\n}`}
          examplesTitle={tMcp('jsonEditor.exampleTitle')}
          examples={mcpJsonExamples}
          validateParsed={(parsed) => validateMcpJsonSchema(parsed, tMcp)}
          onSave={handleSaveFromModal}
          onClose={() => setJsonModalOpen(false)}
          onRetryLoad={() => void loadJsonConfig()}
          onDirtyChange={setJsonDirty}
          testIdPrefix="mcp-json"
        />
      )}

      {desktopConfigAvailable && serverEditor && (
        <MCPServerConfigDialog
          session={serverEditor}
          saving={mcpSaving}
          onSave={handleSaveFromVisualDialog}
          onClose={() => {
            setServerEditor(null);
            void loadJsonConfig();
          }}
        />
      )}

      <Dialog
        open={desktopConfigAvailable && authDialogOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) handleCloseAuthDialog();
        }}
        size="md"
      >
        <DialogHeader>
          <DialogHeading>
            <DialogTitle>
              {authDialogServer
                ? tMcp('modal.remoteAuthTitle', { serverName: authDialogServer.name })
                : tMcp('actions.remoteAuth')}
            </DialogTitle>
          </DialogHeading>
          {!authSubmitting && !oauthCancelling && <DialogClose />}
        </DialogHeader>
        <DialogBody inset="none">
          {authDialogServer && (
            <div className="mcp-settings-page__auth-modal">
              {authDialogServer.oauthEnabled && (
                <div className="mcp-settings-page__auth-section">
                  <p className="mcp-settings-page__auth-hint">{tMcp('modal.remoteOAuthHint')}</p>
                  <p className="mcp-settings-page__auth-hint">
                    {tMcp('modal.remoteOAuthCurrentStatus', {
                      status: getOAuthStatusLabel(oauthSession),
                    })}
                  </p>
                  {oauthSession?.redirectUri && (
                    <p className="mcp-settings-page__auth-hint">
                      {tMcp('modal.remoteOAuthRedirectUri', {
                        redirectUri: oauthSession.redirectUri,
                      })}
                    </p>
                  )}
                  {(oauthSession?.message || authDialogServer.statusMessage) && (
                    <div
                      className={`mcp-settings-page__auth-notice${oauthSession?.status === 'failed' || isNeedsAuth(authDialogServer.status) ? ' is-error' : ''}`}
                      data-testid="mcp-oauth-notice"
                      role={oauthSession?.status === 'failed' ? 'alert' : 'status'}
                    >
                      {oauthSession?.message
                        ? tMcp('modal.remoteOAuthStatus', {
                            status: getOAuthStatusLabel(oauthSession),
                            message: oauthSession.message,
                          })
                        : authDialogServer.statusMessage}
                    </div>
                  )}
                  <div className="mcp-settings-page__auth-actions">
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => void startRemoteOAuthFlow(authDialogServer)}
                      loading={oauthStarting}
                      disabled={authSubmitting || oauthCancelling}
                    >
                      {isOAuthFlowActive
                        ? tMcp('actions.restartRemoteOAuth')
                        : authDialogServer.authSource === 'oauth' && authDialogServer.authConfigured
                          ? tMcp('actions.reconnectRemoteOAuth')
                          : tMcp('actions.startRemoteOAuth')}
                    </Button>
                  </div>
                </div>
              )}

              <div className="mcp-settings-page__auth-section">
                <p className="mcp-settings-page__auth-hint">{tMcp('modal.remoteAuthHint')}</p>
                <p className="mcp-settings-page__auth-hint" role="note">
                  {tMcp('modal.remoteAuthSecretHint')}
                </p>
                {authDialogServer.url && (
                  <p className="mcp-settings-page__auth-hint">
                    {tMcp('modal.remoteAuthServerUrl', { url: authDialogServer.url })}
                  </p>
                )}
                <Input
                  type="password"
                  value={authValue}
                  onChange={(e) => setAuthValue(e.target.value)}
                  placeholder={tMcp('modal.remoteAuthPlaceholder')}
                  className="mcp-settings-page__auth-input"
                  spellCheck={false}
                />
              </div>
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <Button
            variant="fill"
            size="sm"
            onClick={handleCloseAuthDialog}
            disabled={authSubmitting || oauthCancelling}
          >
            {isOAuthFlowActive ? tMcp('actions.cancelRemoteOAuth') : tMcp('actions.cancel')}
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() => void handleSaveRemoteAuth()}
            loading={authSubmitting}
            disabled={oauthStarting || oauthCancelling}
          >
            {tMcp('actions.saveRemoteAuth')}
          </Button>
        </DialogFooter>
      </Dialog>
    </ConfigPageLayout>
  );
};

export default McpSettingsPage;
