// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cancelPendingSettingsNavigation,
  getSettingsDraftSnapshot,
  resetSettingsDraftRegistryForTests,
  saveAndContinueSettingsNavigation,
} from '@/infrastructure/config/settingsDraftRegistry';
import { SharedJsonConfigModal } from './SharedJsonConfigModal';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  nativeSetter?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('SharedJsonConfigModal', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    resetSettingsDraftRegistryForTests();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('does not commit a guarded close on invalid JSON or a false result, and retries once', async () => {
    const onSave = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(undefined);
    const onClose = vi.fn();
    act(() => root.render(
      <SharedJsonConfigModal
        open
        draftScope={{ pageId: 'tools.mcp' }}
        title="JSON Config"
        initialValue="{}"
        saveLabel="Save"
        saveFailedLabel="Save failed"
        cancelLabel="Cancel"
        onSave={onSave}
        onClose={onClose}
        testIdPrefix="test-json"
      />,
    ));
    const input = document.querySelector<HTMLTextAreaElement>('[data-testid="test-json-input"]')!;
    const cancel = document.querySelector<HTMLButtonElement>('[data-testid="test-json-cancel"]')!;
    act(() => setTextareaValue(input, '{'));
    act(() => cancel.click());
    await act(async () => { expect(await saveAndContinueSettingsNavigation()).toBe(false); });
    expect(onClose).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
    expect(input.value).toBe('{');
    expect(getSettingsDraftSnapshot().pendingNavigation?.failed).toBe(true);
    act(() => cancelPendingSettingsNavigation());

    const draft = '{"demo":1}';
    act(() => setTextareaValue(input, draft));
    act(() => cancel.click());
    await act(async () => { expect(await saveAndContinueSettingsNavigation()).toBe(false); });
    expect(onClose).not.toHaveBeenCalled();
    expect(input.value).toBe(draft);
    expect(document.querySelector('[data-testid="test-json-error"]')?.textContent).toContain('Save failed');
    expect(getSettingsDraftSnapshot().resources[0].dirty).toBe(true);
    await act(async () => { expect(await saveAndContinueSettingsNavigation()).toBe(true); });
    expect(onClose).toHaveBeenCalledOnce();
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(getSettingsDraftSnapshot().pendingNavigation).toBeNull();
    expect(getSettingsDraftSnapshot().resources[0].dirty).toBe(false);
  });

  it('preserves user draft when JSON syntax or schema validation fails', async () => {
    const onSave = vi.fn().mockResolvedValue(true);
    const onClose = vi.fn();
    const validateParsed = vi.fn((parsed: unknown) => {
      if (!parsed || typeof parsed !== 'object' || !('mcpServers' in parsed)) {
        return { valid: false, error: 'Missing required mcpServers object' };
      }
      return { valid: true };
    });

    act(() => {
      root.render(
        <SharedJsonConfigModal
          open
          draftScope={{ pageId: 'tools.mcp' }}
          title="JSON Config"
          initialValue={'{\n  "mcpServers": {}\n}'}
          saveLabel="Save"
          cancelLabel="Cancel"
          validateParsed={validateParsed}
          onSave={onSave}
          onClose={onClose}
          testIdPrefix="test-json"
        />,
      );
    });

    const input = document.querySelector<HTMLTextAreaElement>('[data-testid="test-json-input"]')!;
    const saveButton = document.querySelector<HTMLButtonElement>('[data-testid="test-json-save"]')!;

    // 1. Invalid JSON syntax: draft must be preserved and error shown.
    const brokenDraft = '{"mcpServers": { bad }}';
    act(() => setTextareaValue(input, brokenDraft));
    await act(async () => {
      saveButton.click();
      await Promise.resolve();
    });

    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(input.value).toBe(brokenDraft);
    expect(document.querySelector('[data-testid="test-json-error"]')?.textContent).toContain(
      'JSON syntax error',
    );

    // 2. Valid JSON but invalid schema: draft must be preserved and schema error shown.
    const wrongSchemaDraft = '{"otherKey": {}}';
    act(() => setTextareaValue(input, wrongSchemaDraft));
    await act(async () => {
      saveButton.click();
      await Promise.resolve();
    });

    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(input.value).toBe(wrongSchemaDraft);
    expect(document.querySelector('[data-testid="test-json-error"]')?.textContent).toContain(
      'Missing required mcpServers object',
    );
  });

  it('preserves user draft when async onSave rejects with backend validation error', async () => {
    const onSave = vi.fn().mockRejectedValue(new Error('Server "a" cannot set both command and url'));
    const onClose = vi.fn();

    act(() => {
      root.render(
        <SharedJsonConfigModal
          open
          draftScope={{ pageId: 'tools.mcp' }}
          title="JSON Config"
          initialValue={'{\n  "mcpServers": {}\n}'}
          saveLabel="Save"
          cancelLabel="Cancel"
          onSave={onSave}
          onClose={onClose}
          testIdPrefix="test-json"
        />,
      );
    });

    const input = document.querySelector<HTMLTextAreaElement>('[data-testid="test-json-input"]')!;
    const saveButton = document.querySelector<HTMLButtonElement>('[data-testid="test-json-save"]')!;

    const edited = '{"mcpServers":{"a":{"command":"npx","url":"https://example.com"}}}';
    act(() => setTextareaValue(input, edited));
    await act(async () => {
      saveButton.click();
      await Promise.resolve();
    });

    expect(onSave).toHaveBeenCalledWith(edited);
    expect(onClose).not.toHaveBeenCalled();
    expect(input.value).toBe(edited);
    expect(document.querySelector('[data-testid="test-json-error"]')?.textContent).toContain(
      'cannot set both command and url',
    );
  });

  it('formats JSON, reverts changes, and closes on successful save', async () => {
    const onSave = vi.fn().mockResolvedValue(true);
    const onClose = vi.fn();

    act(() => {
      root.render(
        <SharedJsonConfigModal
          open
          draftScope={{ pageId: 'tools.mcp' }}
          title="JSON Config"
          initialValue={'{\n  "mcpServers": {\n    "one": { "url": "https://a.test" }\n  }\n}'}
          saveLabel="Save"
          cancelLabel="Cancel"
          onSave={onSave}
          onClose={onClose}
          testIdPrefix="test-json"
        />,
      );
    });

    const input = document.querySelector<HTMLTextAreaElement>('[data-testid="test-json-input"]')!;
    const formatButton = document.querySelector<HTMLButtonElement>('[data-testid="test-json-format"]')!;
    const saveButton = document.querySelector<HTMLButtonElement>('[data-testid="test-json-save"]')!;

    // Delete last entry in compact form, then format and save.
    act(() => setTextareaValue(input, '{"mcpServers":{}}'));
    act(() => formatButton.click());
    expect(input.value).toBe('{\n  "mcpServers": {}\n}');

    await act(async () => {
      saveButton.click();
      await Promise.resolve();
    });

    expect(onSave).toHaveBeenCalledWith('{\n  "mcpServers": {}\n}');
    expect(onClose).toHaveBeenCalledOnce();
  });
});
