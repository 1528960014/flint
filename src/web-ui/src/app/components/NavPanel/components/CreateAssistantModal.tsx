import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogHeading,
  DialogTitle,
  Input,
  Spinner,
  Textarea,
} from '@openbitfun/ui';
import { ChevronDown, Pencil, Search, Terminal } from 'lucide-react';
import AssistantAvatar from '@/app/components/AssistantAvatar/AssistantAvatar';
import AssistantPicturePicker from '@/app/components/AssistantAvatar/AssistantPicturePicker';
import {
  createDefaultAssistantAvatarValue,
  parseAssistantAvatarValue,
  serializeAssistantAvatarValue,
} from '@/app/components/AssistantAvatar/assistantAvatarSelection';
import {
  EMPTY_IDENTITY_DOCUMENT,
  serializeIdentityDocument,
} from '@/app/scenes/my-agent/identityDocument';
import type { SessionPermissionMode } from '@/infrastructure/api/service-api/AgentAPI';
import { useI18n } from '@/infrastructure/i18n';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import {
  ACPClientAPI,
  type AcpClientInfo,
  type AcpClientRequirementProbe,
  type AcpSessionModelOption,
} from '@/infrastructure/api/service-api/ACPClientAPI';
import type {
  AssistantHarnessType,
  CreateAssistantWorkspaceRequest,
} from '@/infrastructure/api/service-api/GlobalAPI';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { groupModelConfigsByProvider } from '@/infrastructure/config/services/modelConfigs';
import { filterSelectableTextChatModels } from '@/infrastructure/config/services/modelCategory';
import type { AIModelConfig } from '@/infrastructure/config/types';
import './CreateAssistantModal.scss';

const DEFAULT_MODEL_OPTION_VALUE = '__session_default__';
const REASONING_PRESETS = ['low', 'medium', 'high'] as const;
const PERMISSION_MODES: readonly SessionPermissionMode[] = ['ask', 'auto_approve', 'full_access'];

interface AssistantModelOption {
  value: string;
  label: string;
  description?: string;
  group?: string;
}

interface HarnessOption {
  /** Harness id sent as `harness_type`; custom clients send the ACP client id. */
  id: AssistantHarnessType | (string & {});
  labelKey: string;
  descriptionKey: string;
  builtin?: boolean;
  acpIds?: readonly string[];
  /** Custom ACP client display fields (no i18n keys of their own). */
  customName?: string;
  customCommand?: string;
}

const HARNESS_OPTIONS: readonly HarnessOption[] = [
  {
    id: 'builtin',
    labelKey: 'nav.assistants.createModal.harnesses.builtin.label',
    descriptionKey: 'nav.assistants.createModal.harnesses.builtin.description',
    builtin: true,
  },
  {
    id: 'freehand',
    labelKey: 'nav.assistants.createModal.harnesses.freehand.label',
    descriptionKey: 'nav.assistants.createModal.harnesses.freehand.description',
    acpIds: ['freehand'],
  },
  {
    id: 'antigravity',
    labelKey: 'nav.assistants.createModal.harnesses.antigravity.label',
    descriptionKey: 'nav.assistants.createModal.harnesses.antigravity.description',
    acpIds: ['antigravity', 'agy'],
  },
  {
    id: 'omp',
    labelKey: 'nav.assistants.createModal.harnesses.omp.label',
    descriptionKey: 'nav.assistants.createModal.harnesses.omp.description',
    acpIds: ['omp'],
  },
  {
    id: 'dsh',
    labelKey: 'nav.assistants.createModal.harnesses.dsh.label',
    descriptionKey: 'nav.assistants.createModal.harnesses.dsh.description',
    acpIds: ['dsh'],
  },
  {
    id: 'claude-code',
    labelKey: 'nav.assistants.createModal.harnesses.claudeCode.label',
    descriptionKey: 'nav.assistants.createModal.harnesses.claudeCode.description',
    acpIds: ['claude-code', 'claude'],
  },
  {
    id: 'codex',
    labelKey: 'nav.assistants.createModal.harnesses.codex.label',
    descriptionKey: 'nav.assistants.createModal.harnesses.codex.description',
    acpIds: ['codex'],
  },
  {
    id: 'opencode',
    labelKey: 'nav.assistants.createModal.harnesses.opencode.label',
    descriptionKey: 'nav.assistants.createModal.harnesses.opencode.description',
    acpIds: ['opencode'],
  },
  {
    id: 'cursor',
    labelKey: 'nav.assistants.createModal.harnesses.cursor.label',
    descriptionKey: 'nav.assistants.createModal.harnesses.cursor.description',
    acpIds: ['cursor', 'cursor-agent'],
  },
];

