import { useSyncExternalStore } from 'react';

export const DEFAULT_EFFORT_VISUALS_ENABLED = true;
export const EFFORT_VISUALS_STORAGE_KEY = 'openbitfun:appearance:effortVisuals';

export type EffortBand = 'auto' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface EffortStop {
  value: string;
  label: string;
}

export interface EffortPaint {
  position: number;
  band: EffortBand;
}

const BANDS: readonly EffortBand[] = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'];
const listeners = new Set<() => void>();

function readStored(): boolean {
  try {
    if (typeof window === 'undefined') return DEFAULT_EFFORT_VISUALS_ENABLED;
    const raw = window.localStorage.getItem(EFFORT_VISUALS_STORAGE_KEY);
    if (raw === 'false' || raw === '0') return false;
    if (raw === 'true' || raw === '1') return true;
  } catch {
    // Storage may be unavailable in sandboxed or private frames.
  }
  return DEFAULT_EFFORT_VISUALS_ENABLED;
}

let cached = readStored();

function notify() {
  for (const listener of listeners) listener();
}

export function getEffortVisualsEnabled(): boolean {
  return cached;
}

export function setEffortVisualsEnabled(next: boolean): void {
  const normalized = Boolean(next);
  if (cached === normalized) return;
  cached = normalized;
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(EFFORT_VISUALS_STORAGE_KEY, String(normalized));
    }
  } catch {
    // Keep the in-memory preference if persistence fails.
  }
  notify();
}

export function resetEffortVisualsForTests(value = DEFAULT_EFFORT_VISUALS_ENABLED): void {
  cached = value;
  notify();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useEffortVisuals(): readonly [boolean, (next: boolean) => void] {
  const enabled = useSyncExternalStore(subscribe, getEffortVisualsEnabled, () => DEFAULT_EFFORT_VISUALS_ENABLED);
  return [enabled, setEffortVisualsEnabled] as const;
}

export function effortBandForValue(value: string): EffortBand | null {
  const key = value.trim().toLowerCase().replace(/^preset:/, '').replace(/[\s-]+/g, '_');
  if (!key || key === 'auto' || key === 'default' || key === 'adaptive' || key === 'off' || key === 'none' || key === 'disabled' || key === 'on') {
    return 'auto';
  }
  if (key === 'minimal' || key === 'min' || key === 'low') return 'low';
  if (key === 'medium' || key === 'med') return 'medium';
  if (key === 'high') return 'high';
  if (key === 'xhigh' || key === 'extra_high' || key === 'extra' || key === 'very_high') return 'xhigh';
  if (key === 'max' || key === 'maximum') return 'max';
  return null;
}

export function effortPaintForStops(options: readonly EffortStop[], stop: number): EffortPaint {
  const last = options.length - 1;
  const bounded = Math.max(0, Math.min(stop, Math.max(0, last)));
  const position = last > 0 ? bounded / last : 0;
  const option = options[Math.round(bounded)];
  const named = option ? effortBandForValue(option.value) ?? effortBandForValue(option.label) : null;
  if (named) return { position, band: named };
  return { position, band: BANDS[Math.round(position * (BANDS.length - 1))] ?? 'auto' };
}
