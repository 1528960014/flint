import React, { useMemo, useState } from 'react';
import {
  Check,
  Code2,
  FileText,
  GitCompare,
  Globe,
  Image as ImageIcon,
  MessageSquare,
  Pin,
  PinOff,
  Quote,
  RefreshCw,
} from 'lucide-react';
import { Button } from '@openbitfun/ui';
import FlexiblePanel from '@/app/components/panels/base/FlexiblePanel';
import { AssistantAvatar } from '@/app/components/AssistantAvatar';
import type { ApprovalItem, SuperAgentOverview } from '@/core/super-agent';
import {
  artifactToPanelContent,
  type SuperAgentArtifact,
  type SuperAgentArtifactKind,
} from './superAgentArtifacts';
import type { AssistantViewItem, LiveTarget } from './superAgentViewModel';

export interface SuperAgentPreviewPaneProps {
  artifacts: SuperAgentArtifact[];
  overview: SuperAgentOverview | null;
  assistants: AssistantViewItem[];
  selectedArtifactId: string | null;
  isActive: boolean;
  isDraggingSplit: boolean;
  busyAction: string | null;
  onSelectArtifact: (id: string) => void;
  onPinTarget: (target: string) => void;
  onUnpinTarget: (pinId: string) => void;
  onQuoteToChief: (label: string, text?: string) => void;
  onOpenLiveTarget: (target: LiveTarget) => void;
  onApproveSingle: (item: ApprovalItem, decision: 'approve' | 'reject') => void;
}

type PreviewKindFilter = 'all' | 'web' | 'diff' | 'doc' | 'code' | 'image';

function kindMatchesFilter(kind: SuperAgentArtifactKind, filter: PreviewKindFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'doc') return kind === 'markdown' || kind === 'report' || kind === 'pdf';
  return kind === filter;
}

function artifactKindIcon(kind: SuperAgentArtifactKind): React.ReactNode {
  switch (kind) {
    case 'web':
      return <Globe size={12} />;
    case 'diff':
      return <GitCompare size={12} />;
    case 'image':
      return <ImageIcon size={12} />;
    case 'code':
      return <Code2 size={12} />;
    default:
      return <FileText size={12} />;
  }
}

function artifactKindLabel(kind: SuperAgentArtifactKind): string {
  switch (kind) {
    case 'web':
      return '网页';
    case 'diff':
      return 'Diff';
    case 'image':
      return '图片';
    case 'pdf':
      return 'PDF';
    case 'code':
      return '代码';
    case 'markdown':
      return '文档';
    default:
      return '简报';
  }
}

