// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { memoryApi, type MemoryEntry, type MemoryScopeFilter, type MemoryWorkbenchSnapshot } from './api';
import { MemoryScene, type MemorySceneProps } from './MemoryScene';

const project = { id: 'p1', kind: 'project', name: 'Project', rootPath: '/fixtures/project' } as const;
const assistant = { id: 'a1', kind: 'assistant', name: 'Assistant', rootPath: '/fixtures/assistant' } as const;
const projectContext = { workspacePath: project.rootPath, isAssistantWorkspace: false };
const context = { ...projectContext, assistantRoot: assistant.rootPath };
const sceneProps: MemorySceneProps = {
  workspacePath: project.rootPath, workspaceKind: 'project', assistantRoot: assistant.rootPath,
};

const date = '2026-01-01T00:00:00Z';
const globalNote: MemoryEntry = {
  id: 'g', scope: 'global', title: 'Response style', text: 'Use short sentences.', tags: [],
  durability: 'evergreen', pinned: false, createdAt: date, updatedAt: date, supersededBy: null, supersededAt: null,
};
const projectNote: MemoryEntry = {
  ...globalNote, id: 'p', scope: 'project', title: 'Release checklist', text: 'Review before merging.', tags: ['policy'],
};
const assistantNote: MemoryEntry = {
  ...globalNote, id: 'a', scope: 'assistant', title: 'Review notes', text: 'Summarize decisions.',
};
const notes = [globalNote, projectNote, assistantNote];

function snapshot(entries: MemoryEntry[], scope: MemoryScopeFilter = 'all'): MemoryWorkbenchSnapshot {
  return {
    generatedAt: date,
    entries: entries.filter(entry => scope === 'all' || scope === entry.scope),
    scopes: [...new Set(entries.map(entry => entry.scope))].map(id => {
      const scoped = entries.filter(entry => entry.scope === id);
      const evergreenCount = scoped.filter(entry => entry.durability === 'evergreen').length;
      return { id, entryCount: scoped.length, evergreenCount, episodicCount: scoped.length - evergreenCount };
    }),
  };
}

let container: HTMLDivElement;
let root: Root;

async function render(props: MemorySceneProps = sceneProps) {
  await act(async () => { root.render(<MemoryScene {...props} />); });
}

function element<T extends Element>(selector: string, within: ParentNode = container): T {
  const found = within.querySelector<T>(selector);
  if (!found) throw new Error(`Missing ${selector}`);
  return found;
}

// DialogContent portals outside the root container.
function dialog() { return element<HTMLElement>('[role="dialog"], [role="alertdialog"]', document.body); }
function card(id: string) { return element<HTMLElement>(`li:not([inert]) [data-entry-id="${id}"]`); }
function listedIds() { return [...container.querySelectorAll<HTMLElement>('li:not([inert]) [data-entry-id]')].map(li => li.dataset.entryId); }
function notice() { return element('[aria-live="polite"]').textContent; }

function button(name: string | RegExp, within: ParentNode = container) {
  const found = [...within.querySelectorAll('button')].find(node => {
    const label = node.getAttribute('aria-label') ?? node.textContent?.trim() ?? '';
    return typeof name === 'string' ? label === name : name.test(label);
  });
  if (!found) throw new Error(`Missing button: ${name}`);
  return found;
}

async function click(name: string | RegExp, within: ParentNode = container) {
  const target = button(name, within);
  await act(async () => { target.click(); });
}

type Field = HTMLSelectElement | HTMLInputElement | HTMLTextAreaElement;
function field(name: string, within: ParentNode = dialog()): Field {
  const label = [...within.querySelectorAll('label')].find(node => node.textContent?.trim().startsWith(name));
  const control = label?.control;
  if (control instanceof HTMLSelectElement || control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement) {
    return control;
  }
  throw new Error(`Missing field: ${name}`);
}

