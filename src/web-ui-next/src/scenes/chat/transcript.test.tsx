import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonSdk } from '@/daemon-sdk';
import type { NormalizedChatItem } from '@/domains/contracts/chat';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import { useChatInteractionStore } from '@/domains/stores/chatInteractionStore';
import { RewindConfirmDialog } from './RewindConfirmDialog';
import { VirtualMessageList } from './VirtualMessageList';
import { ToolCallCard } from './ToolCallCard';
import { specDetails } from './toolPresentation';

vi.mock('@tanstack/react-virtual', () => ({ useVirtualizer: (opts: { count: number; getItemKey(index: number): string }) => ({
  getVirtualItems: () => Array.from({ length: opts.count }, (_, index) => ({ index, start: index * 80, key: opts.getItemKey(index) })),
  getTotalSize: () => opts.count * 80, measureElement: () => {}, scrollToIndex: () => {},
}) }));

const sid = 's', tid = 't';
const tool = (id: string, name: string, extra: Partial<NormalizedChatItem> = {}): NormalizedChatItem => ({
  itemId: id, toolCallId: id, turnId: tid, roundId: 'r', kind: 'tool_call', status: 'completed', toolName: name, text: '', createdAt: 0, updatedAt: 1, ...extra,
});
function seed(items: NormalizedChatItem[]) {
  const s = useChatStreamStore.getState();
  s.ensureTurn({ sessionId: sid, turnId: tid, userText: 'prompt' });
  s.ensureRound(sid, tid, 'r');
  useChatStreamStore.setState(state => ({
    roundsById: { r: { ...state.roundsById.r!, itemIds: items.map(i => i.itemId) } },
    itemsById: { ...state.itemsById, ...Object.fromEntries(items.map(i => [i.itemId, i])) },
  }));
  s.setTurnStatus(sid, tid, 'completed');
}

