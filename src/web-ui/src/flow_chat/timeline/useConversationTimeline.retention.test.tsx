// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { VirtualItem } from '../types/flow-chat-projection';
import { ConversationViewScopeContext } from '../contexts/conversationViewScope';
import { clearFlowChatReaderStates, type FlowChatReaderState } from './readerState';
import { retainedTranscriptRowSizes } from './retainedViewMemory';
import { retainedTimelineProjections, useConversationTimeline } from './useConversationTimeline';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const volatile = vi.hoisted(() => ({}));
vi.mock('@/infrastructure/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('./useHostQueueTimeline', () => ({ useHostQueueTimeline: (items: VirtualItem[]) => items }));
vi.mock('../components/modern/FlowChatContext', () => ({ useFlowChatVolatileContext: () => volatile }));

function transcript(id: string): VirtualItem[] {
  return Array.from({ length: 6 }, (_, index) => ({
    type: 'model-round', turnId: `${id}-${index}`, isLastRound: true, isTurnComplete: true,
    data: { id: `${id}-round-${index}`, index: 0, isStreaming: false, items: [
      { id: `${id}-text-${index}`, type: 'text', content: `${id} answer ${index}`, isMarkdown: true, isStreaming: false, timestamp: index },
    ] },
  }) as unknown as VirtualItem);
}

let root: Root, host: HTMLDivElement;
const projected = new Map<string, VirtualItem[]>();
function Transcript({ sessionId, sources }: { sessionId: string; sources: VirtualItem[] }) {
  projected.set(sessionId, useConversationTimeline(sources, sessionId, 'main').items);
  return null;
}
const sources = new Map<string, VirtualItem[]>();
// The list keys its subtree by session, so every switch is a remount.
const open = (id: string) => {
  if (!sources.has(id)) sources.set(id, transcript(id));
  act(() => root.render(<Transcript key={id} sessionId={id} sources={sources.get(id)!} />));
  return projected.get(id)!;
};

beforeEach(() => {
  clearFlowChatReaderStates();
  retainedTimelineProjections.clear();
  retainedTranscriptRowSizes.clear();
  sources.clear(); projected.clear();
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

it('reopens a recently left session with the rows its projection already built', () => {
  const first = open('a');
  open('b');
  expect(retainedTimelineProjections.size).toBe(1);
  const reopened = open('a');
  // Claimed while shown, so only the session just left is retained.
  expect(retainedTimelineProjections.size).toBe(1);
  expect(reopened).toHaveLength(first.length);
  reopened.forEach((item, index) => expect(item).toBe(first[index]));
});

it('builds a fresh projection for a session left too long ago', () => {
  const first = open('a');
  for (const id of ['b', 'c', 'd', 'e']) open(id);
  expect(retainedTimelineProjections.size).toBe(3);
  const reopened = open('a');
  expect(reopened).toHaveLength(first.length);
  expect(reopened[0]).not.toBe(first[0]);
  expect(reopened.map(item => item.turnId)).toEqual(first.map(item => item.turnId));
});

it('isolates timeline readers and retained geometry memory across viewIds for the same surface and session', () => {
  const sharedSources = transcript('shared-session');
  const readers = new Map<string, FlowChatReaderState>();

  function ScopedView({ viewId }: { viewId: string }) {
    const { reader } = useConversationTimeline(sharedSources, 'shared-session', 'main');
    readers.set(viewId, reader);
    return null;
  }

  const renderViews = (mountChief: boolean) => {
    act(() => root.render(<>
      <ConversationViewScopeContext.Provider value={{
        surfaceId: 'local', sessionId: 'shared-session', viewId: 'main', presentation: 'standard',
      }}>
        <ScopedView viewId="main" />
      </ConversationViewScopeContext.Provider>
      {mountChief && (
        <ConversationViewScopeContext.Provider value={{
          surfaceId: 'local', sessionId: 'shared-session', viewId: 'super-agent-chief', presentation: 'compact',
        }}>
          <ScopedView viewId="super-agent-chief" />
        </ConversationViewScopeContext.Provider>
      )}
    </>));
  };

  renderViews(true);
  const mainReader = readers.get('main')!;
  const chiefReader = readers.get('super-agent-chief')!;

  expect(mainReader).toBeDefined();
  expect(chiefReader).toBeDefined();
  expect(mainReader).not.toBe(chiefReader);

  // Mutating pinned rows / group holds on chief must not leak into main.
  const mainRevisionBefore = mainReader.getProjectionRevision();
  chiefReader.setPinnedRows(new Set(['row-1']));
  const releaseChiefHold = chiefReader.holdGroup('group-1', 'reader');

  expect(chiefReader.isRowPinned('row-1')).toBe(true);
  expect(chiefReader.isGroupHeld('group-1')).toBe(true);
  expect(mainReader.isRowPinned('row-1')).toBe(false);
  expect(mainReader.isGroupHeld('group-1')).toBe(false);
  expect(mainReader.getProjectionRevision()).toBe(mainRevisionBefore);

  // Retained row sizes keyed by reader stay strictly isolated per viewId.
  retainedTranscriptRowSizes.put(mainReader, { sizes: new Map([['row-1', 120]]), widthPx: 800 });
  retainedTranscriptRowSizes.put(chiefReader, { sizes: new Map([['row-1', 260]]), widthPx: 420 });
  expect(retainedTranscriptRowSizes.peek(mainReader)?.sizes.get('row-1')).toBe(120);
  expect(retainedTranscriptRowSizes.peek(chiefReader)?.sizes.get('row-1')).toBe(260);

  // Unmounting chief (and clearing its pinned rows/holds) leaves main untouched.
  mainReader.setPinnedRows(new Set(['main-row']));
  const releaseMainHold = mainReader.holdGroup('main-group', 'reader');
  releaseChiefHold();
  chiefReader.setPinnedRows(new Set());
  renderViews(false);

  expect(mainReader.isRowPinned('main-row')).toBe(true);
  expect(mainReader.isGroupHeld('main-group')).toBe(true);
  expect(retainedTimelineProjections.peek(chiefReader)).toBeDefined();
  expect(retainedTimelineProjections.peek(mainReader)).toBeUndefined();
  releaseMainHold();
});
