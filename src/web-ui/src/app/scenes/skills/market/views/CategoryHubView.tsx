import React from 'react';
import { Button, Empty, LoadingState } from '@openbitfun/ui';
import { Star } from 'lucide-react';
import { isSkillMarketItemInstalled } from '@/infrastructure/config/skillMarketInstallation';
import type {
  SkillMarketCategory,
  SkillMarketItem,
} from '@/infrastructure/config/types';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import {
  ALL_SUB_CATEGORIES,
  formatStars,
  topSkillToMarketItem,
} from '../marketHelpers';
import { StoreSkillCard } from '../components/StoreSkillCard';

interface CategoryHubViewProps {
  category: SkillMarketCategory | null;
  subCategory: string;
  onSelectSubCategory: (code: string) => void;
  items: SkillMarketItem[];
  installedMarketIds: Set<string>;
  favoriteIds: Set<string>;
  installingId: string | null;
  canInstallProject: boolean;
  skillHubAnchor: SkillMarketItem | null;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  total?: number;
  error: string | null;
  onRetry: () => void;
  onLoadMore: () => void;
  onOpenDetail: (item: SkillMarketItem) => void;
  onToggleFavorite: (item: SkillMarketItem) => void;
  onInstall: (item: SkillMarketItem) => void;
}

export const CategoryHubView: React.FC<CategoryHubViewProps> = ({
  category,
  subCategory,
  onSelectSubCategory,
  items,
  installedMarketIds,
  favoriteIds,
  installingId,
  canInstallProject,
  skillHubAnchor,
  loading,
  loadingMore,
  hasMore,
  total,
  error,
  onRetry,
  onLoadMore,
  onOpenDetail,
  onToggleFavorite,
  onInstall,
}) => {
  const { t, formatNumber } = useI18n('scenes/skills');
  const subCategories = category?.subCategories ?? [];
  const champion = category?.topSkills?.[0];

  return (
    <div className="skill-store__category-hub" data-testid="skill-store-category-hub">
      {category ? (
        <div className="skill-store__cat-banner">
          <div className="skill-store__cat-banner-info">
            <h2 className="skill-store__view-title">{category.name}</h2>
            {category.desc ? <p className="skill-store__view-subtitle">{category.desc}</p> : null}
            <div className="skill-store__cat-stats">
              <span>{t('market.store.categoryCount', { count: category.count })}</span>
              {category.featuredCount ? (
                <span>{t('market.store.featuredCount', { count: category.featuredCount })}</span>
              ) : null}
            </div>
          </div>
          {champion ? (
            <button
              type="button"
              className="skill-store__cat-champion"
              onClick={() => {
                const target = topSkillToMarketItem(champion, category, skillHubAnchor);
                if (target) onOpenDetail(target);
              }}
            >
              <span className="skill-store__champion-label">{t('market.store.categoryChampion')}</span>
              <span className="skill-store__champion-name">{champion.displayName}</span>
              {champion.stars ? (
                <span className="skill-store__leader-stars">
                  <Star size={11} aria-hidden="true" />
                  {formatStars(champion.stars)}
                </span>
              ) : null}
            </button>
          ) : null}
        </div>
      ) : null}

      {subCategories.length > 0 ? (
        <div
          className="skill-store__sub-bar"
          role="tablist"
          aria-label={t('market.store.subCategoriesAria')}
          data-testid="skill-store-subcategory-bar"
        >
          <button
            type="button"
            role="tab"
            aria-selected={subCategory === ALL_SUB_CATEGORIES}
            className={`skill-store__tag-pill${subCategory === ALL_SUB_CATEGORIES ? ' is-active' : ''}`}
            onClick={() => onSelectSubCategory(ALL_SUB_CATEGORIES)}
          >
            {t('market.store.allSubCategories')}
          </button>
          {subCategories.map((sub) => {
            const active = subCategory === sub.code;
            return (
              <button
                key={sub.code}
                type="button"
                role="tab"
                aria-selected={active}
                className={`skill-store__tag-pill${active ? ' is-active' : ''}`}
                data-testid={`skill-store-subcat-${sub.code}`}
                onClick={() => onSelectSubCategory(sub.code)}
              >
                <span>{sub.name}</span>
                <span className="skill-store__sub-chip-count">{sub.count}</span>
              </button>
            );
          })}
        </div>
      ) : null}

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
        <Empty className="skill-store__state" description={t('market.store.filteredEmpty')} />
      ) : (
        <>
          <div className="skill-store__grid">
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
    </div>
  );
};
