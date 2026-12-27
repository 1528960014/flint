import { useEffect, useMemo, useState } from 'react';
import { BookOpen, Check, CheckSquare, Package, Square } from 'lucide-react';
import { Badge, Button, Card } from '@/ui';
import {
  formatStars,
  qualifiedId,
  type InstallLevel,
  type Inventory,
  type MarketCollection,
  type MarketItem,
} from '../../skillMarket';
import {
  baseInstallIdOf,
  collectionSkillToMarketItem,
  itemSourceLabel,
  type MarketCopy,
  type PackItemStatus,
} from '../types';

interface StarterPacksViewProps {
  copy: MarketCopy;
  collections: readonly MarketCollection[];
  activeCollectionId: string;
  skillhubAnchor: MarketItem | null;
  inventory: Inventory | null;
  level: InstallLevel;
  hasProject: boolean;
  busy: boolean;
  batchInstalling: boolean;
  uncertain: boolean;
  itemStatuses: Readonly<Record<string, PackItemStatus>>;
  isInstalledAt: (item: MarketItem, target: InstallLevel) => boolean;
  onSelectCollection: (id: string) => void;
  onOpenDetail: (item: MarketItem) => void;
  onInstallItem: (item: MarketItem) => void;
  onInstallSelected: (col: MarketCollection, items: MarketItem[]) => void;
}