async function change(control: Field, value: string) {
  await act(async () => {
    if (control instanceof HTMLSelectElement) {
      control.value = value;
      control.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      // A direct assignment uses React's value tracker and can swallow the input event.
      const prototype = control instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(control, value);
      control.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useWorkspaceStore.getState().reset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  vi.spyOn(memoryApi, 'list').mockImplementation(async (request = {}) => snapshot(notes.filter(entry => {
    if (entry.scope === 'assistant') return request.isAssistantWorkspace || request.assistantRoot;
    if (entry.scope === 'project') return request.workspacePath && !request.isAssistantWorkspace;
    return true;
  }), request.scope));
  vi.spyOn(memoryApi, 'onUpdated').mockReturnValue(() => {});
  vi.spyOn(memoryApi, 'search').mockRejectedValue(new Error('Unexpected hybrid search'));
  vi.spyOn(memoryApi, 'remember').mockResolvedValue(projectNote);
  vi.spyOn(memoryApi, 'updateEntry').mockResolvedValue(projectNote);
  vi.spyOn(memoryApi, 'forgetEntry').mockResolvedValue(true);
  vi.spyOn(memoryApi, 'consolidate').mockResolvedValue({ changed: false, summary: '' });
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  useWorkspaceStore.getState().reset();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('MemoryScene', () => {
  it('reads each scope with its project and associated assistant, but does not carry that association into an assistant workspace', async () => {
    useWorkspaceStore.setState({
      workspacesById: { [project.id]: project, [assistant.id]: assistant },
      activeWorkspaceId: project.id, assistantWorkspaces: [assistant],
    });
    await render({});
    expect(memoryApi.list).toHaveBeenLastCalledWith({ ...projectContext, scope: 'all' }, expect.anything());
    expect(button(/^当前助理/).disabled).toBe(true);
    expect(listedIds()).toEqual(['g', 'p']);

    await change(field('关联助理', container), assistant.id);
    expect(memoryApi.list).toHaveBeenLastCalledWith({ ...context, scope: 'all' }, expect.anything());
    expect(listedIds()).toEqual(['g', 'p', 'a']);
    for (const [label, entry] of [[/^项目/, projectNote], [/^当前助理/, assistantNote], [/^全局/, globalNote]] as const) {
      await click(label);
      expect(memoryApi.list).toHaveBeenLastCalledWith({ ...context, scope: entry.scope }, expect.anything());
      expect(button(label).getAttribute('aria-pressed')).toBe('true');
      expect(listedIds()).toEqual([entry.id]);
    }

    await render({ workspaceId: assistant.id });
    expect(memoryApi.list).toHaveBeenLastCalledWith({
      workspacePath: assistant.rootPath, isAssistantWorkspace: true, scope: 'all',
    }, expect.anything());
    expect(button(/^项目/).disabled).toBe(true);
    expect(listedIds()).toEqual(['g', 'a']);
  });

  it('does not fall back to local memory for a remote or unresolved workspace', async () => {
    await render({ workspaceKind: 'remote', workspacePath: '/fixtures/remote' });
    expect(container.textContent).toContain('此远程工作区不支持记忆工作台');
    await render({ workspaceId: 'not-loaded' });
    expect(container.textContent).toContain('工作区上下文尚未就绪');
    expect(memoryApi.list).not.toHaveBeenCalled();
    expect(memoryApi.onUpdated).not.toHaveBeenCalled();
  });

  it('matches keywords locally across tags and text, then shows the hybrid hits for the same query', async () => {
    const query = 'POLICY review';
    vi.mocked(memoryApi.search).mockResolvedValue({
      query, hits: [{ entry: assistantNote, matchedBy: 'semantic', score: 0.8, semanticRank: 1, similarity: 0.8, ftsRank: null }],
      candidateCount: 3, embeddingModel: 'test-model', degraded: null,
    });
    await render();
    const mode = element<HTMLSelectElement>('[aria-label="检索方式"]');
    const input = element<HTMLInputElement>('[aria-label="检索记忆"]');
    await change(mode, 'keyword');
    await change(input, `  ${query}  `);
    await click('检索');
    expect(listedIds()).toEqual([projectNote.id]);
    expect(memoryApi.search).not.toHaveBeenCalled();

    await change(mode, 'hybrid');
    expect(memoryApi.search).toHaveBeenCalledTimes(1);
    expect(memoryApi.search).toHaveBeenCalledWith(expect.objectContaining({ ...context, scope: 'all', query }), expect.anything());
    expect(listedIds()).toEqual([assistantNote.id]);
    expect(card(assistantNote.id).textContent).toContain('语义命中');
    expect(container.textContent).toContain('test-model');

    await change(input, '');
    expect(listedIds()).toEqual(['g', 'p', 'a']);
    expect(memoryApi.search).toHaveBeenCalledTimes(1);
  });

  it('keeps a failed create draft open and retries it with the chosen scope, durability, pin and normalized tags', async () => {
    const saved: MemoryEntry = {
      ...assistantNote, id: 'new', title: 'Standup', text: 'Write a summary.', tags: ['team'], durability: 'episodic', pinned: true,
    };
    vi.mocked(memoryApi.remember).mockRejectedValueOnce(new Error('storage unavailable')).mockResolvedValueOnce(saved);
    await render();
    await click('新增记忆');
    expect(field('作用域').value).toBe('project');
    expect(button('保存记忆', dialog()).disabled).toBe(true);
    await change(field('作用域'), 'assistant');
    await change(field('保留方式'), 'episodic');
    await change(field('标题'), saved.title);
    await change(field('正文'), saved.text);
    await change(field('标签'), ' Team ');
    await click('添加标签', dialog());
    await act(async () => { field('置顶这条记忆').click(); });
    await click('保存记忆', dialog());

    expect(element('[role="alert"]', dialog()).textContent).toContain('storage unavailable');
    expect(field('标题').value).toBe(saved.title);
    expect(field('正文').value).toBe(saved.text);
    expect(button('移除标签：team', dialog()).textContent).toContain('#team');
    const request = {
      ...context, scope: 'assistant', title: saved.title, text: saved.text, tags: ['team'], durability: 'episodic', pinned: true,
    };
    vi.mocked(memoryApi.list).mockResolvedValueOnce(snapshot([...notes, saved]));
    await click('保存记忆', dialog());
    expect(vi.mocked(memoryApi.remember).mock.calls).toEqual([[request], [request]]);
    expect(memoryApi.updateEntry).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(card(saved.id).textContent).toContain(saved.text);
  });

  it('patches a body edit without dropping its custom title or creating a new version', async () => {
    const revised = { ...projectNote, text: 'Review before publishing.' };
    vi.mocked(memoryApi.updateEntry).mockResolvedValue(revised);
    await render();
    await click('编辑', card(projectNote.id));
    expect(field('作用域').disabled).toBe(true);
    await change(field('正文'), revised.text);
    vi.mocked(memoryApi.list).mockResolvedValueOnce(snapshot([revised]));
    await click('保存记忆', dialog());
    expect(memoryApi.updateEntry).toHaveBeenCalledWith({
      ...context, id: projectNote.id, patch: { title: projectNote.title, text: revised.text },
    });
    expect(memoryApi.remember).not.toHaveBeenCalled();
    expect(card(projectNote.id).textContent).toContain(revised.text);
  });

  it('retags by superseding the entry, never patching tags or deleting the original', async () => {
    const revised = { ...projectNote, id: 'p2', tags: ['quality'] };
    vi.mocked(memoryApi.remember).mockResolvedValue(revised);
    await render();
    await click('编辑', card(projectNote.id));
    await click('移除标签：policy', dialog());
    await change(field('标签'), 'Quality');
    expect(dialog().textContent).toContain('保存为新版本');
    vi.mocked(memoryApi.list).mockResolvedValueOnce(snapshot([revised]));
    await click('保存记忆', dialog());
    expect(memoryApi.remember).toHaveBeenCalledWith({
      ...context, scope: 'project', supersedes: projectNote.id, title: projectNote.title, text: projectNote.text,
      durability: projectNote.durability, pinned: projectNote.pinned, tags: ['quality'],
    });
    expect(memoryApi.updateEntry).not.toHaveBeenCalled();
    expect(memoryApi.forgetEntry).not.toHaveBeenCalled();
    expect(listedIds()).toEqual([revised.id]);
    expect(card(revised.id).textContent).toContain('#quality');
  });

  it('toggles pinning on the same focused control with only a pinned patch', async () => {
    await render();
    const pin = button('置顶', card(projectNote.id));
    await act(async () => pin.focus());
    for (const pinned of [true, false]) {
      const updated = { ...projectNote, pinned };
      vi.mocked(memoryApi.updateEntry).mockResolvedValueOnce(updated);
      vi.mocked(memoryApi.list).mockResolvedValueOnce(snapshot([updated]));
      await click(pinned ? '置顶' : '取消置顶', card(projectNote.id));
      expect(memoryApi.updateEntry).toHaveBeenLastCalledWith({ ...context, id: projectNote.id, patch: { pinned } });
      expect(button(pinned ? '取消置顶' : '置顶', card(projectNote.id))).toBe(pin);
      expect(document.activeElement).toBe(pin);
      expect(pin.getAttribute('aria-pressed')).toBe(String(pinned));
    }
  });

  it('forgets only the confirmed entry and refreshes the list; cancel is non-destructive', async () => {
    await render();
    await click('遗忘', card(assistantNote.id));
    expect(dialog().getAttribute('role')).toBe('alertdialog');
    expect(element('blockquote', dialog()).textContent).toContain(assistantNote.title);
    expect(memoryApi.forgetEntry).not.toHaveBeenCalled();
    await click('取消', dialog());
    expect(listedIds()).toContain(assistantNote.id);
    expect(memoryApi.forgetEntry).not.toHaveBeenCalled();

    await click('遗忘', card(assistantNote.id));
    expect(memoryApi.forgetEntry).not.toHaveBeenCalled();
    vi.mocked(memoryApi.list).mockResolvedValueOnce(snapshot([globalNote, projectNote]));
    await click('确认遗忘', dialog());
    expect(vi.mocked(memoryApi.forgetEntry).mock.calls).toEqual([[{ ...context, id: assistantNote.id }]]);
    expect(listedIds()).toEqual(['g', 'p']);
    expect(notice()).toContain(assistantNote.title);
  });

  it.each([
    { changed: true, summary: '合并了两条相似记忆', outcome: '归并完成' },
    { changed: false, summary: '未发现重复条目', outcome: '无需归并' },
  ])('shows the daemon consolidation summary for the selected scope (changed=$changed)', async ({ changed, summary, outcome }) => {
    vi.mocked(memoryApi.consolidate).mockResolvedValue({ changed, summary });
    await render();
    await click('去重归并');
    await change(field('归并范围'), 'global');
    expect(memoryApi.consolidate).not.toHaveBeenCalled();
    await click('开始归并', dialog());
    expect(memoryApi.consolidate).toHaveBeenCalledWith({ ...context, scope: 'global' });
    expect(notice()).toContain('全局');
    expect(notice()).toContain(outcome);
    expect(notice()).toContain(summary);
  });

  it('does not send a confirmed deletion when another client edits the displayed entry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await render();
    await click('遗忘', card(projectNote.id));
    const [invalidate] = vi.mocked(memoryApi.onUpdated).mock.calls[0]!;
    vi.mocked(memoryApi.list).mockResolvedValueOnce(snapshot([{ ...projectNote, updatedAt: '2026-01-02T00:00:00Z' }]));
    await act(async () => { invalidate(); vi.runOnlyPendingTimers(); });
    expect(button('确认遗忘', dialog()).disabled).toBe(true);
    expect(dialog().textContent).toContain('原条目已被其他操作更改');
    await click('确认遗忘', dialog());
    expect(memoryApi.forgetEntry).not.toHaveBeenCalled();
  });

  it('rejects conflicting or unavailable workspace roots without attaching event listeners', async () => {
    const unavailable = { ...project, isAvailable: false };
    useWorkspaceStore.setState({ workspacesById: { [project.id]: project, [assistant.id]: assistant } });
    await render({ workspaceId: project.id, workspacePath: assistant.rootPath });
    expect(container.textContent).toContain('工作区上下文尚未就绪');
    await act(async () => { useWorkspaceStore.setState({ workspacesById: { [project.id]: unavailable } }); });
    await render({ workspaceId: project.id });
    expect(container.textContent).toContain('工作区目录不可用');
    expect(memoryApi.list).not.toHaveBeenCalled();
    expect(memoryApi.onUpdated).not.toHaveBeenCalled();
  });

  it('ignores a late all-scopes reply after switching to the project scope', async () => {
    let finish!: (value: MemoryWorkbenchSnapshot) => void;
    vi.mocked(memoryApi.list).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await render();
    const signal = vi.mocked(memoryApi.list).mock.calls[0]?.[1];
    await click(/^项目/);
    expect(listedIds()).toEqual([projectNote.id]);
    expect(signal?.aborted).toBe(true);
    await act(async () => { finish(snapshot(notes)); });
    expect(listedIds()).toEqual([projectNote.id]);
  });

  it('coalesces update notifications, unsubscribes and clears pending refreshes on unmount', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const unsubscribe = vi.fn();
    vi.mocked(memoryApi.onUpdated).mockReturnValue(unsubscribe);
    await render();
    const [invalidate] = vi.mocked(memoryApi.onUpdated).mock.calls[0]!;
    vi.mocked(memoryApi.list).mockResolvedValueOnce(snapshot([assistantNote]));
    await act(async () => {
      invalidate();
      invalidate();
      vi.runOnlyPendingTimers();
    });
    expect(memoryApi.list).toHaveBeenCalledTimes(2);
    expect(listedIds()).toEqual([assistantNote.id]);

    await act(async () => { invalidate(); root.render(null); });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(memoryApi.list).toHaveBeenCalledTimes(2);
  });
});
