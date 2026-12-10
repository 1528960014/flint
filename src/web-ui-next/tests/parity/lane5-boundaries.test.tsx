import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { daemonSdk } from '@/daemon-sdk';
import { readScopedHistory } from '@/daemon-sdk/domains/parity-extras/scopedHistory';
import type { DocumentPort } from '@/daemon-sdk/domains/document-tools';
import { MarkdownDocument } from '@/domains/document-tools/MarkdownDocument';
import { compareDocument } from '@/app/compareDocument';
import { bindWorkbenchFiles } from '@/domains/contracts/fileExecution';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import { searchTurnIdAtOrdinal } from '@/domains/parity-extras/searchHistory';
import { EditorScene } from '@/scenes/editor/EditorScene';
import { ReadonlyFileDiffPane } from '@/scenes/chat/ReadonlyFileDiffPane';
import { SearchTurnWindow } from '@/scenes/chat/SearchTurnWindow';
import { permissionMode, readPermissions, savePermissions } from '@/scenes/settings/permissionPolicy';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.restoreAllMocks());
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
const project = { id: 'w', rootPath: '/repo', name: 'W', kind: 'project' as const };
const target = { workspaceId: 'w', workspacePath: '/repo', sessionId: 's', turnId: 'old', nonce: 1 };

it('refuses unverified generic SSH file access, including a route change while the local tab stays open', () => {
  const remote = { ...project, kind: 'remote' as const, metadata: { connectionId: 'ssh' } };
  let live: typeof project | typeof remote = project;
  const bound = bindWorkbenchFiles(project, () => live);
  live = remote;
  expect(bound.assertCurrent).toThrow('已变更');
  expect(() => bindWorkbenchFiles(remote, () => remote)).toThrow('SSH');
});

it('renders a diagnostic instead of listing, reading or writing a local same-path file for an SSH workspace', async () => {
  const remote = {...project,kind:'remote' as const,metadata:{connectionId:'other-machine'}};
  useWorkspaceStore.getState().upsertWorkspaceLocal(remote);
  useWorkspaceStore.setState({activeWorkspaceId:'w'});
  const list=vi.spyOn(daemonSdk.workspace,'listDirectoryChildren'),read=vi.spyOn(daemonSdk.workspace,'readFileContent'),
    write=vi.spyOn(daemonSdk.workspace,'writeFileContent');
  const container=document.createElement('div'), root=createRoot(container);
  try {
    await act(async()=>root.render(<><EditorScene sessionId={null} workspaceKind="remote" workspaceId="w" workspacePath="/repo"/>
      <ReadonlyFileDiffPane contentRef={{kind:'file-preview',workspaceId:'w',path:'/repo/note.md'}} workspacePath="/repo"/></>));
    expect(container.textContent).toContain('SSH');expect(container.textContent).toContain('无法加载只读预览');
    expect(list).not.toHaveBeenCalled();expect(read).not.toHaveBeenCalled();expect(write).not.toHaveBeenCalled();
  } finally { await act(async()=>root.unmount());useWorkspaceStore.getState().reset(); }
});

it('maps a legacy ordinal hit to its turn ID, not to a sparse storage index', async () => {
  useWorkspaceStore.getState().upsertWorkspaceLocal(project);useWorkspaceStore.setState({activeWorkspaceId:'w'});
  const metadata={sessionId:'s',workspaceId:'w',workspacePath:'/repo',createdAt:1,updatedAt:2,title:'S'};
  const catalog={schemaVersion:1,sessionId:'s',revision:'r',complete:true,totalTurnCount:1,
    entries:[{ordinal:0,storageTurnIndex:7,turnId:'t7',status:'completed',preview:'',previewTruncated:false,timestamp:1}]};
  vi.spyOn(daemonSdk.sessions,'restoreView').mockResolvedValue({sessionId:'s',metadata,turnCatalog:catalog,turns:[]});
  try {
    expect(await searchTurnIdAtOrdinal(metadata,'s',0,new AbortController().signal)).toBe('t7');
    await expect(searchTurnIdAtOrdinal(metadata,'s',7,new AbortController().signal)).rejects.toThrow('已变化');
  } finally { useWorkspaceStore.getState().reset(); }
});

it.each(['typing', 'save finished', 'unmounted'] as const)('does not apply a stale manual disk read after %s', async reason => {
  const disk = deferred<Uint8Array>(), save = vi.fn().mockResolvedValue(undefined);
  const host = { assertCurrent: vi.fn(), readOptional: () => disk.promise } as unknown as DocumentPort;
  const doc = new MarkdownDocument(host, 'note.md', 'base', save), ctrl = new AbortController();
  doc.edit('draft');
  const read = compareDocument(doc, ctrl.signal);
  if (reason === 'typing') doc.edit('later draft');
  if (reason === 'save finished') await doc.save();
  if (reason === 'unmounted') ctrl.abort();
  disk.resolve(new TextEncoder().encode('stale disk contents'));
  await expect(read).rejects.toThrow();
  expect(doc.getSnapshot().source).toBe(reason === 'typing' ? 'later draft' : 'draft');
  expect(doc.getSnapshot().external).toBeUndefined();
});

