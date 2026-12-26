import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Code2,
  EyeOff,
  FileText,
  GitCompare,
  Globe,
  Image as ImageIcon,
  MessageSquare,
  Pin,
  PinOff,
  Quote,
  RefreshCw,
  RotateCcw,
  X,
} from 'lucide-react';
import { Button } from '@openbitfun/ui';
import FlexiblePanel from '@/app/components/panels/base/FlexiblePanel';
import { AssistantAvatar } from '@/app/components/AssistantAvatar';
import type { ApprovalItem, SuperAgentOverview } from '@/core/super-agent';
import { isFileMissingFromMetadata, isLikelyFileNotFoundError } from '@/shared/utils/fsErrorUtils';
import {
  artifactToPanelContent,
  inferArtifactKindFromTarget,
  type SuperAgentArtifact,
  type SuperAgentArtifactKind,
} from './superAgentArtifacts';
import {
  matchesAssistantId,
  stripMarkdownSummary,
  type AssistantViewItem,
  type LiveTarget,
} from './superAgentViewModel';

export interface SuperAgentPreviewPaneProps {
  artifacts: SuperAgentArtifact[];
  overview: SuperAgentOverview | null;
  assistants: AssistantViewItem[];
  selectedArtifactId: string | null;
  assistantFilterId?: string | null;
  onAssistantFilterChange?: (assistantId: string | null) => void;
  isActive: boolean;
  isDraggingSplit: boolean;
  busyAction: string | null;
  onSelectArtifact: (id: string) => void;
  onPinTarget: (target: string) => void;
  onUnpinTarget: (pinId: string) => void;
  dismissedCount?: number;
  onDismissArtifact?: (artifactId: string) => void;
  onRestoreDismissedArtifacts?: () => void;
  onQuoteToChief: (label: string, text?: string) => void;
  onOpenLiveTarget: (target: LiveTarget) => void;
  onApproveSingle: (item: ApprovalItem, decision: 'approve' | 'reject') => void;
}

