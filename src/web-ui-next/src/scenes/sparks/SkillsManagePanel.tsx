import { reportOrchestrationError } from '@/domains/stores/orchestrationStore';
import { SkillMarketPanel } from './SkillMarketPanel';
import { canRemove, readInventory, removeSkill, type Inventory, type SkillReceipt } from './skillMarket';
import { marketCopy } from './skillMarketCopy';
import {
  INSTALLED_CATEGORIES,
  INSTALLED_CATEGORY_MAP,
  classifyInstalledSkill,
  installedRankBadgeClass,
  rankInstalledSkillsNext,
  type InstalledCategoryCode,
  type InstalledSortMode,
  type InstalledStatusFilter,
  type RankedInstalledSkill,
} from './installedSkillsRanking';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, Info, Layers, Search, Trophy } from 'lucide-react';
import type { SkillItemView } from '@/domains/stores/orchestrationStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  Badge,
  Button,
  Card,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  EmptyState,
  Input,
  NativeSelect,
  SlidingPill,
  Switch,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTrigger,
  ToggleGroup,
  ToggleGroupItem,
} from '@/ui';

export interface SkillsManagePanelProps {
  skills: readonly SkillItemView[];
  workspaceId?: string | null;
  workspacePath?: string | null;
  onChanged: () => Promise<void>;
  onToggleSkill: (skillKey: string, disabled: boolean) => Promise<void>;
}

type LevelFilter = 'all' | 'user' | 'project';
type InstalledViewMode = 'ranked' | 'grouped';

