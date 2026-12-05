import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  Check,
  Eye,
  GitBranch,
  Maximize2,
  MessageSquare,
  Minus,
  Plus,
  Quote,
  Radar,
  RotateCcw,
  Send,
  ShieldAlert,
  Square,
  X,
} from 'lucide-react';
import { Button } from '@openbitfun/ui';
import { AssistantAvatar } from '@/app/components/AssistantAvatar';
import type {
  ApprovalItem,
  MissionRecord,
  SuperAgentOverview,
} from '@/core/super-agent';
import type { AssistantViewItem, LiveTarget } from './superAgentViewModel';
import {
  buildWorkflowGraph,
  type WorkflowFilterMode,
  type WorkflowGraphNode,
} from './superAgentWorkflowGraph';

export interface SuperAgentWorkflowPaneProps {
  chiefDisplayName: string;
  chiefEngineBadge: string;
  overview: SuperAgentOverview | null;
  assistants: AssistantViewItem[];
  assistantLookup: AssistantViewItem[];
  hiddenMissionIds: string[];
  filterAssistantId: string | null;
  selectedMissionId?: string | null;
  artifactCountByMission: ReadonlyMap<string, number>;
  busyAction: string | null;
  steerDrafts: Partial<Record<string, string>>;
  onSteerDraftChange: (workerId: string, value: string) => void;
  onClearSteerDraft: (workerId: string, expected: string) => void;
  onClearAssistantFilter: () => void;
  onOpenDispatch: (assistantId?: string) => void;
  onOpenLiveTarget: (target: LiveTarget) => void;
  onOpenPreviewForMission: (missionId: string, approvalId?: string) => void;
  onQuoteToChief: (label: string, text?: string) => void;
  onApproveSingle: (item: ApprovalItem, decision: 'approve' | 'reject') => void;
  onCancelMission: (missionId: string) => void;
  onRetryMission: (mission: MissionRecord) => void;
  onResumeWorker: (workerId: string) => Promise<void>;
  onSteerWorker: (workerId: string, content: string) => Promise<boolean>;
}

const MIN_ZOOM = 0.55;
const MAX_ZOOM = 1.45;

