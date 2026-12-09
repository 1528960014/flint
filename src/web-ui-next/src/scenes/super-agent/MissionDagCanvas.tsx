import { useMemo, useState } from 'react';
import {
  FileText,
  GitFork,
  Play,
  Square,
  Trash2,
  Users,
  Workflow,
} from 'lucide-react';
import type { ContentRef } from '@/domains/contracts/layout';
import type {
  MissionNodeView,
  MissionStatus,
  WorkerNodeView,
  WorkflowDraftView,
} from '@/domains/stores/orchestrationStore';
import { Button, cn, EmptyState } from '@/ui';
import { computeDraftDagLayout, computeMissionDagLayout } from './dagLayout';
import type { MissionFilter } from './types';

export interface MissionDagCanvasProps {
  missions: readonly MissionNodeView[];
  workers: readonly WorkerNodeView[];
  drafts: readonly WorkflowDraftView[];
  workspaceId?: string | null;
  onCancelMission: (missionId: string) => Promise<void>;
  onLaunchDraft: (draftId: string) => Promise<void>;
  onDiscardDraft: (draftId: string) => Promise<void>;
  onOpenPreview?: (contentRef: ContentRef) => void;
}

const STATUS_LABEL: Readonly<Record<MissionStatus | 'draft', string>> = {
  planned: '排队中',
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
  draft: '草稿步骤',
};

const STATUS_BADGE: Readonly<Record<MissionStatus | 'draft', string>> = {
  planned: 'bg-info/15 text-info border-info/30',
  running: 'bg-accent/15 text-accent border-accent/40',
  completed: 'bg-success/15 text-success border-success/30',
  failed: 'bg-danger/15 text-danger border-danger/35',
  cancelled: 'bg-surface-elevated text-text-muted border-border',
  interrupted: 'bg-warning/15 text-warning border-warning/35',
  draft: 'bg-info/10 text-info border-info/30',
};

const CANCELLABLE_STATUSES = new Set<MissionStatus>(['planned', 'running', 'interrupted']);