describe('flagship transcript', () => {
  let host: HTMLDivElement, root: Root;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useChatStreamStore.getState().resetAll(); useChatInteractionStore.getState().resetAll();
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  const draw = (node: ReactNode) => act(() => root.render(node));

  it('anchors thinking outside the shared message column; toggling does not replace or indent the reply', () => {
    seed([tool('why', '', { kind: 'thinking', text: 'trace' }), tool('a', '', { kind: 'assistant_text', text: 'answer' }),
      tool('b', '', { kind: 'assistant_text', text: 'plain' })]);
    draw(<VirtualMessageList sessionId={sid} />);
    const button = host.querySelector<HTMLButtonElement>('button[aria-controls]')!;
    const body = [...host.querySelectorAll('p')].find(p => p.textContent === 'answer')!;
    const glyph = button.querySelector('svg')!;
    expect(glyph.classList.contains('absolute')).toBe(true);
    expect(glyph.classList.contains('[inset-inline-end:100%]')).toBe(true);
    expect(host.querySelector('[data-thinking-row]')?.nextElementSibling).toBe(body.closest('[data-reply-body]'));
    expect(host.querySelector('[data-thinking-row]')?.className).not.toMatch(/\b(?:pl-|ml-|flex\b)/);
    expect(document.getElementById(button.getAttribute('aria-controls')!)?.contains(body)).toBe(false);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    act(() => button.click());
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(button.getAttribute('aria-controls')!)?.getAttribute('aria-hidden')).toBe('false');
    act(() => button.click());
    expect(body.isConnected).toBe(true);
  });
  it('auto-summarizes one terminal edge without closing a reopened transcript or losing the reply', () => {
    seed([tool('why', '', { kind:'thinking', text:'核对事实' }), tool('a','',{ kind:'assistant_text', text:'answer' })]);
    const setThought = (status: 'streaming' | 'completed', text: string) => act(() => useChatStreamStore.setState(s => ({
      itemsById:{ ...s.itemsById, why:{ ...s.itemsById.why!, status, text } },
    })));
    setThought('streaming','核对事实');
    draw(<VirtualMessageList sessionId={sid} />);
    const toggle=host.querySelector<HTMLButtonElement>('[data-thinking-row] button')!;
    const body=host.querySelector('[data-reply-body]');
    act(()=>toggle.click());
    setThought('streaming','继续核对');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    setThought('completed','核对完成');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    act(()=>toggle.click());
    setThought('completed','更新说明');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('[data-reply-body]')).toBe(body);
  });
  it('collapses consecutive read-only calls, ignores :ptc: pseudo-items and never groups across a mutation or text', () => {
    seed([tool('read', 'Read'), tool('spec', 'CallDeferredTool', { toolInput: { name: 'GetToolSpec', arguments: { names: ['Edit', 'Write'] } } }),
      tool('bad', 'Grep', { status: 'failed' }), tool('run', 'RunCode', { status: 'failed' }),
      tool('child', 'ExecCommand', { toolCallId: 'run:ptc:2', status: 'failed' }),
      tool('ls', 'Ls'), tool('gap', '', { kind: 'assistant_text', text: 'pause' }), tool('glob', 'Glob')]);
    draw(<VirtualMessageList sessionId={sid} />);
    const group = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('3 次探索与执行'))!;
    expect(group.textContent).toContain('1 次失败');
    expect(host.querySelectorAll('[data-tool]')).toHaveLength(3);
    expect(host.querySelectorAll('[aria-label="执行失败"]')).toHaveLength(1);
    act(() => group.click());
    expect([...host.querySelectorAll('[data-tool]')].map(n => n.getAttribute('data-tool'))).toEqual(['Read', 'GetToolSpec', 'Grep', 'RunCode', 'Ls', 'Glob']);
    expect(host.textContent).toContain('Edit · Write');
    expect(host.querySelectorAll('[aria-label="执行失败"]')).toHaveLength(2);
  });
  it('shows all requested names, schema property names and missing tools without losing the legacy singular schema', () => {
    const result = { tools: [{ name: 'Edit', parameters: { properties: { path: {}, old_string: {}, new_string: {} } } }], missing: ['Nope'] };
    draw(<ToolCallCard item={tool('x', 'GetToolSpec', { toolInput: { names: ['Edit', 'Read', 'Nope'] }, toolOutput: { output: JSON.stringify(result) } })} />);
    act(() => host.querySelector('button')!.click());
    expect(host.textContent).toContain('Edit · Read · Nope');
    expect(host.textContent).toContain('path · old_string · new_string');
    expect(host.textContent).toContain('未找到：Nope');
    expect(specDetails({}, { tool_name: 'Legacy', input_schema: { properties: { a: {} } } }).tools[0]?.parameters).toEqual(['a']);
  });
  it.each([
    { name: 'RunCode', input: { code: 'return 42' }, output: { output: '42' }, expected: ['return 42', '42'] },
    { name: 'ExecCommand', input: { command: 'check', workdir: '/repo' }, output: { stdout: 'out', stderr: 'err', exit_code: 7 }, expected: ['check', 'out', 'err', 'exit 7'] },
    { name: 'AgentSpawn', input: { prompt: 'verify' }, output: { subagent: 'Verifier', status: 'running', tool_calls: 4, progress: { roundIndex: 2, percentage: 30 } }, expected: ['Verifier', 'running', '轮次 2', '工具调用 4 次'] },
    { name: 'TodoWrite', input: { todos: [{ content: 'first', status: 'completed' }, { content: 'next', status: 'in_progress' }] }, output: {}, expected: ['1/2', 'first', 'next'] },
  ])('renders semantic $name detail rather than a generic JSON dump', ({ name, input, output, expected }) => {
    draw(<ToolCallCard item={tool('test', name, { toolInput: input, toolOutput: output })} />);
    act(() => host.querySelector('button')!.click());
    for (const t of expected) expect(host.textContent).toContain(t);
  });
  it('uses UnifiedDiffViewer on Edit and created Write; never labels an overwrite without a baseline as all added', () => {
    const show = (name: string, input: Record<string, unknown>, output: unknown) =>
      draw(<ToolCallCard item={tool('change', name, { toolInput: input, toolOutput: output })} />);
    show('Edit', { path: 'a', old_string: 'before', new_string: 'after' }, { diff: '@@ -4 +4 @@\n-before\n+after' });
    act(() => host.querySelector('button')!.click());
    expect(host.querySelector('[data-diff-kind="del"]')?.textContent).toContain('4');
    show('Write', { path: 'a', content: 'new\nfile' }, { created: true });
    expect(host.querySelectorAll('[data-diff-kind="add"]')).toHaveLength(2);
    show('Write', { path: 'a', content: 'overwritten' }, { created: false });
    expect(host.querySelector('[data-diff-kind="add"]')).toBeNull();
    expect(host.textContent).toContain('未返回原文或 Diff');
  });
  it('never calls rewind after the selected checkpoint expires or a new turn starts', () => {
    seed([]);
    const cp = { sessionId: sid, checkpointId: 'c', turnId: tid, turnIndex: 4, boundary: 'before_turn' as const, quality: 'exact' as const, checkpointCommit: 'test', capturedAtMs: 0 };
    useChatStreamStore.getState().setSessionCheckpoints(sid, [cp], true);
    useChatInteractionStore.getState().openRewindDialog({ sessionId: sid, turnId: tid, targetTurnIndex: 4, checkpointId: 'c', workspacePath: '/r', canRestoreFiles: true, canRewindConversation: true });
    const rpc = vi.spyOn(daemonSdk.chat, 'rewindToTurn');
    draw(<RewindConfirmDialog sessionId={sid} workspacePath="/r" />);
    const confirm = [...document.querySelectorAll('button')].find(b => b.textContent === '确认回退')!;
    expect(confirm.disabled).toBe(false);
    act(() => useChatStreamStore.getState().setSessionPhase(sid, 'streaming'));
    expect(confirm.disabled).toBe(true);
    act(() => { useChatStreamStore.getState().setSessionPhase(sid, 'idle'); useChatStreamStore.getState().setSessionCheckpoints(sid, []); confirm.click(); });
    expect(rpc).not.toHaveBeenCalled();
  });
});