export function SkillsManagePanel({
  skills,
  onToggleSkill,
  workspaceId,
  workspacePath,
  onChanged,
}: SkillsManagePanelProps) {
  const copy = marketCopy[useSettingsConfigStore(s => s.locale)];
  const scope = useMemo(() => ({ workspaceId, workspacePath }), [workspaceId, workspacePath]);
  const [inventory, setInventory] = useState<Inventory | null>(null);
  const [review, setReview] = useState<SkillReceipt | null>(null);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const refreshCurrentScope = async () => {
    if (mounted.current) await onChanged();
  };
  const reload = useCallback(async () => {
    pending.current?.abort();
    const ctrl = new AbortController();
    pending.current = ctrl;
    setInventory(null);
    setError('');
    try {
      const next = await readInventory(scope, ctrl.signal);
      if (!ctrl.signal.aborted) setInventory(next);
    } catch (err) {
      if (!ctrl.signal.aborted) {
        setError(String(err));
        throw err;
      }
    }
  }, [scope]);
  useEffect(() => {
    void reload().catch(() => {});
    return () => pending.current?.abort();
  }, [skills, reload]);

  const receiptByKey = useMemo(() => new Map(inventory?.skills.map(s => [s.key, s])), [inventory]);
  const [query, setQuery] = useState('');
  const [level, setLevel] = useState<LevelFilter>('all');
  const [categoryFilter, setCategoryFilter] = useState<'all' | InstalledCategoryCode>('all');
  const [statusFilter, setStatusFilter] = useState<InstalledStatusFilter>('all');
  const [sortMode, setSortMode] = useState<InstalledSortMode>('comprehensive');
  const [viewMode, setViewMode] = useState<InstalledViewMode>('ranked');
  const [subTab, setSubTab] = useState<'market' | 'installed'>('market');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [inspectKey, setInspectKey] = useState<string | null>(null);

  const scopedSkills = useMemo(() => {
    return skills.filter(sk => level === 'all' || sk.level === level);
  }, [skills, level]);

  const { categoryCounts, enabledCount, disabledCount } = useMemo(() => {
    const counts = new Map<InstalledCategoryCode, number>();
    let enabled = 0;
    let disabled = 0;
    for (const sk of scopedSkills) {
      if (sk.disabled) disabled += 1;
      else enabled += 1;
      const cat = classifyInstalledSkill(sk);
      counts.set(cat, (counts.get(cat) ?? 0) + 1);
    }
    return { categoryCounts: counts, enabledCount: enabled, disabledCount: disabled };
  }, [scopedSkills]);

  const activeCategories = useMemo(
    () => INSTALLED_CATEGORIES.filter(cat => (categoryCounts.get(cat.code) ?? 0) > 0),
    [categoryCounts],
  );

  useEffect(() => {
    if (categoryFilter !== 'all' && !(categoryCounts.get(categoryFilter) ?? 0)) {
      setCategoryFilter('all');
    }
  }, [categoryCounts, categoryFilter]);

  const rankedFiltered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matched = scopedSkills.filter(sk => {
      if (statusFilter === 'enabled' && sk.disabled) return false;
      if (statusFilter === 'disabled' && !sk.disabled) return false;
      if (categoryFilter !== 'all' && classifyInstalledSkill(sk) !== categoryFilter) return false;
      if (!q) return true;
      const catName = INSTALLED_CATEGORY_MAP.get(classifyInstalledSkill(sk))?.name ?? '';
      return (
        sk.name.toLowerCase().includes(q) ||
        sk.key.toLowerCase().includes(q) ||
        sk.description.toLowerCase().includes(q) ||
        catName.toLowerCase().includes(q)
      );
    });
    return rankInstalledSkillsNext(matched, receiptByKey, sortMode);
  }, [scopedSkills, statusFilter, categoryFilter, query, receiptByKey, sortMode]);

  const groupedByCategory = useMemo(() => {
    if (viewMode !== 'grouped' || categoryFilter !== 'all' || query.trim()) return [];
    const buckets = new Map<InstalledCategoryCode, RankedInstalledSkill[]>();
    for (const entry of rankedFiltered) {
      const list = buckets.get(entry.category);
      if (list) list.push(entry);
      else buckets.set(entry.category, [entry]);
    }
    return INSTALLED_CATEGORIES.map(meta => ({
      meta,
      items: buckets.get(meta.code) ?? [],
    })).filter(group => group.items.length > 0);
  }, [viewMode, categoryFilter, query, rankedFiltered]);

  const inspected = useMemo(
    () => (inspectKey ? skills.find(s => s.key === inspectKey) ?? null : null),
    [skills, inspectKey],
  );

  const handleToggle = async (skill: SkillItemView, checked: boolean) => {
    setBusyKey(skill.key);
    try {
      await onToggleSkill(skill.key, !checked);
    } catch (err) {
      reportOrchestrationError(err);
    } finally {
      setBusyKey(null);
    }
  };

  const renderSkillRow = (entry: RankedInstalledSkill, useCategoryRank: boolean) => {
    const { skill, receipt, category, globalRank, categoryRank } = entry;
    const rankNum = useCategoryRank ? categoryRank : globalRank;
    const catMeta = INSTALLED_CATEGORY_MAP.get(category);

    return (
      <div
        key={skill.key}
        data-skill-row={skill.key}
        data-skill-category={category}
        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
      >
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <span
            data-testid="installed-skill-rank"
            className={`mt-0.5 inline-flex h-5 min-w-7 shrink-0 items-center justify-center rounded border px-1.5 font-mono text-[10px] font-semibold tabular-nums ${installedRankBadgeClass(rankNum)}`}
          >
            #{rankNum}
          </span>
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-sm font-medium text-text">{skill.name}</span>
              {catMeta && (
                <span className="inline-flex items-center gap-1 rounded border border-border/70 bg-surface-elevated px-1.5 py-0.5 text-[10px] text-text-muted">
                  <span
                    aria-hidden="true"
                    className="h-1.5 w-1.5 rounded-full"
                    style={{ backgroundColor: catMeta.color }}
                  />
                  <span>{catMeta.name}</span>
                </span>
              )}
              <Badge>{skill.level === 'project' ? '项目级' : '用户级'}</Badge>
              {skill.disabled ? <Badge tone="warning">已禁用</Badge> : null}
            </div>
            <p className="truncate text-xs text-text-muted">{skill.description || skill.key}</p>
            {receipt?.sourceLabel && (
              <p className="text-xs text-text-muted">来源：{receipt.sourceLabel}</p>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2.5">
          <Button
            size="sm"
            variant="ghost"
            aria-label={`查看技能 ${skill.name} 详情`}
            onClick={() => setInspectKey(skill.key)}
          >
            <Info className="h-3.5 w-3.5" />
          </Button>
          {canRemove(receipt, inventory?.safeRemoval === true) && (
            <Button
              size="sm"
              variant="ghost"
              disabled={!!busyKey}
              onClick={() => {
                setError('');
                setReview(receipt);
              }}
            >
              卸载
            </Button>
          )}
          <Switch
            ariaLabel={`启用技能 ${skill.name}`}
            checked={!skill.disabled}
            disabled={!!busyKey}
            onCheckedChange={checked => void handleToggle(skill, checked)}
          />
        </div>
      </div>
    );
  };

  return (
    <div data-testid="skills-manage-panel" className="space-y-4">
      <Tabs
        value={subTab}
        onValueChange={val => setSubTab(val as 'market' | 'installed')}
        className="space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <TabsList aria-label={copy.subTabAria} className="max-w-full flex-wrap">
            <SlidingPill />
            <TabsTrigger value="market">{copy.subTabMarket}</TabsTrigger>
            <TabsTrigger value="installed">{copy.subTabInstalled(skills.length)}</TabsTrigger>
          </TabsList>
        </div>

        <TabsPanel value="market" keepMounted>
          <SkillMarketPanel
            scope={scope}
            inventory={inventory}
            onChanged={async () => {
              await refreshCurrentScope();
              if (mounted.current) await reload();
            }}
          />
        </TabsPanel>

        <TabsPanel value="installed" className="space-y-3.5">
          {error && !review && (
            <p role="alert" className="text-xs text-danger">
              {error}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold">本机与当前项目的技能</h2>
              <Badge className="text-[11px] tabular-nums">
                {rankedFiltered.length} / {skills.length}
              </Badge>
            </div>
            <ToggleGroup
              aria-label="已安装视图切换"
              value={[viewMode]}
              onValueChange={([next]) => {
                if (next) setViewMode(next as InstalledViewMode);
              }}
            >
              <ToggleGroupItem value="ranked" className="gap-1 text-xs">
                <Trophy className="h-3.5 w-3.5" />
                <span>排行榜视图</span>
              </ToggleGroupItem>
              <ToggleGroupItem value="grouped" className="gap-1 text-xs">
                <Layers className="h-3.5 w-3.5" />
                <span>按分类分组</span>
              </ToggleGroupItem>
            </ToggleGroup>
          </div>

          {/* Search + Scope + Status + Sort Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="relative min-w-0 flex-1 basis-48 max-w-sm">
              <Search className="pointer-events-none absolute top-2 left-2.5 h-4 w-4 text-text-muted" />
              <Input
                aria-label="搜索技能"
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder="按名称、分类或标识检索技能…"
                className="pl-8"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <ToggleGroup
                aria-label="筛选技能作用域"
                value={[level]}
                className="flex-wrap"
                onValueChange={([next]) => {
                  if (next) setLevel(next as LevelFilter);
                }}
              >
                {([
                  ['all', '全部'],
                  ['user', '用户级'],
                  ['project', '项目级'],
                ] as const).map(([val, label]) => (
                  <ToggleGroupItem key={val} value={val} className="text-xs">
                    {label}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>

              <NativeSelect
                aria-label="按状态筛选已安装技能"
                className="text-xs"
                value={statusFilter}
                onChange={e => setStatusFilter(e.target.value as InstalledStatusFilter)}
              >
                <option value="all">全部状态</option>
                <option value="enabled">已启用 ({enabledCount})</option>
                <option value="disabled">已禁用 ({disabledCount})</option>
              </NativeSelect>

              <NativeSelect
                aria-label="已安装技能排序方式"
                className="text-xs"
                value={sortMode}
                onChange={e => setSortMode(e.target.value as InstalledSortMode)}
              >
                <option value="comprehensive">综合排名</option>
                <option value="status">启用优先</option>
                <option value="scope">项目级优先</option>
                <option value="name">名称 A–Z</option>
              </NativeSelect>
            </div>
          </div>

          {/* 10-Domain Category Filter Pills */}
          {activeCategories.length > 0 && (
            <div
              aria-label="按能力分类筛选已安装技能"
              className="flex flex-wrap items-center gap-1.5"
            >
              <button
                type="button"
                onClick={() => setCategoryFilter('all')}
                className={`flint-focus inline-flex h-7 items-center gap-1.5 rounded-full border-[length:var(--flint-hairline)] px-2.5 text-xs font-medium transition-colors ${
                  categoryFilter === 'all'
                    ? 'border-primary/60 bg-primary/15 text-primary'
                    : 'border-border bg-surface-elevated text-text-muted hover:border-control-hover hover:text-text'
                }`}
              >
                <span>全部分类</span>
                <span className="font-mono text-[10px] opacity-75 tabular-nums">
                  {scopedSkills.length}
                </span>
              </button>
              {activeCategories.map(cat => {
                const active = categoryFilter === cat.code;
                const count = categoryCounts.get(cat.code) ?? 0;
                return (
                  <button
                    key={cat.code}
                    type="button"
                    onClick={() => setCategoryFilter(active ? 'all' : cat.code)}
                    className={`flint-focus inline-flex h-7 items-center gap-1.5 rounded-full border-[length:var(--flint-hairline)] px-2.5 text-xs font-medium transition-colors ${
                      active
                        ? 'border-primary/60 bg-primary/15 text-primary'
                        : 'border-border bg-surface-elevated text-text-muted hover:border-control-hover hover:text-text'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{ backgroundColor: cat.color }}
                    />
                    <span>{cat.name}</span>
                    <span className="font-mono text-[10px] opacity-75 tabular-nums">{count}</span>
                  </button>
                );
              })}
            </div>
          )}

          {rankedFiltered.length === 0 ? (
            <EmptyState
              icon={<BookOpen className="h-6 w-6" />}
              title="未找到技能配置"
              description="没有返回匹配记录。请核对筛选条件、用户目录或项目 .flint/skills目录。"
            />
          ) : groupedByCategory.length > 0 ? (
            <div className="space-y-3" data-testid="installed-grouped-shelves">
              {groupedByCategory.map(({ meta, items }) => (
                <section key={meta.code} className="space-y-1.5">
                  <div className="flex items-center justify-between px-1">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-text">
                      <span
                        aria-hidden="true"
                        className="h-2.5 w-2.5 rounded-full"
                        style={{ backgroundColor: meta.color }}
                      />
                      <span>{meta.name}</span>
                    </div>
                    <span className="font-mono text-[11px] text-text-muted tabular-nums">
                      {items.length}
                    </span>
                  </div>
                  <Card variant="outlined" className="divide-y divide-border overflow-hidden">
                    {items.map(entry => renderSkillRow(entry, true))}
                  </Card>
                </section>
              ))}
            </div>
          ) : (
            <Card variant="outlined" className="divide-y divide-border overflow-hidden">
              {rankedFiltered.map(entry => renderSkillRow(entry, false))}
            </Card>
          )}
        </TabsPanel>
      </Tabs>

      <AlertDialog
        open={!!review}
        busy={!!busyKey}
        onOpenChange={open => {
          if (!open && !busyKey) setReview(null);
        }}
      >
        <AlertDialogContent className="space-y-3 p-5">
          <AlertDialogTitle>卸载已登记的技能？</AlertDialogTitle>
          <AlertDialogDescription>
            {review?.name} · {review?.level} · {review?.key}
          </AlertDialogDescription>
          <p className="break-all text-xs">
            来源：{review?.installationId || review?.sourceLabel}。将删除此安装目录，不能撤销。
          </p>
          {error && <p role="alert">{error}</p>}
          <div className="flex justify-end gap-2">
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              closeOnSuccess={false}
              variant="danger"
              disabled={!review || !!busyKey}
              onConfirm={async () => {
                if (!review) return;
                setBusyKey(review.key);
                setError('');
                try {
                  await removeSkill(review, scope);
                  setReview(null);
                  await refreshCurrentScope();
                } catch (err) {
                  setError(String(err));
                } finally {
                  setBusyKey(null);
                }
              }}
            >
              确认卸载
            </AlertDialogAction>
          </div>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={Boolean(inspected)} onOpenChange={open => !open && setInspectKey(null)}>
        <DialogContent className="space-y-3 p-5">
          {inspected ? (
            <>
              <DialogTitle>{inspected.name}</DialogTitle>
              <DialogDescription>
                Key: {inspected.key} · 作用域 {inspected.level} ·{' '}
                {INSTALLED_CATEGORY_MAP.get(classifyInstalledSkill(inspected))?.name}
              </DialogDescription>
              <Card variant="outlined" className="space-y-2 p-3 text-xs">
                <p className="text-text">{inspected.description || '无描述信息'}</p>
                {inspected.sourcePath ? (
                  <p className="font-mono text-meta break-all text-text-muted">
                    路径：{inspected.sourcePath}
                  </p>
                ) : null}
              </Card>
              <div className="flex justify-end">
                <DialogClose render={<Button size="sm" variant="secondary">关闭</Button>} />
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
