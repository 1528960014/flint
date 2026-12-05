/**
 * The unified `/` slash-command & skills palette UI, extracted from ChatInput.
 * Selection handlers stay in the composer: picking an item inserts its text
 * or token into the input for review; nothing here sends a turn.
 */
import React, { memo, useMemo } from 'react';
import { OverflowText } from '@openbitfun/ui';
import { getFlowChatRenderingPolicy } from '../../services/streamScheduler';
import type { SlashActionItem, SlashPickerItem } from './slashPickerItems';

export interface SlashCommandPickerProps {
  kind: 'actions' | 'all' | 'skills';
  pickerRef: React.RefObject<HTMLDivElement | null>;
  layout: { top: number; left: number; placement: string; bottom?: number; width?: number } | null;
  actions: SlashActionItem[];
  items: SlashPickerItem[];
  selectedIndex: number;
  /** Loading / failure flags decide the palette's pending states. */
  itemsLoading: boolean;
  skillsLoading: boolean;
  skillsLoadFailed: boolean;
  externalCommandsIssue: 'host_unavailable' | 'load_failed' | null;
  onSelectIndex: (index: number) => void;
  onSelectAction: (id: string) => void;
  onSelectSkill: (item: Extract<SlashPickerItem, { kind: 'skill' }>) => void;
  onSelectExternalCommand: (item: Extract<SlashPickerItem, { kind: 'externalCommand' }>) => void;
  onSelectMcpPrompt: (item: Extract<SlashPickerItem, { kind: 'mcpPrompt' }>) => void;
  onSelectAcpCommand: (item: Extract<SlashPickerItem, { kind: 'acpCommand' }>) => void;
  onRetrySkills: () => void;
  t: (key: string) => string;
}

function selectItemKind(item: SlashPickerItem): string {
  return item.kind === 'mcpPrompt'
    ? 'mcp'
    : item.kind === 'externalCommand' || item.kind === 'acpCommand'
      ? 'action'
      : item.kind;
}

/** One shared row renderer keeps the three palette variants consistent. */
const PickerRow = memo(function PickerRow({ item, index, isSelected, onSelect, onHover, t }: {
  item: SlashPickerItem;
  index: number;
  isSelected: boolean;
  onSelect: (item: SlashPickerItem) => void;
  onHover: (index: number) => void;
  t: (key: string) => string;
}) {
  const commandText = item.command;
  const labelText = item.kind === 'skill'
    ? item.label
    : item.kind === 'mcpPrompt'
      ? `${item.serverName} · ${item.label}`
      : item.label;
  return (
    <div data-overflow-trigger
      data-openbitfun-component="chat-input"
      data-openbitfun-part="commandItem"
      data-openbitfun-command-item-kind={selectItemKind(item)}
      data-openbitfun-state={isSelected ? 'selected' : undefined}
      className={`openbitfun-chat-input__slash-command-item ${isSelected ? 'openbitfun-chat-input__slash-command-item--selected' : ''}`}
      title={`${commandText}\n${labelText}`}
      onClick={() => onSelect(item)}
      onMouseEnter={() => onHover(index)}
    >
      <OverflowText className="openbitfun-chat-input__slash-command-name" data-openbitfun-component="chat-input" data-openbitfun-part="commandName">
        {commandText}
      </OverflowText>
      <span
        className={`openbitfun-chat-input__slash-command-label ${item.kind === 'skill' ? 'openbitfun-chat-input__slash-command-label--single-line' : ''}`}
        data-openbitfun-component="chat-input"
        data-openbitfun-part="commandLabel"
      >
        {labelText}
      </span>
      {item.kind === 'externalCommand' && item.status !== 'available' ? (
        <span
          className={`openbitfun-chat-input__slash-command-status openbitfun-chat-input__slash-command-status--${item.status === 'restricted' ? 'restricted' : 'choose'}`}
          data-openbitfun-component="chat-input"
          data-openbitfun-part="commandStatus"
          data-openbitfun-state={item.status}
        >
          {t(item.status === 'restricted'
            ? 'chatInput.commandStatus.restricted'
            : 'chatInput.commandStatus.chooseSource')}
        </span>
      ) : null}
    </div>
  );
});

function EmptyState({ children, onRetry, asButton }: {
  children: React.ReactNode;
  onRetry?: () => void;
  asButton?: boolean;
}) {
  if (!asButton) {
    return <div className="openbitfun-chat-input__slash-command-empty" data-openbitfun-component="chat-input" data-openbitfun-part="commandEmpty">{children}</div>;
  }
  return (
    <button
      type="button"
      className="openbitfun-chat-input__slash-command-empty openbitfun-chat-input__slash-command-empty--retry"
      data-openbitfun-component="chat-input"
      data-openbitfun-part="commandEmpty"
      onClick={onRetry}
    >
      {children}
    </button>
  );
}

