// @vitest-environment jsdom
import React, { act, createRef, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextItem } from '@/shared/types/context';
import { CHAT_INPUT_CONFIG } from '../../constants/chatInputConfig';
import {
  expandLargePastes,
  findOrphanedLargePastePlaceholders,
  pickReferencedLargePastes,
  readLargePastesMetadata,
  splitLargePasteText,
} from '../../utils/largePasteMetadata';
import {
  getInlineSkillPickerQuery,
  getInlineSlashCommandPickerQuery,
  getSlashCommandPickerQuery,
  isSlashCommand,
  matchesSlashCommand,
  stripSlashCommand,
} from '../../utils/slashCommand';
import { resolveSlashActionInputValue } from '../../utils/slashActionSelection';
import {
  isPromptSuggestionAcceptKey,
  visiblePromptSuggestion,
} from '../../store/promptSuggestionStore';
import {
  clearComposerForSubmission,
  failedSubmissionRecoveryTarget,
  successfulRetryCleanupTarget,
} from '../chatInputDraftRecovery';
import { getComposerSubmissionText, getImageOnlyPrompt } from '../composerSubmission';
import {
  SlashCommandPicker,
  type SlashCommandPickerProps,
} from '../composer/SlashCommandPicker';
import {
  buildMcpPromptSlashCommand,
  parseSlashArguments,
  type SlashActionItem,
  type SlashPickerItem,
} from '../composer/slashPickerItems';
import RichTextInput, {
  type InlineTriggerState,
  type RichTextInputElement,
} from '../RichTextInput';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));

const EMPTY_CONTEXTS: ContextItem[] = [];

function setCaretAtEnd(editor: HTMLElement): void {
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  const last = editor.lastChild;
  if (last && last.nodeType === Node.TEXT_NODE) {
    range.setStart(last, (last.textContent ?? '').length);
    range.collapse(true);
  } else {
    range.selectNodeContents(editor);
    range.collapse(false);
  }
  selection.removeAllRanges();
  selection.addRange(range);
}

function dispatchPasteText(editor: HTMLElement, text: string): void {
  const pasteEvent = new window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(pasteEvent, 'clipboardData', {
    value: {
      items: [],
      files: [],
      types: ['text/plain'],
      getData: (mime: string) => (mime === 'text/plain' ? text : ''),
    },
  });
  editor.dispatchEvent(pasteEvent);
}

