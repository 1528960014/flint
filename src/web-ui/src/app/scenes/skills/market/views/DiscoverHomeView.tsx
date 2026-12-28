import React from 'react';
import { Button, Empty, LoadingState } from '@openbitfun/ui';
import { ArrowRight, Package, Star, Trophy } from 'lucide-react';
import { isSkillMarketItemInstalled } from '@/infrastructure/config/skillMarketInstallation';
import type {
  SkillMarketCategory,
  SkillMarketCollection,
  SkillMarketHotTag,
  SkillMarketItem,
} from '@/infrastructure/config/types';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import {
  baseInstallIdOf,
  collectionSkillToMarketItem,
  formatStars,
  itemSourceLabel,
  rankToneClass,
  topSkillToMarketItem,
} from '../marketHelpers';
import { StoreSkillCard } from '../components/StoreSkillCard';

interface DiscoverHomeViewProps {
  items: SkillMarketItem[];
  categories: SkillMarketCategory[];
  collections: SkillMarketCollection[];
  hotTags: SkillMarketHotTag[];
  activeTag: string;
  installedMarketIds: Set<string>;
  favoriteIds: Set<string>;
  installingId: string | null;
  canInstallProject: boolean;
  skillHubAnchor: SkillMarketItem | null;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  total?: number;
  totalCatalogSkills?: number;
  error: string | null;
  hasActiveFilters: boolean;
  noSources?: boolean;
  onOpenSettings?: () => void;
  onRetry: () => void;
  onLoadMore: () => void;
  onOpenRankings: () => void;
  onOpenPacks: (packId?: string) => void;
  onOpenCategory: (code: string, subCategory?: string) => void;
  onSelectTag: (tag: string) => void;
  onOpenDetail: (item: SkillMarketItem) => void;
  onToggleFavorite: (item: SkillMarketItem) => void;
  onInstall: (item: SkillMarketItem) => void;
}

