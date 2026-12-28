import { appearanceSelectionPersistence } from '@/infrastructure/api/adapters/appearance-selection-adapter';
import { createLogger } from '@/shared/utils/logger';
import {
  builtinAppearanceCatalog,
  getBuiltinAppearance,
  getSystemAppearanceId,
  getSystemMode,
} from '../builtins/catalog';
import { composeAppearancePackage } from '../builtins/composeAppearancePackage';
import { isLegacyBuiltinAppearanceId, migrateLegacyAppearanceId } from '../builtins/legacyThemeMigration';
import { getPrismTemperature, isPrismAppearanceId } from '../builtins/prismPalettes';
import { appearancePreferencesStore } from '../preferences/appearancePreferencesStore';
import type { FlintSkin } from '../flint/skinTypes';
import type { AppearancePackageParser } from '../schema/AppearancePackageParser';
import {
  noopAppearanceSyncPort,
  type AppearanceCommittedEvent,
  type AppearanceSyncPort,
} from '../sync/AppearanceSync';
import {
  SYSTEM_APPEARANCE_ID,
  APPEARANCE_SCHEMA_VERSION,
  type AppearanceCatalogEntry,
  type AppearanceImportOptions,
  type AppearanceMarketOrigin,
  type AppearancePackage,
  type AppearanceSelectionId,
  type AppearanceServiceSnapshot,
  type AppearanceStorage,
  type ResolvedAppearance,
  type StoredAppearanceAsset,
  type StoredAppearanceCatalogEntry,
  type StoredAppearancePackage,
} from '../types';
import type { AppearanceRuntime } from './AppearanceRuntime';

const log = createLogger('AppearanceService');
const MAX_SEEN_SYNC_EVENTS = 256;

interface AppearanceSource {
  pkg: AppearancePackage;
  assets: StoredAppearancePackage['assets'];
  importedAt?: string;
  skinCss?: string;
  skin?: FlintSkin;
}

interface ApplySelectionOptions {
  persist: boolean;
  publish: boolean;
  initializeRuntime?: boolean;
  force?: boolean;
  temperatureHint?: 'cool' | 'warm';
  skipTemperatureStoreSync?: boolean;
}

declare global {
  // Injected by the desktop webview initialization script before the frontend
  // bundle runs. Both values are single-use startup hints.
  var __OPENBITFUN_BOOTSTRAP_APPEARANCE_ID__: string | undefined;
  var __OPENBITFUN_BOOTSTRAP_APPEARANCE_SELECTION__: string | undefined;
}

type BootstrapAppearanceSource = Pick<typeof globalThis,
  '__OPENBITFUN_BOOTSTRAP_APPEARANCE_ID__' | '__OPENBITFUN_BOOTSTRAP_APPEARANCE_SELECTION__'>;
const consumedAppearanceSources = new WeakSet<BootstrapAppearanceSource>();

export function consumeBootstrapAppearance(source: BootstrapAppearanceSource = globalThis): {
  resolvedId?: string;
  selection?: AppearanceSelectionId;
} {
  if (consumedAppearanceSources.has(source)) return {};
  const resolvedId = source.__OPENBITFUN_BOOTSTRAP_APPEARANCE_ID__;
  const selection = source.__OPENBITFUN_BOOTSTRAP_APPEARANCE_SELECTION__;
  // Electron's contextBridge exposes immutable globals; Reflect.deleteProperty
  // returns false instead of throwing here. Do not consume those hints twice.
  const deletedId = Reflect.deleteProperty(source, '__OPENBITFUN_BOOTSTRAP_APPEARANCE_ID__');
  const deletedSelection = Reflect.deleteProperty(source, '__OPENBITFUN_BOOTSTRAP_APPEARANCE_SELECTION__');
  if (!deletedId || !deletedSelection) consumedAppearanceSources.add(source);
  return {
    resolvedId: typeof resolvedId === 'string' && resolvedId.trim() ? resolvedId.trim() : undefined,
    selection: typeof selection === 'string' && selection.trim() ? selection.trim() : undefined,
  };
}

