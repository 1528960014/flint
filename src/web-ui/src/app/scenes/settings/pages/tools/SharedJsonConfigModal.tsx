import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogHeading,
  DialogTitle,
  Textarea,
} from '@openbitfun/ui';
import { AlertCircle, RotateCcw, Wand2 } from 'lucide-react';
import './SharedJsonConfigModal.scss';

export interface SharedJsonConfigValidationResult {
  valid: boolean;
  error?: string;
}

export interface SharedJsonConfigExample {
  title: string;
  code: string;
}

export interface SharedJsonConfigModalProps {
  open: boolean;
  title: string;
  description?: string;
  secretWarning?: string;
  initialValue: string;
  placeholder?: string;
  loading?: boolean;
  loadingLabel?: string;
  loadError?: string | null;
  saving?: boolean;
  saveLabel: string;
  cancelLabel: string;
  formatLabel?: string;
  revertLabel?: string;
  retryLabel?: string;
  examplesTitle?: string;
  examples?: SharedJsonConfigExample[];
  validateParsed?: (parsed: unknown) => SharedJsonConfigValidationResult;
  onSave: (nextJson: string) => Promise<boolean | void>;
  onClose: () => void;
  onRetryLoad?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  testIdPrefix?: string;
}

interface JsonSyntaxErrorInfo {
  message: string;
  line?: number;
  column?: number;
}

function parseJsonSyntaxError(input: string, error: unknown): JsonSyntaxErrorInfo {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = rawMessage.replace(/\s+at position \d+$/, '');
  const posMatch =
    rawMessage.match(/position\s+(\d+)/i) ??
    rawMessage.match(/at position\s+(\d+)/i) ??
    rawMessage.match(/char(?:acter)?\s+(\d+)/i);
  const position = posMatch ? Number(posMatch[1]) : undefined;
  if (typeof position === 'number' && Number.isFinite(position)) {
    const prefix = input.slice(0, Math.max(0, position));
    const lines = prefix.split('\n');
    return {
      message,
      line: lines.length,
      column: (lines[lines.length - 1]?.length ?? 0) + 1,
    };
  }
  return { message };
}

function formatSyntaxError(info: JsonSyntaxErrorInfo): string {
  if (typeof info.line === 'number' && typeof info.column === 'number') {
    return `JSON syntax error (line ${info.line}, col ${info.column}): ${info.message}`;
  }
  return `JSON syntax error: ${info.message}`;
}

function tryFormatJson(input: string): string | null {
  try {
    return JSON.stringify(JSON.parse(input), null, 2);
  } catch {
    return null;
  }
}

