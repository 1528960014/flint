// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowToolItem } from '../../types/flow-chat';
import { collectChangedFilesFromItems, TurnChangedFilesBar } from './TurnChangedFilesBar';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function makeEditTool(
  id: string,
  toolName: string,
  filePath: string,
  added?: number,
  removed?: number,
  inputExtra: Record<string, unknown> = {},
): FlowToolItem {
  return {
    id,
    type: 'tool',
    status: 'completed',
    timestamp: Date.now(),
    toolName,
    toolCall: {
      id: `call-${id}`,
      input: {
        file_path: filePath,
        ...inputExtra,
      },
    },
    toolResult:
      added !== undefined || removed !== undefined
        ? {
            success: true,
            result: { linesAdded: added ?? 0, linesRemoved: removed ?? 0 },
          }
        : { success: true, result: {} },
  } as unknown as FlowToolItem;
}

describe('TurnChangedFilesBar', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('aggregates changed files and diff stats across file-edit tools while ignoring read-only tools', () => {
    const items = [
      makeEditTool('1', 'Read', 'src/ignored.ts'),
      makeEditTool('2', 'Edit', 'src/web-ui/src/App.tsx', 30, 12),
      makeEditTool('3', 'Edit', 'src/web-ui/src/App.tsx', 23, 34),
      makeEditTool('4', 'write_file', 'src/web-ui/src/NewFile.ts', undefined, undefined, {
        content: 'line1\nline2\nline3',
      }),
    ];

    const files = collectChangedFilesFromItems(items);
    expect(files).toEqual([
      { path: 'src/web-ui/src/App.tsx', fileName: 'App.tsx', added: 53, removed: 46 },
      { path: 'src/web-ui/src/NewFile.ts', fileName: 'NewFile.ts', added: 3, removed: 0 },
    ]);
  });

  it('renders clickable file-change chips and forwards file open requests', () => {
    const onOpenFile = vi.fn();
    const items = [makeEditTool('1', 'Edit', 'src/components/Hero.tsx', 53, 46)];

    act(() => {
      root.render(<TurnChangedFilesBar items={items} onOpenFile={onOpenFile} />);
    });

    const chip = host.querySelector<HTMLButtonElement>('[data-openbitfun-part="chip"]')!;
    expect(chip).not.toBeNull();
    expect(chip.textContent).toContain('Hero.tsx');
    expect(chip.textContent).toContain('+53');
    expect(chip.textContent).toContain('-46');

    act(() => chip.click());
    expect(onOpenFile).toHaveBeenCalledWith('src/components/Hero.tsx', 'Hero.tsx');
  });
});