export const DiscoverHomeView: React.FC<DiscoverHomeViewProps> = ({
  items,
  categories,
  collections,
  hotTags,
  activeTag,
  installedMarketIds,
  favoriteIds,
  installingId,
  canInstallProject,
  skillHubAnchor,
  loading,
  loadingMore,
  hasMore,
  total,
  totalCatalogSkills,
  error,
  hasActiveFilters,
  noSources = false,
  onOpenSettings,
  onRetry,
  onLoadMore,
  onOpenRankings,
  onOpenPacks,
  onOpenCategory,
  onSelectTag,
  onOpenDetail,
  onToggleFavorite,
  onInstall,
}) => {
  const { t, formatNumber } = useI18n('scenes/skills');

  const showEditorialSections = !hasActiveFilters;
  const podiumItems = showEditorialSections ? items.slice(0, 3) : [];
  const featuredPacks = showEditorialSections ? collections.slice(0, 4) : [];

  const getPackInstalledCount = (col: SkillMarketCollection): number => {
    const prefix = skillHubAnchor ? baseInstallIdOf(skillHubAnchor) : null;
    if (!prefix) return 0;
    const sourceLabel = skillHubAnchor ? itemSourceLabel(skillHubAnchor) : 'SkillHub';
    return col.skills.filter((s) => isSkillMarketItemInstalled(
      collectionSkillToMarketItem(s, prefix, sourceLabel, skillHubAnchor?.sourceId),
      installedMarketIds,
    )).length;
  };

  return (
    <div className="skill-store__discover" data-testid="skill-store-discover">
      {showEditorialSections && podiumItems.length > 0 ? (
        <section className="skill-store__section">
          <div className="skill-store__section-head">
            <h2 className="skill-store__section-title">
              <Trophy size={15} aria-hidden="true" />
              <span>{t('market.store.podiumTitle')}</span>
              {totalCatalogSkills && categories.length > 0 ? (
                <span className="skill-store__section-sub">
                  {t('market.store.skillsSummary', {
                    count: formatNumber(totalCatalogSkills),
                    categories: formatNumber(categories.length),
                  })}
                </span>
              ) : null}
            </h2>
            <button type="button" className="skill-store__section-link" onClick={onOpenRankings}>
              <span>{t('market.store.viewAllRankings')}</span>
              <ArrowRight size={13} aria-hidden="true" />
            </button>
          </div>

          <div className="skill-store__podium-grid">
            {podiumItems.map((item, idx) => {
              const rank = idx + 1;
              return (
                <button
                  key={item.installId}
                  type="button"
                  className={`skill-store__podium-card ${rankToneClass(rank)}`}
                  onClick={() => onOpenDetail(item)}
                >
                  <div className="skill-store__podium-top">
                    <span className={`store-card__rank ${rankToneClass(rank)}`}>#{rank}</span>
                    {item.stars || item.installs ? (
                      <span className="skill-store__podium-stars">
                        <Star size={12} aria-hidden="true" />
                        {formatStars(item.stars ?? item.installs)}
                      </span>
                    ) : null}
                  </div>
                  <div className="skill-store__podium-name">{item.name}</div>
                  <p className="skill-store__podium-desc">
                    {item.oneLiner || item.summaryZh || item.description || t('market.item.noDescription')}
                  </p>
                </button>
              );
            })}
          </div>
        </section>
      ) : null}

      {showEditorialSections && categories.length > 0 ? (
        <section className="skill-store__section">
          <div className="skill-store__section-head">
            <h2 className="skill-store__section-title">{t('market.store.categoryMapTitle')}</h2>
          </div>
          <div className="skill-store__bento-grid">
            {categories.map((cat) => {
              const topSkill = cat.topSkills?.[0];
              const topSubCats = cat.subCategories?.slice(0, 3) ?? [];
              return (
                <div key={cat.code} className="skill-store__bento-card">
                  <button
                    type="button"
                    className="skill-store__bento-head"
                    onClick={() => onOpenCategory(cat.code)}
                  >
                    <div className="skill-store__bento-title-row">
                      <span className="skill-store__bento-name">{cat.name}</span>
                      <span className="skill-store__bento-count">
                        {t('market.store.categoryCount', { count: cat.count })}
                      </span>
                    </div>
                    {cat.desc ? <p className="skill-store__bento-desc">{cat.desc}</p> : null}
                  </button>

                  {topSubCats.length > 0 ? (
                    <div className="skill-store__bento-subs">
                      {topSubCats.map((sub) => (
                        <button
                          key={sub.code}
                          type="button"
                          className="skill-store__sub-chip"
                          onClick={() => onOpenCategory(cat.code, sub.code)}
                        >
                          <span>{sub.name}</span>
                          <span className="skill-store__sub-chip-count">{sub.count}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}

                  {topSkill ? (
                    <div className="skill-store__bento-foot">
                      <button
                        type="button"
                        className="skill-store__champion-link"
                        onClick={() => {
                          const target = topSkillToMarketItem(topSkill, cat, skillHubAnchor);
                          if (target) onOpenDetail(target);
                          else onOpenCategory(cat.code);
                        }}
                      >
                        <span className="skill-store__champion-label">{t('market.store.categoryChampion')}</span>
                        <span className="skill-store__champion-name">{topSkill.displayName}</span>
                      </button>
                      <button
                        type="button"
                        className="skill-store__enter-cat"
                        onClick={() => onOpenCategory(cat.code)}
                      >
                        {t('market.store.enterCategory')}
                      </button>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {showEditorialSections && featuredPacks.length > 0 ? (
        <section className="skill-store__section">
          <div className="skill-store__section-head">
            <h2 className="skill-store__section-title">
              <Package size={15} aria-hidden="true" />
              <span>{t('market.store.packsStripTitle')}</span>
            </h2>
            <button type="button" className="skill-store__section-link" onClick={() => onOpenPacks()}>
              <span>{t('market.store.viewAllPacks')}</span>
              <ArrowRight size={13} aria-hidden="true" />
            </button>
          </div>
          <div className="skill-store__packs-strip">
            {featuredPacks.map((col) => {
              const done = getPackInstalledCount(col);
              const totalInPack = col.skills.length || col.count;
              const pct = totalInPack > 0 ? Math.round((done / totalInPack) * 100) : 0;
              return (
                <button
                  key={col.id}
                  type="button"
                  className="skill-store__pack-mini"
                  onClick={() => onOpenPacks(col.id)}
                >
                  <div className="skill-store__pack-mini-top">
                    <span className="skill-store__pack-mini-name">{col.name}</span>
                    {col.badge ? <span className="store-card__badge is-featured">{col.badge}</span> : null}
                  </div>
                  {col.desc ? <p className="skill-store__pack-mini-desc">{col.desc}</p> : null}
                  <div className="skill-store__pack-progress">
                    <div className="skill-store__pack-bar">
                      <span style={{ width: `${pct}%` }} />
                    </div>
                    <span className="skill-store__pack-progress-text">
                      {t('market.store.packProgress', { installed: done, total: totalInPack })}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      ) : null}

      {hotTags.length > 0 ? (
        <div className="skill-store__tag-strip">
          <span className="skill-store__tag-strip-label">{t('market.store.sceneTagsTitle')}</span>
          {hotTags.slice(0, 12).map((ht) => {
            const active = activeTag === ht.tag;
            return (
              <button
                key={ht.tag}
                type="button"
                className={`skill-store__tag-pill${active ? ' is-active' : ''}`}
                aria-pressed={active}
                onClick={() => onSelectTag(active ? '' : ht.tag)}
              >
                <span>#{ht.tag}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      <section className="skill-store__section">
        <div className="skill-store__section-head">
          <h2 className="skill-store__section-title">{t('market.store.catalogTitle')}</h2>
        </div>

        {loading ? (
          <div className="skill-store__state">
            <LoadingState size="sm">{t('market.loading')}</LoadingState>
          </div>
        ) : error ? (
          <Empty
            className="skill-store__state"
            description={error}
            actions={<Button variant="outline" size="sm" onClick={onRetry}>{t('list.retry')}</Button>}
          />
        ) : items.length === 0 ? (
          <Empty
            className="skill-store__state"
            description={
              hasActiveFilters
                ? t('market.store.filteredEmpty')
                : noSources
                  ? t('market.store.noSourcesEmpty')
                  : t('market.empty.noSkills')
            }
            actions={onOpenSettings && (!hasActiveFilters || noSources) ? (
              <Button variant="outline" size="sm" onClick={onOpenSettings}>
                {t('market.store.openSourceSettings')}
              </Button>
            ) : undefined}
          />
        ) : (
          <>
            <div className="skill-store__grid" data-testid="skills-market-list">
              {items.map((item) => (
                <StoreSkillCard
                  key={item.installId}
                  item={item}
                  installed={isSkillMarketItemInstalled(item, installedMarketIds)}
                  installing={installingId === item.installId}
                  favorited={favoriteIds.has(item.installId)}
                  canInstallProject={canInstallProject}
                  onOpenDetail={onOpenDetail}
                  onToggleFavorite={onToggleFavorite}
                  onInstall={onInstall}
                />
              ))}
            </div>

            {hasMore ? (
              <div className="skill-store__load-more">
                <Button
                  size="sm"
                  variant="outline"
                  loading={loadingMore}
                  disabled={loadingMore}
                  onClick={onLoadMore}
                >
                  {loadingMore
                    ? t('market.store.loadingMore')
                    : total
                      ? t('market.store.loadMoreProgress', {
                          loaded: formatNumber(items.length),
                          total: formatNumber(total),
                        })
                      : t('market.store.loadMoreCount', { loaded: formatNumber(items.length) })}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </section>
    </div>
  );
};
