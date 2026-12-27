import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bookmark,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  ListOrdered,
  Sparkles,
  Target,
  Terminal,
} from 'lucide-react';
import { Badge, Button, Card, NativeSelect } from '@/ui';
import {
  formatStars,
  qualifiedId,
  safeGithubUrl,
  safeMarketUrl,
  type InstallLevel,
  type Inventory,
  type MarketItem,
  type MarketRelatedSkill,
  type MarketSkillDetail,
} from '../../skillMarket';
import { rankBadgeClass, type MarketCopy } from '../types';

interface SkillDetailPageViewProps {
  copy: MarketCopy;
  activeItem: MarketItem;
  previousItemName?: string;
  activeDetail: MarketSkillDetail | null;
  detailLoading: boolean;
  detailError: boolean;
  inventory: Inventory | null;
  level: InstallLevel;
  hasProject: boolean;
  installed: boolean;
  otherInstalled: boolean;
  otherLevel: InstallLevel;
  busy: boolean;
  uncertain: boolean;
  favorited: boolean;
  sourceLabel: string;
  onBack: () => void;
  onSelectLevel: (level: InstallLevel) => void;
  onSelectCategory?: (categoryCode: string) => void;
  onSelectTag?: (tag: string) => void;
  onToggleFavorite: (item: MarketItem) => void;
  onInstall: (item: MarketItem) => void;
  onOpenRelated: (rel: MarketRelatedSkill) => void;
}

