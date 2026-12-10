// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createVisibleTurnFrame } from '@/flow_chat/components/modern/flowChatVisibleTurns';
import { readFlowChatViewportGeometry } from '@/flow_chat/components/modern/flowChatViewportGeometry';

beforeEach(() => { vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] }); });
afterEach(() => { vi.useRealTimers(); });

function transcript() {
  const scroller = document.createElement('div');
  const rect = (top: number, bottom: number) => ({ top, bottom }) as DOMRect;
  scroller.getBoundingClientRect = vi.fn(() => rect(0, 100));
  const addRow = (turnId: string, top: number, bottom: number) => {
    const row = document.createElement('div');
    row.className = 'virtual-item-wrapper';
    row.dataset.turnId = turnId;
    row.dataset.itemType = 'model-round'; // user header may already be unmounted
    row.getBoundingClientRect = vi.fn(() => rect(top - scroller.scrollTop, bottom - scroller.scrollTop));
    scroller.append(row);
    return row;
  };
  const rows = [addRow('older', -100, 0), addRow('a', 0, 60), addRow('a', 60, 100), addRow('b', 100, 190)];
  const publish = vi.fn();
  return { scroller, rows, publish, ...createVisibleTurnFrame(() => scroller, publish) };
}

it('shares the latest scroll read with the rail without measuring rows again at paint', () => {
  const { scroller, rows, publish, schedule } = transcript();
  schedule(); // an earlier layout requested a read
  schedule(readFlowChatViewportGeometry(scroller));
  scroller.scrollTop = 25;
  schedule(readFlowChatViewportGeometry(scroller));
  expect(publish).not.toHaveBeenCalled();
  vi.advanceTimersToNextFrame();
  expect(publish.mock.calls).toEqual([[['a', 'b']]]);
  for (const row of rows) expect(row.getBoundingClientRect).toHaveBeenCalledTimes(2);
});

it('remeasures after a same-offset content commit or a scroll correction before paint', () => {
  const { scroller, rows, publish, schedule, cancel } = transcript();
  schedule(readFlowChatViewportGeometry(scroller));
  rows[1].dataset.turnId = rows[2].dataset.turnId = 'replacement';
  schedule(); // commit at exactly the same scrollTop
  vi.advanceTimersToNextFrame();
  expect(publish).toHaveBeenLastCalledWith(['replacement']);

  schedule(readFlowChatViewportGeometry(scroller));
  scroller.scrollTop = 100;
  vi.advanceTimersToNextFrame();
  expect(publish).toHaveBeenLastCalledWith(['b']);
  schedule();
  cancel();
  vi.advanceTimersToNextFrame();
  expect(publish).toHaveBeenCalledTimes(2);
});