export function SlashCommandPicker({
  kind, pickerRef, layout, actions, items, selectedIndex,
  itemsLoading, skillsLoading, skillsLoadFailed, externalCommandsIssue,
  onSelectIndex, onSelectAction, onSelectSkill, onSelectExternalCommand,
  onSelectMcpPrompt, onSelectAcpCommand, onRetrySkills, t,
}: SlashCommandPickerProps) {
  const headerLabel = kind === 'actions'
    ? t('chatInput.quickAction')
    : kind === 'skills'
      ? t('chatInput.boostSkills')
      : t('chatInput.commands');
  const style = {
    top: `${layout?.top ?? 0}px`,
    left: `${layout?.left ?? 0}px`,
    visibility: layout ? ('visible' as const) : ('hidden' as const),
  };
  const onSelectItem = (item: SlashPickerItem) => {
    if (item.kind === 'skill') onSelectSkill(item);
    else if (item.kind === 'externalCommand') onSelectExternalCommand(item);
    else if (item.kind === 'mcpPrompt') onSelectMcpPrompt(item);
    else if (item.kind === 'acpCommand') onSelectAcpCommand(item);
    else onSelectAction(item.id);
  };

  let body: React.ReactNode;
  if (kind === 'actions') {
    body = actions.length > 0 ? (
      actions.map((action, index) => (
        <div data-overflow-trigger
          data-openbitfun-component="chat-input"
          data-openbitfun-part="commandItem"
          data-openbitfun-command-item-kind="action"
          data-openbitfun-state={index === selectedIndex ? 'selected' : ''}
          key={action.id}
          className={`openbitfun-chat-input__slash-command-item ${index === selectedIndex ? 'openbitfun-chat-input__slash-command-item--selected' : ''}`}
          onClick={() => onSelectAction(action.id)}
          onMouseEnter={() => onSelectIndex(index)}
        >
          <OverflowText className="openbitfun-chat-input__slash-command-name" data-openbitfun-component="chat-input" data-openbitfun-part="commandName">{action.command}</OverflowText>
          <OverflowText lines={2} className="openbitfun-chat-input__slash-command-label" data-openbitfun-component="chat-input" data-openbitfun-part="commandLabel" marqueeActive={index === selectedIndex}>{action.label}</OverflowText>
        </div>
      ))
    ) : (
      <EmptyState>{t('chatInput.noMatchingCommand')}</EmptyState>
    );
  } else {
    const firstSkillIndex = kind === 'all'
      ? items.findIndex(item => item.kind === 'skill')
      : -1;
    const loading = kind === 'skills'
      ? skillsLoading
      : (items.length === 0 && (skillsLoading || itemsLoading));
    const loadFailed = kind === 'skills'
      ? skillsLoadFailed
      : items.length === 0 && skillsLoadFailed;
    const emptyText = kind === 'skills'
      ? t('chatInput.noMatchingCommand')
      : externalCommandsIssue === 'host_unavailable'
        ? t('chatInput.externalCommandsHostUnavailable')
        : externalCommandsIssue === 'load_failed'
          ? t('chatInput.externalCommandsLoadFailed')
          : t('chatInput.noMatchingCommand');
    body = loading && items.length === 0 ? (
      <EmptyState>
        {kind === 'all' && skillsLoading && !itemsLoading
          ? t('chatInput.boostSkillsLoading')
          : kind === 'all'
            ? t('chatInput.loadingMcpPrompts')
            : t('chatInput.boostSkillsLoading')}
      </EmptyState>
    ) : loadFailed && items.length === 0 ? (
      <EmptyState asButton onRetry={onRetrySkills}>{t('chatInput.boostSkillsLoadFailed')}</EmptyState>
    ) : items.length > 0 ? (
      items.map((item, index) => (
        <React.Fragment key={`${item.kind}-${item.id}`}>
          {index === firstSkillIndex && (
            <div className="openbitfun-chat-input__slash-command-section" data-openbitfun-component="chat-input" data-openbitfun-part="commandSection">
              <span className="openbitfun-chat-input__slash-command-section-line" aria-hidden />
              <span className="openbitfun-chat-input__slash-command-section-title">
                {t('chatInput.boostSkills')}
              </span>
              <span className="openbitfun-chat-input__slash-command-section-line" aria-hidden />
            </div>
          )}
          <PickerRow item={item} index={index} isSelected={index === selectedIndex}
            onSelect={onSelectItem} onHover={onSelectIndex} t={t} />
        </React.Fragment>
      ))
    ) : (
      <EmptyState>{emptyText}</EmptyState>
    );
  }

  // Arc Round 6 (`useResetInsteadOfDiffingForSuggestions`): short suggestion lists
  // change almost completely per keystroke; resetting the list subtree avoids
  // wasted keyed-reconciliation overhead while keeping selection highlights fast.
  const listResetKey = useMemo(() => {
    if (!getFlowChatRenderingPolicy().useResetInsteadOfDiffingForSuggestions) {
      return 'diff';
    }
    if (kind === 'actions') {
      const firstId = actions[0]?.id ?? '';
      const lastId = actions[actions.length - 1]?.id ?? '';
      return `actions:${actions.length}:${firstId}:${lastId}`;
    }
    const firstId = items[0]?.id ?? '';
    const lastId = items[items.length - 1]?.id ?? '';
    return `${kind}:${items.length}:${firstId}:${lastId}`;
  }, [kind, actions, items]);

  return (
    <div
      ref={pickerRef as React.RefObject<HTMLDivElement>}
      data-openbitfun-component="chat-input"
      data-openbitfun-part="commandPicker"
      data-openbitfun-command={kind}
      data-openbitfun-state="open"
      data-openbitfun-placement={layout?.placement ?? 'top'}
      className="openbitfun-chat-input__slash-command-picker"
      style={style}
    >
      <div className="openbitfun-chat-input__slash-command-header" data-openbitfun-component="chat-input" data-openbitfun-part="commandHeader">
        <span>{headerLabel}</span>
        <span className="openbitfun-chat-input__slash-command-hint">{t('chatInput.selectHint')}</span>
      </div>
      <div
        key={listResetKey}
        className="openbitfun-chat-input__slash-command-list"
        data-openbitfun-component="chat-input"
        data-openbitfun-part="commandList"
      >
        {body}
      </div>
    </div>
  );
}

export default memo(SlashCommandPicker);
