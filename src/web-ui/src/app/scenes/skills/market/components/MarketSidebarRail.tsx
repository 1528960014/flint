import React from 'react';
import { Compass, Heart, Layers, Package, Trophy } from 'lucide-react';
import type { SkillMarketCategory } from '@/infrastructure/config/types';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import type { MarketChannel } from '../marketHelpers';

interface MarketSidebarRailProps {
  channel: MarketChannel;
  activeCategory: string;
  categories: SkillMarketCategory[];
  favoritesCount: number;
  packsCount: number;
  onSelectChannel: (channel: MarketChannel) => void;
  onOpenCategory: (code: string) => void;
}

export const MarketSidebarRail: React.FC<MarketSidebarRailProps> = ({
  channel,
  activeCategory,
  categories,
  favoritesCount,
  packsCount,
  onSelectChannel,
  onOpenCategory,
}) => {
  const { t, formatNumber } = useI18n('scenes/skills');

  const navItems: Array<{
    id: MarketChannel;
    label: string;
    icon: React.ReactNode;
    count?: number;
  }> = [
    { id: 'discover', label: t('market.store.channelDiscover'), icon: <Compass size={15} aria-hidden="true" /> },
    { id: 'rankings', label: t('market.store.channelRankings'), icon: <Trophy size={15} aria-hidden="true" /> },
    {
      id: 'packs',
      label: t('market.store.channelPacks'),
      icon: <Package size={15} aria-hidden="true" />,
      count: packsCount > 0 ? packsCount : undefined,
    },
    {
      id: 'favorites',
      label: t('market.store.channelFavorites'),
      icon: <Heart size={15} aria-hidden="true" />,
      count: favoritesCount > 0 ? favoritesCount : undefined,
    },
  ];

  return (
    <aside
      className="skill-store__rail"
      aria-label={t('market.store.navAria')}
      data-testid="skill-store-rail"
    >
      <div className="skill-store__rail-group">
        <div className="skill-store__rail-heading">{t('market.store.channelsHeading')}</div>
        <nav className="skill-store__rail-list">
          {navItems.map((item) => {
            const active = channel === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className={`skill-store__rail-item${active ? ' is-active' : ''}`}
                aria-current={active ? 'page' : undefined}
                data-testid={`skill-store-nav-${item.id}`}
                onClick={() => onSelectChannel(item.id)}
              >
                <span className="skill-store__rail-icon">{item.icon}</span>
                <span className="skill-store__rail-label">{item.label}</span>
                {item.count !== undefined ? (
                  <span className="skill-store__rail-count">{formatNumber(item.count)}</span>
                ) : null}
              </button>
            );
          })}
        </nav>
      </div>

      {categories.length > 0 ? (
        <div className="skill-store__rail-group">
          <div className="skill-store__rail-heading">{t('market.store.categoriesHeading')}</div>
          <nav className="skill-store__rail-list">
            {categories.map((cat) => {
              const active = channel === 'category' && activeCategory === cat.code;
              return (
                <button
                  key={cat.code}
                  type="button"
                  className={`skill-store__rail-item${active ? ' is-active' : ''}`}
                  aria-current={active ? 'page' : undefined}
                  data-testid={`skill-store-cat-${cat.code}`}
                  onClick={() => onOpenCategory(cat.code)}
                >
                  <span className="skill-store__rail-icon">
                    <Layers size={14} aria-hidden="true" />
                  </span>
                  <span className="skill-store__rail-label">{cat.name}</span>
                  <span className="skill-store__rail-count">{formatNumber(cat.count)}</span>
                </button>
              );
            })}
          </nav>
        </div>
      ) : null}
    </aside>
  );
};
