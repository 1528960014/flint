import React from 'react';
import { Button, Empty } from '@openbitfun/ui';
import { isSkillMarketItemInstalled } from '@/infrastructure/config/skillMarketInstallation';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { MarketSidebarRail } from './components/MarketSidebarRail';
import { MarketTopBar } from './components/MarketTopBar';
import { SkillDetailPageView } from './components/SkillDetailPageView';
import { StoreSkillCard } from './components/StoreSkillCard';
import { useSkillStore } from './useSkillStore';
import { CategoryHubView } from './views/CategoryHubView';
import { DiscoverHomeView } from './views/DiscoverHomeView';
import { RankingsArenaView } from './views/RankingsArenaView';
import { StarterPacksView } from './views/StarterPacksView';
import './SkillStore.scss';

interface SkillStoreProps {
  installedMarketIds: Set<string>;
  enabled?: boolean;
  onInstalledChanged?: () => Promise<void> | void;
  onOpenSettings: () => void;
}

export const SkillStore: React.FC<SkillStoreProps> = ({
  installedMarketIds,
  enabled = true,
  onInstalledChanged,
  onOpenSettings,
}) => {
  const { t } = useI18n('scenes/skills');
  const store = useSkillStore({
    installedMarketIds,
    onInstalledChanged,
    enabled,
  });

  const canInstallProject = store.isRemoteWorkspace || store.hasWorkspace;

  if (store.activeDetailItem) {
    return (
      <div className="skill-store skill-store--detail" data-testid="skill-store">
        <SkillDetailPageView
          item={store.activeDetailItem}
          detail={store.detailData}
          loading={store.detailLoading}
          error={store.detailError}
          installed={isSkillMarketItemInstalled(store.activeDetailItem, installedMarketIds)}
          installing={store.installingId === store.activeDetailItem.installId}
          favorited={store.favoriteIds.has(store.activeDetailItem.installId)}
          hasWorkspace={store.hasWorkspace}
          isRemoteWorkspace={store.isRemoteWorkspace}
          onBack={store.popDetail}
          onToggleFavorite={store.toggleFavorite}
          onInstall={(item, level) => void store.installItem(item, level)}
          onOpenRelated={store.openDetail}
          onSelectCategory={(code) => store.openCategory(code)}
        />
      </div>
    );
  }

  return (
    <div className="skill-store" data-testid="skill-store">
      <MarketSidebarRail
        channel={store.channel}
        activeCategory={store.category}
        categories={store.categories}
        favoritesCount={store.favorites.length}
        packsCount={store.collections.length}
        onSelectChannel={store.selectChannel}
        onOpenCategory={(code) => store.openCategory(code)}
      />

      <div className="skill-store__main">
        <MarketTopBar
          searchDraft={store.searchDraft}
          committedQuery={store.committedQuery}
          sourceId={store.sourceId}
          sources={store.sources}
          hideInstalled={store.hideInstalled}
          featuredOnly={store.featuredOnly}
          activeTag={store.tag}
          matchedCount={store.hasActiveFilters ? (store.hideInstalled ? store.visibleItems.length : store.total) : undefined}
          loading={store.loading}
          hasActiveFilters={store.hasActiveFilters}
          onSearchChange={store.setSearchDraft}
          onCompositionStart={store.handleCompositionStart}
          onCompositionEnd={store.handleCompositionEnd}
          onSearchSubmit={store.submitSearch}
          onClearSearch={store.clearSearch}
          onSourceChange={store.setSourceId}
          onToggleHideInstalled={() => store.setHideInstalled((prev) => !prev)}
          onClearTag={() => store.setTag('')}
          onClearFeatured={() => store.setFeaturedOnly(false)}
          onResetFilters={store.resetFilters}
          onRefresh={() => void store.refresh()}
          onOpenSettings={onOpenSettings}
        />

        {store.metadataLoaded
          && !store.loading
          && store.categories.length === 0
          && store.collections.length === 0
          && store.channel !== 'favorites' ? (
            <div
              className="skill-store__source-errors skill-store__source-notice"
              role="status"
              data-testid="skill-store-no-skillhub-banner"
            >
              <span>{t(store.sources.length === 0 ? 'market.store.noSourcesEmpty' : 'market.store.noSkillHubNotice')}</span>
              <Button
                size="xs"
                variant="outline"
                onClick={onOpenSettings}
                data-testid="skill-store-no-skillhub-settings-btn"
              >
                {t('market.store.openSourceSettings')}
              </Button>
            </div>
          ) : null}

        {store.sourceErrors.length > 0 ? (
          <div className="skill-store__source-errors" role="alert">
            {store.sourceErrors.map((msg) => (
              <p key={msg}>{msg}</p>
            ))}
          </div>
        ) : null}

        {store.channel === 'discover' ? (
          <DiscoverHomeView
            items={store.visibleItems}
            categories={store.categories}
            collections={store.collections}
            hotTags={store.hotTags}
            activeTag={store.tag}
            installedMarketIds={installedMarketIds}
            favoriteIds={store.favoriteIds}
            installingId={store.installingId}
            canInstallProject={canInstallProject}
            skillHubAnchor={store.skillHubAnchor}
            loading={store.loading}
            loadingMore={store.loadingMore}
            hasMore={store.hasMore}
            total={store.total}
            totalCatalogSkills={store.totalCatalogSkills}
            error={store.error}
            hasActiveFilters={store.hasActiveFilters}
            noSources={store.metadataLoaded && store.sources.length === 0}
            onOpenSettings={onOpenSettings}
            onRetry={() => void store.refresh()}
            onLoadMore={store.loadMore}
            onOpenRankings={() => store.selectChannel('rankings')}
            onOpenPacks={(packId) => {
              if (packId) store.setActivePackId(packId);
              store.selectChannel('packs');
            }}
            onOpenCategory={store.openCategory}
            onSelectTag={store.setTag}
            onOpenDetail={store.openDetail}
            onToggleFavorite={store.toggleFavorite}
            onInstall={(item) => void store.installItem(item, 'project')}
          />
        ) : store.channel === 'rankings' ? (
          <RankingsArenaView
            rankingsTab={store.rankingsTab}
            onSelectTab={store.setRankingsTab}
            items={store.visibleItems}
            categories={store.categories}
            installedMarketIds={installedMarketIds}
            favoriteIds={store.favoriteIds}
            installingId={store.installingId}
            canInstallProject={canInstallProject}
            skillHubAnchor={store.skillHubAnchor}
            loading={store.loading}
            loadingMore={store.loadingMore}
            hasMore={store.hasMore}
            total={store.total}
            error={store.error}
            onRetry={() => void store.refresh()}
            onLoadMore={store.loadMore}
            onOpenDetail={store.openDetail}
            onOpenCategory={(code) => store.openCategory(code)}
            onToggleFavorite={store.toggleFavorite}
            onInstall={(item) => void store.installItem(item, 'project')}
          />
        ) : store.channel === 'category' ? (
          <CategoryHubView
            category={store.activeCategoryObj}
            subCategory={store.subCategory}
            onSelectSubCategory={store.setSubCategory}
            items={store.visibleItems}
            installedMarketIds={installedMarketIds}
            favoriteIds={store.favoriteIds}
            installingId={store.installingId}
            canInstallProject={canInstallProject}
            skillHubAnchor={store.skillHubAnchor}
            loading={store.loading}
            loadingMore={store.loadingMore}
            hasMore={store.hasMore}
            total={store.total}
            error={store.error}
            onRetry={() => void store.refresh()}
            onLoadMore={store.loadMore}
            onOpenDetail={store.openDetail}
            onToggleFavorite={store.toggleFavorite}
            onInstall={(item) => void store.installItem(item, 'project')}
          />
        ) : store.channel === 'packs' ? (
          <StarterPacksView
            collections={store.collections}
            activePackId={store.activePackId}
            onSelectPack={store.setActivePackId}
            installedMarketIds={installedMarketIds}
            skillHubAnchor={store.skillHubAnchor}
            batchInstalling={store.batchInstalling}
            packStatuses={store.packStatuses}
            batchNotice={store.batchNotice}
            canInstallProject={canInstallProject}
            onOpenSettings={onOpenSettings}
            onInstallSelection={(col, slugs) => void store.installPackSelection(col, slugs, 'project')}
            onOpenDetail={store.openDetail}
          />
        ) : (
          <div className="skill-store__favorites" data-testid="skill-store-favorites">
            {store.visibleItems.length === 0 ? (
              <Empty
                className="skill-store__state"
                description={store.hasActiveFilters ? t('market.store.filteredEmpty') : t('market.store.favoritesEmpty')}
              />
            ) : (
              <div className="skill-store__grid">
                {store.visibleItems.map((item) => (
                  <StoreSkillCard
                    key={item.installId}
                    item={item}
                    installed={isSkillMarketItemInstalled(item, installedMarketIds)}
                    installing={store.installingId === item.installId}
                    favorited={store.favoriteIds.has(item.installId)}
                    canInstallProject={canInstallProject}
                    onOpenDetail={store.openDetail}
                    onToggleFavorite={store.toggleFavorite}
                    onInstall={(target) => void store.installItem(target, 'project')}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
