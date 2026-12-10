import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { daemonSdk, type SessionMetadata, type SessionSearchHit } from '@/daemon-sdk';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { CommandPalette } from './CommandPalette';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const scope = { workspaceId: 'a', workspacePath: '/repo' };
const hit: SessionSearchHit = { sessionId: 'older', title: 'Earlier discussion', snippet: 'transcript excerpt' };
const metadata: SessionMetadata = { ...scope, sessionId: hit.sessionId, title: 'Persisted title', createdAt: 1, updatedAt: 2 };
const result = { hits: [hit], truncated: false };
let container: HTMLDivElement;
let root: Root;

function activate(id: string, rootPath: string) {
  useWorkspaceStore.getState().upsertWorkspaceLocal({ id, name: id, rootPath });
  useWorkspaceStore.setState({ activeWorkspaceId: id });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
async function renderPalette() {
  await act(async () => root.render(<CommandPalette />));
}
function input() {
  return document.querySelector<HTMLInputElement>('input[aria-label="搜索会话、工作区或命令"]')!;
}
async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), value);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function advance(ms = 250) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}
async function key(key: string) {
  await act(async () => { input().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); });
}
async function clickOption(title: string) {
  const option = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'))
    .find(el => el.textContent?.includes(title));
  expect(option).toBeDefined();
  await act(async () => option!.click());
}
const catalog = useSessionCatalogStore.getState;
const shell = useAppShellStore.getState;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  catalog().reset();
  shell().reset();
  useWorkspaceStore.getState().reset();
  activate('a', '/repo');
  shell().setActiveScene('editor');
  shell().setSearchOpen(true);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('debounces the scoped SDK request, groups real hits separately, and opens an off-page session with verified metadata', async () => {
  const rpc = vi.spyOn(daemonSdk.rpc, 'invoke')
    .mockResolvedValueOnce({ truncated: true, hits: [{
      kind: 'message', matchedField: 'assistant_message', sessionId: hit.sessionId,
      sessionTitle: hit.title, snippet: hit.snippet, turnId: 't1',
    }] })
    .mockResolvedValueOnce({ ...scope, sessionId: hit.sessionId, sessionName: metadata.title });
  await renderPalette();
  await type('g');
  await advance(100);
  await type(' git ');
  await advance(100);
  expect(rpc).not.toHaveBeenCalled();
  await advance();
  expect(rpc).toHaveBeenCalledExactlyOnceWith('search_session_content', { query: 'git', ...scope },
    expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(document.body.textContent).toContain('会话内容命中');
  expect(document.body.textContent).toContain(hit.snippet);
  expect(document.body.textContent).toContain('仅显示部分');
  expect(document.body.textContent).toContain('Git与Worktree');
  expect(catalog().sessionsById[hit.sessionId]).toBeUndefined();
  await key('End');
  await key('Enter');
  expect(rpc).toHaveBeenLastCalledWith('load_persisted_session_metadata', { sessionId: hit.sessionId, ...scope },
    expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(catalog().sessionsById[hit.sessionId]?.title).toBe(metadata.title);
  expect(catalog().activeSessionId).toBe(hit.sessionId);
  expect(shell().activeScene).toBe('chat');
  expect(shell().searchOpen).toBe(false);
});

it('aborts on either scope field changing and ignores out-of-order successes and errors', async () => {
  const old = deferred<typeof result>();
  const moved = deferred<typeof result>();
  const search = vi.spyOn(daemonSdk.sessions, 'searchContent')
    .mockReturnValueOnce(old.promise).mockReturnValueOnce(moved.promise).mockResolvedValue(result);
  await renderPalette();
  await type('needle');
  await advance();
  await act(async () => activate('b', '/repo'));
  expect(search.mock.calls[0]?.[2]?.aborted).toBe(true);
  await advance();
  await act(async () => activate('b', '/new'));
  expect(search.mock.calls[1]?.[2]?.aborted).toBe(true);
  await advance();
  expect(search).toHaveBeenLastCalledWith('needle', { workspaceId: 'b', workspacePath: '/new' }, expect.any(AbortSignal));
  await act(async () => {
    old.resolve({ hits: [{ ...hit, snippet: 'old content' }], truncated: false });
    // An aborted host may still settle after the latest successful response.
    moved.reject(new Error('old error'));
  });
  expect(document.body.textContent).toContain(hit.snippet);
  expect(document.body.textContent).not.toContain('old content');
  expect(document.querySelector('[role="alert"]')).toBeNull();
});

it('never searches without the full workspace pair; on RPC error local commands still execute', async () => {
  const search = vi.spyOn(daemonSdk.sessions, 'searchContent').mockRejectedValue(new Error('daemon offline'));
  useWorkspaceStore.setState({ activeWorkspaceId: null });
  await renderPalette();
  await type('git');
  await advance();
  expect(search).not.toHaveBeenCalled();
  await act(async () => activate('b', ''));
  await advance();
  expect(search).not.toHaveBeenCalled();
  await act(async () => activate('a', '/repo'));
  await advance();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('daemon offline');
  await clickOption('Git与Worktree');
  expect(shell().activeScene).toBe('git');
});

it.each([
  ['missing metadata', null],
  ['wrong session', { ...metadata, sessionId: 'other' }],
  ['different workspace ID, same path', { ...metadata, workspaceId: 'b' }],
  ['same ID, different path', { ...metadata, workspacePath: '/new' }],
  ['no scope evidence', { ...metadata, workspacePath: undefined, workspaceId: undefined }],
] as const)('refuses unverified metadata: %s', async (_name, row) => {
  vi.spyOn(daemonSdk.sessions, 'searchContent').mockResolvedValue(result);
  vi.spyOn(daemonSdk.sessions, 'loadMetadata').mockResolvedValue(row);
  await renderPalette();
  await type('git');
  await advance();
  await clickOption(hit.snippet);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('无法在当前工作区确认该会话');
  expect(catalog().sessionsById).toEqual({});
  expect(catalog().activeSessionId).toBeNull();
  expect(shell().activeScene).toBe('editor');
  expect(shell().searchOpen).toBe(true);
});

it('selects a verified catalog hit without fetching or replacing its metadata', async () => {
  catalog().upsertSession(metadata);
  vi.spyOn(daemonSdk.sessions, 'searchContent').mockResolvedValue(result);
  const load = vi.spyOn(daemonSdk.sessions, 'loadMetadata');
  await renderPalette();
  await type('needle');
  await advance();
  await clickOption(hit.snippet);
  expect(load).not.toHaveBeenCalled();
  expect(catalog().activeSessionId).toBe(hit.sessionId);
  expect(catalog().sessionsById[hit.sessionId]?.title).toBe(metadata.title);
});

it.each(['workspace switch', 'query change', 'close', 'page unmount'])(
  'does not upsert or navigate on a late metadata response after %s', async reason => {
    const late = deferred<SessionMetadata>();
    vi.spyOn(daemonSdk.sessions, 'searchContent').mockResolvedValue(result);
    const load = vi.spyOn(daemonSdk.sessions, 'loadMetadata').mockReturnValue(late.promise);
    await renderPalette();
    await type('needle');
    await advance();
    await clickOption(hit.snippet);
    expect(load).toHaveBeenCalledTimes(1);
    if (reason === 'workspace switch') await act(async () => activate('b', '/repo'));
    if (reason === 'query change') await type('different');
    if (reason === 'close') await act(async () => shell().setSearchOpen(false));
    if (reason === 'page unmount') await act(async () => root.render(<main>Another page</main>));
    expect(load.mock.calls[0]?.[1]?.aborted).toBe(true);
    await act(async () => late.resolve(metadata));
    expect(catalog().sessionsById).toEqual({});
    expect(catalog().activeSessionId).toBeNull();
    expect(shell().activeScene).toBe('editor');
  },
);

it('clears the debounce on page unmount and aborts an already running search on the next unmount', async () => {
  const late = deferred<typeof result>();
  const search = vi.spyOn(daemonSdk.sessions, 'searchContent').mockReturnValue(late.promise);
  await renderPalette();
  await type('needle');
  await act(async () => root.render(<main>Another page</main>));
  await advance();
  expect(search).not.toHaveBeenCalled();

  await renderPalette();
  await type('another query');
  await advance();
  await act(async () => root.render(<main>Another page</main>));
  expect(search.mock.calls[0]?.[2]?.aborted).toBe(true);
  await act(async () => late.reject(new Error('from the abandoned page')));
  expect(document.body.textContent).toBe('Another page');
  expect(shell().toasts).toHaveLength(0);
});

it('does not overwrite a newer catalog row with a stale metadata fetch', async () => {
  const late = deferred<SessionMetadata>();
  vi.spyOn(daemonSdk.sessions, 'searchContent').mockResolvedValue(result);
  vi.spyOn(daemonSdk.sessions, 'loadMetadata').mockReturnValue(late.promise);
  await renderPalette();
  await type('needle');
  await advance();
  await clickOption(hit.snippet);
  await act(async () => {
    catalog().upsertSession({ ...metadata, archived: true });
    late.resolve(metadata);
  });
  expect(catalog().sessionsById[hit.sessionId]?.archived).toBe(true);
  expect(catalog().activeSessionId).toBeNull();
  expect(shell().searchOpen).toBe(true);
});

it('does not treat a shared root as proof for legacy path-only metadata', async () => {
  activate('b', '/repo');
  catalog().upsertSession({ ...metadata, workspaceId: undefined, sessionId: 'legacy-catalog-row' });
  vi.spyOn(daemonSdk.sessions, 'searchContent').mockResolvedValue(result);
  vi.spyOn(daemonSdk.sessions, 'loadMetadata').mockResolvedValue({ ...metadata, workspaceId: undefined });
  await renderPalette();
  expect(document.body.textContent).not.toContain(metadata.title);
  await type('needle');
  await advance();
  await clickOption(hit.title);
  expect(catalog().sessionsById[hit.sessionId]).toBeUndefined();
  expect(catalog().activeSessionId).toBeNull();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('当前工作区');
});

it('retries the same literal query, restores input focus and only marks real spans in user content', async () => {
  const snippet = '原文 .[q] /repo/Foo Bar <b>.[Q]</b>';
  const title = 'Pinned Note · 用户 ABC';
  const search = vi.spyOn(daemonSdk.sessions, 'searchContent')
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ hits: [{ ...hit, title, snippet }], truncated:false });
  await renderPalette();
  await type(' .[Q] ');
  expect(document.querySelector('[aria-busy="true"]')?.textContent).toContain('正在搜索');
  await advance();
  const retry = [...document.querySelectorAll('button')].find(el => el.textContent === '重新搜索');
  expect(retry).toBeTruthy();
  await act(async () => { retry!.focus(); retry!.click(); });
  expect(document.activeElement).toBe(input());
  expect(input().value).toBe(' .[Q] ');
  await advance();
  expect(search).toHaveBeenLastCalledWith('.[Q]', scope, expect.any(AbortSignal));
  const result = document.querySelector('[data-command-id="content:older:0"]')!;
  expect(result.textContent).toContain(title);
  expect(result.textContent).toContain(snippet);
  expect([...result.querySelectorAll('mark')].map(node => node.textContent)).toEqual(['.[q]', '.[Q]']);
  expect(result.querySelector('b')).toBeNull();
  expect(document.querySelector('[role="alert"]')).toBeNull();
});
