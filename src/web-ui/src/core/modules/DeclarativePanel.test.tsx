// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DeclarativePanel } from './DeclarativePanel';
import type { FlintDeclarativePanelSpec } from './panelSpec';

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let previousActEnvironment: boolean | undefined;
beforeEach(() => {
  previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

it('renders rich content without allowing raw markup or network-capable Markdown elements', () => {
  const spec: FlintDeclarativePanelSpec = { version: 1, title: '<b>Title</b>', blocks: [
    { type: 'markdown', text: '**Bold** [link text](https://example.invalid) ![alt](https://example.invalid/pixel) <mark>literal</mark>' },
    { type: 'code', text: '<div>code sample</div>' },
    { type: 'metrics', entries: [{ label: 'Count', value: '3' }] },
    { type: 'table', columns: ['Status'], rows: [['Ready']] },
  ] };
  act(() => root.render(<DeclarativePanel spec={spec} onAction={vi.fn()} />));
  expect(host.querySelector('h2')?.textContent).toBe('<b>Title</b>');
  expect(host.querySelector('strong')?.textContent).toBe('Bold');
  expect(host.textContent).toContain('link text');
  expect(host.querySelector('a, img, mark, b')).toBeNull();
  expect(host.querySelector('pre code')?.textContent).toBe('<div>code sample</div>');
  expect(host.querySelector('dd')?.textContent).toBe('3');
  expect(host.querySelector('td')?.textContent).toBe('Ready');
});

it('dispatches typed field values and resets inputs to declared defaults', () => {
  const spec: FlintDeclarativePanelSpec = { version: 1, title: 'Checklist', blocks: [
    { type: 'text', id: 'note', label: 'Note', initial: 'Draft' },
    { type: 'toggle', id: 'ready', label: 'Ready' },
    { type: 'action', id: 'save', label: 'Save', effect: 'save-form' },
    { type: 'action', id: 'reset', label: 'Reset', effect: 'reset-form' },
  ] };
  const onAction = vi.fn();
  act(() => root.render(<DeclarativePanel spec={spec} saved={{ note: 'Saved', ready: false }} onAction={onAction} />));
  act(() => host.querySelector<HTMLInputElement>('[role="switch"]')!.click());
  const [save, reset] = host.querySelectorAll('button');
  act(() => save.click());
  expect(onAction).toHaveBeenLastCalledWith({ id: 'save', effect: 'save-form', values: { note: 'Saved', ready: true } });
  act(() => reset.click());
  expect(onAction).toHaveBeenLastCalledWith({ id: 'reset', effect: 'reset-form', values: { note: 'Draft', ready: false } });
  expect(host.querySelector<HTMLInputElement>('input[type="text"]')?.value).toBe('Draft');
});
