import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { maskAccountEmail, shortKeyHash } from './homeFormat';
import type { VibeProviderQuota } from './useVibeQuotaProviders';

export interface VibeAccountPickerProps {
  accounts: VibeProviderQuota['accounts'];
  viewingAccountId: string | null | undefined;
  emailMasked: boolean;
  isActive: boolean;
  onInspect: (accountId: string) => void;
}

export const VibeAccountPicker: React.FC<VibeAccountPickerProps> = ({
  accounts,
  viewingAccountId,
  emailMasked,
  isActive,
  onInspect,
}) => {
  const { t } = useI18n('scenes/personal-overview');
  const [open, setOpen] = useState(false);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listboxId = useId();

  const currentIdx = Math.max(
    0,
    accounts.findIndex((acc) => acc.id === viewingAccountId),
  );
  const currentAccount = accounts[currentIdx] ?? accounts[0] ?? null;

  useEffect(() => {
    if (!isActive) {
      setOpen(false);
    }
  }, [isActive]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(ev.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (open) {
      setFocusedIndex(currentIdx);
      const timer = window.requestAnimationFrame(() => {
        optionRefs.current[currentIdx]?.focus();
      });
      return () => window.cancelAnimationFrame(timer);
    }
    return undefined;
  }, [open, currentIdx]);

  const formatAccountName = useCallback(
    (acc: VibeProviderQuota['accounts'][number]) => {
      const raw = acc.email || acc.label;
      return emailMasked ? maskAccountEmail(raw) : raw;
    },
    [emailMasked],
  );

  const handleSelectAccount = useCallback(
    (accountId: string) => {
      onInspect(accountId);
      setOpen(false);
      triggerRef.current?.focus();
    },
    [onInspect],
  );

  const handleTriggerKeyDown = (ev: React.KeyboardEvent<HTMLButtonElement>) => {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp' || ev.key === 'Enter' || ev.key === ' ') {
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        setOpen(true);
      }
    }
  };

  const handleMenuKeyDown = (ev: React.KeyboardEvent<HTMLDivElement>) => {
    if (accounts.length === 0) return;
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      const next = (focusedIndex + 1) % accounts.length;
      setFocusedIndex(next);
      optionRefs.current[next]?.focus();
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      const next = (focusedIndex - 1 + accounts.length) % accounts.length;
      setFocusedIndex(next);
      optionRefs.current[next]?.focus();
    } else if (ev.key === 'Home') {
      ev.preventDefault();
      setFocusedIndex(0);
      optionRefs.current[0]?.focus();
    } else if (ev.key === 'End') {
      ev.preventDefault();
      const last = accounts.length - 1;
      setFocusedIndex(last);
      optionRefs.current[last]?.focus();
    } else if (ev.key === 'Tab') {
      setOpen(false);
    }
  };

  if (!currentAccount || accounts.length <= 1) return null;

  const triggerText = `${formatAccountName(currentAccount)}${
    currentAccount.active ? t('home.accounts.currentTag') : ` #${shortKeyHash(currentAccount.id)}`
  }`;

  return (
    <div className="vb-account-picker" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`vb-account-trigger${open ? ' is-open' : ''}`}
        data-testid="flint-home-account-picker"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={t('home.accounts.pickerAria')}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className="vb-account-trigger-label">{triggerText}</span>
        <ChevronDown
          size={12}
          className={`vb-account-trigger-caret${open ? ' is-open' : ''}`}
          aria-hidden="true"
        />
      </button>

      {open ? (
        <div
          id={listboxId}
          role="listbox"
          aria-label={t('home.accounts.listAria')}
          className="vb-account-popover"
          data-testid="flint-home-account-menu"
          onKeyDown={handleMenuKeyDown}
        >
          <div className="vb-account-popover-head">{t('home.accounts.previewHint')}</div>
          <div className="vb-account-popover-list">
            {accounts.map((acc, idx) => {
              const isSelected = acc.id === viewingAccountId;
              const labelText = formatAccountName(acc);
              return (
                <button
                  key={acc.id}
                  ref={(el) => {
                    optionRefs.current[idx] = el;
                  }}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  data-testid={`flint-home-account-option-${acc.id}`}
                  className={`vb-account-option${isSelected ? ' is-selected' : ''}`}
                  onClick={() => handleSelectAccount(acc.id)}
                  onMouseEnter={() => setFocusedIndex(idx)}
                >
                  <span className="vb-account-option-check" aria-hidden="true">
                    {isSelected ? <Check size={12} /> : null}
                  </span>
                  <span className="vb-account-option-main">
                    <span className="vb-account-option-name" title={labelText}>
                      {labelText}
                    </span>
                    <span className="vb-account-option-meta">
                      {acc.active ? t('home.accounts.currentActive') : `#${shortKeyHash(acc.id)}`}
                    </span>
                  </span>
                  {acc.minRemaining != null ? (
                    <span
                      className={`vb-account-option-pct${acc.minRemaining < 20 ? ' is-low' : ''}`}
                    >
                      {Math.round(acc.minRemaining)}%
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
};
