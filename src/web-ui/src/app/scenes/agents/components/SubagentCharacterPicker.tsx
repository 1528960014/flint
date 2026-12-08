import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createOverlayPortal, subscribeOverlayInteraction } from '@openbitfun/ui';
import { Dices, Palette, Upload } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { getAppearanceOverlayHost } from '@/infrastructure/appearance/runtime/AppearanceOverlayHost';
import {
  characterPackService,
  useCharacterPacks,
} from '@/infrastructure/config/services/CharacterPackService';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { SceneGraphCharacter } from '@/shared/character-engine';
import { useAnchoredPopoverPosition } from '@/shared/utils/useAnchoredPopoverPosition';
import SubagentCharacterTile from './SubagentCharacterTile';
import {
  randomSubagentCharacter,
  type SubagentCharacter,
} from './subagentCharacterIdentity';
import './SubagentCharacterPicker.scss';

export interface SubagentCharacterPickerProps {
  agentName: string;
  character: SubagentCharacter;
  onChange: (character: SubagentCharacter) => void;
  variant?: 'icon' | 'tile';
  className?: string;
}

export const SubagentCharacterPicker: React.FC<SubagentCharacterPickerProps> = ({
  agentName,
  character,
  onChange,
  variant = 'icon',
  className = '',
}) => {
  const { t } = useTranslation('scenes/agents');
  const { packs } = useCharacterPacks();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const [activePackId, setActivePackId] = useState<string>(character.packId);
  const lastCharacterPackRef = useRef(character.packId);

  useEffect(() => {
    if (lastCharacterPackRef.current !== character.packId) {
      lastCharacterPackRef.current = character.packId;
      if (packs.some((pack) => pack.id === character.packId)) {
        setActivePackId(character.packId);
      }
      return;
    }
    if (!packs.some((pack) => pack.id === activePackId) && packs[0]) {
      setActivePackId(packs[0].id);
    }
  }, [activePackId, character.packId, packs]);

  const popoverLayout = useAnchoredPopoverPosition({
    open,
    anchorRef: triggerRef,
    popoverRef,
    preferredPlacement: 'top',
    alignment: 'end',
    gap: 8,
  });

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    const removePointer = subscribeOverlayInteraction(popoverRef, 'pointerdown', handlePointerDown);
    const removeKey = subscribeOverlayInteraction(popoverRef, 'keydown', handleKeyDown);
    return () => {
      removePointer?.();
      removeKey?.();
    };
  }, [open]);

  const activePack = useMemo(
    () => packs.find((pack) => pack.id === activePackId) ?? packs[0],
    [packs, activePackId],
  );

  const characterIndices = useMemo(
    () => Array.from({ length: Math.max(1, activePack?.characterCount ?? 25) }, (_, index) => index),
    [activePack?.characterCount],
  );

  const handleImportPack = async () => {
    if (importing) return;
    setImporting(true);
    try {
      const imported = await characterPackService.pickAndImportPack();
      if (imported) {
        setActivePackId(imported.id);
      }
    } finally {
      setImporting(false);
    }
  };

  return (
    <div
      ref={rootRef}
      className={`subagent-character-picker${open ? ' is-open' : ''} ${className}`.trim()}
      data-openbitfun-product-component="subagent-character-picker"
      data-openbitfun-product-part="root"
      onClick={event => event.stopPropagation()}
      onKeyDown={event => {
        if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
      }}
    >
      <div className="subagent-character-picker__actions">
        <button
          ref={triggerRef}
          type="button"
          className={`subagent-character-picker__trigger${variant === 'icon' ? ' is-icon' : ''}`}
          aria-label={t('element.chooseFor', { name: agentName })}
          title={t('element.chooseFor', { name: agentName })}
          aria-expanded={open}
          onClick={() => setOpen(current => !current)}
          data-testid="subagent-character-picker-trigger"
        >
          {variant === 'tile'
            ? <SubagentCharacterTile character={character} size={22} />
            : <Palette size={13} aria-hidden="true" />}
        </button>
        <button
          type="button"
          className="subagent-character-picker__random"
          aria-label={t('element.randomize')}
          title={t('element.randomize')}
          onClick={() => onChange(randomSubagentCharacter(character.packId, character.characterIndex))}
          data-testid="subagent-character-randomize"
        >
          <Dices size={13} aria-hidden="true" />
        </button>
      </div>

      {open ? createOverlayPortal(
        <div
          ref={popoverRef}
          className="subagent-character-picker__panel"
          style={{
            top: `${popoverLayout?.top ?? 0}px`,
            left: `${popoverLayout?.left ?? 0}px`,
            visibility: popoverLayout ? 'visible' : 'hidden',
          }}
          onClick={event => event.stopPropagation()}
        >
          <div className="subagent-character-picker__packs" role="tablist">
            {packs.map((pack) => {
              const isSelected = pack.id === activePack?.id;
              return (
                <button
                  key={pack.id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  className={`subagent-character-picker__pack-tab${isSelected ? ' is-active' : ''}`}
                  onClick={() => setActivePackId(pack.id)}
                >
                  <span>{pack.displayName}</span>
                </button>
              );
            })}
            {isDesktopRuntime() ? (
              <button
                type="button"
                className="subagent-character-picker__pack-import"
                disabled={importing}
                onClick={() => void handleImportPack()}
              >
                <Upload size={11} aria-hidden="true" />
                <span>{importing ? '...' : '+ .zip'}</span>
              </button>
            ) : null}
          </div>

          <div
            className="subagent-character-picker__grid"
            role="radiogroup"
            aria-label={activePack?.displayName ?? t('element.catalogLabel')}
          >
            {characterIndices.map((index) => {
              const isChecked =
                character.packId === activePack?.id && character.characterIndex === index;
              return (
                <button
                  key={`${activePack?.id}-${index}`}
                  type="button"
                  role="radio"
                  className="subagent-character-picker__option"
                  aria-checked={isChecked}
                  aria-label={`${activePack?.displayName ?? activePackId} #${index + 1}`}
                  title={`${activePack?.displayName ?? activePackId} #${index + 1}`}
                  onClick={() => {
                    onChange({ packId: activePack.id, characterIndex: index });
                    setOpen(false);
                  }}
                >
                  <SceneGraphCharacter
                    packId={activePack.id}
                    characterIndex={index}
                    state="idle"
                    animate={false}
                    framing="tight"
                    size={36}
                    aria-hidden
                  />
                </button>
              );
            })}
          </div>
          <p className="subagent-character-picker__hint">{t('element.visualOnly')}</p>
        </div>,
        getAppearanceOverlayHost(),
      ) : null}
    </div>
  );
};

export default SubagentCharacterPicker;
