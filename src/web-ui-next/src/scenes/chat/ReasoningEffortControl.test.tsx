import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EFFORT_VISUALS_STORAGE_KEY,
  resetEffortVisualsForTests,
  setEffortVisualsEnabled,
} from '@/domains/appearance/effortVisuals';
import { ComposerEffortSurface } from './ComposerEffortSurface';
import { ReasoningEffortControl } from './ReasoningEffortControl';

const stops = [
  { value: '', label: '自动' },
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
  { value: 'max', label: '极限' },
] as const;

describe('ReasoningEffortControl & ComposerEffortSurface', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    window.localStorage.removeItem(EFFORT_VISUALS_STORAGE_KEY);
    resetEffortVisualsForTests(true);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    resetEffortVisualsForTests(true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('opens the fluid capsule slider, selects a stop, and drives live composer lighting', async () => {
    const onChange = vi.fn();
    await act(async () => {
      root.render(
        <ComposerEffortSurface data-testid="composer-surface">
          <ReasoningEffortControl value="high" options={stops} onChange={onChange} />
        </ComposerEffortSurface>,
      );
    });

    const surface = host.querySelector<HTMLDivElement>('[data-testid="composer-surface"]')!;
    expect(surface.querySelector('.flint-effort-surface__light')).not.toBeNull();
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="reasoning-effort-trigger"]')!;
    expect(trigger.dataset.effortBand).toBe('high');
    expect(trigger.querySelector('[data-effort-ring]')).not.toBeNull();

    await act(async () => {
      trigger.click();
    });

    const slider = document.querySelector<HTMLDivElement>('[data-testid="reasoning-effort-slider"]')!;
    expect(slider.dataset.effortFluid).toBe('true');
    expect(slider.dataset.effortBand).toBe('high');

    const maxStop = document.querySelector<HTMLButtonElement>('button[data-effort-stop="max"]')!;
    await act(async () => {
      maxStop.click();
    });

    expect(onChange).toHaveBeenCalledWith('max');
    expect(surface.dataset.effortPulse).toBe('a');
  });

  it('falls back to compact native select and clears composer lighting when effort visuals are disabled', async () => {
    const onChange = vi.fn();
    await act(async () => {
      root.render(
        <ComposerEffortSurface data-testid="composer-surface">
          <ReasoningEffortControl value="medium" options={stops} onChange={onChange} />
        </ComposerEffortSurface>,
      );
    });

    const surface = host.querySelector<HTMLDivElement>('[data-testid="composer-surface"]')!;
    await act(async () => {
      setEffortVisualsEnabled(false);
    });

    expect(window.localStorage.getItem(EFFORT_VISUALS_STORAGE_KEY)).toBe('false');
    expect(surface.querySelector('.flint-effort-surface__light')).toBeNull();
    expect(surface.hasAttribute('data-effort')).toBe(false);
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="思考强度"]')!;
    expect(select).not.toBeNull();
    await act(async () => {
      select.value = 'low';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith('low');
  });

  it('keeps idle effort-surface.css free of 165Hz background-position animations and idle container-type', () => {
    const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), 'effort-surface.css'), 'utf8');
    expect(css).not.toContain('flint-effort-current');
    expect(css).not.toMatch(/background-position\s*:/);
    expect(css).not.toMatch(/background-size\s*:[^;]*240%/);
    expect(css).not.toMatch(/flint-effort-surface\[data-effort\]\s*>\s*\.flint-effort-surface__light\s*\{[^}]*container-type\s*:/);
    expect(css).not.toMatch(/flint-effort-surface\[data-effort\]\s*>\s*\.flint-effort-surface__light\s*\{[^}]*animation\s*:/);
  });
});
