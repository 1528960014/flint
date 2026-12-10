import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { hasAtRiskEditorDrafts, requestDraftGuard } from '@/domains/draftGuard';
import { useDraftUnloadGuard } from './useDraftUnloadGuard';

vi.mock('@/domains/draftGuard', () => ({
  hasAtRiskEditorDrafts: vi.fn(),
  requestDraftGuard: vi.fn(),
}));
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.clearAllMocks());

it('synchronously vetoes an unannounced unload only for a dirty renderer', async () => {
  const root = createRoot(document.createElement('div'));
  function Probe() { useDraftUnloadGuard(); return null; }
  const unload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  await act(async () => root.render(<Probe />));
  expect(unload()).toBe(true);
  vi.mocked(hasAtRiskEditorDrafts).mockReturnValue(true);
  vi.mocked(requestDraftGuard).mockResolvedValue(false);
  expect(unload()).toBe(false);
  expect(requestDraftGuard).toHaveBeenCalledTimes(1);
  act(() => root.unmount());
  expect(unload()).toBe(true);
});
