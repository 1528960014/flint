import React, { useEffect, useRef, useState } from 'react';
import { SceneGraphCharacter, type CharacterState } from '@/shared/character-engine';
import {
  resolveSubagentCharacterFromMeta,
  subscribeSubagentCharacterAssignments,
} from '@/app/scenes/agents/components/subagentCharacterIdentity';
import type { SessionLineageLifecycle } from '../utils/sessionLineage';
import { resolveSubagentAvatarPresentation } from './avatarResolver';
import './SubagentAvatar.scss';

export interface SubagentAvatarProps {
  sessionId?: string;
  name?: string;
  size?: number;
  status?: SessionLineageLifecycle;
  decorative?: boolean;
  motion?: boolean;
  showStatus?: boolean;
  className?: string;
}

function mapLifecycleToCharacterState(status: SessionLineageLifecycle): CharacterState {
  switch (status) {
    case 'running':
    case 'finishing':
      return 'edit';
    case 'waiting':
      return 'help';
    case 'completed':
      return 'done';
    case 'error':
    case 'cancelled':
      return 'dizzy';
    case 'idle':
    default:
      return 'idle';
  }
}

export const SubagentAvatar: React.FC<SubagentAvatarProps> = ({
  sessionId,
  name,
  size = 28,
  status = 'idle',
  decorative = true,
  motion = false,
  showStatus = true,
  className = '',
}) => {
  const rootRef = useRef<HTMLSpanElement>(null);
  const [character, setCharacter] = useState(() =>
    sessionId
      ? resolveSubagentCharacterFromMeta({ subagentType: name, sessionId })
      : { packId: 'heroes', characterIndex: 0 },
  );

  useEffect(() => {
    if (!sessionId) return;
    const sync = () => setCharacter(resolveSubagentCharacterFromMeta({ subagentType: name, sessionId }));
    sync();
    return subscribeSubagentCharacterAssignments(sync);
  }, [name, sessionId]);

  if (!sessionId) {
    return null;
  }

  const presentation = resolveSubagentAvatarPresentation(sessionId);
  const characterState = mapLifecycleToCharacterState(status);
  const shouldAnimate =
    motion
    && size > 20
    && (status === 'running' || status === 'finishing' || status === 'waiting');
  const classes = [
    'subagent-avatar',
    `subagent-avatar--${status}`,
    shouldAnimate && 'subagent-avatar--motion',
    className,
  ].filter(Boolean).join(' ');
  const accessibleName = name?.trim() ? `${name.trim()} avatar` : 'Subagent avatar';

  return (
    <span
      ref={rootRef}
      className={classes}
      data-openbitfun-component="subagent-avatar"
      data-openbitfun-part="root"
      data-openbitfun-avatar-id={presentation.avatarId}
      data-character-pack={character.packId}
      data-character-index={character.characterIndex}
      data-openbitfun-state={status}
      style={{
        '--subagent-avatar-size': `${size}px`,
      } as React.CSSProperties}
      role={decorative ? undefined : 'img'}
      aria-hidden={decorative ? 'true' : undefined}
      aria-label={decorative ? undefined : accessibleName}
    >
      <span
        className="subagent-avatar__art"
        aria-hidden="true"
        data-subagent-motion-art={shouldAnimate ? 'true' : undefined}
      >
        <SceneGraphCharacter
          packId={character.packId}
          characterIndex={character.characterIndex}
          state={characterState}
          animate={shouldAnimate}
          fps={20}
          aria-hidden
        />
      </span>
      {showStatus && <span className="subagent-avatar__status" aria-hidden="true" />}
    </span>
  );
};

SubagentAvatar.displayName = 'SubagentAvatar';
