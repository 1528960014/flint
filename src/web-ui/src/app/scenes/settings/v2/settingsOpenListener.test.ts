import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useSceneStore } from '@/app/stores/sceneStore';
import { useSettingsStore } from '../settingsStore';
import { navigateToSettingsRow } from './settingsOpenListener';

describe('settingsOpenListener (flint://settings-open)', () => {
  beforeEach(() => {
    useSettingsStore.setState({ activePageId: 'application.general', location: undefined });
  });

  it('opens settings and navigates directly to a known catalog row', () => {
    const openScene = vi.spyOn(useSceneStore.getState(), 'openScene').mockImplementation(() => undefined);
    const ok = navigateToSettingsRow('stream-timeouts');
    expect(ok).toBe(true);
    expect(openScene).toHaveBeenCalledWith('settings');
    const state = useSettingsStore.getState();
    expect(state.activePageId).toBe('ai.models');
    expect(state.location?.rowId).toBe('stream-timeouts');
    expect(state.location?.flash).toBe(true);
    openScene.mockRestore();
  });

  it('returns false for empty or unknown row ids without opening settings', () => {
    const openScene = vi.spyOn(useSceneStore.getState(), 'openScene').mockImplementation(() => undefined);
    expect(navigateToSettingsRow('   ')).toBe(false);
    expect(navigateToSettingsRow('nonexistent.row.id')).toBe(false);
    expect(openScene).not.toHaveBeenCalled();
    openScene.mockRestore();
  });
});
