import React from 'react';
import { SceneGraphCharacter, type CharacterState } from '@/shared/character-engine';
import { useCharacterPacks } from '@/infrastructure/config/services/CharacterPackService';
import { parseAssistantCharacterPresetId } from './assistantAvatarPresets';
import { parseAssistantAvatarValue } from './assistantAvatarSelection';
import { firstAvatarGrapheme } from './assistantAvatarValue';
import './AssistantAvatar.scss';

export type AssistantAvatarStatus = 'idle' | 'running' | 'attention' | 'unread' | 'error';
export type AssistantAvatarSize = number | 'sm' | 'md' | 'lg';

export interface AssistantAvatarProps {
  presetId?: string | null;
  emoji?: string | null;
  stableKey?: string | null;
  name?: string | null;
  size?: AssistantAvatarSize;
  status?: AssistantAvatarStatus;
  active?: boolean;
  decorative?: boolean;
  /** Play character motion when status is active or explicitly requested. */
  animate?: boolean;
  /** Target frame rate cap for animated scene-graph characters (defaults to 12). */
  fps?: number;
  /** Add a subtle figurine pedestal shadow beneath large hero avatars. */
  pedestal?: boolean;
  className?: string;
}

function mapStatusToCharacterState(status: AssistantAvatarStatus): CharacterState {
  switch (status) {
    case 'running':
      return 'edit';
    case 'attention':
      return 'help';
    case 'error':
      return 'dizzy';
    case 'unread':
      return 'done';
    case 'idle':
    default:
      return 'idle';
  }
}

const AssistantAvatar: React.FC<AssistantAvatarProps> = ({
  presetId,
  emoji,
  stableKey,
  name,
  size = 32,
  status = 'idle',
  active = false,
  decorative = true,
  animate,
  fps = 12,
  pedestal = false,
  className = '',
}) => {
  const { assistantPackId } = useCharacterPacks();
  const displayedEmoji = firstAvatarGrapheme(emoji ?? '');
  const trimmedPreset = presetId?.trim() ?? '';
  const hasExplicitPicture = Boolean(parseAssistantCharacterPresetId(trimmedPreset))
    || trimmedPreset.startsWith('data:image/')
    || trimmedPreset.startsWith('flint-mascot:v1:');
  const selection = parseAssistantAvatarValue(trimmedPreset, stableKey, assistantPackId);
  const usesPicture = hasExplicitPicture || !displayedEmoji;
  const isCustomPhoto = usesPicture && Boolean(selection.customImage);
  const isCharacter = usesPicture && !isCustomPhoto;
  const classes = [
    'assistant-avatar',
    isCharacter ? 'is-character' : isCustomPhoto ? 'is-image is-custom-photo' : 'is-emoji',
    pedestal && isCharacter && 'has-pedestal',
    active && 'is-active',
    status !== 'idle' && `is-${status}`,
    className,
  ].filter(Boolean).join(' ');
  const accessibleName = name?.trim() ? `${name.trim()} avatar` : 'Assistant avatar';
  const semanticSize = typeof size === 'number' ? undefined : size;
  const customSize = typeof size === 'number' ? `${size}px` : undefined;
  const characterState = mapStatusToCharacterState(status);
  const shouldAnimate = animate ?? (status === 'running' || status === 'attention' || status === 'error');
  const framing = shouldAnimate && status !== 'idle' ? 'stage' : 'tight';

  return (
    <span
      className={classes}
      data-openbitfun-component="assistant-avatar"
      data-openbitfun-part="root"
      data-openbitfun-family={usesPicture ? (selection.customImage ? 'custom-image' : selection.packId) : 'emoji'}
      data-openbitfun-preset={isCharacter ? `${selection.packId}:${selection.characterIndex}` : undefined}
      data-openbitfun-state={[active && 'active', status !== 'idle' && status].filter(Boolean).join(' ') || undefined}
      data-size={semanticSize}
      style={{
        ...(customSize ? { '--assistant-avatar-size': customSize } : {}),
      } as React.CSSProperties}
      role={decorative ? undefined : 'img'}
      aria-hidden={decorative ? 'true' : undefined}
      aria-label={decorative ? undefined : accessibleName}
    >
      <span className="assistant-avatar__art" aria-hidden="true">
        {usesPicture ? selection.customImage ? (
          <img
            className="assistant-avatar__image is-custom"
            src={selection.customImage}
            alt=""
            decoding="async"
            draggable={false}
          />
        ) : (
          <SceneGraphCharacter
            className="assistant-avatar__character"
            packId={selection.packId}
            characterIndex={selection.characterIndex}
            state={characterState}
            animate={shouldAnimate}
            framing={framing}
            fps={fps}
            aria-hidden
          />
        ) : (
          <span className="assistant-avatar__emoji">{displayedEmoji}</span>
        )}
      </span>
      {pedestal && isCharacter ? (
        <span className="assistant-avatar__pedestal" aria-hidden="true" />
      ) : null}
      {status === 'attention' || status === 'unread' || status === 'error' ? (
        <span className="assistant-avatar__status-dot" aria-hidden="true" />
      ) : null}
    </span>
  );
};

export default AssistantAvatar;