type PreviewKindFilter = 'all' | 'web' | 'diff' | 'doc' | 'code' | 'report' | 'image';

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
  assistantFilterId,
  onAssistantFilterChange,
  isActive,
  isDraggingSplit,
  busyAction,
  onSelectArtifact,
  onPinTarget,
  onUnpinTarget,
  dismissedCount = 0,
  onDismissArtifact,
  onRestoreDismissedArtifacts,
  onQuoteToChief,
  onOpenLiveTarget,
  onApproveSingle,
}) => {
  const { t } = useI18n('scenes/profile');
  const [kindFilter, setKindFilter] = useState<PreviewKindFilter>('all');
  const [internalAssistantFilterId, setInternalAssistantFilterId] = useState<string | null>(null);
  const [pinDraft, setPinDraft] = useState('');
  const [reloadNonce, setReloadNonce] = useState(0);
  const [missingByArtifactId, setMissingByArtifactId] = useState<Record<string, boolean>>({});

  const isControlledAssistantFilter = onAssistantFilterChange !== undefined;
  const activeAssistantFilterId = isControlledAssistantFilter
    ? (assistantFilterId ?? null)
    : internalAssistantFilterId;

  const setAssistantFilter = (nextId: string | null) => {
    if (isControlledAssistantFilter) {
      onAssistantFilterChange(nextId);
    } else {
      setInternalAssistantFilterId(nextId);
    }
  };

  const assistantFilterOptions = useMemo(() => {
    const map = new Map<string, { id: string; label: string; assistant?: AssistantViewItem }>();
    for (const item of artifacts) {
      if (!item.assistantId) continue;
      const matched = assistants.find((a) => matchesAssistantId(item.assistantId, a));
      const key = matched?.id ?? item.assistantId;
      if (!map.has(key)) {
        map.set(key, {
          id: key,
          label: matched?.displayLabel ?? item.assistantName ?? item.assistantId,
          assistant: matched,
        });
      }
    }
    if (activeAssistantFilterId && !map.has(activeAssistantFilterId)) {
      const matched = assistants.find((a) => a.id === activeAssistantFilterId);
      map.set(activeAssistantFilterId, {
        id: activeAssistantFilterId,
        label: matched?.displayLabel ?? activeAssistantFilterId,
        assistant: matched,
      });
    }
    return Array.from(map.values());
  }, [activeAssistantFilterId, artifacts, assistants]);

  const showAssistantFilter = assistantFilterOptions.length >= 2 || Boolean(activeAssistantFilterId);

  const filteredArtifacts = useMemo(() => {
    const targetAssistant = activeAssistantFilterId
      ? assistants.find((a) => a.id === activeAssistantFilterId)
      : undefined;
    return artifacts.filter((item) => {
      if (!kindMatchesFilter(item.kind, kindFilter)) return false;
      if (!activeAssistantFilterId) return true;
      if (targetAssistant) {
        return matchesAssistantId(item.assistantId, targetAssistant);
      }
      return item.assistantId === activeAssistantFilterId;
    });
  }, [activeAssistantFilterId, artifacts, assistants, kindFilter]);

  const activeArtifact = useMemo(() => {
    if (selectedArtifactId) {
      const exactInFiltered = filteredArtifacts.find((a) => a.id === selectedArtifactId);
      if (exactInFiltered) return exactInFiltered;
      if (!activeAssistantFilterId && kindFilter === 'all') {
        const exact = artifacts.find((a) => a.id === selectedArtifactId);
        if (exact) return exact;
      }
    }
    return filteredArtifacts[0] ?? null;
  }, [activeAssistantFilterId, artifacts, filteredArtifacts, kindFilter, selectedArtifactId]);

  const linkedApproval = useMemo(() => {
    if (!activeArtifact?.approvalId) return undefined;
    return overview?.pendingApprovals.find((a) => a.id === activeArtifact.approvalId);
  }, [activeArtifact?.approvalId, overview?.pendingApprovals]);

  const linkedMission = useMemo(() => {
    if (!activeArtifact?.missionId) return undefined;
    return overview?.missions.find((m) => m.id === activeArtifact.missionId);
  }, [activeArtifact?.missionId, overview?.missions]);

  const activeOwner = useMemo(() => {
    if (!activeArtifact?.assistantId) return undefined;
    return assistants.find((a) => a.id === activeArtifact.assistantId);
  }, [activeArtifact?.assistantId, assistants]);

  const panelContent = useMemo(() => {
    if (!activeArtifact) return null;
    return artifactToPanelContent(activeArtifact, linkedApproval);
  }, [activeArtifact, linkedApproval]);

  useEffect(() => {
    const filePath = activeArtifact?.filePath?.trim();
    if (!activeArtifact || !filePath || activeArtifact.url || filePath.startsWith('dispatch-file://')) {
      return;
    }
    let cancelled = false;
    const artifactId = activeArtifact.id;
    const workspaceId = activeArtifact.workspaceId?.trim();
    const checkExists = async () => {
      try {
        const { workspaceAPI } = await import('@/infrastructure/api');
        if (!workspaceAPI) return;
        let missing = false;
        if (workspaceId && typeof workspaceAPI.workspacePathExists === 'function') {
          const exists = await workspaceAPI.workspacePathExists(workspaceId, filePath);
          missing = exists === false;
        } else if (typeof workspaceAPI.getFileMetadata === 'function') {
          const meta = await workspaceAPI.getFileMetadata(filePath);
          missing = isFileMissingFromMetadata(meta);
        } else {
          return;
        }
        if (!cancelled) {
          setMissingByArtifactId((prev) => (prev[artifactId] === missing ? prev : { ...prev, [artifactId]: missing }));
        }
      } catch (err) {
        if (cancelled) return;
        if (isLikelyFileNotFoundError(err)) {
          setMissingByArtifactId((prev) => (prev[artifactId] === true ? prev : { ...prev, [artifactId]: true }));
        }
      }
    };
    void checkExists();
    return () => {
      cancelled = true;
    };
  }, [activeArtifact, reloadNonce]);

  const activeFileMissing = Boolean(activeArtifact && missingByArtifactId[activeArtifact.id]);

  const handlePinSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = pinDraft.trim();
    if (!trimmed) return;
    if (activeAssistantFilterId) {
      setAssistantFilter(null);
    }
    if (!kindMatchesFilter(inferArtifactKindFromTarget(trimmed), kindFilter)) setKindFilter('all');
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
            placeholder="贴入网址或路径，回车预览…"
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
            ['doc', '文档'],
            ['web', '网页'],
            ['diff', 'Diff'],
            ['code', '代码'],
            ['report', artifactKindLabel('report')],
            ['image', '图片'],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`sa2-filter-chip ${kindFilter === key ? 'is-active' : ''}`}
              data-testid={`sa-preview-filter-${key}`}
              aria-pressed={kindFilter === key}
              onClick={() => setKindFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>

        {showAssistantFilter && (
          <div className="sa2-preview-assistants" data-testid="sa-preview-assistant-filters">
            {assistantFilterOptions.map((opt) => {
              const isSelected = activeAssistantFilterId === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  className={`sa2-preview-assistant-chip ${isSelected ? 'is-active' : ''}`}
                  data-testid={`sa-preview-assistant-${opt.id}`}
                  aria-pressed={isSelected}
                  onClick={() => setAssistantFilter(isSelected ? null : opt.id)}
                  title={isSelected ? `取消按 ${opt.label} 筛选` : `仅看 ${opt.label} 的产物`}
                >
                  {opt.assistant && (
                    <AssistantAvatar
                      size={13}
                      presetId={opt.assistant.avatarPresetId}
                      emoji={opt.assistant.avatarEmoji}
                      stableKey={opt.assistant.id}
                      name={opt.assistant.name}
                    />
                  )}
                  <span className="sa2-preview-assistant-chip__name">{opt.label}</span>
                </button>
              );
            })}
            {activeAssistantFilterId && (
              <button
                type="button"
                className="sa2-icon-btn sa2-preview-assistant-clear"
                data-testid="sa-preview-assistant-clear"
                onClick={() => setAssistantFilter(null)}
                title="清除助理筛选"
                aria-label="清除助理筛选"
              >
                <X size={11} />
              </button>
            )}
          </div>
        )}

        <div className="sa2-preview-list" role="listbox" aria-label="产物列表">
          {filteredArtifacts.length === 0 ? (
            <div className="sa2-empty-mini">
              {activeAssistantFilterId
                ? '该助理在当前类型下暂无产物。'
                : '暂无可预览产物。各助理产出的网页、Diff、文件与简报会自动汇聚在这里。'}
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
                  <div className="sa2-preview-item__head">
                    <span className="sa2-preview-item__icon" aria-hidden="true">
                      {artifactKindIcon(item.kind)}
                    </span>
                    <div className="sa2-preview-item__title" title={item.title}>
                      {item.title}
                    </div>
                    {item.pinned ? (
                      <button
                        type="button"
                        className="sa2-icon-btn sa2-preview-item__unpin"
                        title="取消钉选"
                        aria-label="取消钉选"
                        onClick={(e) => {
                          e.stopPropagation();
                          onUnpinTarget(item.id);
                        }}
                      >
                        <PinOff size={11} />
                      </button>
                    ) : onDismissArtifact ? (
                      <button
                        type="button"
                        className="sa2-icon-btn sa2-preview-item__dismiss"
                        data-testid={`sa-preview-dismiss-${item.id}`}
                        title="从产物列表隐藏"
                        aria-label="从产物列表隐藏"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDismissArtifact(item.id);
                        }}
                      >
                        <X size={11} />
                      </button>
                    ) : null}
                  </div>
                  <div className="sa2-preview-item__meta">
                    {owner && (
                      <AssistantAvatar
                        size={14}
                        presetId={owner.avatarPresetId}
                        emoji={owner.avatarEmoji}
                        stableKey={owner.id}
                        name={owner.name}
                      />
                    )}
                    <span className="sa2-preview-item__owner">
                      {owner?.displayLabel ?? item.assistantName ?? item.sourceLabel}
                    </span>
                    <span className="sa2-preview-item__dot">·</span>
                    <span className="sa2-preview-item__kind-pill">{artifactKindLabel(item.kind)}</span>
                    {missingByArtifactId[item.id] && (
                      <span className="sa2-preview-item__missing-badge">已失效</span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {dismissedCount > 0 && onRestoreDismissedArtifacts && (
          <div className="sa2-preview-rail-footer">
            <button
              type="button"
              className="sa2-preview-restore-btn"
              data-testid="sa-preview-restore-dismissed"
              onClick={onRestoreDismissedArtifacts}
            >
              <RotateCcw size={11} />
              <span>已隐藏 {dismissedCount} 项 · 恢复全部</span>
            </button>
          </div>
        )}
      </div>

      {/* Right Preview Stage */}
      <div className="sa2-preview-stage">
        {activeArtifact && panelContent ? (
          <>
            <div className="sa2-preview-stage-head">
              <div className="sa2-preview-stage-meta">
                {activeOwner && (
                  <AssistantAvatar
                    size={22}
                    presetId={activeOwner.avatarPresetId}
                    emoji={activeOwner.avatarEmoji}
                    stableKey={activeOwner.id}
                    name={activeOwner.name}
                  />
                )}
                <div className="sa2-preview-stage-titles">
                  <div className="sa2-preview-stage-title-row">
                    <span className="sa2-preview-stage-kind">
                      {artifactKindIcon(activeArtifact.kind)}
                      <span>{artifactKindLabel(activeArtifact.kind)}</span>
                    </span>
                    <strong title={activeArtifact.title}>{activeArtifact.title}</strong>
                  </div>
                  <span className="sa2-preview-stage-sub" title={stripMarkdownSummary(activeArtifact.subtitle)}>
                    {activeArtifact.filePath || activeArtifact.url || stripMarkdownSummary(activeArtifact.subtitle) || activeArtifact.sourceLabel}
                  </span>
                </div>
              </div>

              <div className="sa2-preview-stage-actions">
                {(linkedMission?.scopeAudit || linkedMission?.lastVerifyEvidence) && (
                  <span className="sa2-card-wave1" data-testid="sa-preview-wave1">
                    {linkedMission.scopeAudit && (
                      <span className={linkedMission.scopeAudit.passed ? 'sa2-wave1-ok' : 'sa2-wave1-danger'}>
                        {linkedMission.scopeAudit.passed
                          ? t('superAgent.wave1.scopePassed')
                          : t('superAgent.wave1.violations', { count: linkedMission.scopeAudit.violations.length })}
                      </span>
                    )}
                    {linkedMission.lastVerifyEvidence && (
                      <span className={linkedMission.lastVerifyEvidence.passed ? 'sa2-wave1-ok' : 'sa2-wave1-danger'}>
                        {linkedMission.lastVerifyEvidence.passed
                          ? t('superAgent.wave1.roundPassed', { round: linkedMission.lastVerifyEvidence.round })
                          : t('superAgent.wave1.roundFailed', { round: linkedMission.lastVerifyEvidence.round })}
                      </span>
                    )}
                  </span>
                )}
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

            {activeFileMissing && (
              <div className="sa2-preview-missing-banner" data-testid="sa-preview-missing-banner" role="status">
                <div className="sa2-preview-missing-banner__text">
                  <AlertTriangle size={13} />
                  <span>原文件不存在，可能已被移动或删除。</span>
                </div>
                {activeArtifact.pinned ? (
                  <button
                    type="button"
                    className="sa2-ghost-btn"
                    data-testid="sa-preview-missing-action"
                    onClick={() => onUnpinTarget(activeArtifact.id)}
                  >
                    <PinOff size={11} />
                    取消钉选
                  </button>
                ) : onDismissArtifact ? (
                  <button
                    type="button"
                    className="sa2-ghost-btn"
                    data-testid="sa-preview-missing-action"
                    onClick={() => onDismissArtifact(activeArtifact.id)}
                  >
                    <EyeOff size={11} />
                    从列表隐藏
                  </button>
                ) : null}
              </div>
            )}

            <div
              className="sa2-preview-stage-body"
              data-testid="sa-preview-stage-body"
              data-artifact-kind={activeArtifact.kind}
            >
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
