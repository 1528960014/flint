import { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, RefreshCw } from 'lucide-react';
import type { WorkspaceScopeInput } from '@/domains/stores/orchestrationStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { Badge, Button, Card, Input, NativeSelect, Progress, ToggleGroup, ToggleGroupItem } from '@/ui';
import {
  installSkill,
  qualifiedId,
  safeMarketUrl,
  searchMarket,
  type InstallLevel,
  type Inventory,
  type MarketItem,
  type MarketResults,
  type MarketSource,
} from './skillMarket';
import { marketCopy } from './skillMarketCopy';

interface Props {
  scope: WorkspaceScopeInput; inventory: Inventory | null; onChanged: () => Promise<void>;
}

// Base UI auto-generates an id for an empty toggle value. Give every option
// a non-empty UI key, never a sentinel that could also be a configured id.
const ALL = '';
const toggleKey = (id: string) => `market:${id}`;

function sourceOptions(rows: MarketResults): MarketSource[] {
  const names = new Map<string, string>();
  for (const source of rows.sources ?? []) {
    if (source.id.trim()) names.set(source.id.trim(), source.name.trim() || source.id);
  }
  // Older hosts only attach ids to individual results. A display name is not an id.
  for (const item of rows.skills) {
    const id = item.sourceId?.trim();
    if (id && !names.has(id)) names.set(id, item.marketName?.trim() || item.source || id);
  }
  return Array.from(names, ([id, name]) => ({ id, name }));
}

