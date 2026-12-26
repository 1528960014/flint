import { X } from 'lucide-react';
import { Badge, Button, Dialog, DialogContent, DialogDescription, DialogTitle } from '@/ui';
import {
  formatStars,
  qualifiedId,
  type InstallLevel,
  type Inventory,
  type MarketCollection,
  type MarketItem,
} from './skillMarket';
import type { marketCopy } from './skillMarketCopy';

type MarketCopy = (typeof marketCopy)[keyof typeof marketCopy];

export function collectionSkillToMarketItem(
  skill: MarketCollection['skills'][number],
  skillhubPrefix: string,
  marketName: string,
  sourceId?: string,
): MarketItem {
  const baseUrl = skillhubPrefix.replace(/^skillhub:/, '').replace(/#$/, '');
  return {
    installId: `${skillhubPrefix}${skill.slug}`,
    name: skill.displayName,
    source: baseUrl,
    description: skill.oneLiner || skill.summaryZh || skill.displayName,
    oneLiner: skill.oneLiner,
    summaryZh: skill.summaryZh,
    author: skill.author,
    repo: skill.repo,
    stars: skill.stars,
    featured: skill.featured,
    globalRank: skill.globalRank,
    categoryRank: skill.categoryRank,
    primaryCategory: skill.primaryCategory,
    primaryCategoryName: skill.primaryCategoryName,
    useCaseTags: skill.useCaseTags,
    installCmd: skill.installCmd,
    url: skill.detailUrl,
    marketName,
    sourceId,
  };
}

interface SkillMarketCollectionDialogProps {
  copy: MarketCopy;
  activeCollection: MarketCollection | null;
  skillhubAnchor: MarketItem | null;
  inventory: Inventory | null;
  level: InstallLevel;
  hasProject: boolean;
  installing: boolean;
  batchInstalling: boolean;
  uncertain: boolean;
  sourceLabel: string;
  isInstalledAt: (item: MarketItem, targetLevel: InstallLevel) => boolean;
  onClose: () => void;
  onOpenDetail: (item: MarketItem) => void;
  onInstallItem: (item: MarketItem) => void;
  onInstallMissing: (collection: MarketCollection) => void;
}

export function SkillMarketCollectionDialog({
  copy,
  activeCollection,
  skillhubAnchor,
  inventory,
  level,
  hasProject,
  installing,
  batchInstalling,
  uncertain,
  sourceLabel,
  isInstalledAt,
  onClose,
  onOpenDetail,
  onInstallItem,
  onInstallMissing,
}: SkillMarketCollectionDialogProps) {
  const prefix = skillhubAnchor
    ? (() => {
        const idx = skillhubAnchor.installId.indexOf('#');
        return idx > 0 ? skillhubAnchor.installId.slice(0, idx + 1) : null;
      })()
    : null;
  const items =
    activeCollection && skillhubAnchor && prefix
      ? activeCollection.skills
          .map(s => collectionSkillToMarketItem(s, prefix, sourceLabel, skillhubAnchor.sourceId))
          .filter(it => qualifiedId(it.installId))
      : [];
  const missingCount = items.filter(it => !isInstalledAt(it, level)).length;
  const blocked = !inventory || installing || batchInstalling || uncertain || (level === 'project' && !hasProject);

  return (
    <Dialog
      open={Boolean(activeCollection)}
      onOpenChange={open => { if (!open && !batchInstalling) onClose(); }}
    >
      <DialogContent className="max-h-[85vh] w-full max-w-xl overflow-y-auto p-5">
        {activeCollection && skillhubAnchor && (
          <>
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span
                    aria-hidden="true"
                    className="h-3 w-3 rounded-full"
                    style={{ backgroundColor: activeCollection.color || '#8ac5c0' }}
                  />
                  <DialogTitle className="text-base font-bold">{activeCollection.name}</DialogTitle>
                  {activeCollection.badge && (
                    <Badge className="text-[10px]">{activeCollection.badge}</Badge>
                  )}
                </div>
                {activeCollection.desc && (
                  <DialogDescription className="text-xs text-text-muted">
                    {activeCollection.desc}
                  </DialogDescription>
                )}
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={copy.closeCollection}
                disabled={batchInstalling}
                onClick={onClose}
              >
                <X className="h-4 w-4" />
              </Button>
            </div>

            <div className="mt-4 space-y-2">
              {items.map(it => {
                const inst = isInstalledAt(it, level);
                return (
                  <div
                    key={it.installId}
                    className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface-elevated/60 p-2.5"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            onClose();
                            onOpenDetail(it);
                          }}
                          className="truncate text-xs font-semibold hover:text-primary"
                        >
                          {it.name}
                        </button>
                        {it.stars ? (
                          <span className="shrink-0 font-mono text-[10px] text-text-muted tabular-nums">
                            ★ {formatStars(it.stars)}
                          </span>
                        ) : null}
                      </div>
                      <p className="line-clamp-1 text-[11px] text-text-muted">
                        {it.oneLiner || it.description}
                      </p>
                    </div>
                    <Button
                      size="sm"
                      disabled={blocked || inst}
                      onClick={() => onInstallItem(it)}
                    >
                      {inst ? copy.installed : !inventory ? copy.unverified : copy.install}
                    </Button>
                  </div>
                );
              })}
            </div>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
              <span className="text-[11px] text-text-muted">
                {copy.targetLocation(level === 'project' ? copy.project : copy.user)}
              </span>
              <Button
                size="sm"
                disabled={blocked || missingCount === 0}
                onClick={() => onInstallMissing(activeCollection)}
              >
                {batchInstalling
                  ? copy.batchInstalling
                  : missingCount === 0
                    ? copy.allInstalled
                    : copy.installMissingCount(missingCount)}
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