describe('ChatInput regression moat: large paste chunking, slash picker, submission boundaries & shortcut guards', () => {
  let container: HTMLDivElement;
  let root: Root;
  let originalWindowRaf: typeof window.requestAnimationFrame;
  let originalWindowCancelRaf: typeof window.cancelAnimationFrame;

  beforeEach(() => {
    class TestResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);
    originalWindowRaf = window.requestAnimationFrame;
    originalWindowCancelRaf = window.cancelAnimationFrame;
    const syncRaf: typeof requestAnimationFrame = (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    };
    const noopCancelRaf: typeof cancelAnimationFrame = () => {};
    vi.stubGlobal('requestAnimationFrame', syncRaf);
    vi.stubGlobal('cancelAnimationFrame', noopCancelRaf);
    window.requestAnimationFrame = syncRaf;
    window.cancelAnimationFrame = noopCancelRaf;

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    window.requestAnimationFrame = originalWindowRaf;
    window.cancelAnimationFrame = originalWindowCancelRaf;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('splits, expands, prunes, and detects orphaned large-paste placeholders without prefix collision or body rescanning', () => {
    const firstBody = 'A'.repeat(CHAT_INPUT_CONFIG.largePaste.thresholdChars + 24);
    const secondBody = 'B'.repeat(CHAT_INPUT_CONFIG.largePaste.thresholdChars + 24);
    const nestedPlaceholderBody = `literal ${'[Pasted Content 1024 chars]'} inside payload`;
    const p1 = '[Pasted Content 1024 chars]';
    const p2 = '[Pasted Content 1024 chars] #2';
    const pNested = '[Pasted Content 45 chars]';
    const pastes: Record<string, string> = {
      [p1]: firstBody,
      [p2]: secondBody,
      [pNested]: nestedPlaceholderBody,
    };

    const composerText = `Before ${p2} middle ${p1} nested ${pNested} tail`;
    const parts = splitLargePasteText(composerText, pastes);
    expect(parts).toEqual([
      { kind: 'text', text: 'Before ' },
      { kind: 'paste', placeholder: p2 },
      { kind: 'text', text: ' middle ' },
      { kind: 'paste', placeholder: p1 },
      { kind: 'text', text: ' nested ' },
      { kind: 'paste', placeholder: pNested },
      { kind: 'text', text: ' tail' },
    ]);

    // Expansion replaces longest match first and must never rescan an expanded body.
    const expanded = expandLargePastes(composerText, pastes);
    expect(expanded).toBe(`Before ${secondBody} middle ${firstBody} nested ${nestedPlaceholderBody} tail`);

    // Pruning keeps only placeholders still referenced in composer text.
    expect(pickReferencedLargePastes(pastes, `Keep only ${p2}`)).toEqual({ [p2]: secondBody });
    expect(pickReferencedLargePastes(pastes, 'no placeholders left')).toBeNull();

    // Missing numbered placeholder (#2) must not be falsely eaten by unnumbered prefix (#1),
    // and must be reported as orphaned across English and CJK placeholder labels.
    const missingNumberedText = `One ${p1} and orphan ${p2} and [已粘贴内容 2048 字符]`;
    expect(findOrphanedLargePastePlaceholders(missingNumberedText, { [p1]: firstBody })).toEqual([
      p2,
      '[已粘贴内容 2048 字符]',
    ]);

    // Metadata reader discards malformed values while keeping valid entries.
    expect(
      readLargePastesMetadata({
        largePastes: {
          [p1]: firstBody,
          '': 'ignored-empty-key',
          badNumber: 42,
        },
      }),
    ).toEqual({ [p1]: firstBody });
  });

  it('collapses large pastes into interactive capsules inside RichTextInput and preserves full body on expansion', async () => {
    const pastedBody = 'Line '.repeat(260);
    const placeholder = `[Pasted Content ${pastedBody.length} chars]`;
    let latestValue = '';
    let latestPastes: Record<string, string> = {};

    function LargePasteHarness() {
      const [value, setValue] = useState('');
      const [pendingLargePastes, setPendingLargePastes] = useState<Record<string, string>>({});
      latestValue = value;
      latestPastes = pendingLargePastes;

      const handleLargePaste = (text: string) => {
        if (text.length < CHAT_INPUT_CONFIG.largePaste.thresholdChars) {
          return null;
        }
        setPendingLargePastes(prev => ({ ...prev, [placeholder]: text }));
        return placeholder;
      };

      return (
        <RichTextInput
          data-testid="regression-editor"
          value={value}
          onChange={next => setValue(next)}
          onLargePaste={handleLargePaste}
          pendingLargePastes={pendingLargePastes}
          onRemoveLargePaste={removed => {
            setPendingLargePastes(prev => {
              const next = { ...prev };
              delete next[removed];
              return next;
            });
          }}
          contexts={EMPTY_CONTEXTS}
          onRemoveContext={() => {}}
        />
      );
    }

    await act(async () => {
      root.render(<LargePasteHarness />);
    });

    const editor = container.querySelector<HTMLDivElement>('[data-testid="regression-editor"]')!;
    await act(async () => {
      editor.focus();
      setCaretAtEnd(editor);
      dispatchPasteText(editor, pastedBody);
    });

    const capsule = editor.querySelector<HTMLElement>('[data-large-paste-placeholder]');
    expect(capsule).not.toBeNull();
    expect(capsule?.dataset.largePastePlaceholder).toBe(placeholder);
    expect(latestValue).toContain(placeholder);
    expect(expandLargePastes(latestValue, latestPastes)).toContain(pastedBody);

    // Removing the capsule via its remove button clears both DOM token and backing paste map,
    // and deterministic rAF reset guarantees subsequent typing immediately resumes normal input handling.
    const removeBtn = capsule?.querySelector<HTMLButtonElement>('.rich-text-large-paste__remove');
    expect(removeBtn).not.toBeNull();
    await act(async () => {
      removeBtn?.click();
    });
    expect(editor.querySelector('[data-large-paste-placeholder]')).toBeNull();
    expect(latestPastes[placeholder]).toBeUndefined();

    await act(async () => {
      editor.textContent = 'follow-up';
      setCaretAtEnd(editor);
      editor.dispatchEvent(new window.InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'follow-up' }));
    });
    expect(latestValue).toBe('follow-up');
  });

  it('activates slash-command trigger at offset 0, drives SlashCommandPicker keyboard navigation & selection, and suppresses mid-path slashes', async () => {
    const actions: SlashActionItem[] = [
      { kind: 'action', id: 'review', command: '/review', label: 'Run review' },
      { kind: 'action', id: 'compact', command: '/compact', label: 'Compact context' },
      { kind: 'action', id: 'model', command: '/model', label: 'Switch model' },
    ];
    const items: SlashPickerItem[] = [
      ...actions,
      { kind: 'skill', id: 'skill-audit', command: '/audit', label: 'Audit skill', skillName: 'audit' },
    ];

    const onSelectAction = vi.fn();
    const onSelectSkill = vi.fn();
    const onRetrySkills = vi.fn();

    function SlashComposerHarness() {
      const [value, setValue] = useState('');
      const [inlineTrigger, setInlineTrigger] = useState<InlineTriggerState>({
        isActive: false,
        trigger: null,
        query: '',
        startOffset: 0,
      });
      const [selectedIndex, setSelectedIndex] = useState(0);
      const pickerRef = useRef<HTMLDivElement | null>(null);

      const slashQuery = getInlineSlashCommandPickerQuery(inlineTrigger);
      const filteredItems = slashQuery === null
        ? []
        : items.filter(item => item.command.slice(1).toLowerCase().includes(slashQuery));

      const handleKeyDown = (event: React.KeyboardEvent) => {
        if (slashQuery === null || filteredItems.length === 0) return;
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          setSelectedIndex(prev => (prev + 1) % filteredItems.length);
        } else if (event.key === 'ArrowUp') {
          event.preventDefault();
          setSelectedIndex(prev => (prev - 1 + filteredItems.length) % filteredItems.length);
        } else if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
          const active = filteredItems[selectedIndex];
          if (!active) return;
          if (active.kind === 'action') {
            onSelectAction(active.id);
            const nextVal = resolveSlashActionInputValue(active.id, value, false);
            if (nextVal !== null) setValue(nextVal);
          } else if (active.kind === 'skill') {
            onSelectSkill(active);
          }
          setInlineTrigger({ isActive: false, trigger: null, query: '', startOffset: 0 });
        } else if (event.key === 'Escape') {
          event.preventDefault();
          setInlineTrigger({ isActive: false, trigger: null, query: '', startOffset: 0 });
        }
      };

      const pickerProps: SlashCommandPickerProps = {
        kind: 'all',
        pickerRef,
        layout: { top: 0, left: 0, placement: 'top' },
        actions,
        items: filteredItems,
        selectedIndex,
        itemsLoading: false,
        skillsLoading: false,
        skillsLoadFailed: false,
        externalCommandsIssue: null,
        onSelectIndex: setSelectedIndex,
        onSelectAction: id => onSelectAction(id),
        onSelectSkill,
        onSelectExternalCommand: vi.fn(),
        onSelectMcpPrompt: vi.fn(),
        onSelectAcpCommand: vi.fn(),
        onRetrySkills,
        t: key => key,
      };

      return (
        <div>
          <RichTextInput
            data-testid="slash-editor"
            value={value}
            onChange={next => setValue(next)}
            onInlineTriggerStateChange={state => {
              setInlineTrigger(state);
              setSelectedIndex(0);
            }}
            onKeyDown={handleKeyDown}
            contexts={EMPTY_CONTEXTS}
            onRemoveContext={() => {}}
          />
          {slashQuery !== null && <SlashCommandPicker {...pickerProps} />}
        </div>
      );
    }

    await act(async () => {
      root.render(<SlashComposerHarness />);
    });

    const editor = container.querySelector<HTMLDivElement>('[data-testid="slash-editor"]')!;
    await act(async () => {
      editor.focus();
      editor.textContent = '/';
      setCaretAtEnd(editor);
      editor.dispatchEvent(new window.InputEvent('input', { bubbles: true, inputType: 'insertText', data: '/' }));
    });

    const picker = container.querySelector('[data-openbitfun-part="commandPicker"]');
    expect(picker).not.toBeNull();
    expect(container.querySelectorAll('[data-openbitfun-part="commandItem"]').length).toBe(4);

    // ArrowDown moves selection from index 0 (/review) to index 1 (/compact); Enter selects it.
    await act(async () => {
      editor.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    });
    const selectedAfterDown = container.querySelectorAll('[data-openbitfun-part="commandItem"]')[1];
    expect(selectedAfterDown?.getAttribute('data-openbitfun-state')).toBe('selected');

    await act(async () => {
      editor.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(onSelectAction).toHaveBeenCalledWith('compact');
    expect(container.querySelector('[data-openbitfun-part="commandPicker"]')).toBeNull();

    // Typing a mid-path slash must not re-open the slash command picker.
    await act(async () => {
      editor.textContent = 'check src/app';
      setCaretAtEnd(editor);
      editor.dispatchEvent(new window.InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'p' }));
    });
    expect(container.querySelector('[data-openbitfun-part="commandPicker"]')).toBeNull();

    // Typing `/` again and pressing Escape closes the picker without invoking any action.
    await act(async () => {
      editor.textContent = '/';
      setCaretAtEnd(editor);
      editor.dispatchEvent(new window.InputEvent('input', { bubbles: true, inputType: 'insertText', data: '/' }));
    });
    expect(container.querySelector('[data-openbitfun-part="commandPicker"]')).not.toBeNull();
    await act(async () => {
      editor.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-openbitfun-part="commandPicker"]')).toBeNull();
    expect(onSelectAction).toHaveBeenCalledTimes(1);

    // Verify slash parser invariants: mid-path slashes never open command picker,
    // while inline `$` / non-zero `/` routes to skill picker.
    expect(getSlashCommandPickerQuery('/src/app')).toBeNull();
    expect(getSlashCommandPickerQuery('/Review')).toBe('review');
    expect(
      getInlineSlashCommandPickerQuery({ isActive: true, trigger: '/', query: 'rev', startOffset: 5 }),
    ).toBeNull();
    expect(
      getInlineSkillPickerQuery({ isActive: true, trigger: '$', query: 'Audit', startOffset: 6 }),
    ).toBe('audit');
    expect(isSlashCommand('/review --strict', '/review')).toBe(true);
    expect(matchesSlashCommand('/server:prompt arg1')).toBe('/server:prompt');
    expect(stripSlashCommand('/btw   check this', '/btw')).toBe('check this');
    expect(buildMcpPromptSlashCommand('git', 'summary')).toBe('/git:summary');
    expect(parseSlashArguments('alpha "two words" \'three words\'')).toEqual([
      'alpha',
      'two words',
      'three words',
    ]);
    // Inside a btw session, `/btw` action resolves to null to prevent nested btw threads.
    expect(resolveSlashActionInputValue('btw', '/btw test', true)).toBeNull();
    expect(resolveSlashActionInputValue('btw', '  /btw   keep args', false)).toBe('  /btw keep args');
  });

  it('enforces empty-input submission boundaries, draft recovery targets, and shortcut/IME anti-misfire guards', async () => {
    const imagePrompt = 'Use attached images as context.';
    expect(getComposerSubmissionText('   \n\t  ', '', '')).toBe('');
    expect(getComposerSubmissionText('   ', '', getImageOnlyPrompt(0, imagePrompt))).toBe('');
    expect(getComposerSubmissionText('   ', '', getImageOnlyPrompt(2, imagePrompt))).toBe(imagePrompt);
    expect(getComposerSubmissionText('  explain diff  ', 'annotation', imagePrompt)).toBe('explain diff');

    // Synchronous submission clear must invoke all four clear hooks in one turn.
    const calls: string[] = [];
    clearComposerForSubmission({
      clearValue: () => calls.push('value'),
      clearContexts: () => calls.push('contexts'),
      clearPendingLargePastes: () => calls.push('pastes'),
      clearQueuedInput: () => calls.push('queue'),
    });
    expect(calls).toEqual(['value', 'contexts', 'pastes', 'queue']);

    // Failed submission recovery must restore only if user hasn't edited since submission.
    expect(failedSubmissionRecoveryTarget('sess-a', 'sess-a', 4, 4)).toBe('current');
    expect(failedSubmissionRecoveryTarget('sess-a', 'sess-a', 4, 5)).toBe('none');
    expect(failedSubmissionRecoveryTarget('sess-a', 'sess-b', 4, 4)).toBe('stored');
    expect(failedSubmissionRecoveryTarget(null, 'sess-b', 4, 4)).toBe('none');

    // Retry cleanup clears only when draft text + context IDs still match submitted payload.
    expect(
      successfulRetryCleanupTarget('sess-a', 'sess-a', 2, 2, ' fix ', ['ctx-1'], 'fix', ['ctx-1']),
    ).toBe('current');
    expect(
      successfulRetryCleanupTarget('sess-a', 'sess-b', 2, 2, 'fix', ['ctx-1'], 'fix', ['ctx-1']),
    ).toBe('stored');
    expect(
      successfulRetryCleanupTarget('sess-a', 'sess-a', 2, 2, 'edited', ['ctx-1'], 'fix', ['ctx-1']),
    ).toBe('none');

    // Prompt suggestion visibility & accept-key anti-misfire guards.
    const storedSuggestion = { suggestion: 'Run the test suite next', sourceTurnId: 'turn-9' };
    expect(
      visiblePromptSuggestion(storedSuggestion, {
        enabled: true,
        editorEmpty: true,
        value: '',
        canCompose: true,
        processing: false,
        latestTurnId: 'turn-9',
        latestTurnStatus: 'completed',
      }),
    ).toBe('Run the test suite next');
    expect(
      visiblePromptSuggestion(storedSuggestion, {
        enabled: true,
        editorEmpty: false,
        value: 'typed',
        canCompose: true,
        processing: false,
        latestTurnId: 'turn-9',
        latestTurnStatus: 'completed',
      }),
    ).toBeNull();
    expect(
      isPromptSuggestionAcceptKey(
        { key: 'Tab', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false },
        { composing: false, tabOwnedByTargetSwitcher: true },
      ),
    ).toBe(false);
    expect(
      isPromptSuggestionAcceptKey(
        { key: 'ArrowRight', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false },
        { composing: true, tabOwnedByTargetSwitcher: false },
      ),
    ).toBe(false);
    expect(
      isPromptSuggestionAcceptKey(
        { key: 'Tab', shiftKey: true, ctrlKey: false, metaKey: false, altKey: false },
        { composing: false, tabOwnedByTargetSwitcher: false },
      ),
    ).toBe(false);

    // RichTextInput must suppress Enter/Escape propagation during IME composition so submit never misfires.
    const onKeyDown = vi.fn();
    const inputRef = createRef<RichTextInputElement>();
    await act(async () => {
      root.render(
        <RichTextInput
          ref={inputRef}
          data-testid="ime-guard-editor"
          value="中文"
          onChange={() => {}}
          onKeyDown={onKeyDown}
          contexts={EMPTY_CONTEXTS}
          onRemoveContext={() => {}}
        />,
      );
    });

    const editor = container.querySelector<HTMLDivElement>('[data-testid="ime-guard-editor"]')!;
    await act(async () => {
      editor.dispatchEvent(new window.CompositionEvent('compositionstart', { bubbles: true }));
      editor.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      editor.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onKeyDown).not.toHaveBeenCalled();

    // Keydown with native keyCode=229 (IME composition marker on Chromium/WebKit) is also suppressed.
    await act(async () => {
      editor.dispatchEvent(new window.CompositionEvent('compositionend', { bubbles: true, data: '中文' }));
      editor.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true }));
    });
    expect(onKeyDown).not.toHaveBeenCalled();

    await act(async () => {
      editor.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(onKeyDown).toHaveBeenCalledTimes(1);
  });
});
