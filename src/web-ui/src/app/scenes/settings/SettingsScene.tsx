import {
  cancelPendingSettingsNavigation,
  discardAndContinueSettingsNavigation,
  saveAndContinueSettingsNavigation,
  useSettingsDraftSnapshot,
} from '@/infrastructure/config/settingsDraftRegistry';
import { ConfirmDialog } from '@openbitfun/ui';
import React, { Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getActiveSurfaceScope, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { ConfigLoadingState, ConfigRetryState } from '@/infrastructure/config/components/common';
import { SettingsPage } from './pages/shared/SettingsPage';
import { useSettingsScrollRestoration } from './useSettingsScrollRestoration';
import { useTranslation } from 'react-i18next';
import { labels } from './catalog/labels';
import { isHub } from './catalog/pagesComposer';
import { useResults } from './catalog/search';
import { byId } from './catalog/catalog';
import {
  getSettingsPageManifest,
  isSettingsPageReady,
  preloadSettingsPage,
} from './settingsRegistry';
import './SettingsScene.scss';
import { useSettingsStore } from './settingsStore';
import type { SettingsPageId } from './settingsTypes';
import { HubPage } from './v2/HubPage';
import DevToolsPage from './v2/devtools/DevToolsPage';
import StoragePage from './v2/storage/StoragePage';
import UpdatesAboutPage from './v2/updates/UpdatesAboutPage';
import { ToolsHubPage } from './v2/tools/ToolsHubPage';
import { useRoute } from './v2/navigation';
import { SettingsSubPage } from './v2/primitives';
import { SearchResults } from './v2/SearchResults';
import { isSubPageRoute, popSubPage } from './v2/subPageStack';
import { useRowFocus } from './v2/useRowFocus';

function SettingsSceneLoading({ pageId }: { pageId: SettingsPageId }) {
  const { t } = useTranslation('common');
  return (
    <SettingsPage pageId={pageId} data-openbitfun-scene="settings" data-openbitfun-part="loading">
      <ConfigLoadingState label={t('app.loading')} rows={5} />
    </SettingsPage>
  );
}

interface SettingsSceneProps {
  isActive?: boolean;
  /** Render SearchResults in the scene pane (disabled when narrow directory drawer renders them inline). */
  showSearchResults?: boolean;
}

const V2_SELF_WRAPPED_PAGES = new Set([
  'appearance', 'connectivity', 'models', 'acp', 'mcp', 'orchestration', 'permissions',
  'browser-control', 'chat-input', 'media', 'memory', 'devtools', 'storage', 'diagnostics', 'updates-about',
]);

const SettingsScene: React.FC<SettingsSceneProps> = ({ isActive = true, showSearchResults = true }) => {
  const { t, i18n } = useTranslation('settings');
  const activePageId = useSettingsStore((state) => state.activePageId);
  const activeViewId = useSettingsStore((state) => state.activeViewId);
  const activeSectionId = useSettingsStore((state) => state.activeSectionId);
  const navigationRequestId = useSettingsStore((state) => state.navigationRequestId);
  const searchQuery = useSettingsStore((state) => state.searchQuery);
  const { pendingNavigation } = useSettingsDraftSnapshot();
  const scope = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope, getActiveSurfaceScope);
  const contentRef = useRef<HTMLDivElement>(null);
  const [preparation, setPreparation] = useState<{ pageId: SettingsPageId; error: boolean } | null>(null);
  const [retry, setRetry] = useState(0);
  const { t: tErrors } = useTranslation('errors');
  const route = useRoute();
  const copy = labels(i18n?.language);
  const query = showSearchResults ? searchQuery.trim() : '';
  const searchGroups = useResults(query);
  const showHub = isHub(route.page) && !route.subPage;
  const isMcpDetail = route.page === 'mcp' && Boolean(route.subPage?.startsWith('mcp:'));
  const wrapSubPage = !showHub && isSubPageRoute(route) && !V2_SELF_WRAPPED_PAGES.has(route.page) && !isMcpDetail;
  const bypassManifestPreload = showHub || route.page === 'storage' || route.page === 'updates-about' || route.page === 'devtools';
  const ready = bypassManifestPreload
    || isSettingsPageReady(activePageId)
    || (preparation?.pageId === activePageId && !preparation.error);
  const failed = !ready && preparation?.pageId === activePageId && preparation.error;

  useEffect(() => {
    if (bypassManifestPreload || isSettingsPageReady(activePageId)) return;
    let cancelled = false;
    void preloadSettingsPage(activePageId).then(
      () => { if (!cancelled) setPreparation({ pageId: activePageId, error: false }); },
      () => { if (!cancelled) setPreparation({ pageId: activePageId, error: true }); },
    );
    return () => { cancelled = true; };
  }, [activePageId, bypassManifestPreload, retry]);

  const fallbackSelector = route.rowId ? byId.get(route.rowId)?.selector : undefined;
  useSettingsScrollRestoration(
    contentRef,
    activePageId,
    scope.epoch,
    ready && !showHub && !route.rowId,
    activeSectionId,
    navigationRequestId,
    activeViewId,
    route.subPage,
  );
  useRowFocus(contentRef, route, navigationRequestId, ready && !query, fallbackSelector);
  const manifest = getSettingsPageManifest(activePageId);
  const Content = manifest.resolvedComponent ?? manifest.component;
  const pageBody = failed ? (
    <SettingsPage pageId={activePageId}>
      <ConfigRetryState
        message={tErrors('moduleLoad.description')}
        retryLabel={tErrors('moduleLoad.retry')}
        onRetry={() => { setPreparation(null); setRetry(value => value + 1); }}
      />
    </SettingsPage>
  ) : showHub ? (
    route.page === 'tools'
      ? <ToolsHubPage />
      : route.page === 'devtools'
        ? <DevToolsPage isActive={isActive} navigationRequestId={navigationRequestId} />
        : route.page === 'storage'
          ? <StoragePage isActive={isActive} navigationRequestId={navigationRequestId} />
          : <HubPage page={route.page} />
  ) : route.page === 'storage' ? (
    <StoragePage isActive={isActive} navigationRequestId={navigationRequestId} />
  ) : route.page === 'devtools' ? (
    <DevToolsPage isActive={isActive} sectionId={activeSectionId ?? undefined} navigationRequestId={navigationRequestId} />
  ) : route.page === 'updates-about' ? (
    <UpdatesAboutPage isActive={isActive} navigationRequestId={navigationRequestId} />
  ) : ready ? (
    <Suspense fallback={<SettingsSceneLoading pageId={activePageId} />}>
      <Content
        isActive={isActive}
        viewId={activeViewId ?? undefined}
        sectionId={activeSectionId ?? undefined}
        navigationRequestId={navigationRequestId}
      />
    </Suspense>
  ) : <SettingsSceneLoading pageId={activePageId} />;

  return (
    <div
      className="openbitfun-settings-scene"
      data-testid="settings-scene"
      data-settings-page={activePageId}
      data-settings-v2-page={route.page}
      data-settings-v2-subpage={route.subPage ?? undefined}
      data-settings-active={isActive ? 'true' : 'false'}
      data-openbitfun-scene="settings"
      data-openbitfun-part="root"
      data-openbitfun-page={activePageId}
    >
      <div ref={contentRef} className="openbitfun-settings-scene__content-wrapper">
        {query && (
          <SearchResults groups={searchGroups} query={query} />
        )}
        <div
          key={`${scope.epoch}:${route.page}:${route.subPage ?? ''}`}
          data-testid="settings-scene-content"
          data-openbitfun-scene="settings"
          data-openbitfun-part="content"
          data-openbitfun-page={activePageId}
          aria-hidden={query ? true : undefined}
          style={query ? { display: 'none' } : undefined}
        >
          {wrapSubPage ? (
            <SettingsSubPage parent={copy[route.page]} onBack={() => popSubPage(route)}>
              {pageBody}
            </SettingsSubPage>
          ) : pageBody}
        </div>
      </div>
      <ConfirmDialog
        open={pendingNavigation !== null && pendingNavigation.owner !== 'workspace-dialog'}
        testId="settings-unsaved-navigation-dialog"
        title={t('changeGuard.title')}
        message={pendingNavigation?.failed
          ? t('changeGuard.saveFailed')
          : t('changeGuard.message', {
            count: pendingNavigation?.resourceLabels.length ?? 0,
          })}
        preview={pendingNavigation?.resourceLabels.length ? (
          <ul className="openbitfun-settings-scene__draft-list">
            {pendingNavigation.resourceLabels.map((label, index) => (
              <li key={`${label}:${index}`}>{label}</li>
            ))}
          </ul>
        ) : undefined}
        cancelText={t('changeGuard.keepEditing')}
        secondaryText={t('changeGuard.discardAndLeave')}
        confirmText={t('changeGuard.saveAndLeave')}
        pendingAction={pendingNavigation?.action === 'save'
          ? 'confirm'
          : pendingNavigation?.action === 'discard'
            ? 'secondary'
            : null}
        onOpenChange={() => cancelPendingSettingsNavigation()}
        onSecondary={async () => {
          await discardAndContinueSettingsNavigation();
        }}
        onConfirm={async () => {
          await saveAndContinueSettingsNavigation();
        }}
        closeOnPointerOutside={false}
        type={pendingNavigation?.failed ? 'error' : 'warning'}
      />
    </div>
  );
};

export default SettingsScene;
