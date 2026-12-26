import { useCallback, useEffect, useRef, useState } from 'react';
import { Bookmark, Check, Copy, ExternalLink, X } from 'lucide-react';
import { Badge, Button, Dialog, DialogContent, DialogDescription, DialogTitle } from '@/ui';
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
} from './skillMarket';
import type { marketCopy } from './skillMarketCopy';

type MarketCopy = (typeof marketCopy)[keyof typeof marketCopy];

export function rankBadgeClass(rank: number): string {
  if (rank === 1) {
    return 'border-amber-500/45 bg-amber-500/15 text-amber-700 dark:border-amber-400/60 dark:bg-amber-400/15 dark:text-amber-300';
  }
  if (rank === 2) {
    return 'border-slate-400/50 bg-slate-500/10 text-slate-700 dark:border-slate-300/50 dark:bg-slate-300/15 dark:text-slate-200';
  }
  if (rank === 3) {
    return 'border-orange-500/45 bg-orange-500/15 text-orange-700 dark:border-orange-400/50 dark:bg-orange-400/15 dark:text-orange-300';
  }
  if (rank <= 10) {
    return 'border-primary/40 bg-primary/10 text-primary';
  }
  return 'border-border bg-surface-elevated text-text-muted';
}

function renderInlineCodeText(raw: string) {
  const parts = raw.split(/(`[^`]+`)/g);
  return parts.map((part, idx) =>
    part.startsWith('`') && part.endsWith('`') && part.length > 2 ? (
      <code
        key={idx}
        className="rounded bg-surface-elevated px-1 py-0.5 font-mono text-[11px] text-primary"
      >
        {part.slice(1, -1)}
      </code>
    ) : (
      <span key={idx}>{part}</span>
    ),
  );
}

interface SkillMarketDetailDialogProps {
  copy: MarketCopy;
  activeItem: MarketItem | null;
  activeDetail: MarketSkillDetail | null;
  detailLoading: boolean;
  detailError: boolean;
  inventory: Inventory | null;
  level: InstallLevel;
  hasProject: boolean;
  installed: boolean;
  installing: boolean;
  batchInstalling: boolean;
  uncertain: boolean;
  favorited: boolean;
  sourceLabel: string;
  onClose: () => void;
  onToggleFavorite: (item: MarketItem) => void;
  onInstall: (item: MarketItem) => void;
  onOpenRelated: (related: MarketRelatedSkill) => void;
}

export function SkillMarketDetailDialog({
  copy,
  activeItem,
  activeDetail,
  detailLoading,
  detailError,
  inventory,
  level,
  hasProject,
  installed,
  installing,
  batchInstalling,
  uncertain,
  favorited,
  sourceLabel,
  onClose,
  onToggleFavorite,
  onInstall,
  onOpenRelated,
}: SkillMarketDetailDialogProps) {
  const [copiedKey, setCopiedKey] = useState('');
  const copyTimer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    };
  }, []);

  const copyText = useCallback((key: string, text: string) => {
    if (!text) return;
    void navigator.clipboard?.writeText(text).catch(() => undefined);
    setCopiedKey(key);
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => {
      setCopiedKey(prev => (prev === key ? '' : prev));
    }, 1800);
  }, []);

  const webUrl = activeItem ? safeMarketUrl(activeDetail?.detailUrl || activeItem.url, activeItem.installId) : null;
  const githubUrl = safeGithubUrl(activeDetail?.githubUrl);
  const canInstall = activeItem
    ? !!inventory && !installed && !installing && !batchInstalling && !uncertain && qualifiedId(activeItem.installId) && (level !== 'project' || hasProject)
    : false;
  const installPrefix = activeItem
    ? (() => {
        const idx = activeItem.installId.indexOf('#');
        return idx > 0 ? activeItem.installId.slice(0, idx + 1) : null;
      })()
    : null;

  return (
    <Dialog open={Boolean(activeItem)} onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[88vh] w-full max-w-2xl overflow-y-auto p-5">
        {activeItem && (
          <>
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 space-y-1.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(activeDetail?.globalRank ?? activeItem.globalRank) ? (
                    <span
                      className={`inline-flex h-5 items-center rounded border px-1.5 font-mono text-[10px] font-semibold tabular-nums ${rankBadgeClass(
                        activeDetail?.globalRank ?? activeItem.globalRank ?? 999,
                      )}`}
                    >
                      {copy.globalRankBadge(activeDetail?.globalRank ?? activeItem.globalRank ?? 0)}
                    </span>
                  ) : null}
                  {(activeDetail?.categoryRank ?? activeItem.categoryRank) &&
                  (activeDetail?.primaryCategoryName ?? activeItem.primaryCategoryName) ? (
                    <Badge className="text-[10px]">
                      {activeDetail?.primaryCategoryName ?? activeItem.primaryCategoryName} #
                      {activeDetail?.categoryRank ?? activeItem.categoryRank}
                    </Badge>
                  ) : null}
                  {(activeDetail?.featured ?? activeItem.featured) && (
                    <Badge className="border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-700 dark:border-amber-400/40 dark:text-amber-300">
                      {copy.boardFeatured}
                    </Badge>
                  )}
                  {(activeDetail?.stars ?? activeItem.stars ?? 0) > 0 && (
                    <Badge className="font-mono text-[10px] tabular-nums">
                      ★ {formatStars(activeDetail?.stars ?? activeItem.stars)}
                    </Badge>
                  )}
                </div>
                <DialogTitle className="text-lg font-bold break-words">
                  {activeDetail?.displayName ?? activeItem.name}
                </DialogTitle>
                <DialogDescription className="font-mono text-xs text-text-muted">
                  {activeDetail?.author ?? activeItem.author ?? sourceLabel}
                  {activeDetail?.repo || activeItem.repo
                    ? ` · ${activeDetail?.repo ?? activeItem.repo}`
                    : ''}
                </DialogDescription>
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={copy.closeGuide}
                onClick={onClose}
              >
                <X className="h-4 w-4" />
              </Button>
            </div>

            <div className="mt-4 space-y-3 text-sm">
              {(activeDetail?.oneLiner || activeItem.oneLiner) && (
                <p className="font-medium text-primary">
                  {activeDetail?.oneLiner || activeItem.oneLiner}
                </p>
              )}
              <p className="text-xs leading-relaxed text-text-muted">
                {activeDetail?.summaryZh || activeItem.summaryZh || activeItem.description}
              </p>

              {(activeDetail?.useCaseTags ?? activeItem.useCaseTags)?.length ? (
                <div className="flex flex-wrap gap-1.5">
                  {(activeDetail?.useCaseTags ?? activeItem.useCaseTags ?? []).map(tg => (
                    <span
                      key={tg}
                      className="rounded-full border border-border bg-surface-elevated px-2 py-0.5 text-[11px] text-text-muted"
                    >
                      {tg}
                    </span>
                  ))}
                </div>
              ) : null}

              {detailLoading && (
                <div className="rounded-lg border border-border bg-surface-elevated/60 p-3 text-xs text-text-muted">
                  {copy.guideLoading}
                </div>
              )}

              {detailError && !detailLoading && (
                <div className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs text-warning">
                  {copy.guideLoadFailed}
                </div>
              )}

              {activeDetail?.guide && (
                <div className="space-y-2.5">
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    {activeDetail.guide.whenToUse?.length ? (
                      <div className="rounded-xl border border-border bg-surface-elevated/60 p-3">
                        <h4 className="mb-1.5 text-xs font-semibold">{copy.whenToUse}</h4>
                        <ul className="list-disc space-y-1 pl-4 text-xs text-text-muted">
                          {activeDetail.guide.whenToUse.map((s, i) => (
                            <li key={i}>{s}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    {activeDetail.guide.highlights?.length ? (
                      <div className="rounded-xl border border-border bg-surface-elevated/60 p-3">
                        <h4 className="mb-1.5 text-xs font-semibold">{copy.highlights}</h4>
                        <ul className="list-disc space-y-1 pl-4 text-xs text-text-muted">
                          {activeDetail.guide.highlights.map((s, i) => (
                            <li key={i}>{renderInlineCodeText(s)}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </div>
                  {activeDetail.guide.quickStart?.length ? (
                    <div className="rounded-xl border border-border bg-surface-elevated/60 p-3">
                      <h4 className="mb-1.5 text-xs font-semibold">{copy.quickStart}</h4>
                      <ol className="list-decimal space-y-1 pl-4 text-xs text-text-muted">
                        {activeDetail.guide.quickStart.map((s, i) => (
                          <li key={i}>{renderInlineCodeText(s)}</li>
                        ))}
                      </ol>
                    </div>
                  ) : null}
                  {activeDetail.guide.samplePrompt && (
                    <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3">
                      <div className="mb-1.5 flex items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300">
                          {copy.samplePromptTitle}
                        </span>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-6 gap-1 px-2 text-[11px]"
                          onClick={() => copyText('prompt', activeDetail.guide?.samplePrompt ?? '')}
                        >
                          {copiedKey === 'prompt' ? (
                            <Check className="h-3 w-3 text-success" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                          {copiedKey === 'prompt' ? copy.copied : copy.copyPrompt}
                        </Button>
                      </div>
                      <p className="text-xs leading-relaxed">{activeDetail.guide.samplePrompt}</p>
                    </div>
                  )}
                </div>
              )}

              {(activeDetail?.installCmd || activeItem.installCmd) && (
                <div className="rounded-xl border border-border bg-surface-elevated p-3">
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-text-muted">
                      {copy.cliInstallTitle}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-6 gap-1 px-2 text-[11px]"
                      onClick={() => copyText('cmd', activeDetail?.installCmd || activeItem.installCmd || '')}
                    >
                      {copiedKey === 'cmd' ? (
                        <Check className="h-3 w-3 text-success" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                      {copiedKey === 'cmd' ? copy.copied : copy.copyCommand}
                    </Button>
                  </div>
                  <code className="block overflow-x-auto font-mono text-xs text-primary">
                    {activeDetail?.installCmd || activeItem.installCmd}
                  </code>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-8 gap-1"
                    onClick={() => onToggleFavorite(activeItem)}
                  >
                    <Bookmark className={`h-3.5 w-3.5 ${favorited ? 'fill-current text-amber-500' : ''}`} />
                    {favorited ? copy.favorited : copy.favorite}
                  </Button>
                  {webUrl && (
                    <a
                      href={webUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flint-focus inline-flex h-8 items-center gap-1 rounded-md border border-control-edge bg-surface-elevated px-3 text-xs font-medium text-text-muted hover:text-text"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      {copy.webFullDetails}
                    </a>
                  )}
                  {githubUrl && (
                    <a
                      href={githubUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flint-focus inline-flex h-8 items-center gap-1 rounded-md border border-control-edge bg-surface-elevated px-3 text-xs font-medium text-text-muted hover:text-text"
                    >
                      {copy.githubSource}
                    </a>
                  )}
                </div>
                <Button
                  size="sm"
                  disabled={!canInstall}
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

              {activeDetail?.relatedSkills && activeDetail.relatedSkills.length > 0 && installPrefix && (
                <div className="border-t border-border pt-3">
                  <h4 className="mb-2 text-xs font-semibold text-text-muted">{copy.relatedTop}</h4>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {activeDetail.relatedSkills
                      .filter(rel => qualifiedId(`${installPrefix}${rel.slug}`))
                      .map(rel => (
                        <button
                          key={rel.slug}
                          type="button"
                          onClick={() => onOpenRelated(rel)}
                          className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-elevated/60 px-2.5 py-2 text-left text-xs transition-colors hover:border-control-hover"
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            {rel.categoryRank ? (
                              <span
                                className={`inline-flex h-4 shrink-0 items-center rounded border px-1 font-mono text-[10px] ${rankBadgeClass(rel.categoryRank)}`}
                              >
                                #{rel.categoryRank}
                              </span>
                            ) : null}
                            <span className="truncate font-medium">{rel.displayName}</span>
                          </div>
                          {rel.stars ? (
                            <span className="shrink-0 font-mono text-[10px] text-text-muted tabular-nums">
                              ★ {formatStars(rel.stars)}
                            </span>
                          ) : null}
                        </button>
                      ))}
                  </div>
                </div>
              )}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
