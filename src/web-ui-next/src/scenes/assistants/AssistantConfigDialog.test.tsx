import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { daemonSdk } from '@/daemon-sdk';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { AssistantConfigDialog } from './AssistantConfigDialog';
import type { AssistantWorkspace } from './assistantData';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const ws: AssistantWorkspace = {
  id: 'ws-a', assistantId: 'a', name: 'Assistant A', rootPath: '/assistants/a',
  kind: 'assistant', description: 'Old description', harnessType: 'legacy', harnessModelId: 'old-model',
};
const onSaved = vi.fn();
const onClose = vi.fn();
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  useWorkspaceStore.getState().reset();
});

async function render(workspace?: AssistantWorkspace) {
  await act(async () => root.render(<AssistantConfigDialog {...{ workspace, onClose, onSaved }} />));
}
function button(text: string) {
  const result = Array.from(document.querySelectorAll('button')).find(el => el.textContent === text);
  if (!result) throw new Error(`No button: ${text}`);
  return result;
}
function field<T extends HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(label: string) {
  const el = Array.from(document.querySelectorAll('label')).find(item => item.textContent?.startsWith(label));
  if (!el?.control) throw new Error(`No field: ${label}`);
  return el.control as T;
}
async function change(label: string, value: string) {
  const el = field(label);
  await act(async () => {
    // Use the native setter, as a user edit does, instead of updating React's value tracker.
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}
async function click(label: string) {
  await act(async () => button(label).click());
}

it('creates with the supported fields and reports the daemon receipt, not the draft', async () => {
  const rpc = vi.spyOn(daemonSdk.rpc, 'invoke').mockResolvedValue(ws);
  await render();
  expect(document.querySelector('select')).toBeNull();
  await change('工作区名称', '  ');
  expect(button('创建').disabled).toBe(true);
  await change('工作区名称', '  Draft  ');
  await change('描述', ' Example ');
  await change('系统提示', ' Be concise. ');
  await click('创建');
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(rpc).toHaveBeenCalledWith('create_assistant_workspace', {
    name: 'Draft', description: 'Example', systemPrompt: 'Be concise.',
  }, expect.objectContaining({ idempotent: false }));
  expect(onSaved).toHaveBeenCalledExactlyOnceWith(ws);
  expect(document.querySelector('[role="status"]')?.textContent).toContain(ws.rootPath);
  await click('完成');
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('edits by workspace id and only offers enabled, runnable ACP engines alongside Standard', async () => {
  const rpc = vi.spyOn(daemonSdk.rpc, 'invoke').mockImplementation(async command => {
    if (command === 'get_acp_clients') return [
      { id: 'available', name: 'Available', enabled: true },
      { id: 'missing', enabled: true }, { id: 'disabled', enabled: false },
    ];
    if (command === 'probe_acp_client_requirements') return [
      { id: 'available', runnable: true }, { id: 'missing', runnable: false }, { id: 'disabled', runnable: true },
    ];
    return { ...ws, name: 'Saved name', harnessType: 'available', harnessModelId: null, description: null };
  });
  await render(ws);
  expect(field('工作区名称').value).toBe(ws.name);
  expect(field('描述').value).toBe(ws.description);
  expect(document.querySelectorAll('textarea')).toHaveLength(1);
  expect(button('保存').disabled).toBe(true);
  const select = field<HTMLSelectElement>('引擎');
  expect(select.value).toBe('legacy');
  expect(select.selectedOptions[0]?.disabled).toBe(true);
  expect(Array.from(select.options).filter(o => !o.disabled).map(o => o.value)).toEqual(['builtin', 'available']);
  await change('工作区名称', 'New name');
  await change('描述', '');
  await change('引擎', 'available');
  await click('保存');
  expect(rpc).toHaveBeenCalledWith('update_workspace_info', {
    workspaceId: ws.id, name: 'New name', description: null, harnessType: 'available', harnessModelId: null,
  }, expect.objectContaining({ idempotent: false }));
  expect(onSaved).toHaveBeenCalledExactlyOnceWith({
    ...ws, name: 'Saved name', harnessType: 'available', description: null, harnessModelId: null,
  });
});

it('keeps an unlisted engine untouched and can retry discovery without losing edits', async () => {
  const rpc = vi.spyOn(daemonSdk.rpc, 'invoke').mockRejectedValueOnce(new Error('catalog offline'))
    .mockResolvedValue([]);
  await render(ws);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('catalog offline');
  await change('描述', 'Keep my edits');
  expect(button('保存').disabled).toBe(false);
  await click('重新检查');
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(field('引擎').value).toBe(ws.harnessType);
  rpc.mockResolvedValueOnce({ ...ws, description: 'Keep my edits' });
  await click('保存');
  expect(rpc).toHaveBeenLastCalledWith('update_workspace_info', {
    workspaceId: ws.id, description: 'Keep my edits',
  }, expect.anything());
});

it('preserves the draft on failure, prevents duplicate writes and retries only on request', async () => {
  let reject!: (reason: Error) => void;
  const rpc = vi.spyOn(daemonSdk.rpc, 'invoke')
    .mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }))
    .mockResolvedValueOnce(ws);
  await render();
  await change('工作区名称', 'Retry me');
  const form = document.querySelector('form')!;
  await act(async () => {
    form.requestSubmit();
    form.requestSubmit();
  });
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(button('取消').disabled).toBe(true);
  expect(onSaved).not.toHaveBeenCalled();
  await act(async () => reject(new Error('disk full')));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('disk full');
  expect(field('工作区名称').value).toBe('Retry me');
  expect(rpc).toHaveBeenCalledTimes(1);
  await click('重试');
  expect(rpc).toHaveBeenCalledTimes(2);
  expect(onSaved).toHaveBeenCalledExactlyOnceWith(ws);
});

it('cancels without writing or emitting a receipt', async () => {
  const rpc = vi.spyOn(daemonSdk.rpc, 'invoke');
  await render();
  await change('工作区名称', 'Discard');
  await click('取消');
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(rpc).not.toHaveBeenCalled();
  expect(onSaved).not.toHaveBeenCalled();
});

it('ignores a late receipt after switching to a different workspace', async () => {
  let resolve!: (saved: AssistantWorkspace) => void;
  vi.spyOn(daemonSdk.rpc, 'invoke')
    .mockReturnValueOnce(new Promise<AssistantWorkspace>(done => { resolve = done; }))
    .mockResolvedValue([]);
  await render();
  await change('工作区名称', 'Draft');
  await click('创建');
  await render(ws);
  await act(async () => resolve({ ...ws, id: 'another' }));
  expect(onSaved).not.toHaveBeenCalled();
  expect(field('工作区名称').value).toBe(ws.name);
});