export const SharedJsonConfigModal: React.FC<SharedJsonConfigModalProps> = ({
  open,
  title,
  description,
  secretWarning,
  initialValue,
  placeholder,
  loading = false,
  loadingLabel = 'Loading...',
  loadError = null,
  saving = false,
  saveLabel,
  cancelLabel,
  formatLabel = 'Format JSON',
  revertLabel = 'Revert',
  retryLabel = 'Reload',
  examplesTitle,
  examples,
  validateParsed,
  onSave,
  onClose,
  onRetryLoad,
  onDirtyChange,
  testIdPrefix = 'shared-json-config',
}) => {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState(initialValue);
  const [baseline, setBaseline] = useState(initialValue);
  const [hasUserEdited, setHasUserEdited] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [internalSaving, setInternalSaving] = useState(false);
  const wasOpenRef = useRef(false);

  const isSaving = saving || internalSaving;

  // Sync draft from initialValue only when opening fresh or when async load finishes
  // before the user has typed into the editor. Never overwrite an active user draft!
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true;
      setDraft(initialValue);
      setBaseline(initialValue);
      setHasUserEdited(false);
      setSubmitError(null);
      return;
    }

    if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      setSubmitError(null);
      return;
    }

    if (open && !loading && !hasUserEdited && initialValue !== baseline) {
      setDraft(initialValue);
      setBaseline(initialValue);
    }
  }, [open, loading, initialValue, baseline, hasUserEdited]);

  const dirty = draft !== baseline;

  useEffect(() => {
    onDirtyChange?.(open && dirty);
  }, [open, dirty, onDirtyChange]);

  const syntaxError = useMemo<JsonSyntaxErrorInfo | null>(() => {
    if (!open || !draft.trim()) return null;
    try {
      JSON.parse(draft);
      return null;
    } catch (error) {
      return parseJsonSyntaxError(draft, error);
    }
  }, [draft, open]);

  const canFormat = useMemo(() => {
    if (!draft.trim()) return false;
    return tryFormatJson(draft) !== null;
  }, [draft]);

  const handleDraftChange = useCallback((nextValue: string) => {
    setHasUserEdited(true);
    setDraft(nextValue);
    setSubmitError(null);
  }, []);

  const handleFormat = useCallback(() => {
    const formatted = tryFormatJson(draft);
    if (!formatted) return;
    setHasUserEdited(true);
    setDraft(formatted);
    setSubmitError(null);
  }, [draft]);

  const handleRevert = useCallback(() => {
    setDraft(baseline);
    setHasUserEdited(false);
    setSubmitError(null);
  }, [baseline]);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key !== 'Tab') return;
      event.preventDefault();
      const indent = '  ';
      const start = event.currentTarget.selectionStart ?? 0;
      const end = event.currentTarget.selectionEnd ?? 0;
      const setSelection = (nextStart: number, nextEnd: number) => {
        requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (!el) return;
          el.focus();
          el.setSelectionRange(nextStart, nextEnd);
        });
      };

      if (start === end) {
        if (!event.shiftKey) {
          handleDraftChange(draft.slice(0, start) + indent + draft.slice(end));
          setSelection(start + indent.length, start + indent.length);
          return;
        }
        const lineStart = draft.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
        const nextNewline = draft.indexOf('\n', start);
        const lineEnd = nextNewline === -1 ? draft.length : nextNewline;
        const line = draft.slice(lineStart, lineEnd);
        const removeCount = line.startsWith(indent)
          ? indent.length
          : line.startsWith('\t')
            ? 1
            : 0;
        if (removeCount === 0) return;
        handleDraftChange(draft.slice(0, lineStart) + line.slice(removeCount) + draft.slice(lineEnd));
        const nextPos = Math.max(lineStart, start - removeCount);
        setSelection(nextPos, nextPos);
        return;
      }

      const endForLine = end > 0 && draft[end - 1] === '\n' ? end - 1 : end;
      const lineStart = draft.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
      const nextNewline = draft.indexOf('\n', endForLine);
      const lineEnd = nextNewline === -1 ? draft.length : nextNewline;
      const lines = draft.slice(lineStart, lineEnd).split('\n');

      if (!event.shiftKey) {
        const indented = lines.map((line) => indent + line).join('\n');
        handleDraftChange(draft.slice(0, lineStart) + indented + draft.slice(lineEnd));
        setSelection(start + indent.length, end + indent.length * lines.length);
        return;
      }

      let removedTotal = 0;
      const removedPerLine: number[] = [];
      const outdented = lines
        .map((line) => {
          const removed = line.startsWith(indent) ? indent.length : line.startsWith('\t') ? 1 : 0;
          removedPerLine.push(removed);
          removedTotal += removed;
          return line.slice(removed);
        })
        .join('\n');
      const nextStart = Math.max(lineStart, start - (removedPerLine[0] ?? 0));
      handleDraftChange(draft.slice(0, lineStart) + outdented + draft.slice(lineEnd));
      setSelection(nextStart, Math.max(nextStart, end - removedTotal));
    },
    [draft, handleDraftChange],
  );

  const handlePaste = useCallback(
    (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const pasted = event.clipboardData.getData('text');
      if (!pasted) return;
      const start = event.currentTarget.selectionStart ?? 0;
      const end = event.currentTarget.selectionEnd ?? 0;
      const isWholeReplace =
        draft.trim().length === 0 || (start === 0 && end === draft.length);
      if (!isWholeReplace) return;
      const formatted = tryFormatJson(pasted);
      if (!formatted) return;
      event.preventDefault();
      handleDraftChange(formatted);
      requestAnimationFrame(() => {
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(formatted.length, formatted.length);
      });
    },
    [draft, handleDraftChange],
  );

  const handleSave = async () => {
    if (isSaving || loading) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(draft);
    } catch (error) {
      setSubmitError(formatSyntaxError(parseJsonSyntaxError(draft, error)));
      return;
    }

    if (validateParsed) {
      const validation = validateParsed(parsed);
      if (!validation.valid) {
        setSubmitError(validation.error || 'Invalid JSON configuration.');
        return;
      }
    }

    setSubmitError(null);
    setInternalSaving(true);
    try {
      const result = await onSave(draft);
      if (result === false) {
        // Caller handled notification/error; preserve user's draft and keep dialog open.
        return;
      }
      setBaseline(draft);
      setHasUserEdited(false);
      onClose();
    } catch (error) {
      // Preserve the user's edited draft when save/validation fails!
      setSubmitError(error instanceof Error ? error.message : String(error));
    } finally {
      setInternalSaving(false);
    }
  };

  const inlineError = submitError ?? (syntaxError ? formatSyntaxError(syntaxError) : null);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !isSaving) {
          onClose();
        }
      }}
      size="lg"
    >
      <DialogHeader>
        <DialogHeading>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeading>
        {!isSaving && <DialogClose />}
      </DialogHeader>

      <DialogBody inset="none">
        <div
          className="shared-json-config-modal"
          data-openbitfun-component="shared-json-config-modal"
          data-openbitfun-part="root"
          data-testid={`${testIdPrefix}-modal`}
        >
          {description && (
            <p className="shared-json-config-modal__hint" data-openbitfun-component="shared-json-config-modal" data-openbitfun-part="hint">{description}</p>
          )}
          {secretWarning && (
            <p className="shared-json-config-modal__warning" role="note">
              {secretWarning}
            </p>
          )}

          {loading ? (
            <div
              className="shared-json-config-modal__state"
              data-openbitfun-component="shared-json-config-modal"
              data-openbitfun-part="state"
              data-testid={`${testIdPrefix}-loading`}
              role="status"
            >
              {loadingLabel}
            </div>
          ) : loadError ? (
            <div
              className="shared-json-config-modal__state shared-json-config-modal__state--error"
              data-openbitfun-component="shared-json-config-modal"
              data-openbitfun-part="state"
              data-testid={`${testIdPrefix}-load-error`}
              role="alert"
            >
              <p className="shared-json-config-modal__error-text">{loadError}</p>
              {onRetryLoad && (
                <Button size="sm" variant="outline" onClick={onRetryLoad}>
                  {retryLabel}
                </Button>
              )}
            </div>
          ) : (
            <>
              <div className="shared-json-config-modal__toolbar" data-openbitfun-component="shared-json-config-modal" data-openbitfun-part="editor">
                <Button
                  size="sm"
                  variant="quiet"
                  leadingIcon={<Wand2 size={13} aria-hidden="true" />}
                  onClick={handleFormat}
                  disabled={isSaving || !canFormat}
                  data-testid={`${testIdPrefix}-format`}
                >
                  {formatLabel}
                </Button>
                <Button
                  size="sm"
                  variant="quiet"
                  leadingIcon={<RotateCcw size={13} aria-hidden="true" />}
                  onClick={handleRevert}
                  disabled={isSaving || !dirty}
                  data-testid={`${testIdPrefix}-revert`}
                >
                  {revertLabel}
                </Button>
              </div>

              <Textarea
                ref={textareaRef}
                data-testid={`${testIdPrefix}-input`}
                className="shared-json-config-modal__textarea"
                value={draft}
                onChange={(event) => handleDraftChange(event.target.value)}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
                rows={16}
                placeholder={placeholder}
                variant="outlined"
                spellCheck={false}
                disabled={isSaving}
                invalid={Boolean(inlineError)}
              />

              {inlineError && (
                <div
                  className="shared-json-config-modal__error"
                  data-testid={`${testIdPrefix}-error`}
                  role="alert"
                >
                  <AlertCircle size={14} className="shared-json-config-modal__error-icon" aria-hidden="true" />
                  <span className="shared-json-config-modal__error-text">{inlineError}</span>
                </div>
              )}

              {examples && examples.length > 0 && (
                <details className="shared-json-config-modal__examples">
                  <summary>{examplesTitle || 'Examples'}</summary>
                  <div className="shared-json-config-modal__examples-list">
                    {examples.map((example) => (
                      <div key={example.title} className="shared-json-config-modal__example">
                        <h5>{example.title}</h5>
                        <pre>{example.code}</pre>
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </>
          )}
        </div>
      </DialogBody>

      <DialogFooter>
        <Button
          variant="fill"
          size="sm"
          onClick={onClose}
          disabled={isSaving}
          data-testid={`${testIdPrefix}-cancel`}
        >
          {cancelLabel}
        </Button>
        <Button
          variant="primary"
          size="sm"
          onClick={() => { void handleSave(); }}
          loading={isSaving}
          disabled={isSaving || loading || Boolean(loadError) || !dirty}
          data-testid={`${testIdPrefix}-save`}
        >
          {saveLabel}
        </Button>
      </DialogFooter>
    </Dialog>
  );
};

export default SharedJsonConfigModal;
