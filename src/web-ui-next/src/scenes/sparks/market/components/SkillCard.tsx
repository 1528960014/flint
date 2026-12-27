import { Bookmark, BookOpen, ExternalLink, Sparkles } from 'lucide-react';
import { Badge, Button } from '@/ui';
import {
  formatStars,
  qualifiedId,
  safeMarketUrl,
  type InstallLevel,
  type Inventory,
  type MarketItem,
} from '../../skillMarket';
import {
  itemSourceLabel,
  podiumAccentClass,
  rankBadgeClass,
  type MarketCopy,
} from '../types';

export type SkillCardVariant = 'grid' | 'podium' | 'row';

interface SkillCardProps {
  copy: MarketCopy;
  item: MarketItem;
  rankIndex: number;
  variant?: SkillCardVariant;
  activeSourceIsSkillhub: boolean;
  isSearchMode: boolean;
  inventory: Inventory | null;
  level: InstallLevel;
  hasProject: boolean;
  installed: boolean;
  otherInstalled: boolean;
  otherLevel: InstallLevel;
  favorited: boolean;
  busy: boolean;
  uncertain: boolean;
  onOpenDetail: (item: MarketItem) => void;
  onToggleFavorite: (item: MarketItem) => void;
  onInstall: (item: MarketItem) => void;
  onTagClick?: (tag: string) => void;
}

