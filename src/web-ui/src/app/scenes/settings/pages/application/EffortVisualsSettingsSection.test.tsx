// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  DEFAULT_EFFORT_VISUALS_ENABLED,
  EFFORT_VISUALS_STORAGE_KEY,
  effortVisualsStore,
} from '@/infrastructure/appearance/preferences/effortVisualsStore';
import EffortVisualsSettingsSection from './EffortVisualsSettingsSection';

vi.mock('@/infrastructure/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const host = document.createElement('div');
const root = createRoot(host);

afterEach(() => {
  act(() => root.render(null));
  effortVisualsStore.setState({ enabled: DEFAULT_EFFORT_VISUALS_ENABLED });
  window.localStorage.removeItem(EFFORT_VISUALS_STORAGE_KEY);
});

it('persists and reflects the fluid effort capsule & composer glow switch', () => {
  document.body.appendChild(host);
  act(() => root.render(<EffortVisualsSettingsSection />));
  const toggle = host.querySelector<HTMLInputElement>('input[data-testid="effort-visuals-switch"]')!;
  expect(toggle).toBeTruthy();
  expect(toggle.checked).toBe(true);

  act(() => { toggle.click(); });
  expect(effortVisualsStore.getState().enabled).toBe(false);
  expect(window.localStorage.getItem(EFFORT_VISUALS_STORAGE_KEY)).toBe('false');
  expect(toggle.checked).toBe(false);

  act(() => { effortVisualsStore.getState().setEnabled(true); });
  expect(toggle.checked).toBe(true);
  expect(window.localStorage.getItem(EFFORT_VISUALS_STORAGE_KEY)).toBe('true');
  host.remove();
});
