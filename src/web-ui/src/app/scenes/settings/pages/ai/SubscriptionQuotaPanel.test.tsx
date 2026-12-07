// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SubscriptionQuotaPanel } from './SubscriptionQuotaPanel';

const useSubscriptionQuotaMock = vi.hoisted(() => vi.fn());
vi.mock('@/infrastructure/config/hooks/useSubscriptionQuota', () => ({
  useSubscriptionQuota: useSubscriptionQuotaMock,
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  useSubscriptionQuotaMock.mockReset();
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => act(() => root.unmount()));

it('keeps rate-limit probing and quota rendering disabled by default', () => {
  act(() => root.render(<SubscriptionQuotaPanel provider="zcode" identity="fixture" active supported />));
  expect(container.innerHTML).toBe('');
  expect(useSubscriptionQuotaMock).not.toHaveBeenCalled();
});

it('invokes renderInline with empty quota parts without probing', () => {
  const renderInline = vi.fn(({ plan, quota, loading }) => (
    <div data-loading={String(loading)}>{plan}{quota}inline-slot</div>
  ));
  act(() => root.render(
    <SubscriptionQuotaPanel provider="codex" accountId="slot-a" identity="fixture" active supported inline renderInline={renderInline} />,
  ));
  expect(renderInline).toHaveBeenCalledWith({ plan: null, quota: null, loading: false });
  expect(container.textContent).toBe('inline-slot');
  expect(useSubscriptionQuotaMock).not.toHaveBeenCalled();
});

it('preserves account header chrome when accountLabel, headerLeading, or headerActions are supplied', () => {
  act(() => root.render(
    <SubscriptionQuotaPanel
      provider="codex"
      accountId="slot-a"
      identity="fixture"
      active
      supported
      compact
      inline
      accountLabel={<span>account@example.invalid</span>}
      headerLeading={<input type="checkbox" aria-label="Select account" />}
      headerActions={<button>Move up</button>}
    />,
  ));
  const header = container.querySelector('[data-openbitfun-part="quotaHeader"]')!;
  expect(header).not.toBeNull();
  expect(header.textContent).toContain('account@example.invalid');
  expect(header.querySelector('input[type="checkbox"]')?.parentElement).toBe(header);
  expect(header.querySelector('button')?.textContent).toBe('Move up');
  expect(header.querySelector('[data-openbitfun-part="quotaMeter"]')).toBeNull();
  expect(useSubscriptionQuotaMock).not.toHaveBeenCalled();
});
