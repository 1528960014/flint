import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  Input,
  Portal,
  Select,
  StatusPill,
  type SelectOption,
  type SelectValue,
} from '@openbitfun/ui';
import {
  Check,
  Cloud,
  Copy,
  Link2,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Square,
  Trash2,
  Unlink,
  X,
} from 'lucide-react';
import type {
  CollabDotPromptTemplatesParams,
  CollabUpsertDotEndpointParams,
  DotBridgeControlParams,
  DotBridgeStatus,
  DotEndpointView,
  DotPromptTemplate,
  DotRolePreset,
  MountedAgentInfo,
} from './types';
import type { CollabTranslate } from './collabRoomFormat';
import {
  buildDotConnectorSnippet,
  buildDotInitialBindingPrompt,
  computeRefreshMinutesLeft,
  DOT_DEFAULT_MAX_HOPS,
  findMountedDotAgent,
  isDotActivelyMounted,
  normalizeDotRolePreset,
  resolveDotMcpEndpoints,
  resolveDotSubscriptionState,
  translateDotRolePreset,
  validateDotEndpointSlug,
} from './collabDotHelpers';

export interface CollabDotInspectorSectionProps {
  roomId: string;
  activeDetailMatchesSelection: boolean;
  selectedTopic: string | null;
  localMountedAgents: MountedAgentInfo[];
  bridgeStatus: DotBridgeStatus | null;
  bridgeBusy: boolean;
  endpoints: DotEndpointView[];
  circuitTripped: boolean;
  resettingHops: boolean;
  t: CollabTranslate;
  onControlBridge: (params: DotBridgeControlParams) => Promise<void>;
  onUpsertEndpoint: (params: CollabUpsertDotEndpointParams) => Promise<DotEndpointView | null>;
  onDeleteEndpoint: (endpointSlug: string) => Promise<void>;
  onSwitchRolePreset: (endpoint: DotEndpointView, nextRole: DotRolePreset) => Promise<void>;
  onToggleMountEndpoint: (endpoint: DotEndpointView, currentlyMounted: boolean) => Promise<void>;
  onResetThreadHops: () => Promise<void>;
  onFetchPromptTemplates: (
    params: CollabDotPromptTemplatesParams,
  ) => Promise<DotPromptTemplate[]>;
}

interface EndpointDraft {
  mode: 'create' | 'edit';
  displayName: string;
  endpointSlug: string;
  rolePreset: DotRolePreset;
  workspaceHint: string;
  branchHint: string;
  maxHops: string;
}

const COPY_FEEDBACK_MS = 1600;

function makeCreateDraft(existingCount: number): EndpointDraft {
  const index = existingCount + 1;
  const defaultRole: DotRolePreset =
    index === 1 ? 'builder' : index === 2 ? 'reviewer' : 'general';
  return {
    mode: 'create',
    displayName: `Dot-${index}`,
    endpointSlug: `dot${index}`,
    rolePreset: defaultRole,
    workspaceHint: '',
    branchHint: '',
    maxHops: String(DOT_DEFAULT_MAX_HOPS),
  };
}

function makeEditDraft(endpoint: DotEndpointView): EndpointDraft {
  return {
    mode: 'edit',
    displayName: endpoint.displayName,
    endpointSlug: endpoint.endpointSlug,
    rolePreset: normalizeDotRolePreset(endpoint.rolePreset),
    workspaceHint: endpoint.workspaceHint || '',
    branchHint: endpoint.branchHint || '',
    maxHops: String(endpoint.maxHops || DOT_DEFAULT_MAX_HOPS),
  };
}

