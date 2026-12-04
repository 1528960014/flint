import React from 'react';
import { SceneGraphCharacter, type CharacterState } from '@/shared/character-engine';
import {
  formatSubagentCharacterLabel,
  type SubagentCharacter,
} from './subagentCharacterIdentity';
import './SubagentCharacterTile.scss';

export interface SubagentCharacterTileProps {
  character: SubagentCharacter;
  state?: CharacterState;
  animate?: boolean;
  size?: number;
  pedestal?: boolean;
  className?: string;
}

export const SubagentCharacterTile: React.FC<SubagentCharacterTileProps> = ({
  character,
  state = 'idle',
  animate = false,
  size = 24,
  pedestal = false,
  className = '',
}) => (
  <span
    className={`subagent-character-tile${pedestal ? ' has-pedestal' : ''} ${className}`.trim()}
    data-openbitfun-product-component="subagent-character-tile"
    data-openbitfun-product-part="root"
    data-character-pack={character.packId}
    data-character-index={character.characterIndex}
    data-character-state={state}
    style={{ '--subagent-character-tile-size': `${size}px` } as React.CSSProperties}
    title={formatSubagentCharacterLabel(character)}
    aria-hidden="true"
  >
    <SceneGraphCharacter
      packId={character.packId}
      characterIndex={character.characterIndex}
      state={state}
      animate={animate}
      framing={animate && state !== 'idle' ? 'stage' : 'tight'}
      fps={20}
      aria-hidden
    />
    {pedestal ? <span className="subagent-character-tile__pedestal" aria-hidden="true" /> : null}
  </span>
);

export default SubagentCharacterTile;
