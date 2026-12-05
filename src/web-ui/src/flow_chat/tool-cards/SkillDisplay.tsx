/**
 * Skill tool display — compact row (same pattern as Read file).
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import {
  SkillToolCard,
  type FlowChatToolStatus,
} from '@openbitfun/ui/flow-chat';
import {
  isChineseLocale,
  resolveSkillPresentation,
  useSkillPresentationStore,
} from '@/features/skill-presentation';
import { getToolCardStatus, getToolCardStatusDescription } from './toolCardStatus';
import type { ToolCardProps } from '../types/flow-chat';
import { skillInvocationName } from '../utils/toolInvocationIdentity';

export const SkillDisplay: React.FC<ToolCardProps> = React.memo(({ toolItem }) => {
  const { t, i18n } = useTranslation('flow-chat');
  const localizedByIdentity = useSkillPresentationStore((state) => state.localizedByIdentity);
  const usageByIdentity = useSkillPresentationStore((state) => state.usageByIdentity);
  const { toolResult } = toolItem;
  const status = getToolCardStatus(toolItem);
  const rawSkillName = skillInvocationName(toolItem);
  const locale = i18n?.language;

  let displayName = rawSkillName
    ?? (status === 'completed' ? t('toolCards.skill.unknownSkill') : t('toolCards.skill.unknown'));

  if (rawSkillName && isChineseLocale(locale)) {
    const presentation = resolveSkillPresentation(
      { name: rawSkillName },
      locale,
      localizedByIdentity,
      usageByIdentity,
    );
    if (presentation.isLocalized && presentation.title !== rawSkillName) {
      displayName = `${presentation.title} (${rawSkillName})`;
    }
  }

  return (
    <SkillToolCard
      status={status as FlowChatToolStatus}
      action={t('toolCards.skill.action')}
      summary={displayName}
      statusDescription={getToolCardStatusDescription(status, t, toolResult?.error)}
    />
  );
});