const SuperAgentWorkflowPane: React.FC<SuperAgentWorkflowPaneProps> = ({
  chiefDisplayName,
  chiefEngineBadge,
  overview,
  assistants,
  assistantLookup,
  hiddenMissionIds,
  filterAssistantId,
  selectedMissionId,
  artifactCountByMission,
  busyAction,
  steerDrafts,
  onSteerDraftChange,
  onClearSteerDraft,
  onClearAssistantFilter,
  onOpenDispatch,
  onOpenLiveTarget,
  onOpenPreviewForMission,
  onQuoteToChief,
  onApproveSingle,
  onCancelMission,
  onRetryMission,
  onResumeWorker,
  onSteerWorker,
}) => {
  const [filterMode, setFilterMode] = useState<WorkflowFilterMode>('all');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(
    selectedMissionId ? `mission:${selectedMissionId}` : null,
  );
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [panning, setPanning] = useState(false);
  const panStartRef = useRef<{ x: number; y: number; originX: number; originY: number } | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (selectedMissionId) {
      setSelectedNodeId(`mission:${selectedMissionId}`);
    }
  }, [selectedMissionId]);

  const graph = useMemo(
    () =>
      buildWorkflowGraph({
        chiefDisplayName,
        chiefEngineBadge,
        overview,
        assistants,
        assistantLookup,
        hiddenMissionIds,
        filterMode,
        filterAssistantId,
        artifactCountByMission,
      }),
    [
      artifactCountByMission,
      assistantLookup,
      assistants,
      chiefDisplayName,
      chiefEngineBadge,
      filterAssistantId,
      filterMode,
      hiddenMissionIds,
      overview,
    ],
  );

  const selectedNode: WorkflowGraphNode | null = useMemo(() => {
    if (!selectedNodeId) return null;
    return graph.nodes.find((n) => n.id === selectedNodeId) ?? null;
  }, [graph.nodes, selectedNodeId]);

  const handleFitView = useCallback(() => {
    const el = viewportRef.current;
    if (!el || graph.width <= 0 || graph.height <= 0) {
      setZoom(1);
      setPan({ x: 0, y: 0 });
      return;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      setZoom(1);
      setPan({ x: 0, y: 0 });
      return;
    }
    const scaleX = (rect.width - 24) / graph.width;
    const scaleY = (rect.height - 24) / graph.height;
    const nextZoom = Math.max(MIN_ZOOM, Math.min(1, Math.min(scaleX, scaleY)));
    setZoom(Math.round(nextZoom * 100) / 100);
    setPan({ x: 0, y: 0 });
  }, [graph.height, graph.width]);

  const handleCanvasMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('.sa2-wf-node')) return;
    setPanning(true);
    panStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      originX: pan.x,
      originY: pan.y,
    };
  }, [pan.x, pan.y]);

  useEffect(() => {
    if (!panning) return;
    const onMove = (event: MouseEvent) => {
      const start = panStartRef.current;
      if (!start) return;
      setPan({
        x: start.originX + (event.clientX - start.x),
        y: start.originY + (event.clientY - start.y),
      });
    };
    const onUp = () => {
      setPanning(false);
      panStartRef.current = null;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [panning]);

  const handleWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const delta = e.deltaY < 0 ? 0.1 : -0.1;
    setZoom((prev) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round((prev + delta) * 100) / 100)));
  }, []);

  const selectedWorker = selectedNode?.worker;
  const workerSteerText = selectedWorker ? steerDrafts[selectedWorker.id] ?? '' : '';
  const canSteerSelectedWorker = Boolean(
    selectedWorker && (selectedWorker.status === 'running' || selectedWorker.status === 'waiting'),
  );
  const canResumeSelectedWorker = Boolean(
    selectedWorker && (selectedWorker.status === 'interrupted' || selectedWorker.status === 'failed'),
  );

  const handleSteerSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedWorker) return;
    const text = workerSteerText.trim();
    if (!text) return;
    const ok = await onSteerWorker(selectedWorker.id, text);
    if (ok) {
      onClearSteerDraft(selectedWorker.id, workerSteerText);
    }
  };

  const filteredAssistantLabel = useMemo(() => {
    if (!filterAssistantId) return null;
    return assistantLookup.find((a) => a.id === filterAssistantId)?.displayLabel ?? filterAssistantId;
  }, [assistantLookup, filterAssistantId]);

  return (
    <div className="sa2-workflow" data-testid="sa-workflow-pane">
      {/* Toolbar */}
      <div className="sa2-wf-toolbar">
        <div className="sa2-wf-toolbar__left">
          <div className="sa2-filter-row">
            {([
              ['all', '全链路'],
              ['active', `活跃 (${graph.stats.running})`],
              ['approval', `待拍板 (${graph.stats.pendingApprovals})`],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`sa2-filter-chip ${filterMode === key ? 'is-active' : ''}`}
                data-testid={`sa-wf-filter-${key}`}
                onClick={() => setFilterMode(key)}
              >
                {label}
              </button>
            ))}
          </div>

          {filteredAssistantLabel && (
            <button
              type="button"
              className="sa2-wf-active-filter"
              onClick={onClearAssistantFilter}
              title="清除助理筛选"
            >
              <span>仅看：{filteredAssistantLabel}</span>
              <X size={11} />
            </button>
          )}
        </div>

        <div className="sa2-wf-toolbar__right">
          <div className="sa2-wf-zoom">
            <button
              type="button"
              className="sa2-icon-btn"
              onClick={() => setZoom((z) => Math.max(MIN_ZOOM, Math.round((z - 0.1) * 100) / 100))}
              title="缩小"
              aria-label="缩小工作流画布"
            >
              <Minus size={12} />
            </button>
            <span className="sa2-wf-zoom__val">{Math.round(zoom * 100)}%</span>
            <button
              type="button"
              className="sa2-icon-btn"
              onClick={() => setZoom((z) => Math.min(MAX_ZOOM, Math.round((z + 0.1) * 100) / 100))}
              title="放大"
              aria-label="放大工作流画布"
            >
              <Plus size={12} />
            </button>
            <button
              type="button"
              className="sa2-icon-btn"
              onClick={handleFitView}
              title="适应画布"
              aria-label="适应画布"
            >
              <Maximize2 size={12} />
            </button>
          </div>

          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="sa-wf-dispatch-btn"
            onClick={() => onOpenDispatch(filterAssistantId ?? undefined)}
          >
            <Send size={11} />
            派发节点
          </Button>
        </div>
      </div>

      {/* Interactive Canvas */}
      <div
        ref={viewportRef}
        className={`sa2-wf-viewport ${panning ? 'is-panning' : ''}`}
        onMouseDown={handleCanvasMouseDown}
        onWheel={handleWheel}
      >
        <div
          className="sa2-wf-stage"
          style={{
            width: `${graph.width}px`,
            height: `${graph.height}px`,
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
          }}
        >
          {/* SVG Edges */}
          <svg
            className="sa2-wf-edges"
            width={graph.width}
            height={graph.height}
            viewBox={`0 0 ${graph.width} ${graph.height}`}
            aria-hidden="true"
          >
            {graph.edges.map((edge) => (
              <path
                key={edge.id}
                d={edge.path}
                className={`sa2-wf-edge sa2-wf-edge--${edge.tone} ${edge.animated ? 'is-animated' : ''}`}
              />
            ))}
          </svg>

          {/* HTML Nodes */}
          {graph.nodes.map((node) => {
            const isSelected = selectedNode?.id === node.id;
            return (
              <button
                key={node.id}
                type="button"
                className={`sa2-wf-node sa2-wf-node--${node.kind} sa2-wf-node--tone-${node.tone} ${isSelected ? 'is-selected' : ''}`}
                style={{
                  left: `${node.x}px`,
                  top: `${node.y}px`,
                  width: `${node.width}px`,
                  height: `${node.height}px`,
                }}
                data-testid={`sa-wf-node-${node.id}`}
                onClick={() => setSelectedNodeId(node.id)}
              >
                <div className="sa2-wf-node__head">
                  <span className="sa2-wf-node__owner">
                    {node.kind === 'chief' ? (
                      <Radar size={13} />
                    ) : node.kind === 'approval' ? (
                      <ShieldAlert size={13} />
                    ) : node.kind === 'worker' ? (
                      <GitBranch size={13} />
                    ) : node.assistant ? (
                      <AssistantAvatar
                        size={16}
                        presetId={node.assistant.avatarPresetId}
                        emoji={node.assistant.avatarEmoji}
                        stableKey={node.assistant.id}
                        name={node.assistant.name}
                      />
                    ) : null}
                    <span className="sa2-wf-node__badge">{node.badge}</span>
                  </span>
                  <span className={`sa2-wf-status-dot sa2-wf-status-dot--${node.tone}`} />
                </div>

                <div className="sa2-wf-node__title" title={node.title}>
                  {node.title}
                </div>
                <div className="sa2-wf-node__sub" title={node.subtitle}>
                  {node.subtitle}
                </div>

                {Boolean(node.artifactCount && node.artifactCount > 0) && (
                  <span className="sa2-wf-node__artifact-chip">
                    <Eye size={10} />
                    {node.artifactCount} 产物
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Bottom In-Place Node Control Inspector */}
      {selectedNode && (
        <div className="sa2-wf-inspector" data-testid="sa-wf-inspector">
          <div className="sa2-wf-inspector__head">
            <div className="sa2-wf-inspector__title-row">
              <span className={`sa2-wf-status-dot sa2-wf-status-dot--${selectedNode.tone}`} />
              <strong>{selectedNode.title}</strong>
              <span className="sa2-engine-chip">{selectedNode.badge}</span>
            </div>
            <button
              type="button"
              className="sa2-icon-btn"
              onClick={() => setSelectedNodeId(null)}
              aria-label="关闭节点详情"
            >
              <X size={13} />
            </button>
          </div>

          <p className="sa2-wf-inspector__desc">{selectedNode.subtitle}</p>

          {selectedNode.worker?.handoff?.filesChanged?.length ? (
            <div className="sa2-wf-inspector__files">
              改动文件：{selectedNode.worker.handoff.filesChanged.slice(0, 4).join(' · ')}
              {selectedNode.worker.handoff.filesChanged.length > 4
                ? ` 等 ${selectedNode.worker.handoff.filesChanged.length} 项`
                : ''}
            </div>
          ) : null}

          <div className="sa2-wf-inspector__actions">
            {selectedNode.kind === 'chief' && (
              <Button
                type="button"
                variant="primary"
                size="xs"
                onClick={() => onOpenDispatch()}
              >
                <Send size={11} />
                新建派发
              </Button>
            )}

            {selectedNode.kind === 'assistant' && selectedNode.assistant && (
              <>
                <Button
                  type="button"
                  variant="primary"
                  size="xs"
                  onClick={() => onOpenDispatch(selectedNode.assistant!.id)}
                >
                  <Send size={11} />
                  给 {selectedNode.assistant.displayLabel} 派任务
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => onOpenLiveTarget({ type: 'assistant', assistantId: selectedNode.assistant!.id })}
                >
                  <MessageSquare size={11} />
                  直连现场
                </Button>
              </>
            )}

            {selectedNode.mission && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-testid="sa-wf-open-live-btn"
                  onClick={() =>
                    selectedNode.worker
                      ? onOpenLiveTarget({ type: 'worker', workerId: selectedNode.worker.id })
                      : onOpenLiveTarget({ type: 'mission', missionId: selectedNode.mission!.id })
                  }
                >
                  <MessageSquare size={11} />
                  看现场
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-testid="sa-wf-open-preview-btn"
                  onClick={() =>
                    onOpenPreviewForMission(selectedNode.mission!.id, selectedNode.approval?.id)
                  }
                >
                  <Eye size={11} />
                  看预览
                </Button>
                {selectedNode.tone === 'running' && (
                  <button
                    type="button"
                    className="sa2-ghost-btn sa2-ghost-btn--danger"
                    disabled={busyAction === `cancel:${selectedNode.mission.id}`}
                    onClick={() => onCancelMission(selectedNode.mission!.id)}
                  >
                    <Square size={11} />
                    中止
                  </button>
                )}
                {(selectedNode.tone === 'danger' || selectedNode.mission.status === 'cancelled') && (
                  <button
                    type="button"
                    className="sa2-ghost-btn sa2-ghost-btn--accent"
                    disabled={busyAction === 'dispatch'}
                    onClick={() => onRetryMission(selectedNode.mission!)}
                  >
                    <RotateCcw size={11} />
                    重试
                  </button>
                )}
              </>
            )}

            {canResumeSelectedWorker && selectedWorker && (
              <Button
                type="button"
                variant="primary"
                size="xs"
                disabled={busyAction === `resume:${selectedWorker.id}`}
                onClick={() => void onResumeWorker(selectedWorker.id)}
              >
                <RotateCcw size={11} />
                恢复执行
              </Button>
            )}

            {selectedNode.approval && selectedNode.approval.status === 'pending' && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={busyAction === 'resolveApprovals'}
                  onClick={() => onApproveSingle(selectedNode.approval!, 'reject')}
                >
                  丢弃
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  size="xs"
                  data-testid="sa-wf-approve-btn"
                  disabled={busyAction === 'resolveApprovals'}
                  onClick={() => onApproveSingle(selectedNode.approval!, 'approve')}
                >
                  <Check size={11} />
                  {selectedNode.approval.kind === 'merge_worktree' ? '合并分支' : '确认采纳'}
                </Button>
              </>
            )}

            <button
              type="button"
              className="sa2-ghost-btn"
              onClick={() =>
                onQuoteToChief(
                  `工作流节点：${selectedNode.title}`,
                  `${selectedNode.title}\n${selectedNode.subtitle}`,
                )
              }
            >
              <Quote size={11} />
              引用给总管
            </button>
          </div>

          {canSteerSelectedWorker && selectedWorker && (
            <form className="sa2-steer-form sa2-wf-inspector__steer" onSubmit={(e) => void handleSteerSubmit(e)}>
              <input
                type="text"
                value={workerSteerText}
                onChange={(e) => onSteerDraftChange(selectedWorker.id, e.target.value)}
                placeholder={`直接向 ${selectedWorker.roleName} 发送纠偏指令…`}
                data-testid="sa-wf-steer-input"
              />
              <Button
                type="submit"
                variant="primary"
                size="xs"
                disabled={!workerSteerText.trim() || busyAction === `steer:${selectedWorker.id}`}
              >
                <ArrowUp size={11} />
                纠偏
              </Button>
            </form>
          )}
        </div>
      )}
    </div>
  );
};

export default SuperAgentWorkflowPane;