export function SkillMarketPanel({ scope, inventory, onChanged }: Props) {
  const copy = marketCopy[useSettingsConfigStore(s => s.locale)];
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<MarketResults | null>(null);
  const [sources, setSources] = useState<MarketSource[]>([]);
  const [selectedSource, setSelectedSource] = useState(ALL);
  const [searching, setSearching] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);
  const [level, setLevel] = useState<InstallLevel>('user');
  const [installing, setInstalling] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<'installFailed' | 'refreshFailed' | 'timeout' | 'invalidReceipt' | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const request = useRef<AbortController | null>(null);
  const requestedSource = useRef(ALL);
  const alive = useRef(true);
  const composing = useRef(false);

  const runSearch = useCallback(async (nextQuery: string, sourceId: string) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    requestedSource.current = sourceId;
    setSearching(true);
    setSearchFailed(false);
    setResults(null);
    try {
      const rows = await searchMarket(nextQuery, { signal: controller.signal, sourceId: sourceId || undefined });
      if (controller.signal.aborted) return;
      setResults(rows);
      if (!sourceId) setSources(sourceOptions(rows));
    } catch {
      if (!controller.signal.aborted) setSearchFailed(true);
    } finally {
      if (!controller.signal.aborted) setSearching(false);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void runSearch('', ALL);
    return () => {
      alive.current = false;
      request.current?.abort();
    };
  }, [runSearch]);

  const chooseSource = (next: string) => {
    if (next === selectedSource) return;
    setSelectedSource(next);
    // An all-source page can be filtered locally. Leaving a scoped page must
    // not replay submitted or draft terms to another provider on refresh.
    if (selectedSource || searching || searchFailed) setQuery('');
    if (requestedSource.current || searching || searchFailed) {
      void runSearch('', next);
    }
  };
  const visibleSkills = results?.skills.filter(item => !selectedSource || item.sourceId?.trim() === selectedSource) ?? [];
  const hasProject = !!(scope.workspaceId || scope.workspacePath);

  const install = async (item: MarketItem) => {
    setInstalling(item.installId);
    setError(null);
    setNotice('');
    let acknowledged = false;
    try {
      await installSkill(item, level, scope);
      if (!alive.current) return;
      acknowledged = true;
      setNotice(item.name);
      await onChanged();
    } catch (err) {
      if (!alive.current) return;
      const timedOut = /time.?out|timed out|超时|逾時/i.test(String(err));
      const invalidReceipt = err instanceof Error && err.name === 'InvalidSkillReceipt';
      setUncertain(acknowledged || timedOut || invalidReceipt);
      setError(acknowledged ? 'refreshFailed' : timedOut ? 'timeout' : invalidReceipt ? 'invalidReceipt' : 'installFailed');
    } finally {
      if (alive.current) setInstalling('');
    }
  };

  return (
    <Card render={<section />} variant="outlined" className="space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{copy.title}</h2>
        <Button type="button" size="sm" variant="ghost" disabled={searching || !!installing}
          onClick={() => void runSearch(query, selectedSource)} aria-label={copy.refreshLabel}>
          <RefreshCw className="h-3.5 w-3.5" />
          {copy.refresh}
        </Button>
      </div>
      <form className="flex flex-wrap items-center gap-2" onSubmit={e => {
        e.preventDefault();
        if (!installing && !composing.current) void runSearch(query, selectedSource);
      }}>
        <Input className="min-w-0 flex-1 basis-44" aria-label={copy.keywords} value={query}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; }}
          onChange={e => setQuery(e.target.value)} placeholder={copy.placeholder} />
        <NativeSelect className="text-xs" aria-label={copy.location} value={level} disabled={!!installing}
          onChange={e => setLevel(e.target.value as InstallLevel)}>
          <option value="user">{copy.user}</option>
          <option value="project" disabled={!hasProject}>{copy.project}</option>
        </NativeSelect>
        <Button type="submit" size="sm" disabled={!!installing}>
          {searching ? copy.searching : copy.search}
        </Button>
      </form>
      {(sources.length > 0 || selectedSource) && (
        <ToggleGroup aria-label={copy.filter} value={[toggleKey(selectedSource)]} className="flex-wrap" disabled={!!installing}
          onValueChange={([next]) => {
            if (next === toggleKey(ALL)) chooseSource(ALL);
            else {
              const source = sources.find(s => toggleKey(s.id) === next);
              if (source) chooseSource(source.id);
            }
          }}>
          <ToggleGroupItem value={toggleKey(ALL)} className="text-xs">{copy.all}</ToggleGroupItem>
          {sources.map(src => (
            <ToggleGroupItem key={src.id} value={toggleKey(src.id)} className="text-xs">{src.name}</ToggleGroupItem>
          ))}
        </ToggleGroup>
      )}
      {results?.sourceErrors.map((err, i) => {
        // Only show configured labels, never raw host errors, URLs or response bodies.
        const source = sources.find(s => err.startsWith(`${s.name}:`));
        return <p key={i} role="status" className="text-xs text-warning">
          {source && `${source.name}: `}{copy.sourceFailed}
        </p>;
      })}
      {searchFailed && <p role="alert" className="text-xs text-danger">{copy.searchFailed}</p>}
      {error && <p role="alert" className="text-xs text-danger">{copy[error]}</p>}
      {uncertain && (
        <Button size="sm" onClick={() => void onChanged()
          .then(() => { setUncertain(false); setError(null); })
          .catch(() => setError('refreshFailed'))}>
          {copy.verify}
        </Button>
      )}
      {installing && (
        <div role="status" className="space-y-2 text-xs">
          <Progress value={null} aria-label={copy.installing} />
          <span>{copy.waiting}</span>
        </div>
      )}
      {notice && <p role="status" className="text-xs text-success">{copy.received(notice)}</p>}
      {results && !results.sourceErrors.length && !visibleSkills.length && (
        <p className="text-xs text-text-muted">{copy.empty}</p>
      )}
      {visibleSkills.map(item => {
        const installed = inventory?.skills.some(s => s.level === level && s.installationId === item.installId);
        const valid = qualifiedId(item.installId);
        const detailUrl = safeMarketUrl(item.url, item.installId);
        const sourceLabel = item.marketName?.trim() || item.source;
        return (
          <div key={item.installId} data-market-item={valid ? item.installId : undefined}
            className="flex flex-wrap items-start justify-between gap-3 border-t-[length:var(--flint-hairline)] border-border pt-2.5">
            <div className="min-w-0 flex-1 basis-44 space-y-1">
              <div className="flex flex-wrap items-center gap-2" title={valid ? item.installId : undefined}>
                <strong className="truncate text-sm">{item.name}</strong>
                <Badge>{sourceLabel}</Badge>
              </div>
              {item.description && <p className="line-clamp-2 break-words text-xs text-text-muted">{item.description}</p>}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {detailUrl && (
                <a href={detailUrl} target="_blank" rel="noopener noreferrer" aria-label={copy.detailLabel(item.name)}
                  className="flint-focus inline-flex h-7 items-center gap-1 rounded-md border-[length:var(--flint-hairline)] border-control-edge bg-surface-elevated px-2 text-label font-medium text-text-muted hover:border-control-hover hover:text-text">
                  <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                  <span>{copy.details}</span>
                </a>
              )}
              <Button size="sm" disabled={!inventory || installed || !!installing || uncertain || !valid || (level === 'project' && !hasProject)}
                onClick={() => void install(item)}>
                {installed ? copy.installed : !inventory ? copy.unverified : copy.install}
              </Button>
            </div>
          </div>
        );
      })}
    </Card>
  );
}