export type CreateAssistantRequest = CreateAssistantWorkspaceRequest & {
  /** Frontend-only IDENTITY.md payload; stripped before the host creation request. */
  identityDocument?: string;
};

export interface CreateAssistantModalProps {
  open: boolean;
  onClose: () => void;
  onCreate: (request: CreateAssistantRequest) => Promise<void>;
}

export const CreateAssistantModal: React.FC<CreateAssistantModalProps> = ({
  open,
  onClose,
  onCreate,
}) => {
  const { t } = useI18n('common');
  const nameId = useId();
  const promptId = useId();
  const profileDirId = useId();
  const modelSearchId = useId();
  const modelListId = useId();
  const formId = useId();
  const nameInputRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);

  const [name, setName] = useState('');
  const [systemPrompt, setSystemPrompt] = useState('');
  const [harnessType, setHarnessType] = useState<AssistantHarnessType>('builtin');
  const [harnessModelId, setHarnessModelId] = useState('');
  const [harnessProfileDir, setHarnessProfileDir] = useState('');
  const [avatarValue, setAvatarValue] = useState(() => serializeAssistantAvatarValue(createDefaultAssistantAvatarValue()));
  const [picturePickerOpen, setPicturePickerOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [modelQuery, setModelQuery] = useState('');
  const [reasoningPreset, setReasoningPreset] = useState('');
  const [permissionMode, setPermissionMode] = useState<SessionPermissionMode>('ask');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [acpClients, setAcpClients] = useState<AcpClientInfo[]>([]);
  const [acpProbes, setAcpProbes] = useState<AcpClientRequirementProbe[]>([]);
  const [probingAcp, setProbingAcp] = useState(false);
  const [configuredModels, setConfiguredModels] = useState<AIModelConfig[]>([]);
  const [acpModels, setAcpModels] = useState<AcpSessionModelOption[]>([]);
  const [modelDiscoveryFailed, setModelDiscoveryFailed] = useState(false);
  const [loadingModels, setLoadingModels] = useState(false);
  const [loadingAcpModels, setLoadingAcpModels] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName('');
    setSystemPrompt('');
    setHarnessType('builtin');
    setHarnessModelId('');
    setHarnessProfileDir('');
    setAvatarValue(serializeAssistantAvatarValue(createDefaultAssistantAvatarValue()));
    setPicturePickerOpen(false);
    setConfigOpen(false);
    setModelQuery('');
    setReasoningPreset('');
    setPermissionMode('ask');
    setError(null);
    setSubmitting(false);

    if (!isDesktopRuntime()) {
      setAcpClients([]);
      setAcpProbes([]);
      return;
    }

    let cancelled = false;
    setProbingAcp(true);
    Promise.allSettled([
      ACPClientAPI.getClients(),
      ACPClientAPI.probeClientRequirements(),
    ]).then(([clientsRes, probesRes]) => {
      if (cancelled) return;
      if (clientsRes.status === 'fulfilled') setAcpClients(clientsRes.value);
      if (probesRes.status === 'fulfilled') setAcpProbes(probesRes.value);
    }).finally(() => {
      if (!cancelled) setProbingAcp(false);
    });

    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setConfiguredModels([]);
    setLoadingModels(true);
    configManager.getOptionalConfig<AIModelConfig[]>('ai.models')
      .then(models => {
        if (!cancelled) setConfiguredModels(Array.isArray(models) ? models : []);
      })
      .catch(() => {
        if (!cancelled) setConfiguredModels([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingModels(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open || harnessType === 'builtin' || !isDesktopRuntime()) return;
    let cancelled = false;
    setAcpModels([]);
    setModelDiscoveryFailed(false);
    setLoadingAcpModels(true);
    ACPClientAPI.getClientModels(harnessType)
      .then(models => { if (!cancelled) setAcpModels(models); })
      .catch(() => { if (!cancelled) setModelDiscoveryFailed(true); })
      .finally(() => { if (!cancelled) setLoadingAcpModels(false); });
    return () => { cancelled = true; };
  }, [open, harnessType]);

  const harnessAvailability = useMemo(() => {
    const status = new Map<string, 'builtin' | 'installed' | 'uninstalled' | 'unknown'>();
    for (const option of HARNESS_OPTIONS) {
      if (option.builtin) {
        status.set(option.id, 'builtin');
        continue;
      }
      if (!isDesktopRuntime()) {
        status.set(option.id, 'unknown');
        continue;
      }
      const ids = option.acpIds ?? [option.id];
      const probe = acpProbes.find(item => ids.includes(item.id.toLowerCase()));
      if (probe) {
        status.set(option.id, probe.runnable || probe.tool?.installed ? 'installed' : 'uninstalled');
        continue;
      }
      const client = acpClients.find(item => ids.includes(item.id.toLowerCase()));
      if (client) {
        status.set(option.id, client.enabled ? 'installed' : 'uninstalled');
        continue;
      }
      status.set(option.id, probingAcp ? 'unknown' : 'uninstalled');
    }
    return status;
  }, [acpClients, acpProbes, probingAcp]);

  // Backend builtin ACP engines that this modal does not hard-code a card for,
  // plus user-configured custom ACP clients. Both render as live cards.
  const customHarnessOptions = useMemo<HarnessOption[]>(() => {
    const knownIds = new Set(
      HARNESS_OPTIONS.flatMap(option => option.acpIds ?? [option.id])
        .map(id => id.toLowerCase()),
    );
    return acpClients
      .filter(client => !knownIds.has(client.id.toLowerCase()))
      .map(client => ({
        id: client.id,
        labelKey: '',
        descriptionKey: '',
        acpIds: [client.id],
        customName: client.name || client.id,
        customCommand: client.command,
      }));
  }, [acpClients]);

  const modelOptions = useMemo<AssistantModelOption[]>(() => {
    const options: AssistantModelOption[] = [{
      value: DEFAULT_MODEL_OPTION_VALUE,
      label: t('nav.assistants.createModal.modelDefaultOption'),
    }];
    if (harnessType !== 'builtin') return [
      ...options,
      ...acpModels.map(model => ({
        value: model.id,
        label: model.name || model.id,
        description: model.name && model.name !== model.id ? model.id : undefined,
        group: model.providerName,
      })),
    ];

    const seen = new Set<string>();
    for (const group of groupModelConfigsByProvider(
      filterSelectableTextChatModels(configuredModels),
    ).values()) {
      for (const model of group.models) {
        const modelName = model.model_name.trim();
        const value = modelName || model.id?.trim();
        if (!value || seen.has(value)) continue;
        seen.add(value);
        const displayName = model.name?.trim() || value;
        options.push({
          value,
          label: value,
          description: displayName === value ? undefined : displayName,
          group: group.providerName,
        });
      }
    }
    return options;
  }, [acpModels, configuredModels, harnessType, t]);

  const filteredModelOptions = useMemo(() => {
    const query = modelQuery.trim().toLowerCase();
    if (!query) return modelOptions;
    return modelOptions.filter(option => [option.label, option.description, option.group]
      .some(value => value?.toLowerCase().includes(query)));
  }, [modelOptions, modelQuery]);

  const allHarnessOptions = useMemo(
    () => [...HARNESS_OPTIONS, ...customHarnessOptions],
    [customHarnessOptions],
  );
  const selectedHarness = allHarnessOptions.find(option => option.id === harnessType);
  const selectedHarnessLabel = selectedHarness?.customName
    ?? (selectedHarness?.labelKey ? t(selectedHarness.labelKey) : harnessType);
  const selectedModelLabel = modelOptions.find(option => option.value === harnessModelId)?.label
    ?? (harnessModelId || t('nav.assistants.createModal.modelDefaultOption'));
  const avatarSelection = parseAssistantAvatarValue(avatarValue, name);

  const selectHarness = (nextHarness: AssistantHarnessType) => {
    setHarnessType(nextHarness);
    setHarnessModelId('');
    setModelQuery('');
    setReasoningPreset('');
  };

  const selectModel = (value: string) => {
    setHarnessModelId(value === DEFAULT_MODEL_OPTION_VALUE ? '' : value);
    setModelQuery('');
  };

  const handleModalKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      formRef.current?.requestSubmit();
    }
  };

  const modelHint = harnessType !== 'builtin'
    ? t(modelDiscoveryFailed ? 'nav.assistants.createModal.modelDiscoveryFailed' : 'nav.assistants.createModal.modelAcpHint')
    : modelOptions.length === 1 && !loadingModels
      ? t('nav.assistants.createModal.modelEmpty')
      : null;

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const trimmedName = name.trim();
      const trimmedPrompt = systemPrompt.trim();
      const trimmedModel = harnessModelId.trim();
      const trimmedProfileDir = harnessProfileDir.trim();
      await onCreate({
        ...(trimmedName ? { name: trimmedName } : {}),
        ...(trimmedPrompt ? { systemPrompt: trimmedPrompt } : {}),
        identityDocument: serializeIdentityDocument({
          ...EMPTY_IDENTITY_DOCUMENT,
          name: trimmedName,
          avatar: avatarValue,
          body: trimmedPrompt,
          ...(reasoningPreset ? { reasoningPreset } : {}),
          permissionMode,
        }),
        harnessType,
        ...(trimmedModel ? { harnessModelId: trimmedModel } : {}),
        ...(harnessType === 'antigravity' && trimmedProfileDir
          ? { harnessProfileDir: trimmedProfileDir }
          : {}),
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('nav.assistants.createModal.createFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={nextOpen => {
        if (!nextOpen && !submitting) onClose();
      }}
      onKeyDown={handleModalKeyDown}
      initialFocusRef={nameInputRef}
      preset="panel"
      className={`flint-create-assistant-modal${configOpen ? ' is-config-open' : ''}`}
      data-testid="create-assistant-modal"
    >
      <DialogHeader className="flint-create-assistant-modal__header">
        <DialogHeading className="flint-create-assistant-modal__accessible-heading">
          <DialogTitle>{t('nav.assistants.createModal.title')}</DialogTitle>
          <DialogDescription>{t('nav.assistants.createModal.description')}</DialogDescription>
        </DialogHeading>
        <DialogClose disabled={submitting} />
      </DialogHeader>

      <DialogBody className="flint-create-assistant-modal__body">
        <form
          ref={formRef}
          id={formId}
          onSubmit={event => { void handleSubmit(event); }}
          data-openbitfun-component="create-assistant-modal"
          data-openbitfun-part="root"
          className="flint-create-assistant-modal__form"
        >
          <div
            className="flint-create-assistant-modal__ambient"
            data-openbitfun-component="create-assistant-modal"
            data-openbitfun-part="identity"
            style={{
              '--assistant-ambient-color': avatarSelection.customImage
                ? 'var(--openbitfun-color-surface-subtle)'
                : avatarSelection.color,
            } as React.CSSProperties}
          >
            <div className="flint-create-assistant-modal__identity">
              <button
                type="button"
                className="flint-create-assistant-modal__avatar-button"
                aria-label={t('nav.assistants.createModal.avatar.edit')}
                aria-expanded={picturePickerOpen}
                onClick={() => setPicturePickerOpen(current => !current)}
              >
                <AssistantAvatar presetId={avatarValue} stableKey={name} name={name} size={64} />
                <span className="flint-create-assistant-modal__avatar-edit" aria-hidden="true">
                  <Pencil size={12} />
                </span>
              </button>
              <div className="flint-create-assistant-modal__name-field">
                <label htmlFor={nameId} className="flint-create-assistant-modal__sr-only">
                  {t('nav.assistants.createModal.nameLabel')}
                </label>
                <Input
                  ref={nameInputRef}
                  id={nameId}
                  className="flint-create-assistant-modal__name-input"
                  value={name}
                  onValueChange={setName}
                  placeholder={t('nav.assistants.createModal.namePlaceholder')}
                  aria-label={t('nav.assistants.createModal.nameLabel')}
                  data-testid="create-assistant-name-input"
                  autoFocus
                />
                <span>{t('nav.assistants.createModal.identityHint')}</span>
              </div>
            </div>
          </div>

          {picturePickerOpen ? (
            <AssistantPicturePicker
              centered
              value={avatarValue}
              stableKey={name}
              assistantName={name}
              disabled={submitting}
              onChange={setAvatarValue}
            />
          ) : null}

          <div className="flint-create-assistant-modal__persona" data-openbitfun-component="create-assistant-modal" data-openbitfun-part="persona">
            <label htmlFor={promptId} className="flint-create-assistant-modal__label">
              {t('nav.assistants.createModal.promptLabel')}
            </label>
            <Textarea
              id={promptId}
              rows={4}
              value={systemPrompt}
              onChange={event => setSystemPrompt(event.target.value)}
              placeholder={t('nav.assistants.createModal.promptPlaceholder')}
              data-testid="create-assistant-prompt-input"
            />
          </div>

          <section className="flint-create-assistant-modal__runtime" data-openbitfun-component="create-assistant-modal" data-openbitfun-part="runtime">
            <button
              type="button"
              className="flint-create-assistant-modal__runtime-summary"
              aria-expanded={configOpen}
              aria-controls={`${formId}-runtime`}
              data-testid="create-assistant-runtime-summary"
              onClick={() => setConfigOpen(current => !current)}
            >
              <Terminal size={16} aria-hidden="true" />
              <span className="flint-create-assistant-modal__runtime-copy">
                <strong>{selectedHarnessLabel}</strong>
                <span aria-hidden="true">·</span>
                <span>{selectedModelLabel}</span>
                <span aria-hidden="true">·</span>
                <span>{harnessType === 'builtin'
                  ? t(reasoningPreset
                    ? `nav.assistants.createModal.efforts.${reasoningPreset}`
                    : 'nav.assistants.createModal.efforts.default')
                  : t('nav.assistants.createModal.clientManaged')}</span>
                <span aria-hidden="true">·</span>
                <span>{harnessType === 'builtin'
                  ? t(`nav.assistants.createModal.permissions.${permissionMode}`)
                  : t('nav.assistants.createModal.clientManaged')}</span>
              </span>
              <ChevronDown className="flint-create-assistant-modal__runtime-chevron" size={16} aria-hidden="true" />
            </button>

            <div
              id={`${formId}-runtime`}
              className="flint-create-assistant-modal__accordion"
              aria-hidden={!configOpen}
              data-open={configOpen ? 'true' : 'false'}
              data-testid="create-assistant-runtime-accordion"
            >
              <div className="flint-create-assistant-modal__accordion-clip">
                <div className="flint-create-assistant-modal__runtime-panel" data-openbitfun-component="create-assistant-modal" data-openbitfun-part="runtimePanel">
                  <div className="flint-create-assistant-modal__config-heading">
                    <span className="flint-create-assistant-modal__label">{t('nav.assistants.createModal.harnessLabel')}</span>
                    {probingAcp ? <Spinner size="xs" /> : null}
                  </div>
                  <div
                    className="flint-create-assistant-modal__harness-grid"
                    data-openbitfun-component="create-assistant-modal"
                    data-openbitfun-part="engineGrid"
                    role="radiogroup"
                    aria-label={t('nav.assistants.createModal.harnessLabel')}
                  >
                    {allHarnessOptions.map(option => {
                      const selected = harnessType === option.id;
                      const availability = harnessAvailability.get(option.id) ?? 'unknown';
                      const label = option.customName ?? t(option.labelKey);
                      const description = option.customCommand
                        ? `${t('nav.assistants.createModal.harnesses.custom.description')} · ${option.customCommand}`
                        : t(option.descriptionKey);
                      return (
                        <button
                          key={option.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          title={description}
                          className={`flint-create-assistant-modal__harness-card${selected ? ' is-selected' : ''}`}
                          data-testid={`create-assistant-harness-${option.id}`}
                          onClick={() => selectHarness(option.id as AssistantHarnessType)}
                        >
                          <Terminal size={14} aria-hidden="true" />
                          <span>{label}</span>
                          <span
                            className={`flint-create-assistant-modal__installed-dot${availability === 'installed' || availability === 'builtin' ? ' is-installed' : ''}`}
                            aria-label={t(`nav.assistants.createModal.availability.${availability}`)}
                          />
                        </button>
                      );
                    })}
                  </div>

                  <div className="flint-create-assistant-modal__model-config">
                    <label htmlFor={modelSearchId} className="flint-create-assistant-modal__label">
                      {t('nav.assistants.createModal.modelLabel')}
                    </label>
                    <div className="flint-create-assistant-modal__model-search">
                      <Search size={14} aria-hidden="true" />
                      <Input
                        id={modelSearchId}
                        value={modelQuery}
                        onValueChange={setModelQuery}
                        placeholder={t('nav.assistants.createModal.modelSearchPlaceholder')}
                        role="combobox"
                        aria-expanded="true"
                        aria-controls={modelListId}
                        aria-autocomplete="list"
                        data-testid="create-assistant-model-input"
                        onKeyDown={event => {
                          if (event.key !== 'Enter' || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
                          event.preventDefault();
                          const next = filteredModelOptions[0]?.value ?? modelQuery.trim();
                          if (next) selectModel(next);
                        }}
                      />
                    </div>
                    <div
                      id={modelListId}
                      className="flint-create-assistant-modal__model-list"
                      data-openbitfun-component="create-assistant-modal"
                      data-openbitfun-part="modelList"
                      role="listbox"
                      aria-label={t('nav.assistants.createModal.modelLabel')}
                    >
                      {loadingModels || loadingAcpModels ? (
                        <span className="flint-create-assistant-modal__model-state"><Spinner size="xs" /></span>
                      ) : filteredModelOptions.map(option => (
                        <button
                          key={option.value}
                          type="button"
                          role="option"
                          aria-selected={(harnessModelId || DEFAULT_MODEL_OPTION_VALUE) === option.value}
                          className="flint-create-assistant-modal__model-option"
                          onClick={() => selectModel(option.value)}
                        >
                          <span>{option.label}</span>
                          {option.description || option.group ? (
                            <small>{[option.description, option.group].filter(Boolean).join(' · ')}</small>
                          ) : null}
                        </button>
                      ))}
                      {!loadingModels && !loadingAcpModels && filteredModelOptions.length === 0 ? (
                        <span className="flint-create-assistant-modal__model-state">
                          {t('nav.assistants.createModal.modelNoMatches')}
                        </span>
                      ) : null}
                    </div>
                    {modelHint ? (
                      <p className="flint-create-assistant-modal__hint" data-testid="create-assistant-model-hint">{modelHint}</p>
                    ) : null}
                  </div>

                  {harnessType === 'antigravity' ? (
                    <div className="flint-create-assistant-modal__field">
                      <label htmlFor={profileDirId} className="flint-create-assistant-modal__label">
                        {t('nav.assistants.createModal.profileDirLabel')}
                      </label>
                      <Input
                        id={profileDirId}
                        size="sm"
                        value={harnessProfileDir}
                        onValueChange={setHarnessProfileDir}
                        placeholder={t('nav.assistants.createModal.profileDirPlaceholder')}
                        data-testid="create-assistant-profile-dir-input"
                      />
                    </div>
                  ) : null}

                  {harnessType === 'builtin' ? (
                    <div className="flint-create-assistant-modal__runtime-bottom">
                      <fieldset className="flint-create-assistant-modal__segmented-field">
                        <legend>{t('nav.assistants.createModal.effortLabel')}</legend>
                        <div className="flint-create-assistant-modal__segments">
                          {['', ...REASONING_PRESETS].map(effort => (
                            <button
                              key={effort || 'default'}
                              type="button"
                              aria-pressed={reasoningPreset === effort}
                              onClick={() => setReasoningPreset(effort)}
                            >
                              {t(`nav.assistants.createModal.efforts.${effort || 'default'}`)}
                            </button>
                          ))}
                        </div>
                      </fieldset>
                      <fieldset className="flint-create-assistant-modal__segmented-field">
                        <legend>{t('nav.assistants.createModal.permissionLabel')}</legend>
                        <div className="flint-create-assistant-modal__segments">
                          {PERMISSION_MODES.map(mode => (
                            <button
                              key={mode}
                              type="button"
                              aria-pressed={permissionMode === mode}
                              data-testid={`create-assistant-permission-${mode}`}
                              onClick={() => setPermissionMode(mode)}
                            >
                              {t(`nav.assistants.createModal.permissions.${mode}`)}
                            </button>
                          ))}
                        </div>
                      </fieldset>
                    </div>
                  ) : (
                    <p className="flint-create-assistant-modal__hint">{t('nav.assistants.createModal.clientManagedHint')}</p>
                  )}
                </div>
              </div>
            </div>
          </section>

          {error ? <p className="flint-create-assistant-modal__error" role="alert">{error}</p> : null}
        </form>
      </DialogBody>

      <DialogFooter className="flint-create-assistant-modal__footer" separator>
        <span className="flint-create-assistant-modal__shortcut">{t('nav.assistants.createModal.submitShortcut')}</span>
        <Button type="button" variant="secondary" size="sm" disabled={submitting} onClick={onClose}>
          {t('actions.cancel')}
        </Button>
        <Button type="submit" form={formId} variant="primary" size="sm" loading={submitting} data-testid="create-assistant-submit-btn">
          {t('nav.assistants.createModal.submit')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
};

export default CreateAssistantModal;
