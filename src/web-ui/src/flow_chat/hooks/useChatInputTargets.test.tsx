// @vitest-environment jsdom
import { act, Profiler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAgentCanvasForPeerSwitch, useAgentCanvasStore } from '@/app/components/panels/content-canvas/stores';
import { activateSurface } from '@/infrastructure/peer-device/deviceSurface';
import { flowChatStore } from '../store/FlowChatStore';
import { buildBtwSessionPanelContent, selectActiveBtwSessionTab, type BtwSessionPanelData } from '../services/btwSessionPane';
import type { Session } from '../types/flow-chat';
import { useChatInputSessions, useChatInputTargets } from './useChatInputTargets';

vi.mock('../services/FlowChatManager', () => ({ flowChatManager: {} }));

describe('composer target lifecycle through production stores', () => {
  let root: Root;
  let container: HTMLDivElement;
  let target: ReturnType<typeof useChatInputTargets>;
  function Probe({ sessions }: { sessions?: ReadonlyMap<string, Session> }) {
    const state = flowChatStore.getState();
    target = useChatInputTargets({ currentSessionId: state.activeSessionId,
      sessions: sessions ?? state.sessions, auxiliaryEnabled: true,
      activeChild: selectActiveBtwSessionTab(useAgentCanvasStore.getState())?.content.data as BtwSessionPanelData | undefined });
    return null;
  }
  const render = () => act(() => root.render(<Probe />));
  const setSession = (id: string, fields: Partial<Session> = {}) => {
    flowChatStore.setState(state => ({ ...state, sessions: new Map(state.sessions).set(id, {
      sessionId: id, dialogTurns: [], config: {}, createdAt: 1, lastActiveAt: 1, status: 'idle', error: null,
      ...state.sessions.get(id), ...fields,
    }) }));
  };
  const openChild = (id: string, viewKind?: 'review-check') => {
    act(() => useAgentCanvasStore.getState().addTab(buildBtwSessionPanelContent(id, 'main', {}, viewKind), 'active'));
    render();
  };
  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    activateSurface('local');
    clearAgentCanvasForPeerSwitch();
    flowChatStore.setState(state => ({ ...state, activeSessionId: 'main', sessions: new Map() }));
    setSession('main');
    setSession('a', { sessionKind: 'subagent', parentSessionId: 'main', continuationPolicy: 'reusable' });
    setSession('b', { sessionKind: 'subagent', parentSessionId: 'main', continuationPolicy: 'reusable' });
    container = document.createElement('div');
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    clearAgentCanvasForPeerSwitch();
    flowChatStore.setState(state => ({ ...state, activeSessionId: null, sessions: new Map() }));
    container.remove();
  });

  it('filters pointer, keyboard and programmatic selection with the same capability', () => {
    setSession('a', { continuationPolicy: 'fresh_only' });
    openChild('a');
    expect(target.showSwitcher).toBe(false);
    act(() => target.selectTarget('btw'));
    act(() => target.selectTargetSession('a'));
    expect(target.effectiveSessionId).toBe('main');
    expect(target.isTargetCurrent('a')).toBe(false);
  });

  it('mounts only current targets, ignores background chunks and rebinds equal IDs on a new surface', () => {
    const committed = vi.fn();
    let projected: ReadonlyMap<string, Session>;
    function LiveTargets() {
      const tab = useAgentCanvasStore(selectActiveBtwSessionTab);
      const child = tab?.content.data as BtwSessionPanelData | undefined;
      projected = useChatInputSessions('main', child?.childSessionId);
      target = useChatInputTargets({ currentSessionId: 'main', activeChild: child,
        sessions: projected, auxiliaryEnabled: true });
      return <span>{projected.get(target.effectiveSessionId!)?.title}</span>;
    }
    setSession('main', { title: 'Main' });
    setSession('a', { title: 'Side question' });
    setSession('background', { dialogTurns: [{
      id: 'turn', sessionId: 'background', status: 'processing', startTime: 1,
      userMessage: { id: 'u', content: 'prompt', timestamp: 1 }, modelRounds: [{
        id: 'round', index: 0, status: 'streaming', isStreaming: true, isComplete: false, startTime: 1,
        items: [{ id: 'text', type: 'text', content: '', status: 'streaming', isStreaming: true, timestamp: 1 }],
      }],
    }] });
    act(() => root.render(<Profiler id="targets" onRender={committed}><LiveTargets /></Profiler>));
    expect(container.textContent).toBe('Main');
    act(() => {
      useAgentCanvasStore.getState().addTab(buildBtwSessionPanelContent('a', 'main', {}), 'active');
      target.selectTargetSession('a');
    });
    expect([...projected!.keys()]).toEqual(['main', 'a']);
    expect(container.textContent).toBe('Side question');

    committed.mockClear();
    act(() => {
      for (let i = 1; i <= 32; i++) {
        flowChatStore.updateModelRoundItem('background', 'turn', 'text', { content: 'x'.repeat(i) });
      }
    });
    expect(flowChatStore.getState().sessions.get('background')?.dialogTurns[0].modelRounds[0].items[0])
      .toMatchObject({ content: 'x'.repeat(32) });
    expect(committed).not.toHaveBeenCalled();
    act(() => setSession('a', { title: 'Renamed side question' }));
    expect(committed).toHaveBeenCalled();
    expect(container.textContent).toBe('Renamed side question');

    const peer = 'probe-peer';
    const peerMain = { ...projected!.get('main')! };
    try {
      act(() => {
        activateSurface(peer);
        clearAgentCanvasForPeerSwitch();
        flowChatStore.setState(() => ({ activeSessionId: 'main', sessions: new Map([['main', peerMain]]) }));
      });
      expect(projected!.get('main')).toBe(peerMain);
      expect(target.effectiveSessionId).toBe('main');
    } finally {
      act(() => activateSurface('local'));
      flowChatStore.discardSurfaceState(peer);
    }
  });

  it('keeps an explicit side-question target while the composer session snapshot catches up', () => {
    render();
    const previousSessions = flowChatStore.getState().sessions;
    setSession('draft', { sessionKind: 'btw', parentSessionId: 'main',
      isTransient: true, agentBackedTransient: true });
    act(() => {
      useAgentCanvasStore.getState().addTab(buildBtwSessionPanelContent('draft', 'main', {}), 'active');
      target.selectTargetSession('draft');
      root.render(<Probe sessions={previousSessions} />);
    });
    expect(target.isTargetCurrent('draft')).toBe(true);
    expect(target.isTargetCurrent('main')).toBe(false);

    render();
    expect(target.effectiveSessionId).toBe('draft');
    expect(target.inputTarget).toBe('btw');
  });

  it('does not transfer selection to a newly opened sibling or revive old selection', () => {
    openChild('a');
    act(() => target.selectTargetSession('a'));
    expect(target.effectiveSessionId).toBe('a');
    const originalPane = selectActiveBtwSessionTab(useAgentCanvasStore.getState())!;
    openChild('b');
    expect(target.effectiveSessionId).toBe('main');
    act(() => useAgentCanvasStore.getState().switchToTab(originalPane.id, 'primary'));
    render();
    expect(target.effectiveSessionId).toBe('main');
  });

  it('invalidates a pending send immediately, before React re-renders', () => {
    openChild('a');
    act(() => target.selectTargetSession('a'));
    const pendingSendIsCurrent = target.isTargetCurrent;
    setSession('a', { continuationPolicy: 'fresh_only' });
    expect(pendingSendIsCurrent('a')).toBe(false);
    render();
    expect(target.effectiveSessionId).toBe('main');
    expect(target.showSwitcher).toBe(false);
    setSession('a', { continuationPolicy: 'reusable' });
    render();
    expect(target.showSwitcher).toBe(true);
    expect(target.effectiveSessionId).toBe('main');
  });

  it('shows only an eligible main target for review detail views', () => {
    openChild('a', 'review-check');
    expect(target.showSwitcher).toBe(false);
    act(() => target.selectTargetSession('a'));
    expect(target.effectiveSessionId).toBe('main');
  });

  it('waits for child metadata and never automatically selects the hydrated child', () => {
    setSession('a', { continuationPolicy: undefined });
    openChild('a');
    expect(target.showSwitcher).toBe(false);
    setSession('a', { continuationPolicy: 'reusable' });
    render();
    expect(target.showSwitcher).toBe(true);
    expect(target.effectiveSessionId).toBe('main');
  });
});
