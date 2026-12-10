import { useCallback, useEffect, useRef, useState } from 'react';
import { daemonSdk } from '@/daemon-sdk';
import { applyTypographyToDocument, readLocalCustomSkins, resolveSkinById, slugifySkinId, writeLocalCustomSkins } from '@/domains/stores/settingsConfigHelpers';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { FLINT_OBSIDIAN_ID, FLINT_PAPER_ID, parseSkin, projectSkinToDocument } from '@/tokens';
import { optionalConfig } from './preferences';
import { useSectionDirty } from './useSectionDirty';

function snapshot() {
  const { skinId, appearancePreference, resolvedMode, customSkinsById, fontPreset, cjkWeightLock, fontSizeScale, reducedMotion } =
    useSettingsConfigStore.getState();
  return { skinId, appearancePreference, resolvedMode, customSkinsById, fontPreset, cjkWeightLock, fontSizeScale, reducedMotion };
}
type Snapshot = ReturnType<typeof snapshot>;
function restore(state: Snapshot) {
  useSettingsConfigStore.setState(state);
  projectSkinToDocument(resolveSkinById(state.skinId, state.customSkinsById), state.resolvedMode);
  applyTypographyToDocument(state.fontPreset, state.cjkWeightLock, state.fontSizeScale);
  document.documentElement.setAttribute('data-flint-reduced-motion', state.reducedMotion);
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export async function commitAppearance(before: Snapshot, next: Snapshot) {
  const orig = await optionalConfig<unknown>('appearance', {});
  if (!object(orig)) throw new Error('外观配置格式未知，未覆盖原值');
  const value = { ...orig };
  if (before.skinId !== next.skinId) value.skinId = next.skinId;
  if (before.appearancePreference !== next.appearancePreference || before.skinId !== next.skinId) {
    value.mode = next.appearancePreference;
    if (value.selection == null || typeof value.selection === 'string') {
      value.selection = next.appearancePreference === 'system' ? 'system' : next.resolvedMode === 'light' ? FLINT_PAPER_ID : FLINT_OBSIDIAN_ID;
    }
  }
  if (before.reducedMotion !== next.reducedMotion) value.reducedMotion = next.reducedMotion;
  for (const key of ['fontPreset', 'cjkWeightLock', 'fontSizeScale'] as const) {
    if (before[key] === next[key]) continue;
    if (value.typography != null && !object(value.typography)) throw new Error('排版配置格式未知');
    value.typography = { ...(value.typography as object | undefined), [key]: next[key] };
  }
  const libraryChanged = before.customSkinsById !== next.customSkinsById;
  try {
    if (libraryChanged) {
      writeLocalCustomSkins(next.customSkinsById);
      if (Object.keys(next.customSkinsById).some(k => !readLocalCustomSkins()[k])) throw new Error('本机皮肤库保存失败');
    }
    // One config mutation for the preview. Preserve untouched legacy fields.
    await daemonSdk.config.set({ path: 'appearance', value });
  } catch (err) {
    if (libraryChanged) writeLocalCustomSkins(before.customSkinsById);
    throw err;
  }
}
export function useAppearancePreview() {
  const original = useRef<Snapshot | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  useSectionDirty('appearance:preview', dirty);
  useSectionDirty('appearance:saving', saving);
  const begin = () => {
    original.current ??= snapshot();
    setDirty(true); setFeedback(''); setError('');
  };
  const rollback = useCallback(() => {
    if (original.current) restore(original.current);
    original.current = null;
  }, []);
  useEffect(() => rollback, [rollback]);
  return {
    begin, dirty, saving, feedback, error,
    discard() { rollback(); setDirty(false); setFeedback(''); setError(''); },
    async save() {
      if (!original.current) return;
      setSaving(true); setError('');
      try { await commitAppearance(original.current, snapshot()); original.current = null; setDirty(false); setFeedback('已保存外观设置'); }
      catch (err) { setError('预览尚未保存：' + String(err)); }
      finally { setSaving(false); }
    },
    async importJson(source: string, name?: string) {
      const parsed = parseSkin(source, name);
      begin();
      const id = slugifySkinId(parsed.skin.name);
      const state = useSettingsConfigStore.getState();
      useSettingsConfigStore.setState({ customSkinsById: { ...state.customSkinsById, [id]: parsed.skin } });
      await state.selectSkin(id, false);
      return parsed;
    },
    async remove(id: string) {
      begin();
      const state = useSettingsConfigStore.getState();
      const next = { ...state.customSkinsById };
      delete next[id];
      useSettingsConfigStore.setState({ customSkinsById: next });
      if (id === state.skinId) await state.selectSkin(FLINT_OBSIDIAN_ID, false);
    },
  };
}
