import React from 'react';
import { Button } from '@openbitfun/ui';
import { Check, Download, Heart, Star } from 'lucide-react';
import type { SkillMarketItem } from '@/infrastructure/config/types';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { formatStars, itemSourceLabel, rankToneClass } from '../marketHelpers';

interface StoreSkillCardProps {
  item: SkillMarketItem;
  installed: boolean;
  installing: boolean;
  favorited: boolean;
  rank?: number;
  canInstallProject: boolean;
  onOpenDetail: (item: SkillMarketItem) => void;
  onToggleFavorite: (item: SkillMarketItem) => void;
  onInstall: (item: SkillMarketItem) => void;
}

export const StoreSkillCard: React.FC<StoreSkillCardProps> = ({
  item,
  installed,
  installing,
  favorited,
  rank,
  canInstallProject,
  onOpenDetail,
  onToggleFavorite,
  onInstall,
}) => {
  const { t } = useI18n('scenes/skills');
  const displayRank = rank ?? item.boardRank ?? item.globalRank;
  const starCount = item.stars ?? item.installs ?? 0;
  const summary = item.oneLiner || item.summaryZh || item.description || t('market.item.noDescription');

  return (
    <article
      className={`store-card${installed ? ' is-installed' : ''}`}
      data-testid="skills-market-card"
      data-skill-install-id={item.installId}
      data-skill-installed={installed ? 'true' : 'false'}
    >
      <div className="store-card__header">
        <div className="store-card__badges">
          {displayRank && displayRank > 0 ? (
            <span className={`store-card__rank ${rankToneClass(displayRank)}`}>
              #{displayRank}
            </span>
          ) : null}
          {item.featured ? (
            <span className="store-card__badge is-featured">
              {t('market.store.featuredBadge')}
            </span>
          ) : null}
          {item.primaryCategoryName ? (
            <span className="store-card__badge">{item.primaryCategoryName}</span>
          ) : null}
        </div>
        <button
          type="button"
          className={`store-card__fav-btn${favorited ? ' is-active' : ''}`}
          aria-pressed={favorited}
          aria-label={t(favorited ? 'market.store.unfavoriteAria' : 'market.store.favoriteAria', {
            name: item.name,
          })}
          onClick={(event) => {
            event.stopPropagation();
            onToggleFavorite(item);
          }}
        >
          <Heart size={13} fill={favorited ? 'currentColor' : 'none'} aria-hidden="true" />
        </button>
      </div>

      <button
        type="button"
        className="store-card__body"
        onClick={() => onOpenDetail(item)}
      >
        <div className="store-card__title-row">
          <h3 className="store-card__title">{item.name}</h3>
        </div>
        <p className="store-card__desc">{summary}</p>
      </button>

      <div className="store-card__footer">
        <div className="store-card__meta">
          <span className="store-card__source">{item.author || itemSourceLabel(item)}</span>
          {starCount > 0 ? (
            <span className="store-card__stars">
              <Star size={11} aria-hidden="true" />
              {formatStars(starCount)}
            </span>
          ) : null}
        </div>

        <Button
          size="xs"
          variant={installed ? 'outline' : 'primary'}
          disabled={installing || installed || !canInstallProject}
          loading={installing}
          leadingIcon={installed ? <Check size={12} aria-hidden="true" /> : <Download size={12} aria-hidden="true" />}
          onClick={(event) => {
            event.stopPropagation();
            onInstall(item);
          }}
          data-testid="store-card-install-btn"
        >
          {installing
            ? t('market.store.installing')
            : installed
              ? t('market.store.installed')
              : t('market.store.install')}
        </Button>
      </div>
    </article>
  );
};
