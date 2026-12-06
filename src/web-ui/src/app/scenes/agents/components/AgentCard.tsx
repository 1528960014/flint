import React, { useEffect, useMemo, useState } from 'react';
import { CardBody, CardFooter, CardHeader, Icon, OverflowText } from '@openbitfun/ui';
import { Lock, RotateCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { AgentWithCapabilities } from '../agentsStore';
import { getAgentDescription } from '../utils';
import AgentCatalogCard, { AgentCatalogMetrics } from './AgentCatalogCard';
import SubagentCharacterCard from './SubagentCharacterCard';
import SubagentCharacterPicker from './SubagentCharacterPicker';
import SubagentDioramaStage from './SubagentDioramaStage';
import {
  nextSubagentPedestal,
  resolveSubagentDioramaProfile,
  saveSubagentPedestal,
  type SubagentDioramaKind,
} from './subagentDioramaConfig';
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

function resolveModelChipLabel(
  agent: AgentWithCapabilities,
  t: (key: string) => string,
): { label: string; isCustom: boolean } {
  const rawModel = agent.subagentModelDisplayName ?? agent.model?.trim();
  if (!rawModel || rawModel === 'inherit') {
    return { label: t('agentCard.meta.followMain'), isCustom: false };
  }
  if (rawModel === 'primary') {
    return { label: t('agentCard.modelSelector.primary'), isCustom: true };
  }
  if (rawModel === 'fast') {
    return { label: t('agentCard.modelSelector.fast'), isCustom: true };
  }
  return { label: rawModel, isCustom: true };
}

function resolveSourceChipLabel(
  agent: AgentWithCapabilities,
  t: (key: string) => string,
): string | null {
  switch (agent.source ?? agent.subagentSource) {
    case 'user':
      return t('filters.user');
    case 'project':
      return t('filters.project');
    case 'external':
      return t('filters.external');
    default:
      return null;
  }
}

const AgentCard: React.FC<AgentCardProps> = ({ agent, disabledReason, onOpenDetails }) => {
  const { t } = useTranslation('scenes/agents');
  const [character, setCharacter] = useState<SubagentCharacter>(() => resolveSubagentCharacter(agent.id));
  const [hovered, setHovered] = useState(false);
  const [pedestalOverride, setPedestalOverride] = useState<SubagentDioramaKind | null>(null);

  const isReviewSubagent = 'isReview' in agent ? Boolean(agent.isReview) : false;
  const dioramaProfile = useMemo(() => {
    const base = resolveSubagentDioramaProfile(agent.id, {
      isReadonly: agent.isReadonly,
      isReview: isReviewSubagent,
    });
    return pedestalOverride ? { ...base, kind: pedestalOverride } : base;
  }, [agent.id, agent.isReadonly, isReviewSubagent, pedestalOverride]);

  const [stageAccent, setStageAccent] = useState<string>(dioramaProfile.fallbackAccent);

  useEffect(() => {
    setCharacter(resolveSubagentCharacter(agent.id));
    setPedestalOverride(null);
    return subscribeSubagentCharacterAssignments(() => {
      setCharacter(resolveSubagentCharacter(agent.id));
    });
  }, [agent.id]);

  if (agent.agentKind !== 'harness') {
    const changeCharacter = (next: SubagentCharacter) => {
      setCharacter(assignSubagentCharacter(agent.id, next.packId, next.characterIndex));
    };
    const cyclePedestal = (event: React.MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      const next = nextSubagentPedestal(dioramaProfile.kind);
      saveSubagentPedestal(agent.id, next);
      setPedestalOverride(next);
    };

    const pedestalLabel = t(`agentCard.diorama.${dioramaProfile.kind}`);
    const sourceBadge = resolveSourceChipLabel(agent, t);
    const modelInfo = resolveModelChipLabel(agent, t);
    const permissionLabel = agent.isReadonly
      ? t('agentCard.meta.readOnly')
      : t('agentCard.meta.readWrite');
    const stageStyle = {
      '--subagent-accent': stageAccent,
    } as React.CSSProperties;

    return (
      <SubagentCharacterCard character={character}>
        <div
          className={`subagent-character-card__hover-shell${hovered ? ' is-hovered' : ''}`}
          style={stageStyle}
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
        >
          <AgentCatalogCard
            agent={agent}
            onOpenDetails={onOpenDetails}
            className="subagent-character-card__content"
            data-character-pack={character.packId}
            data-character-index={character.characterIndex}
            data-diorama-kind={dioramaProfile.kind}
            data-openbitfun-product-component="agent-card"
            data-openbitfun-product-part="root"
          >
            <div className="subagent-character-card__showcase">
              <div className="subagent-character-card__stage-top">
                <span className="subagent-character-card__stage-chip">
                  <span className="subagent-character-card__stage-spark" aria-hidden="true">✦</span>
                  <span>{pedestalLabel}</span>
                </span>
                <div className="subagent-character-card__stage-badges">
                  {agent.isReadonly ? (
                    <span
                      className="subagent-character-card__stage-chip subagent-character-card__stage-chip--readonly"
                      data-agent-permission="read-only"
                    >
                      <Lock size={10} aria-hidden="true" />
                      <span>{permissionLabel}</span>
                    </span>
                  ) : null}
                  {sourceBadge ? (
                    <span className="subagent-character-card__stage-chip">
                      {sourceBadge}
                    </span>
                  ) : null}
                </div>
              </div>

              <SubagentDioramaStage
                character={character}
                profile={dioramaProfile}
                hovered={hovered}
                onAccentChange={setStageAccent}
              />
            </div>

            <div
              className="subagent-character-card__plaque"
              data-openbitfun-product-component="agent-card"
              data-openbitfun-product-part="body"
            >
              <div className="subagent-character-card__title-bar">
                <OverflowText
                  as="p"
                  className="subagent-character-card__role"
                  data-testid="agent-list-item-title"
                >
                  {agent.name}
                </OverflowText>
              </div>
              <p
                className="subagent-character-card__description"
                data-testid="agent-list-item-description"
              >
                {getAgentDescription(t, agent)}
              </p>

              <div
                className="subagent-character-card__plaque-footer"
                data-openbitfun-product-component="agent-card"
                data-openbitfun-product-part="footer"
              >
                <div
                  className="subagent-character-card__meta"
                  data-openbitfun-product-component="agent-card"
                  data-openbitfun-product-part="meta"
                >
                  <span
                    className={`subagent-character-card__model-tag${modelInfo.isCustom ? ' is-custom' : ''}`}
                    title={`${t('agentCard.meta.engine')}: ${modelInfo.label}`}
                  >
                    {modelInfo.label}
                  </span>
                  {disabledReason ? (
                    <span className="agent-catalog-card__status" data-openbitfun-state="disabled" title={disabledReason}>
                      <Icon className="agent-catalog-card__status-icon" name="unselected" size="2xs" />
                      <OverflowText>{disabledReason}</OverflowText>
                    </span>
                  ) : null}
                </div>
              </div>
            </div>
          </AgentCatalogCard>

          <div
            className="subagent-character-card__quick-actions"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="subagent-character-card__pedestal-cycle"
              aria-label={t('agentCard.diorama.switchPedestal')}
              title={t('agentCard.diorama.switchPedestal')}
              onClick={cyclePedestal}
              data-testid="subagent-diorama-cycle-btn"
            >
              <RotateCw size={12} aria-hidden="true" />
            </button>
            <SubagentCharacterPicker
              agentName={agent.name}
              character={character}
              onChange={changeCharacter}
              variant="icon"
            />
          </div>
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
