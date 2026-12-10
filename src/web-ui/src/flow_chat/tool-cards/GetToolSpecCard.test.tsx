import React from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';

import { GetToolSpecCard } from './GetToolSpecCard';
import type { FlowToolItem, ToolCardConfig } from '../types/flow-chat';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('react-i18next', async () => {
  const { createTestI18nT } = await import('@/test/i18nTestUtils');
  return {
    initReactI18next: {
      type: '3rdParty',
      init: vi.fn(),
    },
    useTranslation: () => ({
      t: createTestI18nT('flow-chat'),
    }),
  };
});

const config: ToolCardConfig = {
  toolName: 'GetToolSpec',
  displayName: 'Read Tool Spec',
  icon: 'SPEC',
  requiresConfirmation: false,
  resultDisplayType: 'detailed',
  description: 'Read usage instructions and schema for a deferred tool',
  displayMode: 'compact',
};

function buildDetailItem(): FlowToolItem {
  return {
    id: 'tool-spec-1',
    type: 'tool',
    toolName: 'GetToolSpec',
    status: 'completed',
    timestamp: Date.now(),
    toolCall: {
      id: 'call-spec-1',
      input: {
        tool_name: 'Worktree',
      },
    },
    toolResult: {
      success: true,
      result: {
        tool_name: 'Worktree',
        description: 'Inspect and operate on the Git repository.',
        input_schema: {
          type: 'object',
          properties: {
            command: {
              type: 'string',
            },
          },
        },
      },
    },
  };
}

function buildAlreadyLoadedItem(): FlowToolItem {
  return {
    id: 'tool-spec-2',
    type: 'tool',
    toolName: 'GetToolSpec',
    status: 'completed',
    timestamp: Date.now(),
    toolCall: {
      id: 'call-spec-2',
      input: {
        tool_name: 'WebFetch',
      },
    },
    toolResult: {
      success: true,
      result: {
        tool_name: 'WebFetch',
        already_loaded: true,
      },
    },
  };
}

describe('GetToolSpecCard', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      pretendToBeVisual: true,
      url: 'http://localhost',
    });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('CustomEvent', dom.window.CustomEvent);
    vi.stubGlobal('ResizeObserver', class {
      observe = vi.fn();
      disconnect = vi.fn();
    });

    container = dom.window.document.getElementById('root') as HTMLDivElement;
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    vi.unstubAllGlobals();
    dom.window.close();
  });

  function renderSummary(input: unknown, result?: unknown, resultForAssistant?: string) {
    const item: FlowToolItem = {
      id: 'spec', type: 'tool', toolName: 'GetToolSpec', timestamp: 1,
      status: result === undefined ? 'running' : 'completed',
      toolCall: { id: 'spec', input },
      toolResult: result === undefined ? undefined : { success: true, result, resultForAssistant },
    };
    act(() => root.render(<GetToolSpecCard toolItem={item} config={config} />));
    return container.querySelector('[data-openbitfun-part="summary"]')?.textContent;
  }

  it('keeps the requested names and order while running and when only some specs are found', () => {
    const input = { names: ['MissingTool', 'Edit', 'Read', 'Edit'] };
    expect(renderSummary(input)).toBe('MissingTool, Edit, Read');
    expect(renderSummary(input, { tools: [{ name: 'Edit' }, { name: 'Read' }], missing: ['MissingTool'] }))
      .toBe('MissingTool, Edit, Read');
  });

  it.each([
    [{ name: 'Read' }, 'Read'],
    [{ toolName: 'Write' }, 'Write'],
    [{ tool_names: ['Grep', 'Glob'] }, 'Grep, Glob'],
    [{ toolNames: ['Glob', 'LS'] }, 'Glob, LS'],
  ] as const)('reads a single or batch request without a result: %j', (input, expected) => {
    expect(renderSummary(input)).toBe(expected);
  });

  it('recovers targets from native result-only events and JSON history without exposing the schema', () => {
    const receipt = {
      tools: [{ name: 'Edit', parameters: { properties: { name: 'not-a-tool' } } }, { name: 'Read' }],
      missing: ['NotInstalled'],
    };
    const json = JSON.stringify(receipt);
    for (const result of [receipt, json, { output: json }]) {
      expect(renderSummary({}, result)).toBe('Edit, Read, NotInstalled');
    }
    expect(renderSummary({}, null, json)).toBe('Edit, Read, NotInstalled');
    expect(renderSummary({}, { tools: [], missing: ['NotInstalled'] })).toBe('NotInstalled');
  });

  it('leaves only the action when neither arguments nor result identify a tool', () => {
    expect(renderSummary({}, 'GetToolSpec requires at least one tool name')).toBeUndefined();
    expect(container.textContent).toContain('Read tool documentation');
    expect(container.textContent).not.toContain('Unknown tool');
  });

  it('renders a compact summary without expanded detail affordance', () => {
    act(() => {
      root.render(
        <GetToolSpecCard
          toolItem={buildDetailItem()}
          config={config}
        />,
      );
    });

    expect(container.textContent).toContain('Read tool documentation');
    expect(container.textContent).toContain('Worktree');
    expect(container.textContent).not.toContain('Inspect and operate on the Git repository.');
    expect(container.textContent).not.toContain('"command"');

    const card = container.querySelector(
      '[data-openbitfun-component="flow-chat-tool-card"][data-openbitfun-part="surface"][data-openbitfun-attention="ambient"]',
    );
    expect(card).not.toBeNull();
    expect(card?.getAttribute('data-openbitfun-interactive')).toBe('false');
  });

  it('shows already-loaded summary without expanded detail affordance', () => {
    act(() => {
      root.render(
        <GetToolSpecCard
          toolItem={buildAlreadyLoadedItem()}
          config={config}
        />,
      );
    });

    expect(container.textContent).toContain('Read tool documentation: WebFetch');
    expect(container.textContent).not.toContain('already loaded');
    const card = container.querySelector(
      '[data-openbitfun-component="flow-chat-tool-card"][data-openbitfun-part="surface"][data-openbitfun-attention="ambient"]',
    );
    expect(card?.getAttribute('data-openbitfun-interactive')).toBe('false');
  });
});
