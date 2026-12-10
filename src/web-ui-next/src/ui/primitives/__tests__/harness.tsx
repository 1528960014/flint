import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, vi } from 'vitest';

const roots = new Set<Root>();
const needsAnimationStub = !Element.prototype.getAnimations;
beforeAll(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (needsAnimationStub) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  if (!window.ResizeObserver) vi.stubGlobal('ResizeObserver', class {
    observe() {} unobserve() {} disconnect() {}
  });
  if (!window.matchMedia) vi.stubGlobal('matchMedia', (media: string) => Object.assign(new EventTarget(), { matches: false, media }));
});
afterEach(async () => {
  await act(async () => { for (const root of roots) root.unmount(); });
  roots.clear();
  document.body.replaceChildren();
});
afterAll(() => {
  if (needsAnimationStub) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.unstubAllGlobals();
});

export async function mount(children: ReactNode) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  roots.add(root);
  const render = async (tree: ReactNode) => { await act(async () => root.render(tree)); };
  await render(children);
  return { render, host, unmount: async () => {
    await act(async () => root.unmount());
    roots.delete(root);
    host.remove();
  } };
}
export function find<T extends HTMLElement = HTMLElement>(selector: string, parent: ParentNode = document): T {
  const node = parent.querySelector<T>(selector);
  if (!node) throw new Error('Missing ' + selector);
  return node;
}
export function slot<T extends HTMLElement = HTMLElement>(name: string): T {
  return find<T>('[data-slot="' + name + '"]');
}
export function click(node: HTMLElement) { return act(async () => node.click()); }
export function focus(node: HTMLElement) { return act(async () => node.focus()); }
export function key(node: EventTarget, key: string, init: KeyboardEventInit = {}) {
  return act(async () => {
    for (const type of ['keydown', 'keyup']) node.dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, key, ...init }));
  });
}
export async function input(node: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const proto = node instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
// Base defers focus and portal teardown to browser frames.
export function frames() { return act(async () => { await new Promise(resolve => setTimeout(resolve, 45)); }); }
