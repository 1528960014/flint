import React, { useEffect, useState } from 'react';
import { CardBody, CardFooter, CardHeader, Icon, OverflowText } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { SceneGraphCharacter } from '@/shared/character-engine';
import type { AgentWithCapabilities } from '../agentsStore';
import { getAgentDescription } from '../utils';
import AgentCatalogCard, { AgentCatalogMetrics } from './AgentCatalogCard';
import SubagentCharacterCard from './SubagentCharacterCard';
import SubagentCharacterPicker from './SubagentCharacterPicker';
import {
  assignSubagentCharacter,
  resolveSubagentCharacter,
  subscribeSubagentCharacterAssignments,
  type SubagentCharacter,
} from './subagentCharacterIdentity';
import './AgentCatalogCard.scss';

interface AgentCardProps {
  agent: AgentWithCapabilities;
  disabledReason?: string;
  onOpenDetails: (agent: AgentWithCapabilities) => void;
}

const AgentCard: React.FC<AgentCardProps> = ({ agent, disabledReason, onOpenDetails }) => {
  const { t } = useTranslation('scenes/agents');
  const [character, setCharacter] = useState<SubagentCharacter>(() => resolveSubagentCharacter(agent.id));
  const [hovered, setHovered] = useState(false);

  useEffect(() => {
    setCharacter(resolveSubagentCharacter(agent.id));
    return subscribeSubagentCharacterAssignments(() => {
      setCharacter(resolveSubagentCharacter(agent.id));
    });
  }, [agent.id]);

  if (agent.agentKind !== 'harness') {
    const changeCharacter = (next: SubagentCharacter) => {
      setCharacter(assignSubagentCharacter(agent.id, next.packId, next.characterIndex));
    };
    const permission = agent.isReadonly ? t('agentCard.meta.readOnly') : t('agentCard.meta.readWrite');

    return (
      <SubagentCharacterCard character={character}>
        <div
          className="subagent-character-card__hover-shell"
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
        >
          <AgentCatalogCard
            agent={agent}
            onOpenDetails={onOpenDetails}
            className="subagent-character-card__content"
            data-character-pack={character.packId}
            data-character-index={character.characterIndex}
            data-openbitfun-product-component="agent-card"
            data-openbitfun-product-part="root"
          >
            <CardBody data-openbitfun-product-component="agent-card" data-openbitfun-product-part="body">
              <div className="subagent-character-card__identity">
                <span
                  className="subagent-character-card__stage"
                  data-openbitfun-product-component="agent-card"
                  data-openbitfun-product-part="character"
                >
                  <SceneGraphCharacter
                    packId={character.packId}
                    characterIndex={character.characterIndex}
                    state={hovered ? 'done' : 'idle'}
                    animate={hovered}
                    framing={hovered ? 'stage' : 'tight'}
                    fps={20}
                    size={64}
                    aria-hidden
                  />
                  <span className="subagent-character-card__pedestal" aria-hidden="true" />
                </span>
                <div className="subagent-character-card__identity-copy">
                  <div className="subagent-character-card__title-bar">
                    <OverflowText as="p" className="subagent-character-card__role" data-testid="agent-list-item-title">
                      {agent.name}
                    </OverflowText>
                    <span className="subagent-character-card__permission" data-agent-permission={agent.isReadonly ? 'read-only' : 'read-write'}>
                      {permission}
                    </span>
                  </div>
                  <p className="subagent-character-card__description" data-testid="agent-list-item-description">
                    {getAgentDescription(t, agent)}
                  </p>
                </div>
              </div>
            </CardBody>
            <CardFooter align="between" className="agent-catalog-card__footer subagent-character-card__footer" data-openbitfun-product-component="agent-card" data-openbitfun-product-part="footer">
              <AgentCatalogMetrics agent={agent} data-openbitfun-product-component="agent-card" data-openbitfun-product-part="meta" />
              {disabledReason ? (
                <span className="agent-catalog-card__status" data-openbitfun-state="disabled" title={disabledReason}>
                  <Icon className="agent-catalog-card__status-icon" name="unselected" size="2xs" />
                  <OverflowText>{disabledReason}</OverflowText>
                </span>
              ) : null}
            </CardFooter>
          </AgentCatalogCard>
          <SubagentCharacterPicker
            agentName={agent.name}
            character={character}
            onChange={changeCharacter}
            variant="icon"
            className="subagent-character-card__quick-actions"
          />
        </div>
      </SubagentCharacterCard>
    );
  }

  return (
    <AgentCatalogCard
      agent={agent}
      onOpenDetails={onOpenDetails}
      data-openbitfun-product-component="agent-card"
      data-openbitfun-product-part="root"
    >
      <CardHeader
        align="center"
        className="agent-catalog-card__header"
        data-openbitfun-product-component="agent-card"
        data-openbitfun-product-part="header"
        title={(
          <div className="agent-catalog-card__title" data-openbitfun-product-component="agent-card" data-openbitfun-product-part="headerInfo">
            <div className="agent-catalog-card__title-row" data-openbitfun-product-component="agent-card" data-openbitfun-product-part="titleRow">
              <OverflowText className="agent-catalog-card__name" data-openbitfun-product-component="agent-card" data-openbitfun-product-part="name" data-testid="agent-list-item-title">
                {agent.name}
              </OverflowText>
            </div>
          </div>
        )}
      />
      <CardBody data-openbitfun-product-component="agent-card" data-openbitfun-product-part="body">
        <OverflowText as="p" lines={2} className="agent-catalog-card__description" data-openbitfun-product-component="agent-card" data-openbitfun-product-part="description" data-testid="agent-list-item-description">
          {getAgentDescription(t, agent)}
        </OverflowText>
      </CardBody>
      <CardFooter align={disabledReason ? 'between' : 'start'} className="agent-catalog-card__footer" data-openbitfun-product-component="agent-card" data-openbitfun-product-part="footer">
        <AgentCatalogMetrics agent={agent} data-openbitfun-product-component="agent-card" data-openbitfun-product-part="meta" />
        {disabledReason && (
          <span className="agent-catalog-card__status" data-openbitfun-state="disabled" title={disabledReason}>
            <Icon className="agent-catalog-card__status-icon" name="unselected" size="2xs" />
            <OverflowText>{disabledReason}</OverflowText>
          </span>
        )}
      </CardFooter>
    </AgentCatalogCard>
  );
};

export default AgentCard;
