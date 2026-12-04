import React from 'react';
import type { SubagentCharacter } from './subagentCharacterIdentity';
import './SubagentCharacterCard.scss';

export interface SubagentCharacterCardProps {
  character: SubagentCharacter;
  children: React.ReactNode;
}

export const SubagentCharacterCard: React.FC<SubagentCharacterCardProps> = ({
  character,
  children,
}) => (
  <div
    className="subagent-character-card"
    data-openbitfun-product-component="subagent-character-card"
    data-openbitfun-product-part="root"
    data-character-pack={character.packId}
    data-character-index={character.characterIndex}
    data-testid="subagent-character-card"
  >
    {children}
  </div>
);

export default SubagentCharacterCard;
