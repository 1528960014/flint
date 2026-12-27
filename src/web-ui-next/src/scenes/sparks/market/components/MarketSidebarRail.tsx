import { Bookmark, Compass, Layers, Package, Trophy } from 'lucide-react';
import type { MarketCategory } from '../../skillMarket';
import { ALL_CATEGORIES, type MarketChannel, type MarketCopy } from '../types';

interface MarketSidebarRailProps {
  copy: MarketCopy;
  channel: MarketChannel;
  activeCategory: string;
  activeSourceIsSkillhub: boolean;
  categories: readonly MarketCategory[];
  totalCount?: number;
  collectionsCount: number;
  favoritesCount: number;
  disabled: boolean;
  onSelectChannel: (channel: MarketChannel) => void;
  onSelectCategory: (code: string) => void;
}

export function MarketSidebarRail({
  copy,
  channel,
  activeCategory,
  activeSourceIsSkillhub,
  categories,
  totalCount,
  collectionsCount,
  favoritesCount,
  disabled,
  onSelectChannel,
  onSelectCategory,
}: MarketSidebarRailProps) {
  const channelItems: Array<{
    id: MarketChannel;
    label: string;
    icon: typeof Compass;
    badge?: number;
    visible: boolean;
  }> = [
    { id: 'discover', label: copy.channelDiscover, icon: Compass, visible: true },
    { id: 'rankings', label: copy.channelRankings, icon: Trophy, visible: activeSourceIsSkillhub },
    {
      id: 'packs',
      label: copy.channelPacks,
      icon: Package,
      badge: collectionsCount > 0 ? collectionsCount : undefined,
      visible: activeSourceIsSkillhub && collectionsCount > 0,
    },
    {
      id: 'favorites',
      label: copy.channelFavorites,
      icon: Bookmark,
      badge: favoritesCount > 0 ? favoritesCount : undefined,
      visible: true,
    },
  ];

  const visibleChannels = channelItems.filter(item => item.visible);

  return (
    <aside
      aria-label={copy.navAria}
      className="flex flex-col gap-4 border-b-[length:var(--flint-hairline)] border-border pb-3 lg:w-[228px] lg:shrink-0 lg:border-r-[length:var(--flint-hairline)] lg:border-b-0 lg:pr-4 lg:pb-0"
    >
      {/* Primary Store Channels */}
      <div className="space-y-1.5">
        <p className="px-2 text-[11px] font-semibold tracking-wide text-text-muted uppercase">
          {copy.navChannelsHeading}
        </p>
        <div className="flex flex-wrap gap-1 lg:flex-col">
          {visibleChannels.map(item => {
            const Icon = item.icon;
            const active = channel === item.id;
            return (
              <button
                key={item.id}
                type="button"
                disabled={disabled}
                aria-current={active ? 'page' : undefined}
                onClick={() => onSelectChannel(item.id)}
                className={`flint-focus inline-flex items-center justify-between gap-2 rounded-lg border-[length:var(--flint-hairline)] px-2.5 py-2 text-left text-xs font-medium transition-colors duration-[var(--flint-duration-fast)] lg:w-full ${
                  active
                    ? 'border-primary/45 bg-primary/12 text-primary'
                    : 'border-transparent text-text-muted hover:bg-surface-elevated hover:text-text'
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{item.label}</span>
                </span>
                {item.badge !== undefined && (
                  <span
                    className={`shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10px] tabular-nums ${
                      active ? 'bg-primary/20 text-primary' : 'bg-surface-elevated text-text-muted'
                    }`}
                  >
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* 10 Primary Categories */}
      {activeSourceIsSkillhub && categories.length > 0 && (
        <div className="space-y-1.5" aria-label={copy.categoriesLabel}>
          <div className="flex items-center justify-between px-2">
            <p className="text-[11px] font-semibold tracking-wide text-text-muted uppercase">
              {copy.navCategoriesHeading}
            </p>
            {totalCount ? (
              <span className="font-mono text-[10px] text-text-muted tabular-nums">
                {totalCount.toLocaleString()}
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-1 overflow-x-auto pb-1 lg:flex-col lg:items-stretch lg:overflow-visible lg:pb-0">
            <button
              type="button"
              disabled={disabled}
              onClick={() => onSelectCategory(ALL_CATEGORIES)}
              className={`flint-focus inline-flex shrink-0 items-center justify-between gap-2 rounded-lg border-[length:var(--flint-hairline)] px-2.5 py-1.5 text-left text-xs font-medium transition-colors duration-[var(--flint-duration-fast)] lg:w-full ${
                activeCategory === ALL_CATEGORIES && channel === 'category'
                  ? 'border-primary/45 bg-primary/12 text-primary'
                  : 'border-transparent text-text-muted hover:bg-surface-elevated hover:text-text'
              }`}
            >
              <span className="flex min-w-0 items-center gap-2">
                <Layers className="h-3.5 w-3.5 shrink-0 opacity-75" />
                <span className="truncate">{copy.allCategories}</span>
              </span>
              {totalCount ? (
                <span className="shrink-0 font-mono text-[10px] opacity-75 tabular-nums">
                  {totalCount.toLocaleString()}
                </span>
              ) : null}
            </button>
            {categories.map(cat => {
              const active = activeCategory === cat.code && (channel === 'category' || channel === 'rankings');
              return (
                <button
                  key={cat.code}
                  type="button"
                  disabled={disabled}
                  title={cat.desc || cat.enName || cat.name}
                  aria-current={active ? 'true' : undefined}
                  onClick={() => onSelectCategory(cat.code)}
                  className={`flint-focus inline-flex shrink-0 items-center justify-between gap-2 rounded-lg border-[length:var(--flint-hairline)] px-2.5 py-1.5 text-left text-xs font-medium transition-colors duration-[var(--flint-duration-fast)] lg:w-full ${
                    active
                      ? 'border-primary/45 bg-primary/12 text-primary'
                      : 'border-transparent text-text-muted hover:bg-surface-elevated hover:text-text'
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{ backgroundColor: cat.color || '#8ac5c0' }}
                    />
                    <span className="truncate">{cat.name}</span>
                  </span>
                  <span className="shrink-0 font-mono text-[10px] opacity-75 tabular-nums">
                    {cat.count}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </aside>
  );
}
