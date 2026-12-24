import { Button, Icon } from '@openbitfun/ui';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import {
  characterPackService,
  useCharacterPacks,
} from '@/infrastructure/config/services/CharacterPackService';
import {
  SceneGraphCharacter,
  type CharacterPackDescriptor,
} from '@/shared/character-engine';
import {
  formatAssistantCharacterPresetId,
  listAssistantAvatarPresetsForPack,
} from '@/shared/ui/AssistantAvatar/assistantAvatarPresets';
import {
  parseAssistantAvatarValue,
  serializeAssistantAvatarValue,
} from '@/shared/ui/AssistantAvatar/assistantAvatarSelection';
import { resizeAssistantImage } from './resizeAssistantImage';
import './AssistantPicturePicker.scss';

export interface AssistantPicturePickerProps {
  value?: string | null;
  stableKey?: string | null;
  assistantName?: string;
  disabled?: boolean;
  centered?: boolean;
  onChange: (value: string) => void;
  /** Optional host integration. Return a resized data URL, or update the controlled value itself. */
  onGenerate?: () => string | void | Promise<string | void>;
}

export const AssistantPicturePicker: React.FC<AssistantPicturePickerProps> = ({
  value,
  stableKey,
  assistantName,
  disabled = false,
  centered = false,
  onChange,
  onGenerate,
}) => {
  const { t } = useTranslation('common');
  const { packs, assistantPackId } = useCharacterPacks();
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [importingPack, setImportingPack] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selection = useMemo(
    () => parseAssistantAvatarValue(value, stableKey, assistantPackId),
    [value, stableKey, assistantPackId],
  );

  const [activePackId, setActivePackId] = useState<string>(selection.packId);
  const lastSelectionPackRef = useRef<string>(selection.packId);

  useEffect(() => {
    if (!selection.customImage && selection.packId !== lastSelectionPackRef.current) {
      lastSelectionPackRef.current = selection.packId;
      if (packs.some((pack) => pack.id === selection.packId)) {
        setActivePackId(selection.packId);
      }
    }
  }, [selection.customImage, selection.packId, packs]);

  const activePack: CharacterPackDescriptor = useMemo(
    () => packs.find((pack) => pack.id === activePackId) ?? packs[0],
    [packs, activePackId],
  );

  const packPresets = useMemo(
    () => listAssistantAvatarPresetsForPack(activePack?.id),
    [activePack?.id],
  );

  const selectCharacter = useCallback((packId: string, characterIndex: number) => {
    lastSelectionPackRef.current = packId;
    onChange(formatAssistantCharacterPresetId(packId, characterIndex));
  }, [onChange]);

  const handleSelectPack = useCallback((packId: string) => {
    setActivePackId(packId);
  }, []);

  const handleImportPack = useCallback(async () => {
    if (disabled || importingPack) return;
    setImportingPack(true);
    setError(null);
    try {
      const imported = await characterPackService.pickAndImportPack();
      if (imported) {
        setActivePackId(imported.id);
        void characterPackService.setAssistantPackId(imported.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('nav.assistants.createModal.avatar.loadFailed'));
    } finally {
      setImportingPack(false);
    }
  }, [disabled, importingPack, t]);

  const applyFile = useCallback(async (file?: File) => {
    if (!file || disabled || busy) return;
    setBusy(true);
    setError(null);
    try {
      const customImage = await resizeAssistantImage(file);
      onChange(customImage);
    } catch {
      setError(t('nav.assistants.createModal.avatar.loadFailed'));
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  }, [busy, disabled, onChange, t]);

  useEffect(() => {
    const handlePaste = (event: ClipboardEvent) => {
      const file = Array.from(event.clipboardData?.files ?? []).find((item) => item.type.startsWith('image/'));
      if (!file || disabled) return;
      event.preventDefault();
      void applyFile(file);
    };
    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [applyFile, disabled]);

  const generate = async () => {
    if (!onGenerate || disabled || busy) return;
    setBusy(true);
    setError(null);
    try {
      const generated = await onGenerate();
      if (typeof generated === 'string') onChange(generated);
    } catch {
      setError(t('nav.assistants.createModal.avatar.loadFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className={`assistant-picture-picker${centered ? ' is-centered' : ''}${dragging ? ' is-dragging' : ''}`}
      data-openbitfun-component="assistant-avatar"
      data-openbitfun-part="picturePicker"
      aria-label={t('nav.assistants.createModal.avatar.title')}
      data-testid="assistant-picture-picker"
      onDragOver={(event) => {
        if (disabled) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        void applyFile(event.dataTransfer.files[0]);
      }}
    >
      <div className="assistant-picture-picker__heading">
        <span>{t('nav.assistants.createModal.avatar.mascots')}</span>
        <span>{t('nav.assistants.createModal.avatar.hint')}</span>
      </div>

      <div className="assistant-picture-picker__packs" role="tablist" aria-label={t('nav.assistants.createModal.avatar.mascots')}>
        {packs.map((pack) => {
          const isActive = pack.id === activePack?.id;
          return (
            <button
              key={pack.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              className={`assistant-picture-picker__pack-tab${isActive ? ' is-active' : ''}`}
              disabled={disabled}
              onClick={() => handleSelectPack(pack.id)}
            >
              <span>{pack.displayName}</span>
              <span className="assistant-picture-picker__pack-count">{pack.characterCount}</span>
            </button>
          );
        })}
        {isDesktopRuntime() ? (
          <button
            type="button"
            className="assistant-picture-picker__pack-import"
            disabled={disabled || importingPack}
            onClick={() => void handleImportPack()}
          >
            <Icon name="upload" size="2xs" />
            <span>{importingPack ? '...' : '+ .zip'}</span>
          </button>
        ) : null}
      </div>

      <div className="assistant-picture-picker__mascots" role="radiogroup" aria-label={activePack?.displayName ?? t('nav.assistants.createModal.avatar.mascots')}>
        {packPresets.map((preset) => {
          const selected =
            !selection.customImage
            && selection.packId === preset.packId
            && selection.characterIndex === preset.characterIndex;
          return (
            <button
              key={preset.id}
              type="button"
              className="assistant-picture-picker__mascot"
              role="radio"
              aria-checked={selected}
              aria-label={t('nav.assistants.createModal.avatar.useMascot', {
                id: `${preset.packId} #${preset.characterIndex + 1}`,
              })}
              title={`${activePack?.displayName ?? preset.packId} #${preset.characterIndex + 1}${assistantName ? ` · ${assistantName}` : ''}`}
              disabled={disabled}
              onClick={() => selectCharacter(preset.packId, preset.characterIndex)}
            >
              <span className="assistant-picture-picker__character-tile" aria-hidden="true">
                <SceneGraphCharacter
                  packId={preset.packId}
                  characterIndex={preset.characterIndex}
                  state="idle"
                  animate={false}
                  size={40}
                  aria-hidden
                />
              </span>
            </button>
          );
        })}
      </div>

      <div className="assistant-picture-picker__actions">
        <input
          ref={inputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="assistant-picture-picker__file"
          data-testid="assistant-avatar-file-input"
          disabled={disabled || busy}
          onChange={(event) => void applyFile(event.target.files?.[0])}
        />
        <Button type="button" variant="secondary" size="sm" disabled={disabled || busy} onClick={() => inputRef.current?.click()}>
          <Icon name="upload" size="sm" />
          {busy ? t('nav.assistants.createModal.avatar.processing') : t('nav.assistants.createModal.avatar.upload')}
        </Button>
        {onGenerate ? (
          <Button type="button" variant="secondary" size="sm" disabled={disabled || busy} onClick={() => void generate()}>
            {t('nav.assistants.createModal.avatar.generate')}
          </Button>
        ) : null}
        {selection.customImage ? (
          <Button
            type="button"
            variant="quiet"
            size="sm"
            disabled={disabled || busy}
            onClick={() => onChange(serializeAssistantAvatarValue({
              ...selection,
              customImage: null,
            }))}
          >
            {t('nav.assistants.createModal.avatar.removeCustom')}
          </Button>
        ) : null}
      </div>
      <span className="assistant-picture-picker__drop-hint">{t('nav.assistants.createModal.avatar.dropHint')}</span>
      {error ? <p role="alert" className="assistant-picture-picker__error">{error}</p> : null}
    </section>
  );
};

export default AssistantPicturePicker;
