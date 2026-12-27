import React from 'react';
import { Button, Empty, LoadingState } from '@openbitfun/ui';
import { Star, Trophy } from 'lucide-react';
import { isSkillMarketItemInstalled } from '@/infrastructure/config/skillMarketInstallation';
import type {
  SkillMarketCategory,
  SkillMarketItem,
} from '@/infrastructure/config/types';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import {
  formatStars,
  rankToneClass,
  topSkillToMarketItem,
  type RankingsSubTab,
} from '../marketHelpers';
import { StoreSkillCard } from '../components/StoreSkillCard';

interface RankingsArenaViewProps {
  rankingsTab: RankingsSubTab;
  onSelectTab: (tab: RankingsSubTab) => void;
  items: SkillMarketItem[];
  categories: SkillMarketCategory[];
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
  onOpenCategory: (code: string) => void;
  onToggleFavorite: (item: SkillMarketItem) => void;
  onInstall: (item: SkillMarketItem) => void;
}

export const RankingsArenaView: React.FC<RankingsArenaViewProps> = ({
  rankingsTab,
  onSelectTab,
  items,
  categories,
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
  onOpenCategory,
  onToggleFavorite,
  onInstall,
}) => {
  const { t, formatNumber } = useI18n('scenes/skills');

  const tabs: Array<{ id: RankingsSubTab; label: string }> = [
    { id: 'hot', label: t('market.store.boardHot') },
    { id: 'featured', label: t('market.store.boardFeatured') },
    { id: 'stars', label: t('market.store.boardStars') },
    { id: 'leaders', label: t('market.store.boardLeaders') },
  ];

  return (
    <div className="skill-store__rankings" data-testid="skill-store-rankings">
      <div className="skill-store__view-header">
        <div>
          <h2 className="skill-store__view-title">
            <Trophy size={16} aria-hidden="true" />
            <span>{t('market.store.channelRankings')}</span>
          </h2>
          <p className="skill-store__view-subtitle">{t('market.store.rankingsSubtitle')}</p>
        </div>

        <div
          className="skill-store__segmented"
          role="tablist"
          aria-label={t('market.store.boardsAria')}
        >
          {tabs.map((tab) => {
            const active = rankingsTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`skill-store__seg-btn${active ? ' is-active' : ''}`}
                data-testid={`skill-store-board-${tab.id}`}
                onClick={() => onSelectTab(tab.id)}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {rankingsTab === 'leaders' ? (
        categories.length === 0 ? (
          <Empty className="skill-store__state" description={t('market.store.leadersEmpty')} />
        ) : (
          <div className="skill-store__leaders-grid">
            {categories.map((cat) => {
              const tops = cat.topSkills?.slice(0, 3) ?? [];
              return (
                <div key={cat.code} className="skill-store__leader-card">
                  <div className="skill-store__leader-head">
                    <button
                      type="button"
                      className="skill-store__leader-cat"
                      onClick={() => onOpenCategory(cat.code)}
                    >
                      {cat.name}
                    </button>
                    <span className="skill-store__bento-count">
                      {t('market.store.categoryCount', { count: cat.count })}
                    </span>
                  </div>
                  <ol className="skill-store__leader-list">
                    {tops.map((skill, idx) => {
                      const rank = idx + 1;
                      return (
                        <li key={skill.slug}>
                          <button
                            type="button"
                            className="skill-store__leader-row"
                            onClick={() => {
                              const target = topSkillToMarketItem(skill, cat, skillHubAnchor);
                              if (target) onOpenDetail(target);
                              else onOpenCategory(cat.code);
                            }}
                          >
                            <span className={`store-card__rank ${rankToneClass(rank)}`}>#{rank}</span>
                            <span className="skill-store__leader-name">{skill.displayName}</span>
                            {skill.stars ? (
                              <span className="skill-store__leader-stars">
                                <Star size={11} aria-hidden="true" />
                                {formatStars(skill.stars)}
                              </span>
                            ) : null}
                          </button>
                        </li>
                      );
                    })}
                  </ol>
                </div>
              );
            })}
          </div>
        )
      ) : loading ? (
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
            {items.map((item, idx) => (
              <StoreSkillCard
                key={item.installId}
                item={item}
                rank={idx + 1}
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
