import React from 'react';
import { Button, Select } from '@openbitfun/ui';
import { RefreshCw, Search, Settings2, X } from 'lucide-react';
import type { SkillMarketSourceLabel } from '@/infrastructure/config/types';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { ALL_SOURCES } from '../marketHelpers';

interface MarketTopBarProps {
  searchDraft: string;
  committedQuery: string;
  sourceId: string;
  sources: SkillMarketSourceLabel[];
  hideInstalled: boolean;
  featuredOnly: boolean;
  activeTag: string;
  matchedCount?: number;
  loading: boolean;
  hasActiveFilters: boolean;
  onSearchChange: (val: string) => void;
  onCompositionStart: () => void;
  onCompositionEnd: (val: string) => void;
  onSearchSubmit: () => void;
  onClearSearch: () => void;
  onSourceChange: (sourceId: string) => void;
  onToggleHideInstalled: () => void;
  onClearTag: () => void;
  onClearFeatured: () => void;
  onResetFilters: () => void;
  onRefresh: () => void;
  onOpenSettings: () => void;
}

export const MarketTopBar: React.FC<MarketTopBarProps> = ({
  searchDraft,
  committedQuery,
  sourceId,
  sources,
  hideInstalled,
  featuredOnly,
  activeTag,
  matchedCount,
  loading,
  hasActiveFilters,
  onSearchChange,
  onCompositionStart,
  onCompositionEnd,
  onSearchSubmit,
  onClearSearch,
  onSourceChange,
  onToggleHideInstalled,
  onClearTag,
  onClearFeatured,
  onResetFilters,
  onRefresh,
  onOpenSettings,
}) => {
  const { t, formatNumber } = useI18n('scenes/skills');
  const { t: tSettings } = useI18n('settings/skills');

  const sourceOptions = [
    { value: ALL_SOURCES, label: t('market.store.allSources') },
    ...sources.map((src) => ({ value: src.id, label: src.name })),
  ];

  return (
    <div className="skill-store__topbar" data-testid="skill-store-topbar">
      <div className="skill-store__topbar-row">
        <div className="skill-store__search-box">
          <Search size={14} className="skill-store__search-icon" aria-hidden="true" />
          <input
            type="search"
            className="skill-store__search-input"
            value={searchDraft}
            placeholder={t('market.store.searchPlaceholder')}
            aria-label={t('market.store.searchPlaceholder')}
            data-testid="skill-store-search-input"
            onChange={(event) => onSearchChange(event.target.value)}
            onCompositionStart={onCompositionStart}
            onCompositionEnd={(event) => onCompositionEnd(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                onSearchSubmit();
              }
            }}
          />
          {searchDraft ? (
            <button
              type="button"
              className="skill-store__search-clear"
              aria-label={t('market.store.clearSearch')}
              onClick={onClearSearch}
            >
              <X size={12} aria-hidden="true" />
            </button>
          ) : null}
        </div>

        <div className="skill-store__topbar-actions">
          {sources.length > 1 ? (
            <Select
              size="sm"
              className="skill-store__source-select"
              value={sourceId}
              aria-label={t('market.store.sourceFilterAria')}
              options={sourceOptions}
              onValueChange={(value) => onSourceChange(String(value))}
            />
          ) : null}

          <button
            type="button"
            className={`skill-store__toggle-pill${hideInstalled ? ' is-active' : ''}`}
            aria-pressed={hideInstalled}
            data-testid="skill-store-hide-installed"
            onClick={onToggleHideInstalled}
          >
            {t('market.store.hideInstalled')}
          </button>

          <Button
            size="sm"
            variant="outline"
            leadingIcon={<RefreshCw size={13} aria-hidden="true" />}
            disabled={loading}
            aria-label={t('market.store.refreshAria')}
            onClick={onRefresh}
          >
            {t('market.store.refresh')}
          </Button>

          <Button
            size="sm"
            variant="outline"
            leadingIcon={<Settings2 size={13} aria-hidden="true" />}
            onClick={onOpenSettings}
            data-testid="skill-store-settings-btn"
          >
            {tSettings('market.settings.title')}
          </Button>
        </div>
      </div>

      {hasActiveFilters ? (
        <div className="skill-store__active-filters" role="status">
          <span className="skill-store__active-label">{t('market.store.activeFilter')}</span>
          {committedQuery ? (
            <button type="button" className="skill-store__filter-chip" onClick={onClearSearch}>
              <span>{t('market.store.keywordFilter', { term: committedQuery })}</span>
              <X size={11} aria-hidden="true" />
            </button>
          ) : null}
          {featuredOnly ? (
            <button type="button" className="skill-store__filter-chip" onClick={onClearFeatured}>
              <span>{t('market.store.featuredOnly')}</span>
              <X size={11} aria-hidden="true" />
            </button>
          ) : null}
          {activeTag ? (
            <button type="button" className="skill-store__filter-chip" onClick={onClearTag}>
              <span>#{activeTag}</span>
              <X size={11} aria-hidden="true" />
            </button>
          ) : null}
          {hideInstalled ? (
            <button type="button" className="skill-store__filter-chip" onClick={onToggleHideInstalled}>
              <span>{t('market.store.hideInstalled')}</span>
              <X size={11} aria-hidden="true" />
            </button>
          ) : null}
          {matchedCount !== undefined ? (
            <span className="skill-store__matched-count">
              {t('market.store.matchedCount', { count: formatNumber(matchedCount) })}
            </span>
          ) : null}
          <button
            type="button"
            className="skill-store__reset-btn"
            onClick={onResetFilters}
          >
            {t('market.store.resetFilters')}
          </button>
        </div>
      ) : null}
    </div>
  );
};
