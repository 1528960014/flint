import { BookOpen, Database, Folder, Globe2, Layers, ListFilter, Plus, RefreshCw, Search, Users } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { WorkspaceKind } from '@/daemon-sdk';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { spaceThemeStyle } from '@/tokens';
import { Skeleton, LayoutList, MotionProvider, ToggleGroup, ToggleGroupItem, NativeSelect, Card, Button, EmptyState, ErrorCard, Input, cn } from '@/ui';
import {
  memoryApi, type MemoryContext, type MemoryEntry, type MemoryEntryPatch, type MemoryScope,
  type MemoryScopeFilter, type MemorySearchHit,
} from './api';
import { MemoryActionDialog, type ConfirmAction } from './MemoryActionDialog';
import { MemoryCard } from './MemoryCard';
import { MemoryEntryEditor } from './MemoryEntryEditor';
import { errorText, matchesKeywords, sameTags, scopeLabels, type EntryDraft, type Query, type SearchMode } from './presentation';
import { useMemoryWorkbench } from './useMemoryWorkbench';

export interface MemorySceneProps {
  workspaceId?: string | null;
  /** Daemon-side path. Standalone hosts can specify the kind without a hydrated workspace store. */
  workspacePath?: string | null;
  workspaceKind?: WorkspaceKind;
  assistantRoot?: string | null;
  className?: string;
}