it('retains legacy policy semantics and rejects a changed base or a readback that lost an unrelated rule', async () => {
  const config = { policy: { preset: 'ask', rules: [{ action: 'write', resource: 'repo', effect: 'deny' }] },
    interaction: { auto_approve_ask: false }, approval: { strategy: 'immediate_allow', model_kind: 'decision', chat_model_id: '' },
    extra: { keep: true } };
  const read = vi.spyOn(daemonSdk.config, 'get').mockResolvedValue(config);
  const write = vi.spyOn(daemonSdk.config, 'set').mockResolvedValue(undefined);
  const base = await readPermissions();
  expect(permissionMode(base)).toBe('legacy-auto');
  expect(write).not.toHaveBeenCalled();
  read.mockResolvedValueOnce({ ...config, extra: { changed: true } });
  await expect(savePermissions(base, 'auto')).rejects.toThrow('已更改');
  expect(write).not.toHaveBeenCalled();
  read.mockResolvedValueOnce(config).mockResolvedValueOnce({ ...config, policy: { preset: 'ask', rules: [] },
    interaction: {auto_approve_ask:true}, approval: { strategy: 'model', model_kind: 'decision' } });
  await expect(savePermissions(base, 'auto')).rejects.toThrow('回读不一致');
  expect(write.mock.calls[0]?.[0].value).toMatchObject({ extra: {keep:true}, policy: config.policy,
    approval: {strategy:'model', model_kind:'decision', chat_model_id:'fast'} });
});

it('joins an unscoped restore summary to independently scoped metadata but never repairs a contradictory view', async () => {
  const summary = { sessionId:'s',title:'S',createdAt:1,updatedAt:2 };
  const metadata = {...summary,workspaceId:'w',workspacePath:'/repo'};
  const read = { restoreView:vi.fn().mockResolvedValue({sessionId:'s',metadata:summary,turns:[]}),
    loadMetadata:vi.fn().mockResolvedValue(metadata) };
  const scope = {workspaceId:'w',workspacePath:'/repo'};
  expect((await readScopedHistory(scope,'s',()=>{},undefined,1,read)).metadata).toEqual(metadata);
  read.restoreView.mockResolvedValueOnce({sessionId:'s',metadata:{...summary,workspaceId:'other'},turns:[]});
  await expect(readScopedHistory(scope,'s',()=>{},undefined,1,read)).rejects.toThrow('不属于');
  expect(read.loadMetadata).toHaveBeenCalledTimes(1);
  read.loadMetadata.mockResolvedValueOnce({...summary,workspacePath:'/other'});
  await expect(readScopedHistory(scope,'s',()=>{},undefined,1,read)).rejects.toThrow('所属工作区');
});

it.each(['ready', 'wrong turn', 'changed session'] as const)('isolates a bounded historical search result from live turns: %s', async state => {
  const catalog = { schemaVersion:1, sessionId:'s', revision:'r1', totalTurnCount:2, complete:true,
    entries:[{ordinal:0,storageTurnIndex:7,turnId:'old',preview:'',previewTruncated:false,timestamp:1,status:'completed'}] };
  useWorkspaceStore.getState().upsertWorkspaceLocal(project); useWorkspaceStore.setState({ activeWorkspaceId: 'w' });
  useSessionCatalogStore.setState({ activeSessionId:'s' });
  useChatStreamStore.getState().ensureTurn({sessionId:'s',turnId:'live',userText:'live message'});
  const before = useChatStreamStore.getState();
  vi.spyOn(daemonSdk.sessions,'restoreView').mockResolvedValue({sessionId:'s',turns:[],isPartial:true,turnCatalog:catalog,
    metadata:{sessionId:'s',workspaceId:'w',workspacePath:'/repo',title:'fixture',createdAt:1,updatedAt:1}});
  const response = deferred<Awaited<ReturnType<typeof daemonSdk.sessions.loadTurnWindow>>>();
  const fetch = vi.spyOn(daemonSdk.sessions,'loadTurnWindow').mockReturnValue(response.promise);
  const container=document.createElement('div'),root=createRoot(container);
  try {
    await act(async()=>root.render(<SearchTurnWindow target={target}/>));
    expect(fetch).toHaveBeenCalledExactlyOnceWith({sessionId:'s',workspaceId:'w',workspacePath:'/repo',expectedCatalogRevision:'r1',
      before:0,after:0,targetStorageTurnIndex:7},expect.any(AbortSignal));
    if(state==='changed session')useSessionCatalogStore.setState({activeSessionId:'other'});
    await act(async()=>response.resolve({status:'ready',catalogRevision:'r1',turnCatalog:catalog,compactionCount:0,totalTurnCount:2,
      startOrdinal:0,endOrdinalExclusive:1,targetTurnId:'old',turns:[{turnId:state==='wrong turn'?'other':'old',userText:'historical text'}]}));
    if(state==='ready')expect(container.textContent).toContain('historical text');
    else {expect(container.textContent).not.toContain('historical text');expect(container.querySelector('[role=alert]')).not.toBeNull();}
    expect(useChatStreamStore.getState()).toBe(before);
  } finally {
    await act(async()=>root.unmount());
    useChatStreamStore.getState().resetAll(); useWorkspaceStore.getState().reset(); useSessionCatalogStore.getState().reset();
  }
});