export function StarterPacksView({
  copy,
  collections,
  activeCollectionId,
  skillhubAnchor,
  inventory,
  level,
  hasProject,
  busy,
  batchInstalling,
  uncertain,
  itemStatuses,
  isInstalledAt,
  onSelectCollection,
  onOpenDetail,
  onInstallItem,
  onInstallSelected,
}: StarterPacksViewProps) {
  const activeCollection =
    collections.find(c => c.id === activeCollectionId) ?? collections[0] ?? null;
  const prefix = skillhubAnchor ? baseInstallIdOf(skillhubAnchor) : null;
  const sourceLabel = skillhubAnchor ? itemSourceLabel(skillhubAnchor) : '';

  const packItems = useMemo(() => {
    if (!activeCollection || !prefix) return [];
    return activeCollection.skills.map(s =>
      collectionSkillToMarketItem(s, prefix, sourceLabel, skillhubAnchor?.sourceId),
    );
  }, [activeCollection, prefix, skillhubAnchor?.sourceId, sourceLabel]);

  const missingItems = useMemo(
    () => packItems.filter(it => !isInstalledAt(it, level) && qualifiedId(it.installId)),
    [isInstalledAt, level, packItems],
  );

  // Selected installIds default to all missing items in the active collection
  const [deselected, setDeselected] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    setDeselected(new Set());
  }, [activeCollection?.id, level]);

  const selectedMissing = useMemo(
    () => missingItems.filter(it => !deselected.has(it.installId)),
    [deselected, missingItems],
  );

  const toggleItemSelection = (installId: string) => {
    setDeselected(prev => {
      const next = new Set(prev);
      if (next.has(installId)) next.delete(installId);
      else next.add(installId);
      return next;
    });
  };

  if (!collections.length || !activeCollection) {
    return (
      <div className="rounded-lg border border-dashed border-border p-6 text-center text-xs text-text-muted">
        {copy.empty}
      </div>
    );
  }

  const installedCount = packItems.length - missingItems.length;
  const allMissingSelected =
    missingItems.length > 0 && selectedMissing.length === missingItems.length;

  return (
    <div data-testid="starter-packs-view" className="space-y-4">
      {/* Packs Hero */}
      <div className="rounded-xl border-[length:var(--flint-hairline)] border-border bg-surface-elevated/50 px-4 py-3">
        <div className="flex items-center gap-2">
          <Package className="h-4 w-4 text-primary" />
          <h3 className="text-sm font-semibold text-text">{copy.packsHeroTitle}</h3>
        </div>
        <p className="mt-0.5 text-xs text-text-muted">{copy.packsHeroDesc}</p>
      </div>

      {/* Pack Switcher Cards */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {collections.map(col => {
          const active = col.id === activeCollection.id;
          return (
            <button
              key={col.id}
              type="button"
              disabled={batchInstalling}
              onClick={() => onSelectCollection(col.id)}
              className={`flint-focus flex flex-col gap-1 rounded-xl border-[length:var(--flint-hairline)] p-3 text-left transition-colors ${
                active
                  ? 'border-primary/60 bg-primary/10'
                  : 'border-border bg-surface-elevated/55 hover:border-control-hover'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className="h-2.5 w-2.5 shrink-0 rounded-full"
                    style={{ backgroundColor: col.color || '#8ac5c0' }}
                  />
                  <span className="truncate text-xs font-semibold text-text">{col.name}</span>
                </div>
                <span className="shrink-0 font-mono text-[10px] text-text-muted tabular-nums">
                  {copy.itemCount(col.count)}
                </span>
              </div>
              {col.desc && (
                <p className="line-clamp-1 text-[11px] text-text-muted">{col.desc}</p>
              )}
            </button>
          );
        })}
      </div>

      {/* Active Pack Interactive Workbench */}
      <Card variant="outlined" className="space-y-3 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b-[length:var(--flint-hairline)] border-border/70 pb-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span
                aria-hidden="true"
                className="h-3 w-3 shrink-0 rounded-full"
                style={{ backgroundColor: activeCollection.color || '#8ac5c0' }}
              />
              <h4 className="text-sm font-semibold text-text">{activeCollection.name}</h4>
              {activeCollection.badge && (
                <Badge className="text-[10px]">{activeCollection.badge}</Badge>
              )}
              <Badge className="font-mono text-[10px] tabular-nums">
                {copy.packProgress(installedCount, packItems.length)}
              </Badge>
            </div>
            {activeCollection.desc && (
              <p className="text-xs text-text-muted">{activeCollection.desc}</p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-text-muted">
              {copy.targetLocation(level === 'project' ? copy.project : copy.user)}
            </span>
            {missingItems.length > 0 && (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs"
                  disabled={busy}
                  onClick={() => setDeselected(new Set())}
                >
                  {copy.selectAllMissing}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs"
                  disabled={busy}
                  onClick={() => setDeselected(new Set(missingItems.map(i => i.installId)))}
                >
                  {copy.clearSelection}
                </Button>
              </>
            )}
            <Button
              type="button"
              size="sm"
              disabled={
                !inventory ||
                !prefix ||
                selectedMissing.length === 0 ||
                busy ||
                uncertain ||
                (level === 'project' && !hasProject)
              }
              onClick={() => onInstallSelected(activeCollection, selectedMissing)}
            >
              {batchInstalling
                ? copy.batchInstalling
                : missingItems.length === 0
                  ? copy.allInstalled
                  : allMissingSelected
                    ? copy.installMissingCount(selectedMissing.length)
                    : copy.installSelectedCount(selectedMissing.length)}
            </Button>
          </div>
        </div>

        {/* Selectable Skill Rows */}
        <div className="space-y-2">
          {packItems.map((item, idx) => {
            const installed = isInstalledAt(item, level);
            const valid = qualifiedId(item.installId);
            const checked = !installed && !deselected.has(item.installId);
            const status = itemStatuses[item.installId] ?? 'idle';
            const rawSkill = activeCollection.skills[idx];
            return (
              <div
                key={item.installId}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-[length:var(--flint-hairline)] border-border bg-surface-elevated/55 px-3 py-2.5"
              >
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={installed || checked}
                    aria-label={item.name}
                    disabled={installed || busy || !valid}
                    onClick={() => toggleItemSelection(item.installId)}
                    className="flint-focus mt-0.5 shrink-0 text-text-muted disabled:opacity-50"
                  >
                    {installed ? (
                      <Check className="h-4 w-4 text-success" />
                    ) : checked ? (
                      <CheckSquare className="h-4 w-4 text-primary" />
                    ) : (
                      <Square className="h-4 w-4" />
                    )}
                  </button>
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => onOpenDetail(item)}
                        className="truncate text-left text-xs font-semibold text-text hover:text-primary"
                      >
                        {item.name}
                      </button>
                      {rawSkill?.featured && (
                        <Badge className="border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-700 dark:text-amber-300">
                          {copy.featuredBadge}
                        </Badge>
                      )}
                      {rawSkill?.stars ? (
                        <span className="font-mono text-[10px] text-text-muted tabular-nums">
                          ★ {formatStars(rawSkill.stars)}
                        </span>
                      ) : null}
                      {status === 'installing' && (
                        <Badge className="text-[10px]">{copy.installing}</Badge>
                      )}
                      {status === 'done' && (
                        <Badge className="border-success/40 bg-success/10 text-[10px] text-success">
                          {copy.packItemDone}
                        </Badge>
                      )}
                      {status === 'failed' && (
                        <Badge className="border-danger/40 bg-danger/10 text-[10px] text-danger">
                          {copy.packItemFailed}
                        </Badge>
                      )}
                    </div>
                    {(rawSkill?.oneLiner || rawSkill?.summaryZh) && (
                      <p className="line-clamp-1 text-[11px] text-text-muted">
                        {rawSkill.oneLiner || rawSkill.summaryZh}
                      </p>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 gap-1 px-2 text-xs"
                    onClick={() => onOpenDetail(item)}
                  >
                    <BookOpen className="h-3.5 w-3.5" />
                    <span>{copy.useGuide}</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={
                      !inventory ||
                      installed ||
                      busy ||
                      uncertain ||
                      !valid ||
                      (level === 'project' && !hasProject)
                    }
                    onClick={() => onInstallItem(item)}
                  >
                    {installed ? copy.installed : copy.install}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </Card>
    </div>
  );
}
