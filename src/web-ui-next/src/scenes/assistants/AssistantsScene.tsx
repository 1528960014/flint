import { NotebookPen, Plus, RefreshCw, Users } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { spaceThemeStyle } from '@/tokens';
import { Button, EmptyState, ErrorCard, Skeleton, cn } from '@/ui';
import { AssistantCard } from './AssistantCard';
import { AssistantConfigDialog } from './AssistantConfigDialog';
import { assistantName, errorMessage, summarizeAssistant, usableWorkspace, type AssistantWorkspace } from './assistantData';
import { openAssistantChat } from './openAssistantChat';
import { PersonaEditor } from './PersonaEditor';
import { useAssistantDirectory } from './useAssistantDirectory';

export interface AssistantsSceneProps {
  workspaceId?: string | null;
  className?: string;
}

export function AssistantsScene({ workspaceId, className }: AssistantsSceneProps) {
  const { roster, overview } = useAssistantDirectory();
  const active = useWorkspaceStore(state => state.activeWorkspaceId);
  const [selectedId, setSelectedId] = useState<string>();
  const [dialog, setDialog] = useState<{ workspace?: AssistantWorkspace }>();
  const [chatBusy, setChatBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const alive = useRef(false);
  const opening = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const assistants = roster.value ?? [];
  const selected = assistants.find(item => item.id === (selectedId ?? workspaceId ?? active) && usableWorkspace(item))
    ?? (!selectedId ? assistants.find(usableWorkspace) : undefined);
  const telemetry = overview.error ? null : overview.value;
  const refresh = () => { roster.refresh(); overview.refresh(); };

  async function openChat(workspace: AssistantWorkspace) {
    if (opening.current) return;
    opening.current = true;
    setChatBusy(true);
    setError('');
    setNotice('');
    try {
      await openAssistantChat(workspace);
    } catch (cause) {
      if (alive.current) setError(errorMessage(cause));
    } finally {
      opening.current = false;
      if (alive.current) setChatBusy(false);
    }
  }

  return (
    <section data-scene="assistants" aria-label="助理工作台"
      style={spaceThemeStyle(selected?.id, selected?.metadata?.spaceColor)}
      className={cn('flint-space flint-space-canvas h-full min-h-0 w-full overflow-auto text-text', className)}>
      <div className="flint-scene-page">
        <header className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <p className="flint-scene-kicker">
              <Users size={13} />ASSISTANTS
            </p>
            <h1 className="text-title font-semibold">助理工作台</h1>
            <p className="mt-1 text-sm text-text-muted">查看助理的运行状态，管理人格文件与对话。</p>
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="ghost" aria-label="刷新助理" title="刷新助理" onClick={refresh}>
              <RefreshCw size={14} />
            </Button>
            <Button size="sm" variant="primary" disabled={chatBusy} onClick={() => setDialog({})}>
              <Plus size={14} />新建助理
            </Button>
          </div>
        </header>
        {roster.error && <ErrorCard title="助理目录读取失败" detail={roster.error}
          action={<Button size="sm" onClick={roster.refresh}>重试</Button>} />}
        {overview.error && <ErrorCard title="运行状态暂不可用" detail={overview.error}
          action={<Button size="sm" onClick={overview.refresh}>重试</Button>} />}
        {error && <ErrorCard title="未能打开助理对话" detail={error} />}
        {notice && <p role="status" className="break-words rounded-xl border-[length:var(--flint-hairline)] border-success/35 bg-success/10 px-3.5 py-2 text-sm">{notice}</p>}
        {!roster.value && !roster.error && <div role="status" aria-busy="true" className="grid gap-3">
          <p className="text-label text-text-muted">正在读取助理目录…</p>
          <div className="grid gap-3 sm:grid-cols-2"><Skeleton className="h-40" /><Skeleton className="h-40" /></div>
        </div>}
        {roster.value && !roster.error && assistants.length === 0 && <EmptyState icon={<Users />} title="还没有助理"
          description="新建助理后，可在这里编辑人格文件、开启对话。" />}
        {assistants.length > 0 && <div className="grid items-start gap-4 xl:grid-cols-[minmax(20rem,1fr)_minmax(0,1.1fr)]">
          <div>
            <h2 className="mb-2 text-xs font-semibold text-text-muted">助理目录 · {assistants.length}</h2>
            <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-[repeat(auto-fit,minmax(14rem,1fr))]">
              {assistants.map(item => <AssistantCard key={item.id} assistant={summarizeAssistant(item, telemetry)}
                selected={item.id === selected?.id} busy={chatBusy || Boolean(roster.error)}
                onSelect={() => setSelectedId(item.id)} onConfigure={() => setDialog({ workspace: item })}
                onChat={() => void openChat(item)} />)}
            </div>
          </div>
          {selected ? <div className="min-w-0 space-y-2">
            <h2 className="flex items-center gap-1.5 text-xs font-semibold text-text-muted">
              <NotebookPen size={13} />{assistantName(selected)} · 人格文件
            </h2>
            <PersonaEditor workspace={selected} onSaved={roster.refresh} />
          </div> : <EmptyState icon={<NotebookPen />} title="选择可用的助理以查看人格文件" />}
        </div>}
      </div>
      {dialog && <AssistantConfigDialog workspace={dialog.workspace} onClose={() => setDialog(undefined)} onSaved={saved => {
        setDialog(undefined);
        setSelectedId(saved.id);
        setNotice(`${dialog.workspace ? '已保存助理配置' : '已新建助理'}：${assistantName(saved)}`);
        refresh();
      }} />}
    </section>
  );
}

export default AssistantsScene;