const SuperAgentPreviewPane: React.FC<SuperAgentPreviewPaneProps> = ({
  artifacts,
  overview,
  assistants,
  selectedArtifactId,
  isActive,
  isDraggingSplit,
  busyAction,
  onSelectArtifact,
  onPinTarget,
  onUnpinTarget,
  onQuoteToChief,
  onOpenLiveTarget,
  onApproveSingle,
}) => {
  const [kindFilter, setKindFilter] = useState<PreviewKindFilter>('all');
  const [pinDraft, setPinDraft] = useState('');
  const [reloadNonce, setReloadNonce] = useState(0);

  const filteredArtifacts = useMemo(() => {
    return artifacts.filter((item) => kindMatchesFilter(item.kind, kindFilter));
  }, [artifacts, kindFilter]);

  const activeArtifact = useMemo(() => {
    if (selectedArtifactId) {
      const exact = filteredArtifacts.find((a) => a.id === selectedArtifactId)
        ?? artifacts.find((a) => a.id === selectedArtifactId);
      if (exact) return exact;
    }
    return filteredArtifacts[0] ?? null;
  }, [artifacts, filteredArtifacts, selectedArtifactId]);

  const linkedApproval = useMemo(() => {
    if (!activeArtifact?.approvalId) return undefined;
    return overview?.pendingApprovals.find((a) => a.id === activeArtifact.approvalId);
  }, [activeArtifact?.approvalId, overview?.pendingApprovals]);

  const activeOwner = useMemo(() => {
    if (!activeArtifact?.assistantId) return undefined;
    return assistants.find((a) => a.id === activeArtifact.assistantId);
  }, [activeArtifact?.assistantId, assistants]);

  const panelContent = useMemo(() => {
    if (!activeArtifact) return null;
    return artifactToPanelContent(activeArtifact, linkedApproval);
  }, [activeArtifact, linkedApproval]);

  const handlePinSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = pinDraft.trim();
    if (!trimmed) return;
    onPinTarget(trimmed);
    setPinDraft('');
  };

  return (
    <div className="sa2-preview" data-testid="sa-preview-pane">
      {/* Slim Left Artifact Rail */}
      <div className="sa2-preview-rail">
        <form className="sa2-preview-pin-form" onSubmit={handlePinSubmit}>
          <input
            type="text"
            value={pinDraft}
            onChange={(e) => setPinDraft(e.target.value)}
            placeholder="贴入网址或文件路径，回车预览…"
            data-testid="sa-preview-pin-input"
          />
          <button
            type="submit"
            className="sa2-icon-btn"
            disabled={!pinDraft.trim()}
            title="钉选预览"
            aria-label="钉选预览"
            data-testid="sa-preview-pin-submit"
          >
            <Pin size={12} />
          </button>
        </form>

        <div className="sa2-preview-filters">
          {([
            ['all', '全部'],
            ['web', '网页'],
            ['diff', 'Diff'],
            ['doc', '文档'],
            ['code', '代码'],
            ['image', '图片'],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`sa2-filter-chip ${kindFilter === key ? 'is-active' : ''}`}
              data-testid={`sa-preview-filter-${key}`}
              onClick={() => setKindFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="sa2-preview-list" role="listbox" aria-label="产物列表">
          {filteredArtifacts.length === 0 ? (
            <div className="sa2-empty-mini">
              暂无可预览产物。各助理产出的网页、Diff、文件与简报会自动汇聚在这里。
            </div>
          ) : (
            filteredArtifacts.map((item) => {
              const isSelected = activeArtifact?.id === item.id;
              const owner = item.assistantId
                ? assistants.find((a) => a.id === item.assistantId)
                : undefined;
              return (
                <div
                  key={item.id}
                  role="option"
                  aria-selected={isSelected}
                  tabIndex={0}
                  className={`sa2-preview-item ${isSelected ? 'is-active' : ''}`}
                  data-testid={`sa-preview-item-${item.id}`}
                  onClick={() => onSelectArtifact(item.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectArtifact(item.id);
                    }
                  }}
                >
                  <div className="sa2-preview-item__top">
                    <span className="sa2-preview-item__kind">
                      {artifactKindIcon(item.kind)}
                      <span>{artifactKindLabel(item.kind)}</span>
                    </span>
                    {item.pinned ? (
                      <button
                        type="button"
                        className="sa2-icon-btn"
                        title="取消钉选"
                        aria-label="取消钉选"
                        onClick={(e) => {
                          e.stopPropagation();
                          onUnpinTarget(item.id);
                        }}
                      >
                        <PinOff size={11} />
                      </button>
                    ) : owner ? (
                      <AssistantAvatar
                        size={15}
                        presetId={owner.avatarPresetId}
                        emoji={owner.avatarEmoji}
                        stableKey={owner.id}
                        name={owner.name}
                      />
                    ) : null}
                  </div>
                  <div className="sa2-preview-item__title" title={item.title}>
                    {item.title}
                  </div>
                  <div className="sa2-preview-item__sub" title={item.subtitle}>
                    {item.sourceLabel}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Right Preview Stage */}
      <div className="sa2-preview-stage">
        {activeArtifact && panelContent ? (
          <>
            <div className="sa2-preview-stage-head">
              <div className="sa2-preview-stage-meta">
                {activeOwner && (
                  <AssistantAvatar
                    size={18}
                    presetId={activeOwner.avatarPresetId}
                    emoji={activeOwner.avatarEmoji}
                    stableKey={activeOwner.id}
                    name={activeOwner.name}
                  />
                )}
                <div className="sa2-preview-stage-titles">
                  <strong title={activeArtifact.title}>{activeArtifact.title}</strong>
                  <span title={activeArtifact.subtitle}>{activeArtifact.subtitle}</span>
                </div>
              </div>

              <div className="sa2-preview-stage-actions">
                <button
                  type="button"
                  className="sa2-ghost-btn"
                  data-testid="sa-preview-quote-btn"
                  onClick={() =>
                    onQuoteToChief(
                      `产物：${activeArtifact.title}`,
                      `${activeArtifact.title}\n来源：${activeArtifact.sourceLabel}\n路径/地址：${activeArtifact.url ?? activeArtifact.filePath ?? activeArtifact.subtitle}`,
                    )
                  }
                >
                  <Quote size={11} />
                  引用
                </button>

                {activeArtifact.missionId && (
                  <button
                    type="button"
                    className="sa2-ghost-btn"
                    onClick={() =>
                      onOpenLiveTarget(
                        activeArtifact.workerId
                          ? { type: 'worker', workerId: activeArtifact.workerId }
                          : { type: 'mission', missionId: activeArtifact.missionId! },
                      )
                    }
                    title="切到对应助理的实时现场"
                  >
                    <MessageSquare size={11} />
                    看现场
                  </button>
                )}

                {linkedApproval && linkedApproval.status === 'pending' && (
                  <Button
                    type="button"
                    variant="primary"
                    size="xs"
                    data-testid="sa-preview-approve-btn"
                    disabled={busyAction === 'resolveApprovals'}
                    onClick={() => onApproveSingle(linkedApproval, 'approve')}
                  >
                    <Check size={11} />
                    {linkedApproval.kind === 'merge_worktree' ? '合并' : '采纳'}
                  </Button>
                )}

                <button
                  type="button"
                  className="sa2-icon-btn"
                  onClick={() => setReloadNonce((n) => n + 1)}
                  title="刷新预览"
                  aria-label="刷新预览"
                >
                  <RefreshCw size={12} />
                </button>
              </div>
            </div>

            <div className="sa2-preview-stage-body" data-testid="sa-preview-stage-body">
              <FlexiblePanel
                key={`${activeArtifact.id}:${reloadNonce}`}
                content={panelContent}
                workspacePath={activeArtifact.workspacePath}
                isActive={isActive}
                resizeSuspended={isDraggingSplit}
                className="sa2-preview-flexible-host"
              />
            </div>
          </>
        ) : (
          <div className="sa2-preview-empty">
            <p className="sa2-preview-empty__title">成果预览</p>
            <p className="sa2-preview-empty__desc">
              在这里直接检视各助理产出的网页、代码 Diff、文档与图片，或在左侧贴入本地地址常驻预览。
            </p>
          </div>
        )}
      </div>
    </div>
  );
};

export default SuperAgentPreviewPane;
