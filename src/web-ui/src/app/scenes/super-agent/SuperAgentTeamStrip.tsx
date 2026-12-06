import React from 'react';
import { Eye, MessageSquare, X } from 'lucide-react';
import { AssistantAvatar } from '@/app/components/AssistantAvatar';
import type { AssistantViewItem, LiveTarget } from './superAgentViewModel';

export interface SuperAgentTeamStripProps {
  assistants: AssistantViewItem[];
  selectedAssistantId: string | null;
  onSelectAssistant: (assistantId: string | null) => void;
  onOpenLiveTarget: (target: LiveTarget) => void;
  onOpenPreviewForAssistant?: (assistantId: string) => void;
  artifactCountByAssistant?: Map<string, number>;
}

const SuperAgentTeamStrip: React.FC<SuperAgentTeamStripProps> = ({
  assistants,
  selectedAssistantId,
  onSelectAssistant,
  onOpenLiveTarget,
  onOpenPreviewForAssistant,
  artifactCountByAssistant,
}) => {
  if (assistants.length === 0) {
    return null;
  }

  const busyCount = assistants.filter((a) => a.status === 'running' || a.status === 'warn').length;
  const selectedAssistant = selectedAssistantId
    ? assistants.find((a) => a.id === selectedAssistantId)
    : undefined;
  const selectedArtifactCount = selectedAssistant
    ? (artifactCountByAssistant?.get(selectedAssistant.id) ?? 0)
    : 0;

  return (
    <div className="sa2-presence-strip" data-testid="sa-team-presence-strip">
      <span className="sa2-presence-strip__label" title={`共 ${assistants.length} 位助理，${busyCount} 位忙碌或待确认`}>
        团队
        <span className="sa2-presence-strip__count">
          {busyCount > 0 ? `${busyCount}/${assistants.length} 在忙` : `${assistants.length} 待命`}
        </span>
      </span>

      <div className="sa2-presence-strip__list" role="group" aria-label="团队在岗状态">
        {assistants.map((assistant) => {
          const isSelected = selectedAssistantId === assistant.id;
          const statusDetail =
            assistant.status === 'running'
              ? `执行中：${assistant.currentTask || '后台推进中'}`
              : assistant.status === 'warn'
                ? `${assistant.pendingApprovalCount} 项待拍板`
                : '空闲待命';
          const tooltip = `${assistant.displayLabel}（${assistant.engineLabel}）· ${statusDetail} · 点击筛选任务，双击直达现场`;

          return (
            <button
              key={assistant.id}
              type="button"
              className={`sa2-presence-pill ${isSelected ? 'is-active' : ''} sa2-presence-pill--${assistant.status}`}
              data-testid={`sa-team-presence-${assistant.id}`}
              aria-pressed={isSelected}
              title={tooltip}
              onClick={() => onSelectAssistant(isSelected ? null : assistant.id)}
              onDoubleClick={() => onOpenLiveTarget({ type: 'assistant', assistantId: assistant.id })}
            >
              <AssistantAvatar
                size={18}
                presetId={assistant.avatarPresetId}
                emoji={assistant.avatarEmoji}
                stableKey={assistant.id}
                name={assistant.name}
                status={
                  assistant.status === 'running'
                    ? 'running'
                    : assistant.status === 'warn'
                      ? 'attention'
                      : 'idle'
                }
              />
              <span className="sa2-presence-pill__name">{assistant.displayLabel}</span>
              <span className={`sa2-dot sa2-dot--${assistant.status}`} aria-hidden="true" />
            </button>
          );
        })}
      </div>

      {selectedAssistant && (
        <div className="sa2-presence-strip__actions">
          <button
            type="button"
            className="sa2-ghost-btn"
            data-testid="sa-team-presence-live-btn"
            onClick={() => onOpenLiveTarget({ type: 'assistant', assistantId: selectedAssistant.id })}
            title={`直达 ${selectedAssistant.displayLabel} 实时现场`}
          >
            <MessageSquare size={11} />
            <span>现场</span>
          </button>
          {onOpenPreviewForAssistant && selectedArtifactCount > 0 && (
            <button
              type="button"
              className="sa2-ghost-btn"
              data-testid="sa-team-presence-preview-btn"
              onClick={() => onOpenPreviewForAssistant(selectedAssistant.id)}
              title={`查看 ${selectedAssistant.displayLabel} 的 ${selectedArtifactCount} 项产物`}
            >
              <Eye size={11} />
              <span>产物</span>
            </button>
          )}
          <button
            type="button"
            className="sa2-icon-btn"
            data-testid="sa-team-presence-clear-btn"
            onClick={() => onSelectAssistant(null)}
            title="清除助理筛选"
            aria-label="清除助理筛选"
          >
            <X size={11} />
          </button>
        </div>
      )}
    </div>
  );
};

export default SuperAgentTeamStrip;