export function SkillDetailPageView({
  copy,
  activeItem,
  previousItemName,
  activeDetail,
  detailLoading,
  detailError,
  inventory,
  level,
  hasProject,
  installed,
  otherInstalled,
  otherLevel,
  busy,
  uncertain,
  favorited,
  sourceLabel,
  onBack,
  onSelectLevel,
  onSelectCategory,
  onSelectTag,
  onToggleFavorite,
  onInstall,
  onOpenRelated,
}: SkillDetailPageViewProps) {
  const [copiedKey, setCopiedKey] = useState<'prompt' | 'cmd' | null>(null);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => {
    setCopiedKey(null);
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    };
  }, [activeItem.installId]);

  const copyText = (text: string, key: 'prompt' | 'cmd') => {
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(
      () => {
        setCopiedKey(key);
        if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => setCopiedKey(null), 1800);
      },
      () => {},
    );
  };

  const title = activeDetail?.displayName || activeItem.name;
  const author = activeDetail?.author || activeItem.author;
  const repo = activeDetail?.repo || activeItem.repo;
  const categoryCode = activeDetail?.primaryCategory || activeItem.primaryCategory;
  const categoryName = activeDetail?.primaryCategoryName || activeItem.primaryCategoryName;
  const subCategoryName = activeDetail?.subCategoryName || activeItem.subCategoryName;
  const globalRank = activeDetail?.globalRank ?? activeItem.globalRank;
  const categoryRank = activeDetail?.categoryRank ?? activeItem.categoryRank;
  const featuredRank = activeDetail?.featuredRank ?? activeItem.featuredRank;
  const featured = activeDetail?.featured ?? activeItem.featured;
  const stars = activeDetail?.stars ?? activeItem.stars ?? activeItem.installs ?? 0;
  const oneLiner = activeDetail?.oneLiner || activeItem.oneLiner || activeItem.description;
  const summaryZh = activeDetail?.summaryZh || activeItem.summaryZh;
  const tags = activeDetail?.useCaseTags ?? activeItem.useCaseTags ?? [];
  const guide = activeDetail?.guide;
  const installCmd = activeDetail?.installCmd || activeItem.installCmd;
  const webUrl = safeMarketUrl(activeDetail?.detailUrl || activeItem.url, activeItem.installId);
  const githubUrl = safeGithubUrl(activeDetail?.githubUrl);
  const valid = qualifiedId(activeItem.installId);
  const installDisabled =
    !inventory || installed || busy || uncertain || !valid || (level === 'project' && !hasProject);

  return (
    <section
      data-testid="skill-detail-page"
      className="space-y-4"
    >
      {/* Top Breadcrumb + Sticky Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b-[length:var(--flint-hairline)] border-border pb-3">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="gap-1.5"
            onClick={onBack}
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>{previousItemName ? copy.backToPrevSkill(previousItemName) : copy.backToMarket}</span>
          </Button>
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-text-muted/60" />
          <span className="text-text-muted">{copy.title}</span>
          {categoryName && (
            <>
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-text-muted/60" />
              {categoryCode && onSelectCategory ? (
                <button
                  type="button"
                  onClick={() => onSelectCategory(categoryCode)}
                  className="font-medium text-primary hover:underline"
                >
                  {categoryName}
                </button>
              ) : (
                <span className="text-text-muted">{categoryName}</span>
              )}
            </>
          )}
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-text-muted/60" />
          <span className="truncate font-semibold text-text">{title}</span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="gap-1"
            onClick={() => onToggleFavorite(activeItem)}
          >
            <Bookmark className={`h-3.5 w-3.5 ${favorited ? 'fill-current text-amber-500' : ''}`} />
            <span>{favorited ? copy.favorited : copy.favorite}</span>
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={installDisabled}
            onClick={() => onInstall(activeItem)}
          >
            {installed
              ? copy.installed
              : !inventory
                ? copy.unverified
                : level === 'project'
                  ? copy.installToProject
                  : copy.installToUser}
          </Button>
        </div>
      </div>

      {/* Main 2-Column Full-Width Detail Layout */}
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,2fr)_320px]">
        {/* Left: Hero + Usage Guide + Prompt + CLI */}
        <div className="min-w-0 space-y-4">
          {/* Hero Header Card */}
          <Card variant="outlined" className="space-y-3 bg-surface-elevated/45 p-5">
            <div className="flex flex-wrap items-center gap-2">
              {globalRank ? (
                <span
                  className={`inline-flex h-6 items-center rounded-md border px-2 font-mono text-[11px] font-semibold tabular-nums ${rankBadgeClass(globalRank)}`}
                >
                  {copy.globalRankBadge(globalRank)}
                </span>
              ) : null}
              {categoryRank ? (
                <Badge className="font-mono text-[11px] tabular-nums">
                  {copy.categoryRankBadge(categoryRank)}
                </Badge>
              ) : null}
              {featuredRank ? (
                <Badge className="border-amber-500/40 bg-amber-500/10 font-mono text-[11px] text-amber-700 tabular-nums dark:border-amber-400/40 dark:text-amber-300">
                  {copy.featuredRankBadge(featuredRank)}
                </Badge>
              ) : featured ? (
                <Badge className="border-amber-500/40 bg-amber-500/10 text-[11px] text-amber-700 dark:border-amber-400/40 dark:text-amber-300">
                  {copy.featuredBadge}
                </Badge>
              ) : null}
              {stars > 0 && (
                <span className="inline-flex items-center rounded-md border border-border bg-surface px-2 py-0.5 font-mono text-[11px] text-text-muted tabular-nums">
                  ★ {formatStars(stars)}
                </span>
              )}
              <Badge className="text-[11px]">{sourceLabel}</Badge>
            </div>

            <div className="space-y-1.5">
              <h2 className="text-xl font-bold tracking-tight text-text">{title}</h2>
              <p className="text-xs text-text-muted">
                {[author, repo, categoryName, subCategoryName].filter(Boolean).join(' · ')}
              </p>
            </div>

            {oneLiner && (
              <p className="text-sm leading-relaxed font-medium text-text">{oneLiner}</p>
            )}

            {summaryZh && summaryZh !== oneLiner && (
              <p className="text-xs leading-relaxed text-text-muted">{summaryZh}</p>
            )}

            {tags.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {tags.map(tg =>
                  onSelectTag ? (
                    <button
                      key={tg}
                      type="button"
                      onClick={() => onSelectTag(tg)}
                      className="rounded-md border border-border/80 bg-surface px-2 py-0.5 text-[11px] text-text-muted transition-colors hover:border-primary/50 hover:text-primary"
                    >
                      #{tg}
                    </button>
                  ) : (
                    <span
                      key={tg}
                      className="rounded-md border border-border/80 bg-surface px-2 py-0.5 text-[11px] text-text-muted"
                    >
                      #{tg}
                    </span>
                  ),
                )}
              </div>
            )}
          </Card>

          {detailLoading && (
            <Card variant="outlined" className="p-4 text-xs text-text-muted">
              {copy.guideLoading}
            </Card>
          )}

          {detailError && !detailLoading && (
            <Card variant="outlined" className="border-warning/40 bg-warning/5 p-4 text-xs text-warning">
              {copy.guideLoadFailed}
            </Card>
          )}

          {/* Structured Guide Sections */}
          {guide && (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {guide.whenToUse && guide.whenToUse.length > 0 && (
                <Card variant="outlined" className="space-y-2 p-4">
                  <h3 className="flex items-center gap-1.5 text-xs font-semibold text-text">
                    <Target className="h-3.5 w-3.5 text-primary" />
                    <span>{copy.whenToUse}</span>
                  </h3>
                  <ul className="list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-text-muted">
                    {guide.whenToUse.map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                </Card>
              )}

              {guide.highlights && guide.highlights.length > 0 && (
                <Card variant="outlined" className="space-y-2 p-4">
                  <h3 className="flex items-center gap-1.5 text-xs font-semibold text-text">
                    <Sparkles className="h-3.5 w-3.5 text-amber-500" />
                    <span>{copy.highlights}</span>
                  </h3>
                  <ul className="list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-text-muted">
                    {guide.highlights.map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                </Card>
              )}
            </div>
          )}

          {guide?.quickStart && guide.quickStart.length > 0 && (
            <Card variant="outlined" className="space-y-2.5 p-4">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold text-text">
                <ListOrdered className="h-3.5 w-3.5 text-primary" />
                <span>{copy.quickStart}</span>
              </h3>
              <ol className="list-decimal space-y-1.5 pl-4 text-xs leading-relaxed text-text-muted">
                {guide.quickStart.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ol>
            </Card>
          )}

          {/* Sample Prompt Box */}
          {guide?.samplePrompt && (
            <Card
              variant="outlined"
              className="space-y-2 border-primary/30 bg-primary/[0.04] p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-primary">
                  {copy.samplePromptTitle}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="h-7 gap-1 px-2.5 text-xs"
                  onClick={() => copyText(guide.samplePrompt!, 'prompt')}
                >
                  {copiedKey === 'prompt' ? (
                    <Check className="h-3 w-3 text-success" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  <span>{copiedKey === 'prompt' ? copy.copied : copy.copyPrompt}</span>
                </Button>
              </div>
              <p className="whitespace-pre-wrap rounded-lg border border-border/60 bg-surface/80 p-3 text-xs leading-relaxed text-text">
                {guide.samplePrompt}
              </p>
            </Card>
          )}

          {/* CLI Install Command */}
          {installCmd && (
            <Card variant="outlined" className="space-y-2 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-xs font-semibold text-text">
                  <Terminal className="h-3.5 w-3.5 text-text-muted" />
                  <span>{copy.cliInstallTitle}</span>
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 gap-1 px-2 text-xs"
                  onClick={() => copyText(installCmd, 'cmd')}
                >
                  {copiedKey === 'cmd' ? (
                    <Check className="h-3 w-3 text-success" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  <span>{copiedKey === 'cmd' ? copy.copied : copy.copyCommand}</span>
                </Button>
              </div>
              <pre className="overflow-x-auto rounded-lg border border-border bg-surface p-2.5 font-mono text-[11px] text-text-muted">
                {installCmd}
              </pre>
            </Card>
          )}
        </div>

        {/* Right Sticky Action & Related Skills Rail */}
        <aside className="space-y-4">
          {/* Install Card */}
          <Card variant="outlined" className="space-y-3 p-4">
            <div className="space-y-1.5">
              <label className="text-[11px] font-medium text-text-muted">
                {copy.location}
              </label>
              <NativeSelect
                className="w-full text-xs"
                aria-label={copy.location}
                value={level}
                disabled={busy}
                onChange={e => onSelectLevel(e.target.value as InstallLevel)}
              >
                <option value="user">{copy.user}</option>
                <option value="project" disabled={!hasProject}>
                  {copy.project}
                </option>
              </NativeSelect>
            </div>

            {otherInstalled && (
              <p className="text-[11px] text-text-muted">
                {otherLevel === 'user' ? copy.userInstalled : copy.projectInstalled}
              </p>
            )}

            <Button
              type="button"
              size="sm"
              className="w-full"
              disabled={installDisabled}
              onClick={() => onInstall(activeItem)}
            >
              {installed
                ? copy.installed
                : !inventory
                  ? copy.unverified
                  : level === 'project'
                    ? copy.installToProject
                    : copy.installToUser}
            </Button>

            <div className="flex flex-wrap gap-2 border-t-[length:var(--flint-hairline)] border-border/70 pt-3">
              {webUrl && (
                <a
                  href={webUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flint-focus inline-flex h-7 flex-1 items-center justify-center gap-1 rounded-md border-[length:var(--flint-hairline)] border-control-edge bg-surface-elevated px-2.5 text-xs font-medium text-text-muted transition-colors hover:border-control-hover hover:text-text"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  <span>{copy.webFullDetails}</span>
                </a>
              )}
              {githubUrl && (
                <a
                  href={githubUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flint-focus inline-flex h-7 flex-1 items-center justify-center gap-1 rounded-md border-[length:var(--flint-hairline)] border-control-edge bg-surface-elevated px-2.5 text-xs font-medium text-text-muted transition-colors hover:border-control-hover hover:text-text"
                >
                  <span>{copy.githubSource}</span>
                </a>
              )}
            </div>
          </Card>

          {/* Metadata Card */}
          <Card variant="outlined" className="space-y-2.5 p-4">
            <h3 className="text-xs font-semibold text-text">{copy.detailMetaHeading}</h3>
            <dl className="space-y-2 text-xs">
              {author && (
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-text-muted">{copy.detailAuthorLabel}</dt>
                  <dd className="truncate font-mono text-text">{author}</dd>
                </div>
              )}
              {categoryName && (
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-text-muted">{copy.detailCategoryLabel}</dt>
                  <dd className="truncate text-primary">
                    {categoryName}
                    {subCategoryName ? ` / ${subCategoryName}` : ''}
                  </dd>
                </div>
              )}
              {globalRank ? (
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-text-muted">{copy.detailRankLabel}</dt>
                  <dd className="font-mono text-text tabular-nums">#{globalRank}</dd>
                </div>
              ) : null}
              {stars > 0 && (
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-text-muted">{copy.detailStarsLabel}</dt>
                  <dd className="font-mono text-text tabular-nums">★ {formatStars(stars)}</dd>
                </div>
              )}
            </dl>
          </Card>

          {/* Related Top Skills */}
          {activeDetail?.relatedSkills && activeDetail.relatedSkills.length > 0 && (
            <Card variant="outlined" className="space-y-2.5 p-4">
              <h3 className="text-xs font-semibold text-text">{copy.relatedTop}</h3>
              <div className="space-y-2">
                {activeDetail.relatedSkills.slice(0, 6).map(rel => (
                  <button
                    key={rel.slug}
                    type="button"
                    onClick={() => onOpenRelated(rel)}
                    className="flint-focus flex w-full flex-col gap-1 rounded-lg border-[length:var(--flint-hairline)] border-border bg-surface-elevated/55 p-2.5 text-left transition-colors hover:border-primary/50"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-semibold text-text">
                        {rel.displayName}
                      </span>
                      {rel.stars ? (
                        <span className="shrink-0 font-mono text-[10px] text-text-muted tabular-nums">
                          ★ {formatStars(rel.stars)}
                        </span>
                      ) : null}
                    </div>
                    {rel.oneLiner && (
                      <span className="line-clamp-2 text-[11px] leading-snug text-text-muted">
                        {rel.oneLiner}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            </Card>
          )}
        </aside>
      </div>
    </section>
  );
}
