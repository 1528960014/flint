import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonSdk, type WorkspaceInfo } from '@/daemon-sdk';
import { answerDraftGuard, useDraftGuardPrompt } from '../../draftGuard';
import { useEngineeringSceneStore } from '../engineeringSceneStore';
import { sha256Text } from '../engineeringSceneHelpers';
import { domainEventBus } from '@/domains/events/domainEventBus';
import { selectActiveWorkspace, useWorkspaceStore } from '../workspaceStore';

const WS_A: WorkspaceInfo = {
  id: 'ws-a',
  name: 'Flint Core',
  rootPath: 'C:/repo/flint',
  kind: 'project',
};

const WS_B: WorkspaceInfo = {
  id: 'ws-b',
  name: 'Design Lab',
  rootPath: 'C:/repo/design',
  kind: 'project',
};

describe('workspaceStore', () => {
  beforeEach(() => {
    domainEventBus.clear();
    useWorkspaceStore.getState().reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('hydrates startup workspaces and emits workspace:activated', async () => {
    vi.spyOn(daemonSdk.workspace, 'initializeStartupState').mockResolvedValue({
      openedWorkspaces: [WS_A, WS_B],
      recentWorkspaces: [WS_A],
      activeWorkspaceId: WS_A.id,
    });
    vi.spyOn(daemonSdk.workspace, 'getAssistants').mockResolvedValue([]);

    const activated: string[] = [];
    domainEventBus.on('workspace:activated', payload => activated.push(payload.workspaceId));

    await useWorkspaceStore.getState().hydrate();

    const state = useWorkspaceStore.getState();
    expect(state.initialized).toBe(true);
    expect(state.openedIds).toEqual(['ws-a', 'ws-b']);
    expect(selectActiveWorkspace(state)?.id).toBe('ws-a');
    expect(activated).toEqual(['ws-a']);
  });

  it('switches, opens, and closes workspaces through daemonSdk.workspace', async () => {
    vi.spyOn(daemonSdk.workspace, 'open').mockResolvedValue(WS_B);
    vi.spyOn(daemonSdk.workspace, 'setActive').mockResolvedValue();
    vi.spyOn(daemonSdk.workspace, 'close').mockResolvedValue();

    useWorkspaceStore.getState().upsertWorkspaceLocal(WS_A);
    await useWorkspaceStore.getState().openWorkspace(WS_B.rootPath);
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe(WS_B.id);

    await useWorkspaceStore.getState().switchWorkspace(WS_A.id);
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe(WS_A.id);

    await useWorkspaceStore.getState().closeWorkspace(WS_A.id);
    expect(useWorkspaceStore.getState().openedIds).not.toContain(WS_A.id);
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe(WS_B.id);
  });
});

const ws = useWorkspaceStore.getState;
const editor = useEngineeringSceneStore.getState;
const prompt = () => useDraftGuardPrompt.getState().prompt;
const assistant: WorkspaceInfo = { ...WS_A, id: 'assistant', kind: 'assistant' };

function seed(active: WorkspaceInfo) {
  for (const owner of [WS_A, WS_B, assistant]) ws().upsertWorkspaceLocal(owner);
  useWorkspaceStore.setState({ activeWorkspaceId: active.id, initialized: true });
}

async function openDraft(owner: WorkspaceInfo, name: string, dirty = true) {
  const path = owner.rootPath + '/' + name;
  await editor().openFile(path, owner.rootPath, undefined, owner.id);
  if (dirty) editor().updateFileDraft(path, 'draft');
  return path;
}

function startup(active: WorkspaceInfo) {
  return { openedWorkspaces: [active, WS_B], recentWorkspaces: [], activeWorkspaceId: active.id };
}

describe('workspace editor exit transactions', () => {
  beforeEach(() => {
    domainEventBus.clear();
    ws().reset();
    editor().reset();
    vi.spyOn(daemonSdk.workspace, 'readFileContent').mockImplementation(async path => ({ path, content: 'disk' }));
  });
  afterEach(async () => {
    const pending = prompt();
    if (pending) await answerDraftGuard(pending.id, 'cancel');
    vi.restoreAllMocks();
  });

  const cases = [
    ['open', WS_A, () => ws().openWorkspace(WS_B.rootPath)],
    ['setActive', WS_A, () => ws().switchWorkspace(WS_B.id)],
    ['close', WS_A, () => ws().closeWorkspace(WS_A.id)],
    ['createAssistant', WS_A, () => ws().createAssistantWorkspace('new')],
    ['deleteAssistant', assistant, () => ws().deleteAssistantWorkspace(assistant.id)],
  ] as const;

  it.each(cases)('%s: cancel leaves the draft, active workspace and daemon untouched', async (method, owner, action) => {
    seed(owner);
    const path = await openDraft(owner, 'edit');
    const rpc = vi.spyOn(daemonSdk.workspace, method);
    const event = vi.fn();
    domainEventBus.on('workspace:activated', event);
    const change = action();
    expect(prompt()?.paths).toEqual([path]);
    expect(rpc).not.toHaveBeenCalled();
    await expect(ws().createAssistantWorkspace('second')).rejects.toMatchObject({ name: 'AbortError' });
    await answerDraftGuard(prompt()!.id, 'cancel');
    await expect(change).rejects.toMatchObject({ name: 'AbortError' });
    expect(rpc).not.toHaveBeenCalled();
    expect(event).not.toHaveBeenCalled();
    expect(ws().activeWorkspaceId).toBe(owner.id);
    expect(editor().openFiles[path]).toMatchObject({ dirty: true, content: 'draft' });
  });

  it.each(cases)('%s: commit only after consent and publish exactly the resulting activation', async (method, owner, action) => {
    seed(owner);
    const path = await openDraft(owner, 'edit');
    const value = method === 'open' ? WS_B : method === 'createAssistant' ? assistant : undefined;
    const activate = method === 'createAssistant' ? vi.spyOn(daemonSdk.workspace, 'setActive').mockResolvedValue() : null;
    const next = value ?? (method === 'deleteAssistant' ? WS_A : WS_B);
    const rpc = vi.spyOn(daemonSdk.workspace, method).mockResolvedValue(value);
    const event = vi.fn();
    domainEventBus.on('workspace:activated', event);
    const change = action();
    expect(rpc).not.toHaveBeenCalled();
    expect(event).not.toHaveBeenCalled();
    await answerDraftGuard(prompt()!.id, 'discard');
    await change;
    expect(rpc).toHaveBeenCalledTimes(1);
    if (activate) expect(activate).toHaveBeenCalledWith(assistant.id);
    expect(event.mock.calls).toEqual([[{ workspaceId: next.id, rootPath: next.rootPath }]]);
    expect(ws().activeWorkspaceId).toBe(next.id);
    expect(editor().openFiles[path]).toBeUndefined();
    expect(editor().editorSuspended).toBe(false);
  });

  it.each(cases)('%s: a failed RPC restores tabs, selection and tree, not a whole-store snapshot', async (method, owner, action) => {
    seed(owner);
    const path = await openDraft(owner, 'edit');
    useEngineeringSceneStore.setState({ directoryCache: { [owner.rootPath]: [] } });
    const instance = editor().openFiles[path]!.instanceId;
    const write = vi.spyOn(daemonSdk.workspace, 'writeFileContent').mockResolvedValue();
    vi.spyOn(daemonSdk.workspace, method).mockImplementation(async () => {
      expect(editor().editorSuspended).toBe(true);
      expect(editor().openFiles[path]).toBeUndefined();
      expect(editor().directoryCache).toEqual({});
      useEngineeringSceneStore.setState({ terminalError: 'concurrent terminal event' });
      throw new Error('RPC failed');
    });
    const event = vi.fn();
    domainEventBus.on('workspace:activated', event);
    const change = action();
    await answerDraftGuard(prompt()!.id, 'save');
    await expect(change).rejects.toThrow('RPC failed');
    expect(write).toHaveBeenCalledWith(path, 'draft', {
      workspaceId: owner.id,
      workspacePath: owner.rootPath,
      expectedHash: await sha256Text('disk'),
    });
    expect(ws().activeWorkspaceId).toBe(owner.id);
    expect(event).not.toHaveBeenCalled();
    expect(editor()).toMatchObject({ editorSuspended: false, openFileOrder: [path], activeFilePath: path,
      directoryCache: { [owner.rootPath]: [] }, terminalError: 'concurrent terminal event' });
    expect(editor().openFiles[path]).toMatchObject({ content: 'draft', savedContent: 'draft', dirty: false });
    expect(editor().openFiles[path]!.instanceId).not.toBe(instance);
  });

  it('retains a newly created assistant when only activation fails, without losing the previous tabs', async () => {
    seed(WS_A);
    const path = await openDraft(WS_A, 'edit', false);
    const created = { ...assistant, id: 'new-assistant' };
    vi.spyOn(daemonSdk.workspace, 'createAssistant').mockResolvedValue(created);
    const activate = vi.spyOn(daemonSdk.workspace, 'setActive').mockRejectedValueOnce(new Error('offline')).mockResolvedValue();
    await expect(ws().createAssistantWorkspace('new')).rejects.toThrow('offline');
    expect(ws().activeWorkspaceId).toBe(WS_A.id);
    expect(ws().openedIds).toContain(created.id);
    expect(ws().assistantWorkspaces).toContainEqual(created);
    expect(editor().openFiles[path]?.content).toBe('disk');
    await ws().switchWorkspace(created.id);
    expect(activate).toHaveBeenCalledTimes(2);
    expect(ws().activeWorkspaceId).toBe(created.id);
  });

  it.each(['close', 'deleteAssistant'] as const)('%s: background exit touches only the named owner, even at the same root', async method => {
    const [active, other] = method === 'close' ? [assistant, WS_A] : [WS_A, assistant];
    seed(active);
    const background = await openDraft(other, 'background');
    const current = await openDraft(active, 'current');
    const tree = { [active.rootPath]: [] };
    useEngineeringSceneStore.setState({ directoryCache: tree });
    const rpc = vi.spyOn(daemonSdk.workspace, method).mockImplementation(async () => {
      expect(editor().editorSuspended).toBe(false);
      expect(editor().openFiles[background]).toBeUndefined();
      await editor().openFile(background, other.rootPath, undefined, other.id);
      expect(editor().openFiles[background]).toBeUndefined();
      editor().updateFileDraft(current, 'new edit');
    });
    const change = method === 'close' ? ws().closeWorkspace(other.id) : ws().deleteAssistantWorkspace(other.id);
    expect(prompt()?.paths).toEqual([background]);
    await answerDraftGuard(prompt()!.id, 'discard');
    await change;
    expect(rpc).toHaveBeenCalledWith(other.id);
    expect(ws().activeWorkspaceId).toBe(active.id);
    expect(editor().activeFilePath).toBe(current);
    expect(editor().openFiles[current]).toMatchObject({ content: 'new edit', dirty: true });
    expect(editor().directoryCache).toBe(tree);
  });

  it('hydrates metadata without prompting, but guards a moved root; abort dismisses only its own prompt', async () => {
    seed(WS_A);
    const path = await openDraft(WS_A, 'edit');
    vi.spyOn(daemonSdk.workspace, 'getAssistants').mockResolvedValue([assistant]);
    const snapshot = vi.spyOn(daemonSdk.workspace, 'initializeStartupState')
      .mockResolvedValueOnce(startup({ ...WS_A, rootPath: WS_A.rootPath + '/' }))
      .mockResolvedValue(startup({ ...WS_A, rootPath: '/moved' }));
    await ws().hydrate();
    expect(prompt()).toBeNull();
    const abort = new AbortController();
    const stale = ws().hydrate(abort.signal);
    await vi.waitFor(() => expect(prompt()?.paths).toEqual([path]));
    const oldId = prompt()!.id;
    abort.abort();
    await stale;
    expect(ws().loading).toBe(false);
    expect(prompt()).toBeNull();
    await answerDraftGuard(oldId, 'discard');
    expect(editor().openFiles[path]?.dirty).toBe(true);
    expect(selectActiveWorkspace(ws())?.rootPath).toBe(WS_A.rootPath + '/');

    const move = ws().hydrate();
    await vi.waitFor(() => expect(prompt()?.paths).toEqual([path]));
    await answerDraftGuard(prompt()!.id, 'discard');
    await move;
    expect(snapshot).toHaveBeenCalledTimes(3);
    expect(selectActiveWorkspace(ws())?.rootPath).toBe('/moved');
    expect(editor().openFiles[path]).toBeUndefined();
  });

  it('a late startup snapshot cannot undo a switch, even when the transport ignores abort', async () => {
    seed(WS_A);
    vi.spyOn(daemonSdk.workspace, 'getAssistants').mockResolvedValue([]);
    let reply!: (state: ReturnType<typeof startup>) => void;
    vi.spyOn(daemonSdk.workspace, 'initializeStartupState').mockImplementation(() => new Promise(r => { reply = r; }));
    vi.spyOn(daemonSdk.workspace, 'setActive').mockResolvedValue();
    const hydration = ws().hydrate();
    await ws().switchWorkspace(WS_B.id);
    reply(startup(WS_A));
    await hydration;
    expect(ws().activeWorkspaceId).toBe(WS_B.id);
    expect(ws().loading).toBe(false);
  });

  it('does not admit a newly dirty file into earlier discard consent', async () => {
    seed(WS_A);
    const first = await openDraft(WS_A, 'first');
    const rpc = vi.spyOn(daemonSdk.workspace, 'setActive');
    const change = ws().switchWorkspace(WS_B.id);
    const second = await openDraft(WS_A, 'second');
    await answerDraftGuard(prompt()!.id, 'discard');
    await expect(change).rejects.toMatchObject({ name: 'AbortError' });
    expect(rpc).not.toHaveBeenCalled();
    expect(editor().openFiles[first]?.dirty).toBe(true);
    expect(editor().openFiles[second]?.dirty).toBe(true);
  });
});
