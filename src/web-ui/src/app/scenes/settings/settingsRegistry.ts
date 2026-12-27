import { clientMetadata } from './catalog/clientMetadata';
import { aiMetadata } from './catalog/aiMetadata';
import { hostMetadata } from './catalog/hostMetadata';
import type { I18nNamespace } from '@/infrastructure/i18n/types';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { lazyWithRecovery, type RecoverableLazyComponent } from '@/shared/utils/lazyWithRecovery';
import {
  Archive,
  Bot,
  Brain,
  ChartNoAxesCombined,
  Code2,
  Cpu,
  DatabaseBackup,
  FolderGit2,
  Globe,
  HardDrive,
  Keyboard,
  LayoutGrid,
  MessageSquare,
  Mic,
  MousePointerClick,
  Network,
  Palette,
  Play,
  Plug,
  Settings2,
  ShieldCheck,
  Smartphone,
  SquareTerminal,
  Stethoscope,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import type { ComponentType } from 'react';
import type {
  SettingsCategoryId,
  SettingsPageId,
  SettingsPageProps,
  SettingsSectionId,
  SettingsViewId,
} from './settingsTypes';

export interface SettingsSearchPhrase {
  namespace: I18nNamespace;
  key: string;
}

export interface SettingsViewManifest {
  id: SettingsViewId;
  labelKey: string;
  keywords: readonly string[];
  searchPhrases: readonly SettingsSearchPhrase[];
}

export interface SettingsSectionManifest {
  id: SettingsSectionId;
  labelKey: string;
  keywords: readonly string[];
  searchPhrases: readonly SettingsSearchPhrase[];
}

type SettingsPageModule = { default: ComponentType<SettingsPageProps> };

export interface SettingsPageManifest {
  id: SettingsPageId;
  categoryId: SettingsCategoryId;
  icon: LucideIcon;
  labelKey: string;
  descriptionKey: string;
  keywords: readonly string[];
  namespaces: readonly I18nNamespace[];
  searchPhrases: readonly SettingsSearchPhrase[];
  views?: readonly SettingsViewManifest[];
  sections?: readonly SettingsSectionManifest[];
  load: () => Promise<SettingsPageModule>;
  component: RecoverableLazyComponent<ComponentType<SettingsPageProps>>;
  /** Filled by preload so a warm destination does not suspend on React.lazy's first render. */
  resolvedComponent?: ComponentType<SettingsPageProps>;
}

type SettingsPageDefinition = Omit<SettingsPageManifest, 'component'>;

function definePage(definition: SettingsPageDefinition): SettingsPageManifest {
  const component = lazyWithRecovery(definition.load);
  return {
    ...definition,
    load: component.preload,
    component,
  };
}

export const SETTINGS_PAGE_MANIFESTS: readonly SettingsPageManifest[] = [
  definePage({
    id: 'application.general', categoryId: 'application', icon: Settings2,
    ...clientMetadata['application.general'],
    load: () => import('./v2/GeneralPage'),
  }),
  definePage({
    id: 'application.appearance', categoryId: 'application', icon: Palette,
    ...clientMetadata['application.appearance'],
    load: () => import('./v2/AppearancePage'),
  }),
  definePage({
    id: 'application.input', categoryId: 'application', icon: Keyboard,
    ...clientMetadata['application.input'],
    load: () => import('./v2/chat-input/ChatInputPage'),
  }),
  definePage({
    id: 'application.network', categoryId: 'application', icon: Network,
    ...clientMetadata['application.network'],
    load: () => import('./v2/ConnectivityPage'),
  }),
  definePage({
    id: 'application.remote', categoryId: 'application', icon: Smartphone,
    ...clientMetadata['application.remote'],
    load: () => import('./v2/ConnectivityPage'),
  }),
  definePage({
    id: 'ai.models', categoryId: 'ai', icon: Cpu,
    ...aiMetadata['ai.models'],
    load: () => import('./v2/models/ModelsPage'),
  }),
  definePage({
    id: 'ai.media', categoryId: 'ai', icon: Mic,
    ...aiMetadata['ai.media'],
    load: () => import('./v2/media/MediaPage'),
  }),
  definePage({
    id: 'ai.session', categoryId: 'ai', icon: MessageSquare,
    ...aiMetadata['ai.session'],
    load: () => import('./v2/chat-input/ChatInputPage'),
  }),
  definePage({
    id: 'ai.memory', categoryId: 'ai', icon: Brain,
    ...aiMetadata['ai.memory'],
    load: () => import('./v2/memory/MemoryPage'),
  }),
  definePage({
    id: 'ai.execution', categoryId: 'ai', icon: Play,
    ...aiMetadata['ai.execution'],
    load: () => import('./v2/orchestration/OrchestrationPage'),
  }),
  definePage({
    id: 'ai.permissions', categoryId: 'ai', icon: ShieldCheck,
    ...aiMetadata['ai.permissions'],
    load: () => import('./v2/permissions/PermissionsPage'),
  }),
  definePage({
    id: 'development.editor', categoryId: 'development', icon: Code2,
    ...hostMetadata['development.editor'],
    load: () => import('./pages/development/EditorSettingsPage'),
  }),
  definePage({
    id: 'development.terminal', categoryId: 'development', icon: SquareTerminal,
    ...hostMetadata['development.terminal'],
    load: () => import('./pages/development/TerminalSettingsPage'),
  }),
  definePage({
    id: 'development.workspace', categoryId: 'development', icon: FolderGit2,
    ...hostMetadata['development.workspace'],
    load: () => import('./v2/workspace/WorkspaceSettingsEntry'),
  }),
  definePage({
    id: 'tools.mcp', categoryId: 'tools', icon: Plug,
    ...hostMetadata['tools.mcp'],
    load: () => import('./v2/tools/McpSubPage'),
  }),
  definePage({
    id: 'tools.web-search', categoryId: 'tools', icon: Globe,
    ...hostMetadata['tools.web-search'],
    load: () => import('./pages/tools/WebSearchSettingsPage'),
  }),
  definePage({
    id: 'tools.desktop-control', categoryId: 'tools', icon: MousePointerClick,
    ...hostMetadata['tools.desktop-control'],
    load: () => import('./v2/browser-control/BrowserControlPage'),
  }),
  definePage({
    id: 'tools.external-agents', categoryId: 'tools', icon: Bot,
    ...hostMetadata['tools.external-agents'],
    load: () => import('./v2/tools/AcpSubPage'),
  }),
  definePage({
    id: 'tools.automation', categoryId: 'tools', icon: Workflow,
    ...hostMetadata['tools.automation'],
    load: () => import('./v2/tools/AutomationPage'),
  }),
  definePage({
    id: 'tools.modules', categoryId: 'tools', icon: LayoutGrid,
    ...hostMetadata['tools.modules'],
    load: () => import('./pages/tools/ModulesPanelsSettingsPage'),
  }),
  definePage({
    id: 'data.usage', categoryId: 'data', icon: ChartNoAxesCombined,
    ...hostMetadata['data.usage'],
    load: () => import('./pages/data/UsageStatisticsSettingsPage'),
  }),
  definePage({
    id: 'data.storage', categoryId: 'data', icon: HardDrive,
    ...hostMetadata['data.storage'],
    load: () => import('./pages/data/StorageSettingsPage'),
  }),
  definePage({
    id: 'data.backup', categoryId: 'data', icon: DatabaseBackup,
    ...hostMetadata['data.backup'],
    load: () => import('./pages/data/BackupImportSettingsPage'),
  }),
  definePage({
    id: 'data.archived', categoryId: 'data', icon: Archive,
    ...hostMetadata['data.archived'],
    load: () => import('./pages/data/ArchivedSessionsSettingsPage'),
  }),
  definePage({
    id: 'data.diagnostics', categoryId: 'data', icon: Stethoscope,
    ...hostMetadata['data.diagnostics'],
    load: () => import('./v2/diagnostics/DiagnosticsPage'),
  }),
] as const;

export interface SettingsCategory {
  id: SettingsCategoryId;
  labelKey: string;
  pages: readonly SettingsPageManifest[];
}

const CATEGORY_ORDER: readonly SettingsCategoryId[] = ['application', 'ai', 'development', 'tools', 'data'];

export const SETTINGS_CATEGORIES: readonly SettingsCategory[] = CATEGORY_ORDER.map((categoryId) => ({
  id: categoryId,
  labelKey: `navigation.categories.${categoryId}`,
  pages: SETTINGS_PAGE_MANIFESTS.filter((page) => page.categoryId === categoryId),
}));

export const DEFAULT_SETTINGS_PAGE_ID: SettingsPageId = 'application.general';

const PAGE_BY_ID = new Map(SETTINGS_PAGE_MANIFESTS.map((page) => [page.id, page]));
const readyPages = new Set<SettingsPageId>();
const pendingPages = new Map<SettingsPageId, Promise<void>>();
let allSearchNamespacesPromise: Promise<void> | null = null;

export function getSettingsPageManifest(pageId: SettingsPageId): SettingsPageManifest {
  return PAGE_BY_ID.get(pageId) ?? PAGE_BY_ID.get(DEFAULT_SETTINGS_PAGE_ID)!;
}

export function isSettingsPageId(value: string): value is SettingsPageId {
  return PAGE_BY_ID.has(value as SettingsPageId);
}

export function isSettingsPageReady(pageId: SettingsPageId): boolean {
  return readyPages.has(pageId);
}

async function preloadNamespaces(namespaces: readonly I18nNamespace[]): Promise<void> {
  const { i18nService } = await import('@/infrastructure/i18n/core/I18nService');
  await Promise.all(namespaces.map((namespace) => i18nService.loadNamespace(namespace)));
}

export function preloadSettingsShell(): Promise<void> {
  return preloadNamespaces(['settings']);
}

export function preloadAllSettingsSearchNamespaces(): Promise<void> {
  if (allSearchNamespacesPromise) return allSearchNamespacesPromise;
  const namespaces = new Set<I18nNamespace>(['settings']);
  for (const page of SETTINGS_PAGE_MANIFESTS) {
    for (const ns of page.namespaces) namespaces.add(ns);
    for (const entry of [page, ...(page.sections ?? []), ...(page.views ?? [])]) {
      for (const { namespace } of entry.searchPhrases) namespaces.add(namespace);
    }
  }
  allSearchNamespacesPromise = preloadNamespaces(Array.from(namespaces)).catch(() => {
    allSearchNamespacesPromise = null;
  });
  return allSearchNamespacesPromise;
}

export function preloadSettingsPage(pageId: SettingsPageId): Promise<void> {
  const scope = getActiveSurfaceScope();
  const prefetchData = () => {
    void import('./settingsDataPreload').then(({ preloadSettingsData }) => {
      if (scope.isCurrent()) return preloadSettingsData(pageId);
    }).catch(() => undefined);
  };
  if (readyPages.has(pageId)) {
    prefetchData();
    return Promise.resolve();
  }
  const pending = pendingPages.get(pageId);
  if (pending) {
    // Module loading is shared across surfaces, but data prefetch must run for the current device epoch.
    void pending.then(prefetchData).catch(() => undefined);
    return pending;
  }
  const page = getSettingsPageManifest(pageId);
  const namespaces = preloadNamespaces(['settings', ...page.namespaces]);
  // Legacy configuration projections can use translated labels while normalizing.
  void namespaces.then(prefetchData).catch(() => undefined);
  const request = Promise.all([page.load(), namespaces])
    .then(([module]) => {
      page.resolvedComponent = module.default;
      readyPages.add(pageId);
    })
    .finally(() => { pendingPages.delete(pageId); });
  pendingPages.set(pageId, request);
  return request;
}
