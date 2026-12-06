// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MermaidBlock } from './MermaidBlock';
import { ArchitectureBlock } from './ArchitectureBlock';
const renderDiagram = vi.hoisted(() => vi.fn());
vi.mock('@/tools/mermaid-editor/services/MermaidService', () => ({ MermaidService: { getInstance: () => ({ renderDiagram }) } }));
vi.mock('@/infrastructure/i18n', () => {
  const t = (key: string) => key;
  return { useI18n: () => ({ t }) };
});
vi.mock('@/infrastructure/appearance/adapters/MermaidAppearanceAdapter', () => ({ mermaidAppearanceAdapter: { getRevision: () => 0, subscribe: () => () => {} } }));
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers(); renderDiagram.mockReset().mockResolvedValue('<svg><text>diagram</text></svg>');
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); });
const render = async (code: string, isStreaming = false) => {
  await act(async () => root.render(<MermaidBlock code={code} isStreaming={isStreaming} />));
  await act(async () => vi.advanceTimersByTimeAsync(201));
};
it.each(['block-beta\ncolumns 2\na b', 'flowchart LR\nA-->B'])('delegates completed %s syntax to the rendering service', async code => {
  await render(code);
  expect(renderDiagram).toHaveBeenCalledWith(code);
  expect(host.querySelector('svg')).not.toBeNull();
  expect(host.querySelector('[data-testid="mermaid-viewport"]')).not.toBeNull();
  expect(host.querySelector('button[aria-label="mermaidBlock.zoomIn"]')).not.toBeNull();
  expect(host.querySelector('button[aria-label="mermaidBlock.zoomOut"]')).not.toBeNull();
  expect(host.querySelector('button[aria-label="mermaidBlock.reset"]')).not.toBeNull();
  expect(host.querySelector('button[aria-label="mermaidBlock.fullscreen"]')).not.toBeNull();
  expect(host.textContent).not.toContain('mermaidBlock.codeIncomplete');
});
it('reports the actual parser failure for completed invalid syntax', async () => {
  renderDiagram.mockRejectedValue(new Error('Unknown diagram type'));
  await render('not-a-diagram');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Unknown diagram type');
  expect(host.querySelector('code')?.textContent).toBe('not-a-diagram');
  expect(host.textContent).not.toContain('mermaidBlock.codeIncomplete');
});
it('waits during a streaming fence and parses when the stream completes', async () => {
  await render('block-be', true);
  expect(renderDiagram).not.toHaveBeenCalled();
  expect(host.querySelector('[data-openbitfun-part="streaming"]')).not.toBeNull();
  await render('block-beta\ncolumns 1\nc');
  expect(renderDiagram).toHaveBeenCalledOnce();
  expect(host.querySelector('svg')).not.toBeNull();
});
it('ignores a late render after the block starts streaming newer content', async () => {
  let finish!: (svg: string) => void;
  renderDiagram.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  await render('flowchart LR\nC-->D');
  await render('sequenceDiagram\nparticipant', true);
  await act(async () => finish('<svg><text>obsolete</text></svg>'));
  expect(host.querySelector('svg')).toBeNull();
  expect(host.querySelector('[data-openbitfun-part="streaming"]')).not.toBeNull();
});

const WIDE_ARCH_TREE = `
flowchart LR
  Root["设置中心<br/>3大类 · 12项"]
  Root --> G1["常规设置"]
  Root --> G2["模型配置"]
  Root --> G3["工具扩展"]
  G1 --> A1["外观主题"]
  G1 --> A2["语言地区"]
  G1 --> A3["字体大小"]
  G1 --> A4["快捷键"]
  G2 --> B1["默认模型"]
  G2 --> B2["推理深度"]
  G2 --> B3["上下文"]
  G2 --> B4["供应商"]
  G3 --> C1["MCP 服务"]
  G3 --> C2["内置技能"]
  G3 --> C3["自动化"]
  G3 --> C4["设备控制"]
`;

it('auto-upgrades wide hierarchical Mermaid trees to Bento cards and lets users switch back to raw diagram', async () => {
  await render(WIDE_ARCH_TREE);
  // Bento view renders immediately without invoking Mermaid SVG rendering
  expect(renderDiagram).not.toHaveBeenCalled();
  expect(host.querySelector('[data-testid="arch-bento-view"]')).not.toBeNull();
  expect(host.textContent).toContain('设置中心');
  expect(host.textContent).toContain('常规设置');
  expect(host.textContent).toContain('MCP 服务');

  // Category filter pill narrows visible cards to selected group
  const filterTab = Array.from(host.querySelectorAll('button[role="tab"]')).find(btn =>
    btn.textContent?.includes('模型配置'),
  );
  expect(filterTab).toBeDefined();
  await act(async () => {
    filterTab!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(host.querySelectorAll('.arch-bento__card')).toHaveLength(1);
  expect(host.textContent).toContain('默认模型');

  // Switching to Diagram view triggers MermaidService on demand
  const diagramBtn = Array.from(host.querySelectorAll('button')).find(btn =>
    btn.textContent?.includes('mermaidBlock.viewDiagram'),
  );
  expect(diagramBtn).toBeDefined();
  await act(async () => {
    diagramBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await act(async () => vi.advanceTimersByTimeAsync(201));
  expect(renderDiagram).toHaveBeenCalledOnce();
  expect(host.querySelector('[data-testid="mermaid-viewport"]')).not.toBeNull();
});

it('does not hijack ordinary chat scroll on inline MermaidViewport unless Ctrl is held', async () => {
  await render('flowchart LR\nA-->B');
  const surface = host.querySelector('.mermaid-viewport__surface') as HTMLDivElement;
  expect(surface).not.toBeNull();

  const plainWheel = new WheelEvent('wheel', { deltaY: 120, cancelable: true });
  await act(async () => { surface.dispatchEvent(plainWheel); });
  expect(plainWheel.defaultPrevented).toBe(false);

  const ctrlWheel = new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, cancelable: true });
  await act(async () => { surface.dispatchEvent(ctrlWheel); });
  expect(ctrlWheel.defaultPrevented).toBe(true);
});

it('renders native arch fenced specs incrementally while streaming', async () => {
  const partialArch = '设置中心 | 2 大类\n  外观\n    主题\n    字体';
  await act(async () => root.render(<ArchitectureBlock code={partialArch} isStreaming={true} />));
  expect(host.querySelector('[data-testid="arch-bento-view"]')).not.toBeNull();
  expect(host.querySelector('.arch-bento__streaming-dot')).not.toBeNull();
  expect(host.textContent).toContain('设置中心');
  expect(host.textContent).toContain('主题');
});
