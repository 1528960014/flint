// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Terminal } from '@xterm/xterm';
import { TerminalResizeDebouncer } from './TerminalResizeDebouncer';

function createMockTerminal(cols = 80, rows = 24, bufferLength = 500) {
  const term = {
    cols,
    rows,
    buffer: {
      normal: { length: bufferLength },
    },
  };
  return term as unknown as Terminal & { cols: number; rows: number };
}

describe('TerminalResizeDebouncer', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('cancels pending debounced X resize when size returns to current dimensions', () => {
    vi.useFakeTimers();
    const terminal = createMockTerminal(80, 24, 500);
    const xtermResizes: Array<[number, number]> = [];
    const backendResizes: Array<[number, number]> = [];

    const debouncer = new TerminalResizeDebouncer({
      getTerminal: () => terminal,
      isVisible: () => true,
      onXtermResize: (cols, rows) => {
        terminal.cols = cols;
        terminal.rows = rows;
        xtermResizes.push([cols, rows]);
        return true;
      },
      onBackendResize: (cols, rows) => {
        backendResizes.push([cols, rows]);
      },
    });

    // Resize wider (debounced because buffer >= 200), then immediately return to 80x24.
    debouncer.resize(120, 24);
    debouncer.resize(80, 24);

    vi.advanceTimersByTime(300);

    expect(xtermResizes).toEqual([]);
    expect(backendResizes).toEqual([]);
    debouncer.dispose();
  });

  it('uses the latest row count when a row-only resize follows a pending X-axis resize', () => {
    vi.useFakeTimers();
    const terminal = createMockTerminal(80, 24, 500);
    const xtermResizes: Array<[number, number]> = [];
    const backendResizes: Array<[number, number]> = [];

    const debouncer = new TerminalResizeDebouncer({
      getTerminal: () => terminal,
      isVisible: () => true,
      onXtermResize: (cols, rows) => {
        terminal.cols = cols;
        terminal.rows = rows;
        xtermResizes.push([cols, rows]);
        return true;
      },
      onBackendResize: (cols, rows) => {
        backendResizes.push([cols, rows]);
      },
    });

    debouncer.resize(110, 24);
    debouncer.resize(110, 40);

    vi.advanceTimersByTime(200);

    expect(xtermResizes.at(-1)).toEqual([110, 40]);
    expect(backendResizes.at(-1)).toEqual([110, 40]);
    debouncer.dispose();
  });
});
