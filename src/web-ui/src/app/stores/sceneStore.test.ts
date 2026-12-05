import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordInteractionModality } from '@/shared/utils/motionPreference';
import { beginDeviceOpen, endDeviceOpen } from '@/infrastructure/peer-device/deviceOpenIntent';
import {
  isRestoredPinnedTabAwaitingHydration,
  registerPinnedTabTitleResolver,
  registerSessionSceneNavigation,
  rehydratePersistedPinnedSceneTabsForTest,
  resetSceneStoreForTest,
  useSceneStore,
} from './sceneStore';
import { getSessionSceneTabId } from '../components/SceneBar/types';
import { useSettingsStore } from '../scenes/settings/settingsStore';
import { projectResourceSceneId } from '../scenes/project-resources/projectResourceTarget';
import { moduleRegistry, pluginSceneId } from '../scenes/modules';
const sessionTarget = { surfaceId: 'local', workspaceKey: 'project', sessionId: 'current' };
const sessionTabId = getSessionSceneTabId(sessionTarget);
import {
  discardAndContinueSettingsNavigation,
  getSettingsDraftSnapshot,
  registerSettingsDraft,
  resetSettingsDraftRegistryForTests,
} from '@/infrastructure/config/settingsDraftRegistry';

describe('sceneStore transition snapshots', () => {
  beforeEach(() => {
    recordInteractionModality('programmatic');
    resetSettingsDraftRegistryForTests();
    resetSceneStoreForTest();
  });

  afterEach(() => {
    resetSettingsDraftRegistryForTests();
    vi.restoreAllMocks();
  });

  it('starts on the welcome surface without creating a tab', () => {
    const state = useSceneStore.getState();

    expect(state.openTabs).toEqual([]);
    expect(state.activeTabId).toBeNull();
    expect(state.navHistory).toEqual([]);
    expect(state.navCursor).toBe(-1);
  });

  it('opens an enabled panel in the right pane and retires only that panel when disabled', () => {
    const moduleId = 'plugin.scene-test';
    const unregister = moduleRegistry.register({ kind: 'plugin', source: 'local', id: moduleId,
      label: 'Test panel', icon: 'extension', placement: 'workbench-tab', defaultEnabled: true });
    const panel = pluginSceneId(moduleId);
    try {
      const scenes = useSceneStore.getState();
      scenes.openScene('settings');
      scenes.openScene(panel);
      expect(useSceneStore.getState().paneSelections.secondary).toEqual({ kind: 'scene', tabId: panel });
      unregister();
      scenes.openScene(panel);
      const state = useSceneStore.getState();
      expect(state.openTabs.map(tab => tab.id)).toEqual(['settings']);
      expect(state.navHistory).not.toContain(panel);
    } finally { unregister(); }
  });

  it('redirects legacy external-import scenes into the settings destination', () => {
    useSceneStore.getState().openScene('ecosystem-compatibility');
    expect(useSettingsStore.getState().activePageId).toBe('tools.external-import');
    expect(useSceneStore.getState().activeTabId).toBe('settings');
    expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toEqual(['settings']);
  });

  it('reuses each project resource tab and supports history without activating a session', () => {
    const first = projectResourceSceneId({ surfaceId: 'local', workspaceId: 'a' });
    const second = projectResourceSceneId({ surfaceId: 'local', workspaceId: 'b' });
    const activate = vi.fn();
    const stop = registerSessionSceneNavigation({ current: () => sessionTarget, isActive: () => true, activate });
    try {
      const scenes = useSceneStore.getState();
      scenes.openScene(first);
      scenes.openScene(second);
      scenes.openScene(first);
      expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toEqual([first, second]);
      scenes.goBack();
      expect(useSceneStore.getState().activeTabId).toBe(second);
      scenes.closeScene(second);
      expect(useSceneStore.getState().activeTabId).toBe(first);
      expect(activate).not.toHaveBeenCalled();
    } finally { stop(); }
  });

  it('opens one tab per session and closes the least recently used past the limit', () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 1));
    const scenes = useSceneStore.getState();
    scenes.openSessionScene({ ...sessionTarget, sessionId: '1' });
    scenes.openSessionScene({ ...sessionTarget, sessionId: '2' });
    scenes.openSessionScene({ ...sessionTarget, sessionId: '1' });
    expect(useSceneStore.getState().openTabs.map(tab => tab.session?.sessionId)).toEqual(['1', '2']);
    for (let index = 3; index <= 14; index++) {
      scenes.openSessionScene({ ...sessionTarget, sessionId: String(index) });
    }
    const open = useSceneStore.getState().openTabs.map(tab => tab.session?.sessionId);
    expect(open).toHaveLength(12);
    // '2' and '1' were used least recently; the shown session always stays.
    expect(open).not.toContain('1');
    expect(open).not.toContain('2');
    expect(useSceneStore.getState().activeTabId).toBe(getSessionSceneTabId({ ...sessionTarget, sessionId: '14' }));
  });

  it('keeps session tabs of every device through a switch, without selecting them', () => {
    const scenes = useSceneStore.getState();
    scenes.openSessionScene(sessionTarget);
    scenes.openScene('git');
    scenes.updateSessionScene({ ...sessionTarget, sessionId: 'next' });
    expect(useSceneStore.getState().activeTabId).toBe('git');
    expect(useSceneStore.getState().openTabs.map(tab => tab.session?.sessionId).filter(Boolean)).toEqual(['current']);
    scenes.openSessionScene(sessionTarget);
    scenes.resetForPeerSwitch();
    expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toEqual([sessionTabId]);
    expect(useSceneStore.getState().activeTabId).toBeNull();
  });

  it('holds a cross-device session tab through both switch resets and reconciliation until the open settles', () => {
    const target = { surfaceId: 'peer-b', workspaceKey: '["workspace","w"]', sessionId: 'remote' };
    const intent = beginDeviceOpen({ surfaceId: 'peer-b', key: 'session:remote', sessionId: 'remote' });
    useSceneStore.getState().openScene('git');
    useSceneStore.getState().holdSessionScene(target);
    const heldId = useSceneStore.getState().activeTabId;
    expect(useSceneStore.getState().openTabs.find(tab => tab.id === heldId)?.session).toEqual(target);
    // The runtime reset, then the lifecycle's restoring reset on the new surface.
    useSceneStore.getState().resetForPeerSwitch();
    useSceneStore.getState().resetForPeerSwitch(true);
    useSceneStore.getState().reconcileSessionScenes(new Map());
    expect(useSceneStore.getState().activeTabId).toBe(heldId);
    // The open ended without rendering peer-b: its tab stays, unselected.
    endDeviceOpen(intent);
    useSceneStore.getState().reconcileSessionScenes(new Map());
    expect(useSceneStore.getState().openTabs.some(tab => tab.id === heldId)).toBe(true);
    expect(useSceneStore.getState().activeTabId).not.toBe(heldId);
  });

  it('does not add a failed session activation to the recent list', async () => {
    useSceneStore.getState().openSessionScene(sessionTarget);
    const stop = registerSessionSceneNavigation({
      current: () => sessionTarget,
      isActive: target => target.sessionId === sessionTarget.sessionId,
      activate: async () => false,
    });
    try {
      useSceneStore.getState().openSessionScene({ ...sessionTarget, sessionId: 'failed' });
      await vi.waitFor(() => expect(useSceneStore.getState().pendingTabId).toBeNull());
      expect(useSceneStore.getState().openTabs[0].sessionHistory).toEqual(['current']);
    } finally { stop(); }
  });

  it('only activates an existing session reference without creating or replacing its workspace tab', () => {
    const onActivated = vi.fn();
    useSceneStore.getState().activateSessionScene(sessionTarget, { onActivated });
    expect(useSceneStore.getState().openTabs).toEqual([]);
    expect(onActivated).not.toHaveBeenCalled();

    useSceneStore.getState().openSessionScene(sessionTarget);
    useSceneStore.getState().openScene('git');
    const tabs = useSceneStore.getState().openTabs;
    useSceneStore.getState().activateSessionScene({ ...sessionTarget, sessionId: 'different' }, { onActivated });
    expect(useSceneStore.getState().openTabs).toEqual(tabs);
    expect(useSceneStore.getState().activeTabId).toBe('git');
    expect(onActivated).not.toHaveBeenCalled();

    useSceneStore.getState().activateSessionScene(sessionTarget, { onActivated });
    expect(useSceneStore.getState().activeTabId).toBe(sessionTabId);
    expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toEqual(tabs.map(tab => tab.id));
    expect(onActivated).toHaveBeenCalledOnce();
  });

  it('uses the same resource activator for history and closing the active tab', async () => {
    const a = { ...sessionTarget, workspaceKey: 'a', sessionId: 'a' };
    const b = { ...sessionTarget, workspaceKey: 'b', sessionId: 'b' };
    useSceneStore.getState().openSessionScene(a);
    useSceneStore.getState().openSessionScene(b);
    let active = b;
    const activations: string[] = [];
    const stop = registerSessionSceneNavigation({
      current: () => active,
      isActive: target => target.sessionId === active.sessionId,
      activate: async target => { active = target; activations.push(target.sessionId); return true; },
    });
    try {
      useSceneStore.getState().goBack();
      await vi.waitFor(() => expect(useSceneStore.getState().activeTabId).toBe(getSessionSceneTabId(a)));
      useSceneStore.getState().goForward();
      await vi.waitFor(() => expect(useSceneStore.getState().activeTabId).toBe(getSessionSceneTabId(b)));
      useSceneStore.getState().closeScene(getSessionSceneTabId(b));
      await vi.waitFor(() => expect(useSceneStore.getState().activeTabId).toBe(getSessionSceneTabId(a)));
      expect(activations).toEqual(['a', 'b', 'a']);
      expect(useSceneStore.getState().navHistory).not.toContain(getSessionSceneTabId(b));
    } finally { stop(); }
  });

  it('does not focus a session after a newer navigation supersedes its activation', async () => {
    useSceneStore.getState().openSessionScene(sessionTarget);
    useSceneStore.getState().openScene('terminal');
    let complete!: (activated: boolean) => void;
    const activation = new Promise<boolean>(resolve => { complete = resolve; });
    const stop = registerSessionSceneNavigation({
      current: () => null,
      isActive: () => false,
      activate: () => activation,
    });
    try {
      useSceneStore.getState().activateScene(sessionTabId);
      expect(useSceneStore.getState().pendingTabId).toBe(sessionTabId);
      useSceneStore.getState().openScene('settings');
      complete(true);
      await activation;
      expect(useSceneStore.getState().activeTabId).toBe('settings');
      expect(useSceneStore.getState().pendingTabId).toBeNull();
    } finally { stop(); }
  });

  it('invalidates pending activation when its workspace tab is retired', async () => {
    useSceneStore.getState().openSessionScene(sessionTarget);
    useSceneStore.getState().openScene('terminal');
    let complete!: (activated: boolean) => void;
    const activation = new Promise<boolean>(resolve => { complete = resolve; });
    let isCurrent = () => true;
    const stop = registerSessionSceneNavigation({
      current: () => null,
      isActive: () => false,
      activate: (_target, current) => { isCurrent = current; return activation; },
    });
    try {
      useSceneStore.getState().activateScene(sessionTabId);
      useSceneStore.getState().reconcileSessionScenes(new Map());
      expect(isCurrent()).toBe(false);
      expect(useSceneStore.getState().pendingTabId).toBeNull();
      complete(true);
      await activation;
      expect(useSceneStore.getState().activeTabId).toBe('terminal');
      expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toEqual(['terminal']);
    } finally { stop(); }
  });

  it('keeps recoverable tabs when resource activation is unsuccessful', async () => {
    useSceneStore.getState().openSessionScene(sessionTarget);
    useSceneStore.getState().openScene('terminal');
    const stop = registerSessionSceneNavigation({
      current: () => null,
      isActive: () => false,
      activate: async () => false,
    });
    try {
      useSceneStore.getState().activateScene(sessionTabId);
      await vi.waitFor(() => expect(useSceneStore.getState().pendingTabId).toBeNull());
      expect(useSceneStore.getState().activeTabId).toBe('terminal');
      expect(useSceneStore.getState().openTabs.some(tab => tab.id === sessionTabId)).toBe(true);
    } finally { stop(); }
  });

  it('rekeys legacy workspace references without duplicating their slot or breaking history', () => {
    const legacy = { ...sessionTarget, workspaceKey: 'legacy-path' };
    useSceneStore.getState().openSessionScene(legacy);
    useSceneStore.getState().openScene('terminal');
    useSceneStore.getState().reconcileSessionScenes(new Map([[sessionTarget.sessionId, sessionTarget]]));
    expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toEqual([sessionTabId, 'terminal']);
    useSceneStore.getState().goBack();
    expect(useSceneStore.getState().activeTabId).toBe(sessionTabId);
    expect(useSceneStore.getState().navHistory).not.toContain(getSessionSceneTabId(legacy));
  });

  it('publishes the first scene switch atomically from the tabless welcome surface', () => {
    const snapshots: Array<{ activeTabId: string | null; openTabIds: string[] }> = [];
    const unsubscribe = useSceneStore.subscribe(state => {
      snapshots.push({
        activeTabId: state.activeTabId,
        openTabIds: state.openTabs.map(tab => tab.id),
      });
    });

    useSceneStore.getState().openScene('settings');
    unsubscribe();

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].activeTabId).toBe('settings');
    expect(snapshots[0].openTabIds).toEqual(['settings']);
  });

  it('records pointer scene navigation without animating keyboard activation', () => {
    recordInteractionModality('pointer');
    useSceneStore.getState().openScene('settings');
    expect(useSceneStore.getState().navigationMotion).toBe('pointer');

    recordInteractionModality('keyboard');
    useSceneStore.getState().openSessionScene(sessionTarget);
    expect(useSceneStore.getState().navigationMotion).toBe('instant');
  });

  it('keeps every explicitly opened scene instead of evicting older tabs', () => {
    useSceneStore.getState().openScene('settings');
    useSceneStore.getState().openScene('terminal');
    useSceneStore.getState().openScene('git');
    useSceneStore.getState().openScene('miniapps');
    useSceneStore.getState().openScene('miniapp:first');
    useSceneStore.getState().openScene('miniapp:second');

    expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toEqual([
      'settings',
      'terminal',
      'git',
      'miniapps',
      'miniapp:first',
      'miniapp:second',
    ]);
    expect(useSceneStore.getState().activeTabId).toBe('miniapp:second');
  });

  it('activates an existing tab without changing its order or duplicating it', () => {
    useSceneStore.getState().openScene('settings');
    useSceneStore.getState().openScene('terminal');
    useSceneStore.getState().openScene('settings');

    const state = useSceneStore.getState();
    expect(state.openTabs.map(tab => tab.id)).toEqual([
      'settings',
      'terminal',
    ]);
    expect(state.openTabs.filter(tab => tab.id === 'settings')).toHaveLength(1);
    expect(state.activeTabId).toBe('settings');
  });

  it('closes the last session tab into the tabless welcome state', () => {
    useSceneStore.getState().openSessionScene(sessionTarget);
    useSceneStore.getState().closeScene(sessionTabId);

    const state = useSceneStore.getState();
    expect(state.openTabs).toEqual([]);
    expect(state.activeTabId).toBeNull();
    expect(state.navHistory).toEqual([]);
    expect(state.navCursor).toBe(-1);
  });

  it('keeps the session tab first while entering welcome when it is the active last session', () => {
    useSceneStore.getState().openScene('settings');
    useSceneStore.getState().openSessionScene(sessionTarget);

    expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toEqual([
      sessionTabId,
      'settings',
    ]);

    useSceneStore.getState().closeScene(sessionTabId);

    const state = useSceneStore.getState();
    expect(state.openTabs.map(tab => tab.id)).toEqual(['settings']);
    expect(state.activeTabId).toBeNull();
    expect(state.paneSelections.primary).toEqual({ kind: 'empty' });
    expect(state.navHistory).toEqual([]);
    expect(state.navCursor).toBe(-1);

    useSceneStore.getState().activateScene('settings');
    expect(useSceneStore.getState().activeTabId).toBe('settings');
  });

  it('keeps the settings scene selected when closing a background session', () => {
    useSceneStore.getState().openSessionScene(sessionTarget);
    useSceneStore.getState().openScene('settings');

    useSceneStore.getState().closeScene(sessionTabId);

    const state = useSceneStore.getState();
    expect(state.openTabs.map(tab => tab.id)).toEqual(['settings']);
    expect(state.activeTabId).toBe('settings');
    expect(state.paneSelections.primary).toEqual({ kind: 'scene', tabId: 'settings' });
    expect(state.navHistory).toEqual(['settings']);
  });

  it('preserves close fallback and history navigation across many open tabs', () => {
    let now = 1;
    vi.spyOn(Date, 'now').mockImplementation(() => now++);

    useSceneStore.getState().openScene('settings');
    useSceneStore.getState().openScene('terminal');
    useSceneStore.getState().openScene('git');
    useSceneStore.getState().openScene('settings');
    useSceneStore.getState().closeScene('settings');

    const state = useSceneStore.getState();
    expect(state.openTabs.map(tab => tab.id)).toEqual(['terminal', 'git']);
    expect(state.activeTabId).toBe('git');
    expect(state.navHistory).not.toContain('settings');

    useSceneStore.getState().goBack();
    expect(useSceneStore.getState().activeTabId).toBe('terminal');
  });

  it('resets an expanded tab set to the tabless welcome surface when the peer host changes', () => {
    useSceneStore.getState().openScene('settings');
    useSceneStore.getState().openScene('terminal');
    useSceneStore.getState().openScene('git');
    expect(useSceneStore.getState().openTabs).toHaveLength(3);

    useSceneStore.getState().resetForPeerSwitch();

    const state = useSceneStore.getState();
    expect(state.openTabs).toEqual([]);
    expect(state.activeTabId).toBeNull();
    expect(state.navHistory).toEqual([]);
    expect(state.navCursor).toBe(-1);
  });

  it('keeps Settings active until its draft is resolved before changing scenes', async () => {
    useSceneStore.getState().openSessionScene(sessionTarget);
    useSceneStore.getState().openScene('settings');
    registerSettingsDraft({
      id: 'settings-form',
      pageId: 'application.voice',
      label: 'Voice',
      dirty: true,
      save: vi.fn(),
      discard: vi.fn(),
    });

    useSceneStore.getState().openSessionScene(sessionTarget);
    expect(useSceneStore.getState().activeTabId).toBe('settings');
    expect(getSettingsDraftSnapshot().pendingNavigation).not.toBeNull();

    await discardAndContinueSettingsNavigation();
    expect(useSceneStore.getState().activeTabId).toBe(sessionTabId);
  });

  it('abandons device-owned drafts during the non-interactive peer reset', () => {
    const save = vi.fn();
    const discard = vi.fn();
    registerSettingsDraft({
      id: 'old-device-form',
      pageId: 'application.voice',
      label: 'Voice',
      dirty: true,
      save,
      discard,
    });

    useSceneStore.getState().resetForPeerSwitch();

    expect(getSettingsDraftSnapshot().resources).toEqual([]);
    expect(save).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
  });

  it('reveals a background Settings tab before asking whether to close its draft', async () => {
    useSceneStore.getState().openScene('settings');
    useSceneStore.getState().openSessionScene(sessionTarget);
    registerSettingsDraft({
      id: 'background-form',
      pageId: 'application.voice',
      label: 'Voice',
      dirty: true,
      save: vi.fn(),
      discard: vi.fn(),
    });

    useSceneStore.getState().closeScene('settings');
    expect(useSceneStore.getState().activeTabId).toBe('settings');
    expect(getSettingsDraftSnapshot().pendingNavigation).not.toBeNull();

    await discardAndContinueSettingsNavigation();
    expect(useSceneStore.getState().openTabs.some(tab => tab.id === 'settings')).toBe(false);
    expect(useSceneStore.getState().activeTabId).toBe(sessionTabId);
  });

  it('archives idle tabs without disturbing active or pinned tabs and supports single and batch restore', () => {
    const scenes = useSceneStore.getState();
    const s1 = { ...sessionTarget, sessionId: 's1' };
    const s2 = { ...sessionTarget, sessionId: 's2' };
    const s3 = { ...sessionTarget, sessionId: 's3' };
    const id1 = getSessionSceneTabId(s1);
    const id2 = getSessionSceneTabId(s2);
    const id3 = getSessionSceneTabId(s3);

    scenes.openSessionScene(s1);
    scenes.openSessionScene(s2);
    scenes.openSessionScene(s3);
    scenes.togglePinScene(id1);

    // Attempt to archive pinned (id1), idle (id2), and active (id3): only id2 archives.
    const archived = scenes.archiveSceneTabs([id1, id2, id3], 'cleared', { [id2]: 'Session 2' });
    expect(archived.map(entry => entry.tab.id)).toEqual([id2]);
    expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toEqual([id1, id3]);
    expect(useSceneStore.getState().archivedTabs.map(entry => entry.tab.id)).toEqual([id2]);
    expect(useSceneStore.getState().activeTabId).toBe(id3);

    // Undo batch restore puts id2 back without changing activeTabId.
    scenes.restoreArchivedBatch(archived);
    expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toEqual([id1, id3, id2]);
    expect(useSceneStore.getState().archivedTabs).toHaveLength(0);
    expect(useSceneStore.getState().activeTabId).toBe(id3);

    // Single restore reopens and activates the archived session.
    scenes.archiveSceneTabs([id2], 'auto');
    scenes.restoreArchivedTab(id2);
    expect(useSceneStore.getState().archivedTabs).toHaveLength(0);
    expect(useSceneStore.getState().activeTabId).toBe(id2);
  });

  it('persists only pinned tabs across restarts and protects restored sessions until hydrated', () => {
    const memory = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => { memory.set(key, value); },
      removeItem: (key: string) => { memory.delete(key); },
      clear: () => { memory.clear(); },
      key: (index: number) => Array.from(memory.keys())[index] ?? null,
      get length() { return memory.size; },
    } as Storage;
    vi.stubGlobal('localStorage', fakeStorage);
    resetSceneStoreForTest();

    const scenes = useSceneStore.getState();
    const s1 = { ...sessionTarget, sessionId: 'pinned-1' };
    const s2 = { ...sessionTarget, sessionId: 'unpinned-2' };
    const s3 = { ...sessionTarget, sessionId: 'pinned-3' };
    const id1 = getSessionSceneTabId(s1);
    const id2 = getSessionSceneTabId(s2);
    const id3 = getSessionSceneTabId(s3);
    const stopResolver = registerPinnedTabTitleResolver(tab =>
      tab.session?.sessionId === 'pinned-1'
        ? 'Pinned One'
        : tab.session?.sessionId === 'pinned-3'
          ? 'Pinned Three'
          : undefined,
    );
    try {
      scenes.openSessionScene(s1);
      scenes.openSessionScene(s2);
      scenes.openSessionScene(s3);
      scenes.openScene('skills');
      scenes.togglePinScene(id1);
      scenes.togglePinScene(id3);
      scenes.togglePinScene('skills');

      // Simulate an unexpected exit + fresh app startup.
      rehydratePersistedPinnedSceneTabsForTest();

      const restored = useSceneStore.getState();
      expect(restored.activeTabId).toBeNull();
      expect(restored.openTabs.map(tab => tab.id)).toEqual([id1, id3, 'skills']);
      expect(restored.openTabs.every(tab => tab.pinned === true)).toBe(true);
      expect(restored.openTabs[0].titleSnapshot).toBe('Pinned One');
      expect(restored.openTabs[1].titleSnapshot).toBe('Pinned Three');
      expect(isRestoredPinnedTabAwaitingHydration(id1)).toBe(true);
      expect(isRestoredPinnedTabAwaitingHydration(id3)).toBe(true);

      // Before workspace session metadata finishes loading, keepUnloadedIds protects restored tabs.
      restored.reconcileSessionScenes(new Map(), { keepUnloadedIds: new Set([id1, id3]) });
      expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toEqual([id1, id3, 'skills']);

      // Once workspace metadata loads, existing sessions hydrate and genuinely deleted ones retire.
      useSceneStore.getState().reconcileSessionScenes(new Map([[s1.sessionId, s1]]));
      expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toEqual([id1, 'skills']);
      expect(isRestoredPinnedTabAwaitingHydration(id1)).toBe(false);
      expect(isRestoredPinnedTabAwaitingHydration(id3)).toBe(false);

      // Unpinning removes the tab from persisted pinned storage on next restart.
      useSceneStore.getState().togglePinScene(id1);
      rehydratePersistedPinnedSceneTabsForTest();
      expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toEqual(['skills']);
    } finally {
      stopResolver();
      vi.unstubAllGlobals();
    }
  });

  it('auto-archives untouched ephemeral assistant-browse tabs when switching away and restores cleanly', () => {
    const busyIds = new Set<string>();
    const titles: Record<string, string> = {
      'home-1': '首页重构',
      'a-1': '助理全局进度简报',
      'b-1': 'Arc 源码逆向',
      'c-1': '乌鸦与写字台谜题',
    };
    const stopNav = registerSessionSceneNavigation({
      current: () => null,
      isActive: () => true,
      activate: async () => true,
      isBusy: target => busyIds.has(target.sessionId),
      getTitle: target => titles[target.sessionId],
    });
    try {
      const home: SessionSceneTarget = { surfaceId: 'local', workspaceKey: '["workspace","hakimi"]', sessionId: 'home-1' };
      const a: SessionSceneTarget = { surfaceId: 'local', workspaceKey: '["workspace","chief"]', sessionId: 'a-1' };
      const b: SessionSceneTarget = { surfaceId: 'local', workspaceKey: '["workspace","blue"]', sessionId: 'b-1' };
      const c: SessionSceneTarget = { surfaceId: 'local', workspaceKey: '["workspace","dark"]', sessionId: 'c-1' };
      const homeId = getSessionSceneTabId(home);
      const aId = getSessionSceneTabId(a);
      const bId = getSessionSceneTabId(b);
      const cId = getSessionSceneTabId(c);

      const scenes = useSceneStore.getState();
      scenes.openSessionScene(home);
      scenes.togglePinScene(homeId);

      // Browse assistant A -> B -> C ephemerally, then return to pinned home tab.
      scenes.openSessionScene(a, { ephemeral: true });
      expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toEqual([homeId, aId]);
      expect(useSceneStore.getState().openTabs.find(tab => tab.id === aId)?.ephemeral).toBe(true);

      scenes.openSessionScene(b, { ephemeral: true });
      expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toEqual([homeId, bId]);
      expect(useSceneStore.getState().archivedTabs[0]).toMatchObject({
        tab: { id: aId },
        reason: 'auto',
        titleSnapshot: '助理全局进度简报',
      });
      expect(useSceneStore.getState().archivedTabs[0].tab.ephemeral).toBeUndefined();

      scenes.openSessionScene(c, { ephemeral: true });
      expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toEqual([homeId, cId]);

      // Returning to home via ephemeral click must NOT demote the pinned permanent tab.
      scenes.openSessionScene(home, { ephemeral: true });
      expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toEqual([homeId]);
      expect(useSceneStore.getState().openTabs[0].pinned).toBe(true);
      expect(useSceneStore.getState().openTabs[0].ephemeral).toBeUndefined();
      expect(useSceneStore.getState().archivedTabs.map(entry => entry.tab.id)).toEqual([cId, bId, aId]);

      // Restoring from archive opens it as a permanent tab.
      useSceneStore.getState().restoreArchivedTab(bId);
      expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toEqual([homeId, bId]);
      expect(useSceneStore.getState().openTabs.find(tab => tab.id === bId)?.ephemeral).toBeUndefined();
    } finally {
      stopNav();
    }
  });

  it('keeps ephemeral tabs when promoted by message send, pinning, history open, or running status, and survives global pages', () => {
    const busyIds = new Set<string>();
    const stopNav = registerSessionSceneNavigation({
      current: () => null,
      isActive: () => true,
      activate: async () => true,
      isBusy: target => busyIds.has(target.sessionId),
    });
    try {
      const home: SessionSceneTarget = { surfaceId: 'local', workspaceKey: '["workspace","hakimi"]', sessionId: 'home-1' };
      const messaged: SessionSceneTarget = { surfaceId: 'local', workspaceKey: '["workspace","a"]', sessionId: 'msg-1' };
      const running: SessionSceneTarget = { surfaceId: 'local', workspaceKey: '["workspace","b"]', sessionId: 'run-1' };
      const pinned: SessionSceneTarget = { surfaceId: 'local', workspaceKey: '["workspace","c"]', sessionId: 'pin-1' };
      const idle: SessionSceneTarget = { surfaceId: 'local', workspaceKey: '["workspace","d"]', sessionId: 'idle-1' };
      const homeId = getSessionSceneTabId(home);
      const messagedId = getSessionSceneTabId(messaged);
      const runningId = getSessionSceneTabId(running);
      const pinnedId = getSessionSceneTabId(pinned);
      const idleId = getSessionSceneTabId(idle);

      const scenes = useSceneStore.getState();
      scenes.openSessionScene(home);

      // 1. Message sent promotes ephemeral tab to permanent.
      scenes.openSessionScene(messaged, { ephemeral: true });
      scenes.promoteSessionTab('msg-1');
      scenes.openSessionScene(home);
      expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toEqual([homeId, messagedId]);

      // 2. Running/busy ephemeral tab is protected and promoted when switching away.
      scenes.openSessionScene(running, { ephemeral: true });
      busyIds.add('run-1');
      scenes.openSessionScene(home);
      expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toContain(runningId);
      expect(useSceneStore.getState().openTabs.find(tab => tab.id === runningId)?.ephemeral).toBeUndefined();

      // 3. Pinning promotes ephemeral tab.
      scenes.openSessionScene(pinned, { ephemeral: true });
      scenes.togglePinScene(pinnedId);
      scenes.openSessionScene(home);
      expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toContain(pinnedId);
      expect(useSceneStore.getState().openTabs.find(tab => tab.id === pinnedId)?.ephemeral).toBeUndefined();

      // 4. Entering a global page and returning preserves the idle ephemeral tab, then switching away archives it.
      scenes.openSessionScene(idle, { ephemeral: true });
      scenes.openScene('skills');
      expect(useSceneStore.getState().openTabs.map(tab => tab.id)).toContain(idleId);
      scenes.returnToWorkbench();
      expect(useSceneStore.getState().activeTabId).toBe(idleId);
      expect(useSceneStore.getState().openTabs.find(tab => tab.id === idleId)?.ephemeral).toBe(true);

      scenes.openSessionScene(home);
      expect(useSceneStore.getState().openTabs.map(tab => tab.id)).not.toContain(idleId);
      expect(useSceneStore.getState().archivedTabs.some(entry => entry.tab.id === idleId)).toBe(true);
    } finally {
      stopNav();
    }
  });
});
