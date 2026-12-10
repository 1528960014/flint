import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { getRuntimeToolInput, runtimeToolRecord, runtimeToolValue } from './runtimeToolCardModel';
import { getToolCardStatus, getToolCardStatusDescription } from './toolCardStatus';
import type { ToolCardProps } from '../types/flow-chat';
import { GetToolSpecToolCard } from '@openbitfun/ui/flow-chat';

function targetFields(spec: Record<string, unknown>): unknown[] {
  return [spec.names, spec.tool_names, spec.toolNames, spec.name, spec.tool_name, spec.toolName].flat();
}

function targetSummary(raw: unknown): string | undefined {
  const value = runtimeToolValue(raw);
  if (!value || typeof value !== 'object') return undefined;

  const record = runtimeToolRecord(value);
  const fields = targetFields(record);
  // The kernel returns { tools: [{ name, description, parameters }], missing: [...] }.
  // Only read spec identities, never "name" properties inside a tool's parameter schema.
  const tools = Array.isArray(value) ? value : record.tools;
  if (Array.isArray(tools)) {
    for (const tool of tools) {
      if (typeof tool === 'string') fields.push(tool);
      else fields.push(...targetFields(runtimeToolRecord(tool)));
    }
  }
  if (Array.isArray(record.missing)) fields.push(...record.missing);

  const names = fields.filter((name): name is string => typeof name === 'string')
    .map(name => name.trim()).filter(Boolean);
  return [...new Set(names)].join(', ') || undefined;
}

function getToolSpecSummary(item: ToolCardProps['toolItem']): string | undefined {
  // Request order includes missing tools and stays stable as results arrive.
  const requested = targetSummary(getRuntimeToolInput(item));
  if (requested) return requested;
  const result = runtimeToolValue(item.toolResult?.result);
  return targetSummary(result)
    ?? targetSummary(runtimeToolRecord(result).output)
    ?? targetSummary(item.toolResult?.resultForAssistant);
}

export const GetToolSpecCard: React.FC<ToolCardProps> = ({ toolItem }) => {
  const { t } = useTranslation('flow-chat');
  const { toolCall, toolResult } = toolItem;
  const status = getToolCardStatus(toolItem);
  const toolId = toolItem.id ?? toolCall?.id;

  const summary = useMemo(() => getToolSpecSummary(toolItem), [toolItem]);
  const errorMessage = toolResult?.error || t('toolCards.getToolSpec.readFailed');

  return (
    <GetToolSpecToolCard
      action={t('toolCards.getToolSpec.title')}
      data-tool-card-id={toolId ?? ''}
      status={status}
      summary={summary}
      statusDescription={getToolCardStatusDescription(status, t, errorMessage)}
    />
  );
};
