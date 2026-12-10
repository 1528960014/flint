import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, vi } from 'vitest';
import { daemonSdk, type RpcCallOptions } from '@/daemon-sdk';
import { useOrchestrationStore } from '@/domains/stores/orchestrationStore';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

export function harness() {
  let host: HTMLDivElement, root: Root;
  beforeEach(() => {
    useOrchestrationStore.setState(useOrchestrationStore.getInitialState());
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount()); host.remove(); vi.restoreAllMocks();
    useOrchestrationStore.getState().reset();
    useOrchestrationStore.setState(useOrchestrationStore.getInitialState());
  });
  return {
    render: (node: ReactNode) => act(async () => { root.render(node); }),
    query: <T extends Element = HTMLElement>(selector: string) => {
      const node = document.body.querySelector<T>(selector);
      if (!node) throw new Error('Missing ' + selector);
      return node;
    },
  };
}

export const click = (el: HTMLElement) => act(async () => el.click());
export function button(label: string, scope: ParentNode = document.body) {
  const el = Array.from(scope.querySelectorAll('button')).find(b => b.textContent?.trim() === label || b.getAttribute('aria-label') === label);
  if (!el) throw new Error('Missing button: ' + label);
  return el;
}
export function field(label: string) {
  const el = Array.from(document.body.querySelectorAll('label')).find(l => l.querySelector('span')?.textContent === label)?.control;
  if (!el) throw new Error('Missing input: ' + label);
  return el as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
}
export function fill(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  return act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}
export function rpcStub(handler: (command: string, request: Record<string, unknown>, options?: RpcCallOptions) => unknown) {
  return vi.spyOn(daemonSdk.rpc, 'invoke').mockImplementation(async <T,>(command: string, args?: Record<string, unknown>, options?: RpcCallOptions) =>
    await handler(command, (args?.request ?? args ?? {}) as Record<string, unknown>, options) as T);
}
export function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