function importedCatalogEntry(value: StoredAppearanceCatalogEntry): AppearanceCatalogEntry {
  const {
    schemaVersion: _schemaVersion,
    archiveSchemaVersion: _archiveSchemaVersion,
    ...entry
  } = value;
  return { ...entry, source: 'imported' };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function appearanceCatalogsEqual(
  left: readonly AppearanceCatalogEntry[],
  right: readonly AppearanceCatalogEntry[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((entry, index) => {
    const candidate = right[index];
    return entry.id === candidate.id
      && entry.name === candidate.name
      && entry.author === candidate.author
      && entry.description === candidate.description
      && entry.version === candidate.version
      && entry.mode === candidate.mode
      && entry.source === candidate.source
      && entry.importedAt === candidate.importedAt
      && entry.isFlintSkin === candidate.isFlintSkin
      && entry.localOverride === candidate.localOverride
      && marketOriginsEqual(entry.marketOrigin, candidate.marketOrigin);
  });
}

function marketOriginsEqual(
  left: AppearanceMarketOrigin | undefined,
  right: AppearanceMarketOrigin | undefined,
): boolean {
  if (!left || !right) return left === right;
  return left.listingId === right.listingId
    && left.slug === right.slug
    && left.releaseId === right.releaseId
    && left.releaseNumber === right.releaseNumber
    && left.packageId === right.packageId
    && left.packageVersion === right.packageVersion
    && left.packageSha256 === right.packageSha256;
}

function createEventId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function hasLocalStoredTemperature(): boolean {
  try {
    if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') return false;
    for (const key of ['openbitfun:appearance:preferences', 'flint.appearance.prism.prefs.v2']) {
      const raw = window.localStorage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as { preferredTemperature?: unknown } | null;
      if (parsed && (parsed.preferredTemperature === 'cool' || parsed.preferredTemperature === 'warm')) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

export class AppearanceService {
  private snapshot: AppearanceServiceSnapshot = {
    initialized: false,
    status: 'initializing',
    persistedSelectionId: null,
    selectedAppearanceId: SYSTEM_APPEARANCE_ID,
    resolvedAppearanceId: null,
    appearances: builtinAppearanceCatalog,
    current: null,
  };
  private listeners = new Set<(snapshot: AppearanceServiceSnapshot) => void>();
  private initializePromise: Promise<void> | null = null;
  private mutationQueue: Promise<void> = Promise.resolve();
  private systemMedia: MediaQueryList | null = null;
  private syncUnsubscribe: (() => void) | null = null;
  private preferencesUnsubscribe: (() => void) | null = null;
  private lastPreferredTemperature = appearancePreferencesStore.getState().preferredTemperature;
  private committedPreferredTemperature = appearancePreferencesStore.getState().preferredTemperature;
  private temperatureMutationEpoch = 0;
  private suppressingTemperatureEvent = false;
  private reconciliationQueued = false;
  private activeSource: AppearanceSource | null = null;
  private previewingSkin = false;
  private persistedSelectionId: AppearanceSelectionId | null = null;
  private readonly sourceId = createEventId();
  private readonly seenSyncEvents = new Set<string>();

  private readonly handleSystemAppearanceChange = () => {
    void this.initialize()
      .then(() => this.enqueueMutation(async () => {
        const selected = this.snapshot.selectedAppearanceId;
        if (this.previewingSkin || (selected !== SYSTEM_APPEARANCE_ID && !this.activeSource?.skin?.variants)) return;
        await this.applySelectionTransaction(selected, {
          persist: false,
          publish: false,
          force: true,
        });
      }))
      .catch(error => {
        log.error('Failed to follow system appearance', { error });
      });
  };
  private setLocalPreferredTemperature(temperature: 'cool' | 'warm'): void {
    this.suppressingTemperatureEvent = true;
    try {
      appearancePreferencesStore.getState().setPreferredTemperature(temperature);
      this.lastPreferredTemperature = temperature;
      this.committedPreferredTemperature = temperature;
    } finally {
      this.suppressingTemperatureEvent = false;
    }
  }

  private readonly handlePreferredTemperatureChange = () => {
    if (this.suppressingTemperatureEvent) return;
    const targetTemp = appearancePreferencesStore.getState().preferredTemperature;
    if (targetTemp === this.lastPreferredTemperature) return;
    this.lastPreferredTemperature = targetTemp;
    if (this.previewingSkin || this.snapshot.selectedAppearanceId !== SYSTEM_APPEARANCE_ID) return;
    const epoch = ++this.temperatureMutationEpoch;
    void this.enqueueMutation(async () => {
      if (this.previewingSkin || this.snapshot.selectedAppearanceId !== SYSTEM_APPEARANCE_ID) return;
      const rollbackTemp = this.committedPreferredTemperature;
      let hostTempWriteSucceeded = false;
      try {
        hostTempWriteSucceeded = await appearanceSelectionPersistence.writeTemperature(targetTemp);
        await this.applySelectionTransaction(SYSTEM_APPEARANCE_ID, {
          persist: false,
          publish: false,
          force: true,
          temperatureHint: targetTemp,
          skipTemperatureStoreSync: true,
        });
        this.committedPreferredTemperature = targetTemp;
        if (epoch === this.temperatureMutationEpoch) {
          this.setLocalPreferredTemperature(targetTemp);
        }
      } catch (error) {
        if (hostTempWriteSucceeded) {
          try {
            await appearanceSelectionPersistence.writeTemperature(rollbackTemp);
          } catch (rollbackError) {
            log.error('Failed to roll back host appearance temperature', { error: rollbackError });
          }
        }
        try {
          this.setLocalPreferredTemperature(rollbackTemp);
        } catch {
          this.lastPreferredTemperature = rollbackTemp;
          this.committedPreferredTemperature = rollbackTemp;
        }
        throw error;
      }
    }).catch(error => {
      log.error('Failed to update system appearance temperature pair', { error });
    });
  };
  private readonly handleWindowFocus = () => this.scheduleReconciliation();
  private readonly handleVisibilityChange = () => {
    if (typeof document === 'undefined' || document.visibilityState === 'visible') {
      this.scheduleReconciliation();
    }
  };

  constructor(
    private readonly runtime: AppearanceRuntime,
    private readonly parser: AppearancePackageParser,
    private readonly storage: AppearanceStorage,
    private readonly syncPort: AppearanceSyncPort = noopAppearanceSyncPort,
  ) {}

  initialize({ deferCatalog = false } = {}): Promise<void> {
    if (this.initializePromise) return this.initializePromise;
    this.initializePromise = this.initializeInternal(deferCatalog);
    return this.initializePromise;
  }

  /** Index installed packages without replaying a startup selection or interrupting a preview. */
  async hydrateCatalog(): Promise<void> {
    await this.initialize({ deferCatalog: true });
    const previous = this.snapshot.appearances;
    const appearances = await this.loadCatalog();
    await this.enqueueMutation(async () => {
      // Imports, deletes and sync can publish a newer complete catalog during this read.
      if (previous === this.snapshot.appearances && !appearanceCatalogsEqual(previous, appearances)) {
        this.setSnapshot({ ...this.snapshot, appearances });
      }
    });
  }

  getSnapshot(): AppearanceServiceSnapshot {
    return this.snapshot;
  }

  hasAppliedPendingSelection(id: AppearanceSelectionId): boolean {
    const normalizedId = migrateLegacyAppearanceId(id);
    if (this.snapshot.status !== 'applying' || this.snapshot.pendingSelectionId !== normalizedId) {
      return false;
    }
    const resolvedId = normalizedId === SYSTEM_APPEARANCE_ID ? getSystemAppearanceId() : normalizedId;
    return this.runtime.getSnapshot()?.id === resolvedId;
  }

  getPackage(id: string): Promise<AppearancePackage | null> {
    const builtin = getBuiltinAppearance(id);
    if (builtin) return Promise.resolve(builtin);
    return this.storage.get(id).then(stored => stored?.manifest ?? null);
  }

  async getPreviewAsset(id: string): Promise<StoredAppearanceAsset | null> {
    const stored = await this.storage.get(id);
    if (!stored) return null;
    const explicitId = stored.manifest.preview?.assetId;
    const fallbackId = explicitId
      ?? (stored.assets.preview?.mimeType.startsWith('image/') ? 'preview' : undefined)
      ?? (stored.assets.background?.mimeType.startsWith('image/') ? 'background' : undefined)
      ?? Object.keys(stored.assets).find(assetId => stored.assets[assetId].mimeType.startsWith('image/'));
    return fallbackId ? stored.assets[fallbackId] ?? null : null;
  }

  subscribe(listener: (snapshot: AppearanceServiceSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async select(id: AppearanceSelectionId): Promise<void> {
    await this.initialize();
    const normalizedId = migrateLegacyAppearanceId(id);
    await this.enqueueMutation(() => this.applySelectionTransaction(normalizedId, {
      persist: true,
      publish: true,
    }));
  }

  async previewSkin(skin: FlintSkin, mode: AppearancePackage['mode']): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(async () => {
      const { skinPackage } = await import('../flint/skinPackage');
      const current = await this.runtime.applyPackage(skinPackage('flint-preview', skin, mode), {}, skin.css);
      this.previewingSkin = true;
      this.setSnapshot({ ...this.snapshot, current });
    });
  }

  async cancelSkinPreview(): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(async () => {
      if (!this.previewingSkin) return;
      await this.applySelectionTransaction(this.snapshot.selectedAppearanceId, { persist: false, publish: false, force: true });
    });
  }

  async importSkin(skin: FlintSkin, id = `flint-skin.${createEventId()}`): Promise<AppearanceCatalogEntry> {
    await this.initialize();
    const { skinPackage } = await import('../flint/skinPackage');
    const pkg = skinPackage(id, skin, skin.appearance);
    const zip = await import('@zip.js/zip.js');
    const writer = new zip.ZipWriter(new zip.Uint8ArrayWriter(), { bufferedWrite: true, zip64: false });
    await writer.add('appearance.json', new zip.TextReader(JSON.stringify(pkg)), { useWebWorkers: false });
    const archiveBytes = await writer.close();
    const archive = archiveBytes.buffer.slice(
      archiveBytes.byteOffset,
      archiveBytes.byteOffset + archiveBytes.byteLength,
    ) as ArrayBuffer;
    const parsed = await this.parser.parse(archive);
    return this.storeImportedPackage({ ...parsed, flintSkin: skin });
  }

  async exportSkin(): Promise<FlintSkin | null> {
    const id = this.snapshot.resolvedAppearanceId;
    const original = id ? await this.storage.get(id) : null;
    if (original?.flintSkin) return original.flintSkin;
    const current = this.previewingSkin && this.activeSource
      ? this.runtime.preflight(this.activeSource.pkg, this.activeSource.assets)
      : this.snapshot.current;
    if (!current) return null;
    const { exportResolvedSkin } = await import('../flint/skinPackage');
    return exportResolvedSkin(current);
  }

  /** Apply state that was already persisted by another product-control port. */
  async reconcilePersistedState(): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(() => this.reconcileExternalState());
  }

  async importPackage(
    source: ArrayBuffer,
    options: AppearanceImportOptions = {},
  ): Promise<AppearanceCatalogEntry> {
    await this.initialize();
    return this.storeImportedPackage(await this.parser.parse(source), options);
  }

  private async storeImportedPackage(
    parsed: StoredAppearancePackage,
    options: AppearanceImportOptions = {},
  ): Promise<AppearanceCatalogEntry> {
    if (getBuiltinAppearance(parsed.manifest.id) || isLegacyBuiltinAppearanceId(parsed.manifest.id)) {
      throw new Error(`Imported appearance cannot replace a builtin appearance: ${parsed.manifest.id}`);
    }
    const marketOrigin = options.marketOrigin;
    if (marketOrigin && parsed.manifest.id !== marketOrigin.packageId) {
      throw new Error(
        `Downloaded appearance id ${parsed.manifest.id} does not match the reviewed package ${marketOrigin.packageId}`,
      );
    }
    if (marketOrigin && parsed.manifest.version !== marketOrigin.packageVersion) {
      throw new Error(
        `Downloaded appearance version ${parsed.manifest.version} does not match the reviewed release ${marketOrigin.packageVersion}`,
      );
    }
    const source = await this.sourceForStored(parsed);
    this.runtime.preflight(source.pkg, source.assets);

    return this.enqueueMutation(async () => {
      const id = parsed.manifest.id;
      const previousStored = await this.storage.get(id);
      if (parsed.flintSkin && previousStored && !previousStored.flintSkin) {
        throw new Error(`Flint Skin cannot replace an Appearance package: ${id}`);
      }
      if (marketOrigin && previousStored?.marketOrigin
        && previousStored.marketOrigin.listingId !== marketOrigin.listingId) {
        throw new Error(
          `Appearance ${id} is already linked to a different market listing`,
        );
      }
      const stored: StoredAppearancePackage = marketOrigin
        ? { ...parsed, marketOrigin, localOverride: false }
        : previousStored?.marketOrigin
          ? {
              ...parsed,
              marketOrigin: previousStored.marketOrigin,
              localOverride: true,
            }
          : parsed;
      const previousSnapshot = this.snapshot;
      const previousSource = this.activeSource;
      const rehydratesPersistedSelection = previousSnapshot.status === 'degraded'
        && previousSnapshot.selectedAppearanceId === SYSTEM_APPEARANCE_ID
        && this.persistedSelectionId === id;
      const active = previousSnapshot.selectedAppearanceId === id || rehydratesPersistedSelection;
      let applied: ResolvedAppearance | null = null;
      let storageCommitted = false;
      this.setApplying(active ? id : undefined);

      try {
        if (active && !this.previewingSkin) applied = await this.applySource(source);
        await this.storage.put(stored);
        storageCommitted = true;
        const appearances = await this.loadCatalog();
        if ((active && !rehydratesPersistedSelection) || applied) {
          this.activeSource = source;
        }
        this.setSnapshot({
          ...previousSnapshot,
          status: 'ready',
          pendingSelectionId: undefined,
          lastError: undefined,
          appearances,
          ...(applied ? {
            current: applied,
            resolvedAppearanceId: id,
            unavailableSelectionId: rehydratesPersistedSelection
              ? undefined
              : previousSnapshot.unavailableSelectionId,
            selectedAppearanceId: rehydratesPersistedSelection
              ? id
              : previousSnapshot.selectedAppearanceId,
          } : {}),
        });
        const imported = appearances.find(item => item.id === id);
        if (!imported) throw new Error(`Imported appearance catalog entry is missing: ${id}`);
        await this.publish({
          kind: 'package-upserted',
          eventId: createEventId(),
          sourceId: this.sourceId,
          packageId: id,
          version: stored.manifest.version,
        });
        return imported;
      } catch (error) {
        const compensationErrors: string[] = [];
        if (storageCommitted) {
          try {
            await this.restoreStoredPackage(id, previousStored);
          } catch (restoreError) {
            compensationErrors.push(`storage rollback failed: ${errorMessage(restoreError)}`);
          }
        }
        let restoredCurrent = previousSnapshot.current;
        let restoredResolvedAppearanceId = previousSnapshot.resolvedAppearanceId;
        if (applied) {
          try {
            restoredCurrent = await this.restoreRuntime(previousSource, previousSnapshot.current);
            this.activeSource = previousSource;
          } catch (restoreError) {
            compensationErrors.push(`runtime rollback failed: ${errorMessage(restoreError)}`);
            const runtimeSnapshot = this.runtime.getSnapshot();
            restoredCurrent = runtimeSnapshot;
            restoredResolvedAppearanceId = runtimeSnapshot?.id ?? null;
            this.activeSource = runtimeSnapshot?.id === id
              ? source
              : previousSource;
          }
        } else {
          this.activeSource = previousSource;
        }
        this.setSnapshot({
          ...previousSnapshot,
          status: compensationErrors.length > 0 ? 'degraded' : previousSnapshot.status,
          pendingSelectionId: undefined,
          lastError: [errorMessage(error), ...compensationErrors].join('; '),
          current: restoredCurrent,
          resolvedAppearanceId: restoredResolvedAppearanceId,
        });
        throw error;
      }
    });
  }

  async exportPackage(id: string): Promise<ArrayBuffer> {
    const stored = await this.getStoredPackage(id);
    if (!stored) throw new Error(`Imported appearance package not found: ${id}`);
    return stored.archive.slice(0);
  }

  activate(id: string): Promise<void> {
    return this.select(id);
  }

  deactivate(): Promise<void> {
    return this.select(SYSTEM_APPEARANCE_ID);
  }

  async deletePackage(id: string): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(async () => {
      if (getBuiltinAppearance(id) || isLegacyBuiltinAppearanceId(id)) {
        throw new Error(`Builtin appearance cannot be deleted: ${id}`);
      }
      const previousStored = await this.storage.get(id);
      const previousSnapshot = this.snapshot;
      const wasActive = previousSnapshot.selectedAppearanceId === id;
      let storageCommitted = false;
      try {
        await this.storage.delete(id);
        storageCommitted = true;
        const appearances = await this.loadCatalog();
        if (wasActive) {
          await this.applySelectionTransaction(SYSTEM_APPEARANCE_ID, {
            persist: true,
            publish: false,
          });
        }
        this.setSnapshot({ ...this.snapshot, appearances });
      } catch (error) {
        const compensationErrors: string[] = [];
        const selectionCompensationDegraded = this.snapshot.status === 'degraded';
        if (storageCommitted && previousStored) {
          try {
            await this.storage.put(previousStored);
          } catch (restoreError) {
            compensationErrors.push(`storage rollback failed: ${errorMessage(restoreError)}`);
          }
        }
        if (selectionCompensationDegraded) {
          compensationErrors.push('selection rollback did not fully restore persisted state');
        }
        const currentSnapshot = this.runtime.getSnapshot();
        const selectedAppearanceId = currentSnapshot?.id === getSystemAppearanceId()
          ? SYSTEM_APPEARANCE_ID
          : previousSnapshot.selectedAppearanceId;
        this.setSnapshot({
          ...previousSnapshot,
          status: compensationErrors.length > 0 ? 'degraded' : 'ready',
          pendingSelectionId: undefined,
          lastError: [errorMessage(error), ...compensationErrors].join('; '),
          selectedAppearanceId,
          current: currentSnapshot ?? previousSnapshot.current,
          resolvedAppearanceId: currentSnapshot?.id ?? previousSnapshot.resolvedAppearanceId,
        });
        throw error;
      }
      if (wasActive) await this.publishSelection(SYSTEM_APPEARANCE_ID);
      await this.publish({
        kind: 'package-deleted',
        eventId: createEventId(),
        sourceId: this.sourceId,
        packageId: id,
      });
    });
  }

  async dispose(): Promise<void> {
    this.detachSystemListener();
    this.detachReconciliationListeners();
    this.preferencesUnsubscribe?.();
    this.preferencesUnsubscribe = null;
    this.syncUnsubscribe?.();
    this.syncUnsubscribe = null;
    this.syncPort.dispose?.();
    await this.runtime.dispose();
    this.activeSource = null;
  }

  private async initializeInternal(deferCatalog: boolean): Promise<void> {
    this.attachSyncListener();
    if (!this.preferencesUnsubscribe) {
      this.preferencesUnsubscribe = appearancePreferencesStore.subscribe(this.handlePreferredTemperatureChange);
    }
    const bootstrap = consumeBootstrapAppearance();
    const configuredSelection = bootstrap.selection
      ?? await appearanceSelectionPersistence.read();
    const rawSelected = typeof configuredSelection === 'string' && configuredSelection.trim()
      ? configuredSelection.trim()
      : SYSTEM_APPEARANCE_ID;
    const selected = migrateLegacyAppearanceId(rawSelected);
    let initialTemperatureHint: 'cool' | 'warm' | undefined;
    if (configuredSelection === SYSTEM_APPEARANCE_ID && !hasLocalStoredTemperature()) {
      const hostTemp = await appearanceSelectionPersistence.readTemperature().catch(error => {
        log.warn('Failed to read host appearance temperature during cold start', { error });
        return undefined;
      });
      if (hostTemp) {
        initialTemperatureHint = hostTemp;
      } else if (bootstrap.resolvedId && isPrismAppearanceId(bootstrap.resolvedId)) {
        initialTemperatureHint = getPrismTemperature(bootstrap.resolvedId);
      }
    } else if (selected === SYSTEM_APPEARANCE_ID && !hasLocalStoredTemperature()
      && bootstrap.resolvedId && isPrismAppearanceId(bootstrap.resolvedId)) {
      initialTemperatureHint = getPrismTemperature(bootstrap.resolvedId);
    }
    this.persistedSelectionId = selected;
    try {
      await this.applySelectionTransaction(selected, {
        persist: false,
        publish: false,
        initializeRuntime: true,
        force: true,
        temperatureHint: initialTemperatureHint,
      });
      if (bootstrap.resolvedId && bootstrap.resolvedId !== this.snapshot.resolvedAppearanceId) {
        log.debug('Desktop bootstrap appearance differed from the initialized runtime appearance', {
          bootstrapAppearanceId: bootstrap.resolvedId,
          runtimeAppearanceId: this.snapshot.resolvedAppearanceId,
        });
      }
    } catch (error) {
      log.error('Configured appearance activation failed', { appearanceId: selected, error });
      await this.applySelectionTransaction(SYSTEM_APPEARANCE_ID, {
        persist: false,
        publish: false,
        initializeRuntime: true,
        force: true,
      });
      this.setSnapshot({
        ...this.snapshot,
        status: 'degraded',
        unavailableSelectionId: selected === SYSTEM_APPEARANCE_ID ? undefined : selected,
        lastError: errorMessage(error),
      });
    }
    // Resolve the selection by ID even when the discovery index is unavailable.
    if (!deferCatalog) {
      try {
        this.setSnapshot({ ...this.snapshot, appearances: await this.loadCatalog() });
      } catch (error) {
        log.warn('Failed to load appearance catalog', { error });
      }
    }
    this.attachSystemListener();
    this.attachReconciliationListeners();
  }

  private async applySelectionTransaction(
    selected: AppearanceSelectionId,
    options: ApplySelectionOptions,
  ): Promise<void> {
    const wasPreview = this.previewingSkin;
    const resolvedId = selected === SYSTEM_APPEARANCE_ID
      ? getSystemAppearanceId(options.temperatureHint)
      : selected;
    const unchanged = this.snapshot.initialized
      && this.snapshot.selectedAppearanceId === selected
      && this.snapshot.resolvedAppearanceId === resolvedId
      && (!options.persist || this.persistedSelectionId === selected);
    if (unchanged && !options.force && !wasPreview) return;

    const resolved = await this.resolvePackage(resolvedId);
    if (!resolved) throw new Error(`Appearance package not found: ${resolvedId}`);
    this.runtime.preflight(resolved.pkg, resolved.assets);

    const previousSnapshot = this.snapshot;
    const previousSource = this.activeSource;
    const previousPersistedSelectionId = this.persistedSelectionId;
    const previousPreferredTemperature = this.lastPreferredTemperature;
    const nextTemperature = options.temperatureHint ?? (
      isPrismAppearanceId(selected)
        ? getPrismTemperature(selected)
        : selected === SYSTEM_APPEARANCE_ID
          ? previousPreferredTemperature
          : null
    );
    this.setApplying(selected);
    let runtimeApplied = false;
    let persistenceAttempted = false;
    let temperatureWriteSucceeded = false;
    let temperatureCommitted = false;
    try {
      const current = options.initializeRuntime
        ? (resolved.skinCss === undefined
          ? await this.runtime.initialize(resolved.pkg, resolved.assets)
          : await this.runtime.applyPackage(resolved.pkg, resolved.assets, resolved.skinCss))
        : await this.applySource(resolved);
      runtimeApplied = true;
      if (options.persist) {
        persistenceAttempted = true;
        await appearanceSelectionPersistence.write(selected);
        this.persistedSelectionId = selected;
        if (nextTemperature !== null) {
          temperatureWriteSucceeded = await appearanceSelectionPersistence.writeTemperature(nextTemperature);
        }
      }
      if (!options.skipTemperatureStoreSync && nextTemperature !== null && nextTemperature !== this.lastPreferredTemperature) {
        this.setLocalPreferredTemperature(nextTemperature);
        temperatureCommitted = true;
      } else if (!options.skipTemperatureStoreSync && nextTemperature !== null) {
        this.committedPreferredTemperature = nextTemperature;
      }
      this.activeSource = resolved;
      this.previewingSkin = false;
      this.setSnapshot({
        ...previousSnapshot,
        initialized: true,
        status: 'ready',
        pendingSelectionId: undefined,
        lastError: undefined,
        selectedAppearanceId: selected,
        unavailableSelectionId: undefined,
        resolvedAppearanceId: resolvedId,
        current,
      });
      if (options.publish) await this.publishSelection(selected);
    } catch (error) {
      const compensationErrors: string[] = [];
      if (temperatureCommitted) {
        try {
          this.setLocalPreferredTemperature(previousPreferredTemperature);
        } catch {
          this.lastPreferredTemperature = previousPreferredTemperature;
        }
      }
      if (temperatureWriteSucceeded) {
        try {
          await appearanceSelectionPersistence.writeTemperature(previousPreferredTemperature);
        } catch (rollbackError) {
          compensationErrors.push(`temperature rollback failed: ${errorMessage(rollbackError)}`);
        }
      }
      if (persistenceAttempted && previousPersistedSelectionId !== null) {
        try {
          await appearanceSelectionPersistence.write(previousPersistedSelectionId);
          this.persistedSelectionId = previousPersistedSelectionId;
        } catch (rollbackError) {
          compensationErrors.push(`selection rollback failed: ${errorMessage(rollbackError)}`);
        }
      }
      let restoredCurrent = previousSnapshot.current;
      if (runtimeApplied) {
        try {
          restoredCurrent = await this.restoreRuntime(previousSource, previousSnapshot.current);
          this.previewingSkin = false;
        } catch (rollbackError) {
          compensationErrors.push(`runtime rollback failed: ${errorMessage(rollbackError)}`);
          const runtimeSnapshot = this.runtime.getSnapshot();
          this.previewingSkin = runtimeSnapshot?.id === 'flint-preview';
          this.activeSource = runtimeSnapshot?.id === resolvedId ? resolved : previousSource;
          this.setSnapshot({
            ...previousSnapshot,
            initialized: true,
            status: 'degraded',
            pendingSelectionId: undefined,
            lastError: [errorMessage(error), ...compensationErrors].join('; '),
            selectedAppearanceId: runtimeSnapshot?.id === resolvedId
              ? selected
              : previousSnapshot.selectedAppearanceId,
            resolvedAppearanceId: runtimeSnapshot?.id ?? null,
            current: runtimeSnapshot,
          });
          throw error;
        }
      }
      this.activeSource = previousSource;
      this.setSnapshot({
        ...previousSnapshot,
        status: compensationErrors.length > 0
          ? 'degraded'
          : previousSnapshot.initialized ? 'ready' : 'initializing',
        pendingSelectionId: undefined,
        lastError: [errorMessage(error), ...compensationErrors].join('; '),
        current: restoredCurrent,
      });
      throw error;
    }
  }

  private async restoreRuntime(
    source: AppearanceSource | null,
    fallback: ResolvedAppearance | null,
  ): Promise<ResolvedAppearance | null> {
    if (!source) return fallback;
    return this.applySource(source);
  }

  private async restoreStoredPackage(
    id: string,
    previous: StoredAppearancePackage | null,
  ): Promise<void> {
    try {
      if (previous) await this.storage.put(previous);
      else await this.storage.delete(id);
    } catch (error) {
      log.error('Failed to restore appearance package storage', { appearanceId: id, error });
      throw error;
    }
  }

  private async resolvePackage(id: string): Promise<AppearanceSource | null> {
    const builtin = getBuiltinAppearance(id);
    if (builtin) return { pkg: builtin, assets: {} };
    const stored = await this.getStoredPackage(id);
    return stored ? await this.sourceForStored(stored) : null;
  }

  private async sourceForStored(stored: StoredAppearancePackage): Promise<AppearanceSource> {
    const skin = stored.flintSkin;
    let pkg: AppearancePackage;
    if (skin) {
      const { resolveSkinMode, skinPackage } = await import('../flint/skinPackage');
      pkg = skinPackage(
        stored.manifest.id,
        skin,
        resolveSkinMode(skin, getSystemMode()),
      );
    } else {
      pkg = composeAppearancePackage(stored.manifest);
    }
    return {
      pkg,
      assets: stored.assets,
      importedAt: stored.importedAt,
      skinCss: skin?.css,
      skin,
    };
  }

  private applySource(source: AppearanceSource): Promise<ResolvedAppearance> {
    return source.skinCss === undefined ? this.runtime.applyPackage(source.pkg, source.assets)
      : this.runtime.applyPackage(source.pkg, source.assets, source.skinCss);
  }

  private async loadCatalog(): Promise<readonly AppearanceCatalogEntry[]> {
    const entries = await this.storage.listCatalog();
    const imported = entries.map(importedCatalogEntry);
    return [...builtinAppearanceCatalog, ...imported];
  }

  private async getStoredPackage(id: string): Promise<StoredAppearancePackage | null> {
    const stored = await this.storage.get(id);
    if (!stored) return null;
    if (stored.manifest.schemaVersion !== APPEARANCE_SCHEMA_VERSION
      || stored.archiveSchemaVersion !== APPEARANCE_SCHEMA_VERSION) {
      throw new Error(
        `Stored Appearance ${id} uses an unsupported schema and must be imported again`,
      );
    }
    return stored;
  }

  private attachSystemListener(): void {
    if (this.systemMedia || typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    this.systemMedia = window.matchMedia('(prefers-color-scheme: dark)');
    this.systemMedia.addEventListener('change', this.handleSystemAppearanceChange);
  }

  private detachSystemListener(): void {
    this.systemMedia?.removeEventListener('change', this.handleSystemAppearanceChange);
    this.systemMedia = null;
  }

  private attachReconciliationListeners(): void {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('focus', this.handleWindowFocus);
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }
  }

  private detachReconciliationListeners(): void {
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('focus', this.handleWindowFocus);
    }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
  }

  private scheduleReconciliation(): void {
    if (this.reconciliationQueued) return;
    this.reconciliationQueued = true;
    void this.initialize()
      .then(() => this.enqueueMutation(() => this.reconcileExternalState()))
      .catch(error => {
        log.error('Failed to reconcile appearance state', { error });
        this.setSnapshot({
          ...this.snapshot,
          status: 'degraded',
          pendingSelectionId: undefined,
          lastError: errorMessage(error),
        });
      })
      .finally(() => {
        this.reconciliationQueued = false;
      });
  }

  private async reconcileExternalState(): Promise<void> {
    const configuredSelection = await appearanceSelectionPersistence.read();
    const rawSelected = typeof configuredSelection === 'string' && configuredSelection.trim()
      ? configuredSelection.trim()
      : SYSTEM_APPEARANCE_ID;
    const selected = migrateLegacyAppearanceId(rawSelected);
    const appearances = await this.loadCatalog();
    this.persistedSelectionId = selected;
    if (!appearanceCatalogsEqual(this.snapshot.appearances, appearances)
      || this.snapshot.persistedSelectionId !== selected) {
      this.setSnapshot({ ...this.snapshot, appearances });
    }
    if (this.previewingSkin && this.snapshot.selectedAppearanceId === selected) return;

    const resolvedId = selected === SYSTEM_APPEARANCE_ID ? getSystemAppearanceId() : selected;
    const importedSelection = !getBuiltinAppearance(resolvedId);
    const importedEntry = importedSelection
      ? appearances.find(entry => entry.id === resolvedId && entry.source === 'imported')
      : undefined;
    const activeSource = this.activeSource;
    const importedSourceChanged = importedSelection && (
      !importedEntry
      || !activeSource
      || activeSource.pkg.id !== resolvedId
      || activeSource.pkg.version !== importedEntry.version
      || activeSource.importedAt !== importedEntry.importedAt
    );
    const needsApply = this.snapshot.selectedAppearanceId !== selected
      || this.snapshot.resolvedAppearanceId !== resolvedId
      || importedSourceChanged;
    if (!needsApply) return;

    try {
      await this.applySelectionTransaction(selected, {
        persist: false,
        publish: false,
        force: true,
      });
    } catch (error) {
      await this.applySelectionTransaction(SYSTEM_APPEARANCE_ID, {
        persist: false,
        publish: false,
        force: true,
      });
      this.setSnapshot({
        ...this.snapshot,
        status: 'degraded',
        unavailableSelectionId: selected === SYSTEM_APPEARANCE_ID ? undefined : selected,
        lastError: errorMessage(error),
      });
    }
  }

  private attachSyncListener(): void {
    if (this.syncUnsubscribe) return;
    this.syncUnsubscribe = this.syncPort.subscribe(event => {
      if (event.sourceId === this.sourceId || this.seenSyncEvents.has(event.eventId)) return;
      this.rememberSyncEvent(event.eventId);
      void this.initialize()
        .then(() => this.enqueueMutation(() => this.applySyncEvent(event)))
        .catch(error => {
          log.error('Failed to synchronize appearance mutation', { event, error });
          this.setSnapshot({
            ...this.snapshot,
            status: 'degraded',
            pendingSelectionId: undefined,
            lastError: errorMessage(error),
          });
        });
    });
  }

  private async applySyncEvent(event: AppearanceCommittedEvent): Promise<void> {
    if (event.kind === 'selection-changed') {
      const normalizedSelection = migrateLegacyAppearanceId(event.selectionId);
      this.persistedSelectionId = normalizedSelection;
      try {
        await this.applySelectionTransaction(normalizedSelection, {
          persist: false,
          publish: false,
          force: true,
        });
      } catch (error) {
        await this.applySelectionTransaction(SYSTEM_APPEARANCE_ID, {
          persist: false,
          publish: false,
          force: true,
        });
        this.setSnapshot({
          ...this.snapshot,
          status: 'degraded',
          unavailableSelectionId: normalizedSelection === SYSTEM_APPEARANCE_ID
            ? undefined
            : normalizedSelection,
          lastError: errorMessage(error),
        });
      }
      return;
    }

    const appearances = await this.loadCatalog();
    this.setSnapshot({ ...this.snapshot, appearances });
    if (event.kind === 'package-upserted') {
      if (this.snapshot.selectedAppearanceId === event.packageId
        || (this.persistedSelectionId === event.packageId
          && this.snapshot.unavailableSelectionId === event.packageId)) {
        await this.applySelectionTransaction(event.packageId, {
          persist: false,
          publish: false,
          force: true,
        });
      }
      return;
    }

    if (this.snapshot.selectedAppearanceId === event.packageId) {
      await this.applySelectionTransaction(SYSTEM_APPEARANCE_ID, {
        persist: false,
        publish: false,
        force: true,
      });
    }
  }

  private async publishSelection(selectionId: AppearanceSelectionId): Promise<void> {
    await this.publish({
      kind: 'selection-changed',
      eventId: createEventId(),
      sourceId: this.sourceId,
      selectionId,
    });
  }

  private async publish(event: AppearanceCommittedEvent): Promise<void> {
    try {
      await this.syncPort.publish(event);
    } catch (error) {
      log.warn('Failed to publish appearance mutation', { event, error });
    }
  }

  private rememberSyncEvent(eventId: string): void {
    this.seenSyncEvents.add(eventId);
    if (this.seenSyncEvents.size <= MAX_SEEN_SYNC_EVENTS) return;
    const oldest = this.seenSyncEvents.values().next().value as string | undefined;
    if (oldest) this.seenSyncEvents.delete(oldest);
  }

  private enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation, operation);
    this.mutationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private setApplying(pendingSelectionId?: AppearanceSelectionId): void {
    this.setSnapshot({
      ...this.snapshot,
      status: 'applying',
      pendingSelectionId,
      lastError: undefined,
    });
  }

  private setSnapshot(snapshot: AppearanceServiceSnapshot): void {
    this.snapshot = Object.freeze({
      ...snapshot,
      persistedSelectionId: this.persistedSelectionId,
      appearances: snapshot.appearances === this.snapshot.appearances
        ? this.snapshot.appearances : Object.freeze([...snapshot.appearances]),
    });
    this.listeners.forEach(listener => listener(this.snapshot));
  }
}