export const CollabDotInspectorSection: React.FC<CollabDotInspectorSectionProps> = ({
  roomId,
  activeDetailMatchesSelection,
  selectedTopic,
  localMountedAgents,
  bridgeStatus,
  bridgeBusy,
  endpoints,
  circuitTripped,
  resettingHops,
  t,
  onControlBridge,
  onUpsertEndpoint,
  onDeleteEndpoint,
  onSwitchRolePreset,
  onToggleMountEndpoint,
  onResetThreadHops,
  onFetchPromptTemplates,
}) => {
  const [portInput, setPortInput] = useState<string>(
    String(bridgeStatus?.configuredPort ?? 18793),
  );
  const [publicUrlInput, setPublicUrlInput] = useState<string>(
    bridgeStatus?.publicBaseUrl ?? '',
  );
  const [endpointDraft, setEndpointDraft] = useState<EndpointDraft | null>(null);
  const [draftError, setDraftError] = useState<string>('');
  const [savingDraft, setSavingDraft] = useState<boolean>(false);
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [confirmDeleteSlug, setConfirmDeleteSlug] = useState<string | null>(null);
  const bridgeFormDirtyRef = useRef<boolean>(false);

  // One-click copy bundle modal state (Portal)
  const [bundleSlug, setBundleSlug] = useState<string | null>(null);
  const [bundleTemplate, setBundleTemplate] = useState<DotPromptTemplate | null>(null);
  const [bundleLoading, setBundleLoading] = useState<boolean>(false);
  const [copiedKind, setCopiedKind] = useState<'connector' | 'binding' | 'instructions' | null>(
    null,
  );
  const copyTimerRef = useRef<number | null>(null);
  const editorSurfaceRef = useRef<HTMLDivElement>(null);
  const bundleSurfaceRef = useRef<HTMLDivElement>(null);
  const bundleReqGenRef = useRef<number>(0);

  useEffect(() => {
    if (bridgeStatus && !bridgeFormDirtyRef.current) {
      setPortInput(String(bridgeStatus.configuredPort || bridgeStatus.bindPort || 18793));
      setPublicUrlInput(bridgeStatus.publicBaseUrl ?? '');
    }
  }, [bridgeStatus]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const roleOptions = useMemo<SelectOption[]>(
    () => [
      { value: 'builder', label: t('collabRoom.dot.roles.builder') },
      { value: 'reviewer', label: t('collabRoom.dot.roles.reviewer') },
      { value: 'general', label: t('collabRoom.dot.roles.general') },
    ],
    [t],
  );

  const bundleEndpoint = useMemo(
    () => (bundleSlug ? endpoints.find(ep => ep.endpointSlug === bundleSlug) ?? null : null),
    [bundleSlug, endpoints],
  );

  const loadTemplateForEndpoint = useCallback(
    async (endpoint: DotEndpointView) => {
      const reqGen = ++bundleReqGenRef.current;
      setBundleLoading(true);
      try {
        const list = await onFetchPromptTemplates({
          rolePreset: normalizeDotRolePreset(endpoint.rolePreset),
          endpointSlug: endpoint.endpointSlug,
          displayName: endpoint.displayName,
          workspaceHint: endpoint.workspaceHint || undefined,
          branchHint: endpoint.branchHint || undefined,
        });
        if (bundleReqGenRef.current !== reqGen) return;
        setBundleTemplate(list[0] ?? null);
      } catch {
        if (bundleReqGenRef.current !== reqGen) return;
        setBundleTemplate(null);
      } finally {
        if (bundleReqGenRef.current === reqGen) {
          setBundleLoading(false);
        }
      }
    },
    [onFetchPromptTemplates],
  );

  // Keep bundle instructions synchronized if role preset changes while bundle modal is open.
  useEffect(() => {
    if (!bundleEndpoint) {
      setBundleTemplate(null);
      return;
    }
    void loadTemplateForEndpoint(bundleEndpoint);
  }, [bundleEndpoint, loadTemplateForEndpoint]);

  const handleCopyText = async (
    kind: 'connector' | 'binding' | 'instructions',
    text: string,
  ) => {
    if (!text) return;
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedKind(kind);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedKind(null), COPY_FEEDBACK_MS);
    } catch {
      setCopiedKind(null);
    }
  };

  const handleBridgeToggle = async () => {
    const running = Boolean(bridgeStatus?.running);
    const parsedPort = Number.parseInt(portInput, 10);
    await onControlBridge({
      action: running ? 'stop' : 'start',
      port: Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : undefined,
      autoStart: !running,
    });
  };

  const handleSaveBridgeConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedPort = Number.parseInt(portInput, 10);
    const validPort =
      Number.isFinite(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535
        ? parsedPort
        : undefined;
    await onControlBridge({
      action: bridgeStatus?.running && validPort && validPort !== bridgeStatus.bindPort
        ? 'restart'
        : 'configure',
      port: validPort,
      publicBaseUrl: publicUrlInput.trim(),
    });
    bridgeFormDirtyRef.current = false;
  };

  const handleSubmitEndpoint = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!endpointDraft || savingDraft) return;
    const slug = endpointDraft.endpointSlug.trim().toLowerCase();
    const displayName = endpointDraft.displayName.trim();
    if (!validateDotEndpointSlug(slug)) {
      setDraftError(t('collabRoom.dot.errors.invalidSlug'));
      return;
    }
    if (!displayName) {
      setDraftError(t('collabRoom.dot.errors.displayNameRequired'));
      return;
    }
    const parsedHops = Number.parseInt(endpointDraft.maxHops, 10);
    const maxHops =
      Number.isFinite(parsedHops) && parsedHops >= 1 && parsedHops <= 50
        ? parsedHops
        : DOT_DEFAULT_MAX_HOPS;

    setDraftError('');
    setSavingDraft(true);
    try {
      const saved = await onUpsertEndpoint({
        endpointSlug: slug,
        displayName,
        rolePreset: endpointDraft.rolePreset,
        workspaceHint: endpointDraft.workspaceHint.trim(),
        branchHint: endpointDraft.branchHint.trim(),
        maxHops,
        enabled: true,
      });
      if (saved) {
        setEndpointDraft(null);
      }
    } finally {
      setSavingDraft(false);
    }
  };

  const handleRoleChange = async (endpoint: DotEndpointView, value: SelectValue) => {
    const nextRole = normalizeDotRolePreset(String(value));
    if (nextRole === normalizeDotRolePreset(endpoint.rolePreset)) return;
    setBusySlug(endpoint.endpointSlug);
    try {
      await onSwitchRolePreset(endpoint, nextRole);
    } finally {
      setBusySlug(null);
    }
  };

  const handleMountToggle = async (endpoint: DotEndpointView, mounted: boolean) => {
    setBusySlug(endpoint.endpointSlug);
    try {
      await onToggleMountEndpoint(endpoint, mounted);
    } finally {
      setBusySlug(null);
    }
  };

  const handleDelete = async (endpointSlug: string) => {
    setBusySlug(endpointSlug);
    setConfirmDeleteSlug(null);
    try {
      await onDeleteEndpoint(endpointSlug);
      if (bundleSlug === endpointSlug) {
        setBundleSlug(null);
      }
    } finally {
      setBusySlug(null);
    }
  };

  const running = Boolean(bridgeStatus?.running);
  const activeDotCountInRoom = useMemo(
    () => localMountedAgents.filter(agent => isDotActivelyMounted(agent)).length,
    [localMountedAgents],
  );

  const renderSubscriptionPill = (endpoint: DotEndpointView) => {
    const state = resolveDotSubscriptionState(endpoint.subscription);
    if (state === 'active') {
      return (
        <StatusPill tone="success" data-testid={`dot-sub-status-${endpoint.endpointSlug}`}>
          {t('collabRoom.dot.subscription.active')}
        </StatusPill>
      );
    }
    if (state === 'expiring_soon') {
      const mins = computeRefreshMinutesLeft(endpoint.subscription);
      return (
        <StatusPill tone="warning" data-testid={`dot-sub-status-${endpoint.endpointSlug}`}>
          {mins !== null
            ? t('collabRoom.dot.subscription.expiringSoonMinutes', { count: mins })
            : t('collabRoom.dot.subscription.expiringSoon')}
        </StatusPill>
      );
    }
    return (
      <StatusPill tone="neutral" data-testid={`dot-sub-status-${endpoint.endpointSlug}`}>
        {t('collabRoom.dot.subscription.disconnected')}
      </StatusPill>
    );
  };

  return (
    <section className="collab-room__card" data-testid="collab-dot-section">
      {/* Dot Bridge status bar */}
      <div className="collab-room__status-row">
        <h3 className="collab-room__card-title collab-room__dot-heading">
          <Cloud size={13} aria-hidden="true" />
          <span>{t('collabRoom.dot.heading')}</span>
        </h3>
        <Button
          size="sm"
          variant={running ? 'secondary' : 'primary'}
          disabled={bridgeBusy}
          data-testid="collab-dot-bridge-toggle"
          onClick={() => void handleBridgeToggle()}
        >
          {running ? <Square size={11} aria-hidden="true" /> : <Play size={11} aria-hidden="true" />}
          <span>
            {running ? t('collabRoom.dot.bridge.stop') : t('collabRoom.dot.bridge.start')}
          </span>
        </Button>
      </div>

      <div className="collab-room__dot-bridge-bar" data-testid="collab-dot-bridge-status">
        <StatusPill tone={running ? 'success' : 'neutral'}>
          {running
            ? t('collabRoom.dot.bridge.running')
            : t('collabRoom.dot.bridge.stopped')}
        </StatusPill>
        <span className="collab-room__kv-value">
          {bridgeStatus
            ? `${bridgeStatus.bindHost}:${bridgeStatus.bindPort}`
            : '127.0.0.1:18793'}
        </span>
      </div>

      {bridgeStatus && (
        <div className="collab-room__dot-sub-summary">
          <span>
            {t('collabRoom.dot.bridge.subSummary', {
              active: bridgeStatus.activeSubscriptionsCount,
              total: bridgeStatus.endpointsCount,
            })}
          </span>
          {bridgeStatus.expiringSoonCount > 0 && (
            <StatusPill tone="warning">
              {t('collabRoom.dot.bridge.expiringBadge', {
                count: bridgeStatus.expiringSoonCount,
              })}
            </StatusPill>
          )}
        </div>
      )}

      {/* Collapsible bridge endpoint settings (keeps drawer quiet by default) */}
      <details className="collab-room__meta-details">
        <summary>{t('collabRoom.dot.bridge.settingsSummary')}</summary>
        <form
          className="collab-room__meta-body"
          onSubmit={e => void handleSaveBridgeConfig(e)}
        >
          <div className="collab-room__field">
            <label className="collab-room__field-label">{t('collabRoom.dot.bridge.portLabel')}</label>
            <Input
              value={portInput}
              onChange={e => {
                bridgeFormDirtyRef.current = true;
                setPortInput(e.target.value);
              }}
              placeholder={t('collabRoom.dot.bridge.portPlaceholder')}
              aria-label={t('collabRoom.dot.bridge.portLabel')}
            />
          </div>
          <div className="collab-room__field">
            <label className="collab-room__field-label">{t('collabRoom.dot.bridge.publicUrlLabel')}</label>
            <Input
              value={publicUrlInput}
              onChange={e => {
                bridgeFormDirtyRef.current = true;
                setPublicUrlInput(e.target.value);
              }}
              placeholder={t('collabRoom.dot.bridge.publicUrlPlaceholder')}
              aria-label={t('collabRoom.dot.bridge.publicUrlLabel')}
            />
          </div>
          <Button type="submit" size="sm" variant="secondary" disabled={bridgeBusy}>
            {t('collabRoom.dot.bridge.saveConfig')}
          </Button>
        </form>
      </details>

      {/* Multi-Dot endpoints list */}
      {endpoints.length > 0 ? (
        <ul className="collab-room__dot-list" data-testid="collab-dot-endpoint-list">
          {endpoints.map(endpoint => {
            const mountedAgent = findMountedDotAgent(localMountedAgents, endpoint.endpointSlug);
            const activeInRoom = isDotActivelyMounted(mountedAgent);
            const rolePreset = normalizeDotRolePreset(endpoint.rolePreset);
            const isBusy = busySlug === endpoint.endpointSlug;

            return (
              <li
                key={endpoint.endpointSlug}
                className="collab-room__dot-item"
                data-testid={`collab-dot-item-${endpoint.endpointSlug}`}
              >
                <div className="collab-room__dot-item-head">
                  <div className="collab-room__agent-info">
                    <span className="collab-room__agent-name">
                      <span className="collab-room__agent-glyph collab-room__agent-glyph--dot" aria-hidden="true">
                        <Cloud size={12} />
                      </span>
                      <span className="collab-room__agent-label">{endpoint.displayName}</span>
                    </span>
                    <span className="collab-room__agent-id" title={`/dot/${endpoint.endpointSlug}/mcp`}>
                      /dot/{endpoint.endpointSlug}/mcp
                    </span>
                  </div>
                  {renderSubscriptionPill(endpoint)}
                </div>

                <div className="collab-room__dot-role-row">
                  <span className="collab-room__kv-label">
                    {t('collabRoom.dot.roleLabel')}
                  </span>
                  <Select
                    size="sm"
                    aria-label={t('collabRoom.dot.roleSelectAria', {
                      name: endpoint.displayName,
                    })}
                    value={rolePreset}
                    options={roleOptions}
                    disabled={isBusy}
                    onValueChange={val => void handleRoleChange(endpoint, val)}
                  />
                </div>

                <div className="collab-room__dot-item-actions">
                  <Button
                    size="sm"
                    variant={activeInRoom ? 'quiet' : 'secondary'}
                    disabled={!activeDetailMatchesSelection || !roomId || isBusy}
                    data-testid={`collab-dot-mount-toggle-${endpoint.endpointSlug}`}
                    onClick={() => void handleMountToggle(endpoint, activeInRoom)}
                  >
                    {activeInRoom ? (
                      <Unlink size={12} aria-hidden="true" />
                    ) : (
                      <Link2 size={12} aria-hidden="true" />
                    )}
                    <span>
                      {activeInRoom
                        ? t('collabRoom.dot.actions.unmountFromRoom')
                        : t('collabRoom.dot.actions.mountToRoom')}
                    </span>
                  </Button>
                  <Button
                    size="sm"
                    variant="quiet"
                    data-testid={`collab-dot-bundle-${endpoint.endpointSlug}`}
                    onClick={() => setBundleSlug(endpoint.endpointSlug)}
                    title={t('collabRoom.dot.actions.openBundle')}
                  >
                    <Copy size={12} aria-hidden="true" />
                    <span>{t('collabRoom.dot.actions.copyBundle')}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="quiet"
                    data-testid={`collab-dot-edit-${endpoint.endpointSlug}`}
                    aria-label={t('collabRoom.dot.actions.editEndpoint', {
                      name: endpoint.displayName,
                    })}
                    onClick={() => {
                      setDraftError('');
                      setEndpointDraft(makeEditDraft(endpoint));
                    }}
                  >
                    <Pencil size={12} aria-hidden="true" />
                  </Button>
                  {confirmDeleteSlug === endpoint.endpointSlug ? (
                    <span className="collab-room__danger-inline">
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={isBusy}
                        data-testid={`collab-dot-delete-confirm-${endpoint.endpointSlug}`}
                        onClick={() => void handleDelete(endpoint.endpointSlug)}
                      >
                        {t('collabRoom.actions.confirmDelete')}
                      </Button>
                      <Button
                        size="sm"
                        variant="quiet"
                        disabled={isBusy}
                        onClick={() => setConfirmDeleteSlug(null)}
                      >
                        {t('collabRoom.actions.cancel')}
                      </Button>
                    </span>
                  ) : (
                    <Button
                      size="sm"
                      variant="quiet"
                      disabled={isBusy}
                      data-testid={`collab-dot-delete-${endpoint.endpointSlug}`}
                      aria-label={t('collabRoom.dot.actions.deleteEndpoint', {
                        name: endpoint.displayName,
                      })}
                      onClick={() => setConfirmDeleteSlug(endpoint.endpointSlug)}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="collab-room__subhead">{t('collabRoom.dot.emptyEndpoints')}</p>
      )}

      <div className="collab-room__dot-footer-actions">
        <Button
          size="sm"
          variant="secondary"
          data-testid="collab-dot-add-endpoint"
          onClick={() => {
            setDraftError('');
            setEndpointDraft(makeCreateDraft(endpoints.length));
          }}
        >
          <Plus size={13} aria-hidden="true" />
          <span>{t('collabRoom.dot.actions.addEndpoint')}</span>
        </Button>

        {(circuitTripped || activeDotCountInRoom > 0) && (
          <Button
            size="sm"
            variant={circuitTripped ? 'primary' : 'quiet'}
            disabled={!activeDetailMatchesSelection || resettingHops}
            data-testid="collab-dot-reset-hops-inspector"
            onClick={() => void onResetThreadHops()}
            title={t('collabRoom.dot.hops.resetTitle', {
              topic: selectedTopic || t('collabRoom.topics.all'),
            })}
          >
            <RotateCcw size={12} aria-hidden="true" />
            <span>{t('collabRoom.dot.hops.resetAction')}</span>
          </Button>
        )}
      </div>

      {/* Create / Edit Dot Endpoint Modal (Portal into overlay-host) */}
      {endpointDraft && (
        <Portal
          open
          modal
          surfaceRef={editorSurfaceRef}
          dismissOnEscape
          dismissOnPointerOutside
          onDismiss={() => setEndpointDraft(null)}
        >
          <div
            className="collab-room__modal"
            role="presentation"
            data-testid="collab-dot-editor-modal"
          >
            <div
              ref={editorSurfaceRef}
              className="collab-room__modal-surface"
              role="dialog"
              aria-modal="true"
              aria-label={
                endpointDraft.mode === 'create'
                  ? t('collabRoom.dot.modal.createTitle')
                  : t('collabRoom.dot.modal.editTitle')
              }
            >
              <header className="collab-room__modal-head">
                <div className="collab-room__modal-title-group">
                  <span className="collab-room__modal-icon collab-room__modal-icon--dot" aria-hidden="true">
                    <Cloud size={16} />
                  </span>
                  <div className="collab-room__modal-titles">
                    <h2 className="collab-room__heading">
                      {endpointDraft.mode === 'create'
                        ? t('collabRoom.dot.modal.createTitle')
                        : t('collabRoom.dot.modal.editTitle')}
                    </h2>
                    <p className="collab-room__modal-subtitle">
                      {endpointDraft.mode === 'create'
                        ? t('collabRoom.dot.modal.createSubtitle')
                        : t('collabRoom.dot.modal.editSubtitle')}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  className="collab-room__modal-close"
                  onClick={() => setEndpointDraft(null)}
                  aria-label={t('collabRoom.modal.close')}
                  data-testid="collab-dot-editor-close"
                >
                  <kbd className="collab-room__modal-esc" aria-hidden="true">
                    Esc
                  </kbd>
                  <X size={14} aria-hidden="true" />
                </button>
              </header>

              {draftError && (
                <div className="collab-room__modal-error" role="alert">
                  {draftError}
                </div>
              )}

              <form
                className="collab-room__form collab-room__dot-modal-form"
                onSubmit={e => void handleSubmitEndpoint(e)}
              >
                <div className="collab-room__field-row">
                  <div className="collab-room__field">
                    <label className="collab-room__field-label">{t('collabRoom.dot.forms.displayNameLabel')}</label>
                    <Input
                      value={endpointDraft.displayName}
                      onChange={e =>
                        setEndpointDraft(prev => (prev ? { ...prev, displayName: e.target.value } : prev))
                      }
                      placeholder={t('collabRoom.dot.forms.displayNamePlaceholder')}
                      aria-label={t('collabRoom.dot.forms.displayNameLabel')}
                    />
                  </div>
                  <div className="collab-room__field">
                    <label className="collab-room__field-label">{t('collabRoom.dot.forms.slugLabel')}</label>
                    <Input
                      value={endpointDraft.endpointSlug}
                      disabled={endpointDraft.mode === 'edit'}
                      onChange={e =>
                        setEndpointDraft(prev =>
                          prev ? { ...prev, endpointSlug: e.target.value } : prev,
                        )
                      }
                      placeholder={t('collabRoom.dot.forms.slugPlaceholder')}
                      aria-label={t('collabRoom.dot.forms.slugLabel')}
                    />
                  </div>
                </div>
                <div className="collab-room__field-row">
                  <div className="collab-room__field">
                    <label className="collab-room__field-label">{t('collabRoom.dot.forms.rolePresetLabel')}</label>
                    <Select
                      size="sm"
                      width="full"
                      aria-label={t('collabRoom.dot.forms.rolePresetLabel')}
                      value={endpointDraft.rolePreset}
                      options={roleOptions}
                      onValueChange={val =>
                        setEndpointDraft(prev =>
                          prev ? { ...prev, rolePreset: normalizeDotRolePreset(String(val)) } : prev,
                        )
                      }
                    />
                  </div>
                  <div className="collab-room__field">
                    <label className="collab-room__field-label">{t('collabRoom.dot.forms.maxHopsLabel')}</label>
                    <Input
                      value={endpointDraft.maxHops}
                      onChange={e =>
                        setEndpointDraft(prev => (prev ? { ...prev, maxHops: e.target.value } : prev))
                      }
                      placeholder={t('collabRoom.dot.forms.maxHopsPlaceholder')}
                      aria-label={t('collabRoom.dot.forms.maxHopsLabel')}
                    />
                  </div>
                </div>
                <div className="collab-room__field">
                  <label className="collab-room__field-label">{t('collabRoom.dot.forms.workspaceHintLabel')}</label>
                  <Input
                    value={endpointDraft.workspaceHint}
                    onChange={e =>
                      setEndpointDraft(prev =>
                        prev ? { ...prev, workspaceHint: e.target.value } : prev,
                      )
                    }
                    placeholder={t('collabRoom.dot.forms.workspaceHintPlaceholder')}
                    aria-label={t('collabRoom.dot.forms.workspaceHintLabel')}
                  />
                </div>
                <div className="collab-room__field">
                  <label className="collab-room__field-label">{t('collabRoom.dot.forms.branchHintLabel')}</label>
                  <Input
                    value={endpointDraft.branchHint}
                    onChange={e =>
                      setEndpointDraft(prev =>
                        prev ? { ...prev, branchHint: e.target.value } : prev,
                      )
                    }
                    placeholder={t('collabRoom.dot.forms.branchHintPlaceholder')}
                    aria-label={t('collabRoom.dot.forms.branchHintLabel')}
                  />
                </div>
                <div className="collab-room__form-footer">
                  <Button
                    type="button"
                    size="sm"
                    variant="quiet"
                    disabled={savingDraft}
                    onClick={() => setEndpointDraft(null)}
                  >
                    {t('collabRoom.actions.cancel')}
                  </Button>
                  <Button type="submit" size="sm" variant="primary" disabled={savingDraft}>
                    {endpointDraft.mode === 'create'
                      ? t('collabRoom.dot.forms.createSubmit')
                      : t('collabRoom.dot.forms.saveSubmit')}
                  </Button>
                </div>
              </form>
            </div>
          </div>
        </Portal>
      )}

      {/* One-Click Copy Setup Bundle Modal (Portal into overlay-host) */}
      {bundleEndpoint && (
        <Portal
          open
          modal
          surfaceRef={bundleSurfaceRef}
          dismissOnEscape
          dismissOnPointerOutside
          onDismiss={() => setBundleSlug(null)}
        >
          <div
            className="collab-room__modal"
            role="presentation"
            data-testid="collab-dot-bundle-modal"
          >
            <div
              ref={bundleSurfaceRef}
              className="collab-room__modal-surface collab-room__modal-surface--wide"
              role="dialog"
              aria-modal="true"
              aria-label={t('collabRoom.dot.bundle.title', {
                name: bundleEndpoint.displayName,
              })}
            >
              <header className="collab-room__modal-head">
                <div className="collab-room__modal-title-group">
                  <span className="collab-room__modal-icon collab-room__modal-icon--dot" aria-hidden="true">
                    <Cloud size={16} />
                  </span>
                  <div className="collab-room__modal-titles">
                    <h2 className="collab-room__heading">
                      {t('collabRoom.dot.bundle.title', {
                        name: bundleEndpoint.displayName,
                      })}
                    </h2>
                    <p className="collab-room__modal-subtitle">
                      {t('collabRoom.dot.modal.bundleSubtitle')}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  className="collab-room__modal-close"
                  onClick={() => setBundleSlug(null)}
                  aria-label={t('collabRoom.modal.close')}
                  data-testid="collab-dot-bundle-close"
                >
                  <kbd className="collab-room__modal-esc" aria-hidden="true">
                    Esc
                  </kbd>
                  <X size={14} aria-hidden="true" />
                </button>
              </header>

              {(() => {
                const { mcpPath, preferredUrl } = resolveDotMcpEndpoints(
                  bundleEndpoint,
                  bridgeStatus,
                );
                const connectorText = buildDotConnectorSnippet(bundleEndpoint, bridgeStatus, t);
                const bindingText = buildDotInitialBindingPrompt(bundleEndpoint, t);
                const instructionsText = bundleTemplate?.instructionsMarkdown ?? '';

                return (
                  <div className="collab-room__dot-bundle-body">
                    <div className="collab-room__dot-bundle-block">
                      <div className="collab-room__status-row">
                        <span className="collab-room__card-title">
                          {t('collabRoom.dot.bundle.connectorTitle')}
                        </span>
                        <Button
                          size="sm"
                          variant="secondary"
                          data-testid="collab-dot-copy-connector"
                          onClick={() => void handleCopyText('connector', connectorText)}
                        >
                          {copiedKind === 'connector' ? (
                            <Check size={12} aria-hidden="true" />
                          ) : (
                            <Copy size={12} aria-hidden="true" />
                          )}
                          <span>
                            {copiedKind === 'connector'
                              ? t('collabRoom.actions.copied')
                              : t('collabRoom.dot.bundle.copyConnector')}
                          </span>
                        </Button>
                      </div>
                      <code className="collab-room__kv-value">{mcpPath}</code>
                      <span className="collab-room__subhead">
                        {t('collabRoom.dot.bundle.authHint', { url: preferredUrl })}
                      </span>
                    </div>

                    <div className="collab-room__dot-bundle-block">
                      <div className="collab-room__status-row">
                        <span className="collab-room__card-title">
                          {t('collabRoom.dot.bundle.bindingTitle')}
                        </span>
                        <Button
                          size="sm"
                          variant="secondary"
                          data-testid="collab-dot-copy-binding"
                          onClick={() => void handleCopyText('binding', bindingText)}
                        >
                          {copiedKind === 'binding' ? (
                            <Check size={12} aria-hidden="true" />
                          ) : (
                            <Copy size={12} aria-hidden="true" />
                          )}
                          <span>
                            {copiedKind === 'binding'
                              ? t('collabRoom.actions.copied')
                              : t('collabRoom.dot.bundle.copyBinding')}
                          </span>
                        </Button>
                      </div>
                      <p className="collab-room__subhead">{bindingText}</p>
                    </div>

                    <div className="collab-room__dot-bundle-block">
                      <div className="collab-room__status-row">
                        <span className="collab-room__card-title">
                          {t('collabRoom.dot.bundle.instructionsTitle', {
                            role: translateDotRolePreset(bundleEndpoint.rolePreset, t),
                          })}
                        </span>
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={bundleLoading || !instructionsText}
                          data-testid="collab-dot-copy-instructions"
                          onClick={() => void handleCopyText('instructions', instructionsText)}
                        >
                          {copiedKind === 'instructions' ? (
                            <Check size={12} aria-hidden="true" />
                          ) : (
                            <Copy size={12} aria-hidden="true" />
                          )}
                          <span>
                            {copiedKind === 'instructions'
                              ? t('collabRoom.actions.copied')
                              : t('collabRoom.dot.bundle.copyInstructions')}
                          </span>
                        </Button>
                      </div>
                      {bundleLoading ? (
                        <p className="collab-room__subhead">{t('app.loading')}</p>
                      ) : bundleTemplate ? (
                        <>
                          <p className="collab-room__subhead">{bundleTemplate.summary}</p>
                          {bundleTemplate.recommendedSubagents.length > 0 && (
                            <div className="collab-room__badge-row">
                              {bundleTemplate.recommendedSubagents.map(sub => (
                                <span key={sub} className="collab-room__badge">
                                  {sub}
                                </span>
                              ))}
                            </div>
                          )}
                          <pre
                            className="collab-room__dot-template-preview"
                            data-testid="collab-dot-template-preview"
                          >
                            {instructionsText}
                          </pre>
                        </>
                      ) : (
                        <p className="collab-room__subhead">
                          {t('collabRoom.dot.bundle.templateUnavailable')}
                        </p>
                      )}
                    </div>
                  </div>
                );
              })()}
            </div>
          </div>
        </Portal>
      )}
    </section>
  );
};