export function MemoryScene({ workspaceId, workspacePath, workspaceKind, assistantRoot, className }: MemorySceneProps) {
  const implicitId = useWorkspaceStore(state => workspaceId === undefined && workspacePath === undefined ? state.activeWorkspaceId : null);
  const workspace = useWorkspaceStore(state => {
    if (workspaceId) return state.workspacesById[workspaceId];
    if (workspacePath) return Object.values(state.workspacesById).find(item => item.rootPath === workspacePath);
    if (workspaceId === null || workspacePath === null || !state.activeWorkspaceId) return undefined;
    return state.workspacesById[state.activeWorkspaceId];
  });
  const assistants = useWorkspaceStore(state => state.assistantWorkspaces);
  const [selection, setSelection] = useState({ owner: '', id: '' });
  const path = workspacePath === undefined ? workspace?.rootPath : workspacePath;
  const owner = JSON.stringify([workspaceId ?? workspace?.id, path]);
  const kind = workspaceKind ?? workspace?.kind;
  const assistantOptions = assistants.filter(item => item.kind !== 'remote' && item.rootPath &&
    !('isAvailable' in item && item.isAvailable === false));
  const associated = selection.owner === owner ? assistantOptions.find(item => item.id === selection.id) : undefined;
  const isAssistantWorkspace = kind === 'assistant';
  const associatedRoot = !isAssistantWorkspace && (assistantRoot || associated?.rootPath);
  const context = useMemo<MemoryContext>(() => ({
    ...(path && { workspacePath: path, isAssistantWorkspace }),
    ...(associatedRoot && { assistantRoot: associatedRoot }),
  }), [path, isAssistantWorkspace, associatedRoot]);

  // This RPC resolves paths on the daemon host, not over an SSH workspace transport.
  // In particular, don't silently render the local/global store in place of a remote one.
  const remote = workspace?.kind === 'remote' || workspaceKind === 'remote';
  const unavailable = workspace && 'isAvailable' in workspace && workspace.isAvailable === false;
  const mismatch = workspace && ((workspacePath !== undefined && workspacePath !== workspace.rootPath) ||
    (workspaceKind && workspace.kind && workspaceKind !== workspace.kind));
  const unbound = ((workspaceId || implicitId) && !workspace && !workspaceKind) || (kind && !path);
  if (remote || unavailable || mismatch || unbound) {
    return <section data-scene="memory" className={cn('h-full bg-canvas p-5 text-text', className)}>
      <EmptyState icon={<Database />} title={remote ? '此远程工作区不支持记忆工作台' : unavailable ? '工作区目录不可用' : '工作区上下文尚未就绪'}
        description={remote ? '当前记忆接口不能读取远程工作区，未加载本地记忆。' : '请选择已加载的工作区后重试。'} />
    </section>;
  }

  return (
    <section data-scene="memory" aria-label="Memory 2.0记忆工作台"
      style={spaceThemeStyle(associated?.id ?? workspace?.id ?? workspaceId, (associated ?? workspace)?.metadata?.spaceColor)}
      className={cn('flint-space flint-space-canvas flex h-full min-h-0 w-full flex-col overflow-auto text-text', className)}>
      <div className="flint-scene-page">
        {path && !isAssistantWorkspace && !assistantRoot && assistantOptions.length > 0 && (
          <label className="flex items-center gap-2 self-start text-xs text-text-muted">
            <Users size={14} />关联助理
            <NativeSelect className="max-w-64"
              value={associated?.id ?? ''} onChange={event => setSelection({ owner, id: event.target.value })}>
              <option value="">未选择</option>
              {assistantOptions.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </NativeSelect>
          </label>
        )}
        <MemoryWorkbench key={JSON.stringify([owner, context])} context={context} />
      </div>
    </section>
  );
}

type DialogState = { kind: 'editor'; entry?: MemoryEntry; initialScope: MemoryScope } | ConfirmAction;
const scopes = ['all', 'global', 'assistant', 'project'] as const;
const icons = { all: Layers, global: Globe2, assistant: Users, project: Folder };
const PAGE_SIZE = 30;

function MemoryWorkbench({ context }: { context: MemoryContext }) {
  const [scope, setScope] = useState<MemoryScopeFilter>('all');
  const [input, setInput] = useState('');
  const [mode, setMode] = useState<SearchMode>('hybrid');
  const [query, setQuery] = useState<Query>({ text: '', mode: 'hybrid' });
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [dialog, setDialog] = useState<DialogState>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [actionError, setActionError] = useState<string>();
  const locked = useRef(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const { snapshot, search, error, loading, refresh } = useMemoryWorkbench(context, scope, query);
  const hybrid = Boolean(query.text && query.mode === 'hybrid');
  const descriptors = snapshot?.scopes ?? [];
  const rows = useMemo<{ entry: MemoryEntry; hit?: MemorySearchHit }[]>(() => {
    if (!snapshot) return [];
    if (hybrid) return (search?.hits ?? []).map(hit => ({ entry: hit.entry, hit }));
    return snapshot.entries.filter(entry => !query.text || matchesKeywords(entry, query.text)).map(entry => ({ entry }));
  }, [snapshot, hybrid, search, query.text]);
  const writable = !!snapshot && descriptors.length > 0;
  const canWrite = !busy && writable;
  const preferredScope = scope !== 'all' ? scope : context.isAssistantWorkspace ? 'assistant' : context.workspacePath ? 'project' : 'global';
  const initialScope = descriptors.find(item => item.id === preferredScope)?.id ?? descriptors[0]?.id;
  const open = useCallback((next: DialogState) => {
    if (!locked.current) { setActionError(undefined); setDialog(next); }
  }, []);
  const close = () => { setDialog(undefined); setActionError(undefined); };
  function applyQuery(text: string, nextMode = mode) {
    setLimit(PAGE_SIZE);
    setQuery({ text: text.trim(), mode: nextMode });
  }
  const run = useCallback((action: () => Promise<string>) => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setNotice('');
    setActionError(undefined);
    void (async () => {
      try {
        const result = await action();
        if (!mounted.current) return;
        setNotice(result);
        setDialog(undefined);
        refresh();
      } catch (cause) {
        if (mounted.current) setActionError(errorText(cause));
      } finally {
        locked.current = false;
        if (mounted.current) setBusy(false);
      }
    })();
  }, [refresh]);

  // Motion measures on list commits. Typing, a saving notice, or a loading
  // flag is not a new layout. The write lock above guards every action while
  // aria-disabled on the group keeps a focused pin button in the tab order.
  const list = useMemo(() => <MotionProvider features="max">
          <LayoutList key={JSON.stringify([scope, query])} aria-label="记忆列表" className="grid gap-2"
            items={rows.slice(0, limit)} getKey={({entry}) => entry.id}
            renderItem={({ entry, hit }) => <MemoryCard entry={entry} hit={hit} disabled={!writable}
              onEdit={() => open({ kind: 'editor', entry, initialScope: entry.scope })}
              onForget={() => open({ kind: 'forget', entry })}
              onPin={() => run(async () => {
                const saved = await memoryApi.updateEntry({ ...context, id: entry.id, patch: { pinned: !entry.pinned } });
                return saved.pinned ? `已置顶：${saved.title}` : `已取消置顶：${saved.title}`;
              })} />} />
        </MotionProvider>,
    [rows, limit, scope, query, writable, open, run, context]);

  const edited = dialog?.kind === 'editor' ? dialog.entry : undefined;
  const subject = dialog?.kind === 'forget' ? dialog.entry : edited;
  const latest = subject && snapshot?.entries.find(entry => entry.id === subject.id);
  const stale = !!subject && !!snapshot && (!latest || latest.updatedAt !== subject.updatedAt);
  const staleMessage = '原条目已被其他操作更改或移除。请取消后查看最新版本。';
  function save(draft: EntryDraft) {
    if (!canWrite || stale) return;
    run(async () => {
      if (!edited || !sameTags(draft.tags, edited.tags)) {
        // MemoryEntryPatch has no tags field. Use Memory 2.0's versioned replacement
        // rather than deleting the original or pretending an ignored patch succeeded.
        const request = { ...context, ...draft, ...(edited && { supersedes: edited.id }) };
        const saved = await memoryApi.remember(request);
        return edited ? `已保存新版本：${saved.title}` : `已新增记忆：${saved.title}`;
      }
      const patch: MemoryEntryPatch = {};
      if (draft.text !== edited.text) patch.text = draft.text;
      // Without a title the daemon derives one when patching text. Preserve custom titles.
      if (draft.title !== edited.title || patch.text !== undefined) patch.title = draft.title;
      if (draft.durability !== edited.durability) patch.durability = draft.durability;
      if (draft.pinned !== edited.pinned) patch.pinned = draft.pinned;
      const saved = await memoryApi.updateEntry({ ...context, id: edited.id, patch });
      return `已保存记忆：${saved.title}`;
    });
  }

  return (
    <>
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="flint-scene-kicker"><Database size={13} />MEMORY 2.0</p>
          <h1 className="text-title font-semibold">记忆工作台</h1>
          <p aria-live="polite" className="mt-1 break-words text-sm text-text-muted">
            {notice || '查找、校订并整理助理可复用的记忆。'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="ghost" onClick={refresh} disabled={loading} aria-label="刷新记忆" title="刷新记忆">
            <RefreshCw size={14} />
          </Button>
          <Button size="sm" disabled={!canWrite} onClick={() => initialScope && open({ kind: 'consolidate', initialScope })}>
            <Layers size={14} />去重归并
          </Button>
          <Button size="sm" variant="primary" disabled={!canWrite} onClick={() => initialScope && open({ kind: 'editor', initialScope })}>
            <Plus size={14} />新增记忆
          </Button>
        </div>
      </header>
      <Card variant="outlined" className="p-3">
        <ToggleGroup aria-label="筛选作用域" value={[scope]} className="max-w-full flex-wrap"
          onValueChange={([next]) => { if (next) { setScope(next as MemoryScopeFilter); setLimit(PAGE_SIZE); } }}>
          {scopes.map(id => {
            const Icon = icons[id];
            const descriptor = descriptors.find(item => item.id === id);
            const available = id === 'all' || id === scope || (snapshot ? Boolean(descriptor) : id === 'global' ||
              (id === 'assistant' ? context.isAssistantWorkspace || context.assistantRoot : context.workspacePath && !context.isAssistantWorkspace));
            const count = id === 'all' && snapshot ? descriptors.reduce((sum, item) => sum + item.entryCount, 0) : descriptor?.entryCount;
            return <ToggleGroupItem key={id} value={id} className="inline-flex items-center gap-1.5 text-xs" disabled={!available}
              title={available ? descriptor?.path : id === 'assistant' ? '请先选择助理工作区或关联助理' : '请先打开项目工作区'}>
              <Icon size={13} />{scopeLabels[id]}{count !== undefined && <span className="font-mono text-meta text-text-muted">{count}</span>}
            </ToggleGroupItem>;
          })}
        </ToggleGroup>
        <form role="search" className="mt-3 flex flex-wrap items-center gap-2 border-t-[length:var(--flint-hairline)] border-border pt-3"
          onSubmit={event => { event.preventDefault(); applyQuery(input); }}>
          <label className="relative min-w-36 flex-1">
            <Search size={14} aria-hidden="true" className="absolute left-2.5 top-2 text-text-muted" />
            <Input type="search" className="pl-8" aria-label="检索记忆" placeholder="检索记忆…" value={input}
              onChange={event => { setInput(event.target.value); if (!event.target.value.trim()) applyQuery(''); }} />
          </label>
          <NativeSelect aria-label="检索方式" value={mode} className="text-xs"
            onChange={event => { const next = event.target.value as SearchMode; setMode(next); if (query.text) applyQuery(input, next); }}>
            <option value="hybrid">混合检索</option><option value="keyword">关键词匹配</option>
          </NativeSelect>
          <Button type="submit" size="sm">检索</Button>
        </form>
        <p className="mt-2 text-xs text-text-muted">{mode === 'hybrid'
          ? '混合检索使用已配置的语义模型；未配置时使用关键词。'
          : '关键词匹配在当前作用域的标题、正文和标签中查找，不调用语义模型。'}</p>
      </Card>

      {error && <ErrorCard title="未能读取记忆" detail={error} action={<Button size="sm" onClick={refresh}>重试</Button>} />}
      {actionError && !dialog && <ErrorCard title="记忆操作未完成" detail={actionError} />}
      {search?.degraded && <p role="status" className="break-words rounded-xl border-[length:var(--flint-hairline)] border-warning/35 bg-warning/10 p-2.5 text-xs text-warning">语义检索受限：{search.degraded}</p>}
      {!error && <div aria-busy={loading}>
        <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-text-muted">
          <ListFilter size={13} />
          <h2 className="font-medium text-text">{query.text ? `检索结果 · ${query.text}` : `${scopeLabels[scope]}记忆`}</h2>
          <span role="status">{busy ? '正在更新…' : loading ? '读取中…' : `${rows.length}条`}</span>
          {search && <span>{search.embeddingModel || '仅关键词'}</span>}
        </div>
        {loading && !rows.length && <div className="grid gap-2"><Skeleton className="h-24" /><Skeleton className="h-24" /></div>}
        {snapshot && <div aria-disabled={busy || undefined}>{list}</div>}
          {rows.length > limit && <Button className="mt-3" onClick={() => setLimit(limit + PAGE_SIZE)}>显示更多（剩余{rows.length - limit}条）</Button>}
        {!rows.length && !loading && <EmptyState kind={query.text ? 'no-match' : 'initial'} icon={<BookOpen size={20} />}
          title={query.text ? '未找到匹配的记忆' : '此范围还没有记忆'}
          description={query.text ? '换个关键词，或切换检索方式与作用域。' : '用“新增记忆”记下第一条事实。'} />}
      </div>}
      {dialog?.kind === 'editor' && <MemoryEntryEditor entry={dialog.entry} initialScope={dialog.initialScope}
        scopes={descriptors} busy={busy} error={stale ? staleMessage : !snapshot ? '当前无法校验作用域，请刷新后再保存。' : actionError}
        blocked={stale || !snapshot} onClose={close} onSave={save} />}
      {dialog && dialog.kind !== 'editor' && <MemoryActionDialog action={dialog} scopes={descriptors} busy={busy}
        blocked={stale || !snapshot} error={stale ? staleMessage : !snapshot ? '当前无法校验作用域，请刷新后再操作。' : actionError}
        onClose={close} onConfirm={target => run(async () => {
          if (dialog.kind === 'forget') {
            const removed = await memoryApi.forgetEntry({ ...context, id: dialog.entry.id });
            return removed ? `已遗忘：${dialog.entry.title}` : '该记忆已不存在。';
          }
          const result = await memoryApi.consolidate({ ...context, scope: target });
          return `${scopeLabels[target]} · ${result.changed ? '归并完成' : '无需归并'}：${result.summary}`;
        })} />}
    </>
  );
}

export default MemoryScene;
