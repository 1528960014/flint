import { describe, expect, it } from 'vitest';
import {
  countTerminalOutputLines,
  resolveTerminalOutputGuard,
  TERMINAL_OUTPUT_COLLAPSED_ROWS,
  TERMINAL_OUTPUT_LONG_LINE_THRESHOLD,
} from '../src/exec/terminalOutputGuard';

const lines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n');

describe('terminal output guard', () => {
  it('counts logical rows without treating a trailing newline as output', () => {
    expect(countTerminalOutputLines('')).toBe(0);
    expect(countTerminalOutputLines('\n')).toBe(0);
    expect(countTerminalOutputLines('one')).toBe(1);
    expect(countTerminalOutputLines('one\n')).toBe(1);
    expect(countTerminalOutputLines('one\r\ntwo\r\n')).toBe(2);
    expect(countTerminalOutputLines('one\r\ntwo')).toBe(2);
  });

  it('leaves threshold-length output fully visible', () => {
    expect(resolveTerminalOutputGuard(lines(TERMINAL_OUTPUT_LONG_LINE_THRESHOLD), false)).toEqual({
      lineCount: TERMINAL_OUTPUT_LONG_LINE_THRESHOLD,
      isLong: false,
      maxRows: TERMINAL_OUTPUT_LONG_LINE_THRESHOLD,
    });
  });

  it('collapses longer output to a tail preview until expanded', () => {
    const content = `${lines(TERMINAL_OUTPUT_LONG_LINE_THRESHOLD + 1)}\n`;
    expect(resolveTerminalOutputGuard(content, false)).toEqual({
      lineCount: TERMINAL_OUTPUT_LONG_LINE_THRESHOLD + 1,
      isLong: true,
      maxRows: TERMINAL_OUTPUT_COLLAPSED_ROWS,
    });
    expect(resolveTerminalOutputGuard(content, true)).toEqual({
      lineCount: TERMINAL_OUTPUT_LONG_LINE_THRESHOLD + 1,
      isLong: true,
      maxRows: undefined,
    });
  });
});