export function MissionDagCanvas({
  missions,
  workers,
  drafts,
  workspaceId,
  onCancelMission,
  onLaunchDraft,
  onDiscardDraft,
  onOpenPreview,
}: MissionDagCanvasProps) {
  const [filter, setFilter] = useState<MissionFilter>('all');
  const [selectedMissionId, setSelectedMissionId] = useState<string | null>(null);
  const [activeDraftId, setActiveDraftId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const openDrafts = useMemo(() => drafts.filter(d => d.status === 'draft'), [drafts]);
  const activeDraft = useMemo(
    () => openDrafts.find(d => d.draftId === activeDraftId) ?? null,
    [openDrafts, activeDraftId],
  );

  const filteredMissions = useMemo(() => {
    if (filter === 'active') {
      return missions.filter(m => m.status === 'running' || m.status === 'planned' || m.status === 'interrupted');
    }
    if (filter === 'completed') {
      return missions.filter(m => m.status === 'completed' || m.status === 'failed' || m.status === 'cancelled');
    }
    return missions;
  }, [missions, filter]);

  const layout = useMemo(
    () => (activeDraft ? computeDraftDagLayout(activeDraft) : computeMissionDagLayout(filteredMissions)),
    [activeDraft, filteredMissions],
  );

  const selectedMission = useMemo(
    () => (!activeDraft ? missions.find(m => m.missionId === selectedMissionId) ?? null : null),
    [activeDraft, missions, selectedMissionId],
  );

  const selectedWorkers = useMemo(
    () => (selectedMission ? workers.filter(w => w.missionId === selectedMission.missionId) : []),
    [selectedMission, workers],
  );

  const handleLaunch = async (draftId: string) => {
    setBusyId(draftId);
    try {
      await onLaunchDraft(draftId);
      setActiveDraftId(null);
    } finally {
      setBusyId(null);
    }
  };

  const handleCancel = async (missionId: string) => {
    setBusyId(missionId);
    try {
      await onCancelMission(missionId);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section
      data-testid="mission-dag-canvas"
      className="flex flex-col gap-3 rounded-xl border border-border bg-surface/60 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <GitFork className="h-4 w-4 text-accent" />
          <h2 className="text-sm font-semibold text-text">
            {activeDraft ? `工作流草稿预览：${activeDraft.title}` : 'Mission DAG 任务拓扑画布'}
          </h2>
          <span className="rounded bg-canvas px-1.5 py-0.5 text-[11px] text-text-muted">
            {layout.nodes.length} 节点 · {layout.edges.length} 依赖边
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {activeDraft ? (
            <Button size="sm" variant="ghost" onClick={() => setActiveDraftId(null)}>
              返回实时任务流
            </Button>
          ) : (
            (['all', 'active', 'completed'] as const).map(item => (
              <Button
                key={item}
                size="sm"
                variant={filter === item ? 'secondary' : 'ghost'}
                onClick={() => setFilter(item)}
              >
                {item === 'all' ? '全部' : item === 'active' ? '进行中' : '已结束'}
              </Button>
            ))
          )}
        </div>
      </div>

      {openDrafts.length > 0 ? (
        <div
          data-testid="workflow-drafts-bar"
          className="flex flex-wrap items-center gap-2 rounded-lg border border-info/30 bg-info/10 px-3 py-2"
        >
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-info">
            <Workflow className="h-3.5 w-3.5" />
            待启动工作流草稿 ({openDrafts.length})
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {openDrafts.map(draft => (
              <div
                key={draft.draftId}
                className="flex items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1 text-xs"
              >
                <button
                  type="button"
                  onClick={() => setActiveDraftId(draft.draftId)}
                  className="font-medium text-text hover:text-accent cursor-pointer"
                >
                  {draft.title} ({draft.steps.length} 步)
                </button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busyId === draft.draftId}
                  onClick={() => void handleLaunch(draft.draftId)}
                >
                  <Play className="h-3 w-3" />
                  启动
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`丢弃草稿 ${draft.title}`}
                  disabled={busyId === draft.draftId}
                  onClick={() => void onDiscardDraft(draft.draftId)}
                >
                  <Trash2 className="h-3 w-3" />
                </Button>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {layout.nodes.length === 0 ? (
        <EmptyState
          icon={<GitFork className="h-6 w-6" />}
          title="暂无任务拓扑节点"
          description="点击右上角「快捷派单」或由 Chief 提议工作流草稿后，任务依赖 DAG 将自动呈现于此。"
        />
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border bg-canvas/80">
          <div
            className="relative"
            style={{ width: `${Math.max(layout.width, 520)}px`, height: `${Math.max(layout.height, 140)}px` }}
          >
            <svg
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 h-full w-full"
              width={Math.max(layout.width, 520)}
              height={Math.max(layout.height, 140)}
            >
              {layout.edges.map(edge => (
                <path
                  key={edge.id}
                  d={edge.pathD}
                  fill="none"
                  stroke={edge.active ? 'var(--flint-accent)' : 'var(--flint-border-strong)'}
                  strokeWidth={edge.active ? 2 : 1.5}
                  strokeDasharray={edge.active ? '5 3' : undefined}
                />
              ))}
            </svg>

            {layout.nodes.map(node => {
              const isSelected = !activeDraft && selectedMissionId === node.id;
              return (
                <button
                  key={node.id}
                  type="button"
                  data-dag-node={node.id}
                  onClick={() => {
                    if (!activeDraft) setSelectedMissionId(node.id);
                  }}
                  style={{
                    left: `${node.x}px`,
                    top: `${node.y}px`,
                    width: `${node.width}px`,
                    height: `${node.height}px`,
                  }}
                  className={cn(
                    'absolute flex flex-col justify-between rounded-xl border bg-surface p-2.5 text-left transition-colors cursor-pointer hover:border-border-strong hover:bg-surface-elevated',
                    isSelected ? 'border-accent ring-1 ring-accent/50' : 'border-border',
                  )}
                >
                  <div className="flex items-start justify-between gap-1.5">
                    <span className="line-clamp-2 text-xs font-semibold text-text leading-snug">
                      {node.title}
                    </span>
                    <span
                      className={cn(
                        'shrink-0 rounded-md border px-1.5 py-0.5 text-[10px] font-medium',
                        STATUS_BADGE[node.status],
                      )}
                    >
                      {STATUS_LABEL[node.status]}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-[10px] text-text-muted">
                    <span className="truncate">{node.subtitle}</span>
                    <span className="shrink-0">
                      {node.kind === 'squad' ? '小队' : node.kind === 'draft' ? '草稿' : '单兵'}
                      {node.artifactCount > 0 ? ` · ${node.artifactCount} 产物` : ''}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {selectedMission ? (
        <div
          data-testid="mission-inspector"
          className="rounded-lg border border-border bg-surface-elevated/80 p-3.5 space-y-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2">
                <h3 className="text-xs font-semibold text-text">{selectedMission.title}</h3>
                <span className={cn('rounded border px-1.5 py-0.5 text-[10px]', STATUS_BADGE[selectedMission.status])}>
                  {STATUS_LABEL[selectedMission.status]}
                </span>
              </div>
              <p className="text-[11px] text-text-muted">
                ID: {selectedMission.missionId} · 责任助理: {selectedMission.leadAssistantId}
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              {CANCELLABLE_STATUSES.has(selectedMission.status) ? (
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busyId === selectedMission.missionId}
                  onClick={() => void handleCancel(selectedMission.missionId)}
                >
                  <Square className="h-3 w-3" />
                  取消任务
                </Button>
              ) : null}
              <Button size="sm" variant="ghost" onClick={() => setSelectedMissionId(null)}>
                关闭详情
              </Button>
            </div>
          </div>

          {selectedMission.summary ? (
            <p className="text-xs text-text-muted">{selectedMission.summary}</p>
          ) : null}

          {selectedWorkers.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="inline-flex items-center gap-1 text-text-muted">
                <Users className="h-3 w-3" />
                L0 Workers:
              </span>
              {selectedWorkers.map(w => (
                <span
                  key={w.workerId}
                  className="rounded-md border border-border bg-canvas px-2 py-0.5 text-text"
                >
                  {w.title} ({w.status})
                </span>
              ))}
            </div>
          ) : null}

          {selectedMission.artifacts.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="inline-flex items-center gap-1 text-text-muted">
                <FileText className="h-3 w-3" />
                产物:
              </span>
              {selectedMission.artifacts.map((art, idx) => (
                <button
                  key={`${art.title}-${idx}`}
                  type="button"
                  disabled={!art.path || !onOpenPreview}
                  onClick={() => {
                    if (art.path && onOpenPreview) {
                      onOpenPreview({
                        kind: 'file-preview',
                        workspaceId: workspaceId ?? 'default',
                        path: art.path,
                      });
                    }
                  }}
                  className="rounded-md border border-border bg-canvas px-2 py-0.5 text-text hover:border-accent hover:text-accent disabled:opacity-60 cursor-pointer"
                >
                  {art.title}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
