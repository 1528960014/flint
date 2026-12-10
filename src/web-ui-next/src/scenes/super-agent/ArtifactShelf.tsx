import { useMemo, useState } from 'react';
import { ExternalLink, Files } from 'lucide-react';
import type { ContentRef } from '@/domains/contracts/layout';
import type { MissionArtifactView, MissionNodeView } from '@/domains/stores/orchestrationStore';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { workspaceRootKey } from '@/domains/stores/engineeringSceneHelpers';
import { Card, Button, EmptyState, ErrorCard, Input } from '@/ui';
import { readCommand, rows, str } from './commandApi';
import { useSceneRead } from './useSceneRequest';

type ArtifactGroup = Pick<MissionNodeView, 'missionId' | 'title' | 'workspacePath' | 'artifacts'>;
export interface PreviewScope {
  workspaceId?: string | null; workspacePath?: string | null; onOpenPreview?: (ref: ContentRef) => void;
}

function httpUrl(raw?: string) {
  if (!raw) return;
  try { const u = new URL(raw); return ['http:', 'https:'].includes(u.protocol) ? u.href : undefined; }
  catch { return; }
}

export function ArtifactList({ mission, boundWorkspaceId, workspaceId, workspacePath, onOpenPreview }: PreviewScope & {
  mission: ArtifactGroup; boundWorkspaceId?: string;
}) {
  const root = mission.workspacePath && workspaceRootKey(mission.workspacePath);
  const owner = useWorkspaceStore(s => !root ? undefined : Object.values(s.workspacesById)
    .find(w => w.kind !== 'remote' && workspaceRootKey(w.rootPath) === root)?.id);
  // Never resolve another project's relative artifact against the active workbench.
  const target = owner || boundWorkspaceId || (root && workspacePath && root === workspaceRootKey(workspacePath) ? workspaceId : null);
  return <ul className="space-y-1.5">
    {mission.artifacts.map((art, i) => {
      const url = httpUrl(art.url);
      return <Card render={<li />} variant="outlined" key={i} className="bg-canvas p-2.5 text-xs text-text">
        <div className="flex flex-wrap items-center gap-2">
          {art.path ? <Button size="sm" disabled={!onOpenPreview || !target} title={target ? art.path : '产物工作区未绑定，不能在当前项目打开'}
            onClick={() => { if (target && art.path) onOpenPreview?.({ kind: 'file-preview', workspaceId: target, path: art.path }); }}><Files size={13} />{art.title}</Button>
            : <strong>{art.title}</strong>}
          {url && <a className="inline-flex items-center gap-1 break-all underline" href={url} target="_blank" rel="noopener noreferrer"><ExternalLink size={12} />{url}</a>}
        </div>
        {art.path && <code className="block break-all pt-1 text-text-muted">{art.path}</code>}
        {art.summary && <p className="mt-1 whitespace-pre-wrap break-words">{art.summary}</p>}
      </Card>;
    })}
  </ul>;
}

// Loading the entire archive is explicit, not a poll on every progress event.
async function readArchive(signal: AbortSignal): Promise<ArtifactGroup[]> {
  const all = rows(await readCommand('flint_super_agent_list_missions', { includeTerminal: true }, signal), '历史任务');
  return all.filter(m => Array.isArray(m.artifacts) && m.artifacts.length && str(m.id)).map(m => ({
    missionId: String(m.id), title: str(m.title) || String(m.id), workspacePath: str(m.workspacePath),
    artifacts: rows(m.artifacts, '交付产物').map((a): MissionArtifactView => ({
      title: str(a.title) || str(a.path) || '产物', path: str(a.path), url: str(a.url), summary: str(a.summary),
    })),
  }));
}

export function ArtifactShelf({ missions, ...scope }: PreviewScope & { missions: readonly MissionNodeView[] }) {
  const [archive, setArchive] = useState(false);
  const [query, setQuery] = useState('');
  const [revision, setRevision] = useState(0);
  const history = useSceneRead(archive ? 'archive' : null, readArchive, revision);
  const groups = useMemo(() => {
    const all = new Map<string, ArtifactGroup>();
    if (archive) for (const m of history.data ?? []) all.set(m.missionId, m);
    for (const m of missions) {
      if (m.artifacts.length) all.set(m.missionId, m); else all.delete(m.missionId);
    }
    const q = query.trim().toLowerCase();
    return [...all.values()].map(m => !q || (m.title + ' ' + m.missionId).toLowerCase().includes(q) ? m : {
      ...m, artifacts: m.artifacts.filter(a => [a.title, a.path, a.url, a.summary].some(s => s?.toLowerCase().includes(q))),
    }).filter(m => m.artifacts.length);
  }, [archive, history.data, missions, query]);
  return <Card render={<section />} variant="outlined" className="space-y-3 p-4">
    <header className="flex flex-wrap items-center justify-between gap-2"><div><h2 className="text-sm font-semibold">交付产物汇总</h2>
      <p className="text-xs text-text-muted">{groups.length} 个任务 · {groups.reduce((n, m) => n + m.artifacts.length, 0)} 项已登记交付</p></div>
      <Button size="sm" onClick={() => archive ? setRevision(v => v + 1) : setArchive(true)} disabled={history.loading}>{history.loading ? '正在读取…' : archive ? '刷新历史交付' : '包含历史任务'}</Button>
    </header>
    <Input aria-label="筛选交付产物" value={query} onChange={e => setQuery(e.target.value)} placeholder="按任务、文件或链接筛选" />
    {history.error && <ErrorCard title="无法读取历史交付" detail={history.error} />}
    {groups.map(m => <article key={m.missionId} className="space-y-1.5"><h3 className="text-xs font-semibold">{m.title} <small className="text-text-muted">{m.missionId}</small></h3>
      <ArtifactList mission={m} {...scope} /></article>)}
    {!groups.length && !history.loading && <EmptyState title={query ? '没有匹配的交付产物' : '暂无已登记的交付产物'} description="此处仅展示任务登记的文件、链接或交付报告。" />}
  </Card>;
}