export function SkillCard({
  copy,
  item,
  rankIndex,
  variant = 'grid',
  activeSourceIsSkillhub,
  isSearchMode,
  inventory,
  level,
  hasProject,
  installed,
  otherInstalled,
  otherLevel,
  favorited,
  busy,
  uncertain,
  onOpenDetail,
  onToggleFavorite,
  onInstall,
  onTagClick,
}: SkillCardProps) {
  const valid = qualifiedId(item.installId);
  const detailUrl = safeMarketUrl(item.url, item.installId);
  const sourceLabel = itemSourceLabel(item);
  const displayRank = item.boardRank ?? item.categoryRank ?? item.globalRank ?? rankIndex + 1;
  const summaryText = item.oneLiner || item.description;
  const stars = item.stars ?? item.installs ?? 0;
  const installDisabled =
    !inventory || installed || busy || uncertain || !valid || (level === 'project' && !hasProject);

  if (variant === 'row') {
    return (
      <article
        data-market-item={valid ? item.installId : undefined}
        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-[length:var(--flint-hairline)] border-border bg-surface-elevated/55 px-3.5 py-2.5 transition-colors duration-[var(--flint-duration-fast)] hover:border-control-hover"
      >
        <div
          className="flex min-w-0 flex-1 items-start gap-3"
          title={valid ? item.installId : undefined}
        >
          {activeSourceIsSkillhub && (
            <span
              className={`mt-0.5 inline-flex h-6 min-w-8 shrink-0 items-center justify-center rounded-md border px-1.5 font-mono text-[11px] font-semibold tabular-nums ${rankBadgeClass(displayRank)}`}
            >
              #{displayRank}
            </span>
          )}
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => onOpenDetail(item)}
                className="truncate text-left text-sm font-semibold text-text hover:text-primary"
              >
                {item.name}
              </button>
              {item.featured && (
                <Badge className="border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-700 dark:border-amber-400/40 dark:text-amber-300">
                  {copy.featuredBadge}
                </Badge>
              )}
              {item.primaryCategoryName && (
                <span className="text-[11px] font-medium text-primary">
                  {item.primaryCategoryName}
                </span>
              )}
              {item.subCategoryName && (
                <span className="text-[11px] text-text-muted">/ {item.subCategoryName}</span>
              )}
              {item.author && (
                <span className="font-mono text-[11px] text-text-muted">· {item.author}</span>
              )}
            </div>
            {summaryText && (
              <p className="line-clamp-1 break-words text-xs text-text-muted">{summaryText}</p>
            )}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {stars > 0 && (
            <span className="inline-flex items-center rounded border border-border bg-surface px-1.5 py-0.5 font-mono text-[10px] text-text-muted tabular-nums">
              ★ {formatStars(stars)}
            </span>
          )}
          <Badge className="text-[10px]">{sourceLabel}</Badge>
          {item.installId.startsWith('skillhub:') && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 gap-1 px-2 text-xs"
              onClick={() => onOpenDetail(item)}
            >
              <BookOpen className="h-3.5 w-3.5" />
              {copy.useGuide}
            </Button>
          )}
          <button
            type="button"
            aria-label={favorited ? copy.unfavoriteLabel(item.name) : copy.favoriteLabel(item.name)}
            title={favorited ? copy.unfavoriteTitle : copy.favoriteTitle}
            onClick={() => onToggleFavorite(item)}
            className={`flint-focus inline-flex h-7 w-7 items-center justify-center rounded-md border-[length:var(--flint-hairline)] transition-colors ${
              favorited
                ? 'border-amber-500/45 bg-amber-500/15 text-amber-600 dark:text-amber-300'
                : 'border-transparent text-text-muted hover:border-border hover:text-text'
            }`}
          >
            <Bookmark className={`h-3.5 w-3.5 ${favorited ? 'fill-current' : ''}`} />
          </button>
          {otherInstalled && (
            <span className="text-[10px] text-text-muted">
              {otherLevel === 'user' ? copy.userInstalled : copy.projectInstalled}
            </span>
          )}
          <Button
            size="sm"
            disabled={installDisabled}
            onClick={() => onInstall(item)}
          >
            {installed ? copy.installed : !inventory ? copy.unverified : copy.install}
          </Button>
        </div>
      </article>
    );
  }

  const isPodium = variant === 'podium';

  return (
    <article
      data-market-item={valid ? item.installId : undefined}
      className={`flex flex-col justify-between gap-2.5 rounded-xl border-[length:var(--flint-hairline)] p-3.5 transition-colors duration-[var(--flint-duration-fast)] hover:border-primary/45 ${
        isPodium ? podiumAccentClass(displayRank) : 'border-border bg-surface-elevated/60'
      }`}
    >
      <div className="min-w-0 space-y-1.5">
        <div className="flex items-start justify-between gap-2" title={valid ? item.installId : undefined}>
          <div className="flex min-w-0 items-center gap-1.5">
            {activeSourceIsSkillhub &&
              (isSearchMode && item.globalRank ? (
                <span className="inline-flex h-5 shrink-0 items-center rounded border border-border bg-surface px-1.5 font-mono text-[10px] font-medium text-text-muted tabular-nums">
                  {copy.globalRankBadge(item.globalRank)}
                </span>
              ) : (
                <span
                  className={`inline-flex h-5 shrink-0 items-center rounded border px-1.5 font-mono text-[10px] font-semibold tabular-nums ${rankBadgeClass(displayRank)}`}
                >
                  #{displayRank}
                </span>
              ))}
            <button
              type="button"
              onClick={() => onOpenDetail(item)}
              className="truncate text-left text-sm font-semibold text-text hover:text-primary"
            >
              {item.name}
            </button>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {item.featured && (
              <Badge className="gap-0.5 border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-700 dark:border-amber-400/40 dark:text-amber-300">
                {isPodium && <Sparkles className="h-2.5 w-2.5" />}
                {copy.featuredBadge}
              </Badge>
            )}
            {stars > 0 && (
              <span className="inline-flex items-center rounded border border-border bg-surface px-1.5 py-0.5 font-mono text-[10px] text-text-muted tabular-nums">
                ★ {formatStars(stars)}
              </span>
            )}
            <Badge className="text-[10px]">{sourceLabel}</Badge>
          </div>
        </div>

        {(item.author || item.primaryCategoryName || item.subCategoryName) && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-text-muted">
            {item.author && <span className="font-mono">{item.author}</span>}
            {item.author && item.primaryCategoryName && <span>·</span>}
            {item.primaryCategoryName && (
              <span className="text-primary">{item.primaryCategoryName}</span>
            )}
            {item.subCategoryName && (
              <span className="opacity-80">/ {item.subCategoryName}</span>
            )}
          </div>
        )}

        {summaryText ? (
          <p className="line-clamp-2 break-words text-xs leading-relaxed text-text-muted">
            {summaryText}
          </p>
        ) : null}

        {item.useCaseTags && item.useCaseTags.length > 0 && (
          <div className="flex flex-wrap gap-1 pt-0.5">
            {item.useCaseTags.slice(0, 3).map(tg =>
              onTagClick ? (
                <button
                  key={tg}
                  type="button"
                  onClick={() => onTagClick(tg)}
                  className="rounded border border-border/70 bg-surface px-1.5 py-0.5 text-[10px] text-text-muted transition-colors hover:border-primary/40 hover:text-primary"
                >
                  {tg}
                </button>
              ) : (
                <span
                  key={tg}
                  className="rounded border border-border/70 bg-surface px-1.5 py-0.5 text-[10px] text-text-muted"
                >
                  {tg}
                </span>
              ),
            )}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t-[length:var(--flint-hairline)] border-border/70 pt-2">
        <div className="flex items-center gap-1">
          {item.installId.startsWith('skillhub:') && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 gap-1 px-2 text-xs"
              onClick={() => onOpenDetail(item)}
            >
              <BookOpen className="h-3.5 w-3.5" />
              {copy.useGuide}
            </Button>
          )}
          <button
            type="button"
            aria-label={favorited ? copy.unfavoriteLabel(item.name) : copy.favoriteLabel(item.name)}
            title={favorited ? copy.unfavoriteTitle : copy.favoriteTitle}
            onClick={() => onToggleFavorite(item)}
            className={`flint-focus inline-flex h-7 w-7 items-center justify-center rounded-md border-[length:var(--flint-hairline)] transition-colors ${
              favorited
                ? 'border-amber-500/45 bg-amber-500/15 text-amber-600 dark:text-amber-300'
                : 'border-transparent text-text-muted hover:border-border hover:text-text'
            }`}
          >
            <Bookmark className={`h-3.5 w-3.5 ${favorited ? 'fill-current' : ''}`} />
          </button>
          {detailUrl && (
            <a
              href={detailUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={copy.detailLabel(item.name)}
              className="flint-focus inline-flex h-7 items-center gap-1 rounded-md border-[length:var(--flint-hairline)] border-control-edge bg-surface-elevated px-2 text-label font-medium text-text-muted transition-colors duration-[var(--flint-duration-fast)] hover:border-control-hover hover:text-text"
            >
              <ExternalLink className="h-3.5 w-3.5 shrink-0" />
              <span>{copy.details}</span>
            </a>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {otherInstalled && (
            <span className="text-[10px] text-text-muted">
              {otherLevel === 'user' ? copy.userInstalled : copy.projectInstalled}
            </span>
          )}
          <Button size="sm" disabled={installDisabled} onClick={() => onInstall(item)}>
            {installed ? copy.installed : !inventory ? copy.unverified : copy.install}
          </Button>
        </div>
      </div>
    </article>
  );
}
