/**
 * Flint Kernel `SessionTree` branch viewer & switcher popover.
 *
 * Distinct from `SessionTreePopover.tsx` (which renders the subagent lineage tree).
 * Inspects the append-only JSONL DAG of a `flint-kernel` session (`flint_kernel_get_tree`),
 * highlights the active path and leaf, marks branch forks, and lets the user rewind or switch
 * branches with an optional `branchSummary` (`flint_kernel_switch_branch`).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GitBranch } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  Button,
  createOverlayPortal,
  Icon,
  IconButton,
  Input,
  OverflowText,
  Spinner,
  subscribeOverlayInteraction,
  Tooltip,
} from '@openbitfun/ui';
import { getAppearanceOverlayHost } from '@/infrastructure/appearance';
import { useAnchoredPopoverPosition } from '@/shared/utils/useAnchoredPopoverPosition';
import {
  flintKernelAPI,
  type KernelSessionSummary,
  type TreeNodeSummary,
} from '@/infrastructure/api/service-api/FlintKernelAPI';
import './KernelBranchTreePopover.scss';

export interface KernelBranchTreePopoverProps {
  sessionId: string;
  /** Optional callback notified after switching to a new leaf. */
  onBranchSwitched?: (summary: KernelSessionSummary) => void;
}

interface PositionedTreeNode {
  node: TreeNodeSummary;
  depth: number;
}

function buildOrderedTreeRows(nodes: TreeNodeSummary[]): PositionedTreeNode[] {
  if (nodes.length === 0) return [];
  const byId = new Map<string, TreeNodeSummary>();
  const childrenMap = new Map<string, TreeNodeSummary[]>();
  const roots: TreeNodeSummary[] = [];

  for (const node of nodes) {
    byId.set(node.id, node);
  }
  for (const node of nodes) {
    if (node.parentId && byId.has(node.parentId)) {
      const siblings = childrenMap.get(node.parentId) ?? [];
      siblings.push(node);
      childrenMap.set(node.parentId, siblings);
    } else {
      roots.push(node);
    }
  }

  const ordered: PositionedTreeNode[] = [];
  const visited = new Set<string>();
  const walk = (node: TreeNodeSummary, depth: number) => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    ordered.push({ node, depth: Math.min(depth, 6) });
    const kids = childrenMap.get(node.id) ?? [];
    for (const child of kids) {
      walk(child, kids.length > 1 ? depth + 1 : depth);
    }
  };
  for (const root of roots) {
    walk(root, 0);
  }
  return ordered;
}

export const KernelBranchTreePopover: React.FC<KernelBranchTreePopoverProps> = ({
  sessionId,
  onBranchSwitched,
}) => {
  const { t } = useTranslation('flow-chat');
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nodes, setNodes] = useState<TreeNodeSummary[]>([]);
  const [selectedTargetId, setSelectedTargetId] = useState<string | null>(null);
  const [branchSummary, setBranchSummary] = useState('');

  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const panelLayout = useAnchoredPopoverPosition({
    open,
    anchorRef: triggerRef,
    popoverRef: panelRef,
    preferredPlacement: 'bottom',
    alignment: 'end',
    gap: 8,
    padding: 12,
  });

  const loadTree = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await flintKernelAPI.getTree(sessionId);
      setNodes(Array.isArray(list) ? list : []);
    } catch {
      setNodes([]);
      setError('kernelBranchTree.notKernelSession');
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    if (open) {
      void loadTree();
    } else {
      setSelectedTargetId(null);
      setBranchSummary('');
    }
  }, [open, loadTree]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !panelRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    const removePointer = subscribeOverlayInteraction(panelRef, 'mousedown', handlePointerDown);
    const removeKeyDown = subscribeOverlayInteraction(panelRef, 'keydown', handleKeyDown);
    return () => {
      removePointer?.();
      removeKeyDown();
    };
  }, [open]);

  // Refresh tree automatically when `flint-kernel://branch-switched` fires for this session.
  useEffect(() => {
    if (!open) return;
    let unlisten: (() => void) | null = null;
    let disposed = false;
    flintKernelAPI
      .onBranchSwitched((evt) => {
        if (evt.sessionId === sessionId) {
          void loadTree();
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [open, sessionId, loadTree]);

  const orderedRows = useMemo(() => buildOrderedTreeRows(nodes), [nodes]);
  const branchCount = useMemo(
    () => nodes.filter((n) => n.childCount === 0).length,
    [nodes],
  );

  const handleConfirmSwitch = useCallback(
    async (targetEntryId: string) => {
      setSwitchingId(targetEntryId);
      setError(null);
      try {
        const trimmedSummary = branchSummary.trim();
        const summary = await flintKernelAPI.switchBranch({
          sessionId,
          targetEntryId,
          branchSummary: trimmedSummary || undefined,
        });
        setSelectedTargetId(null);
        setBranchSummary('');
        onBranchSwitched?.(summary);
        await loadTree();
      } catch (err) {
        setError(err instanceof Error ? err.message : t('kernelBranchTree.switchFailed'));
      } finally {
        setSwitchingId(null);
      }
    },
    [branchSummary, loadTree, onBranchSwitched, sessionId, t],
  );

  return (
    <div
      ref={rootRef}
      className="kernel-branch-tree"
      data-openbitfun-component="flow-chat-header"
      data-openbitfun-part="sessionTree"
    >
      <Tooltip content={t('kernelBranchTree.tooltip')} disabled={open}>
        <IconButton
          ref={triggerRef}
          className={`kernel-branch-tree__trigger${open ? ' kernel-branch-tree__trigger--active' : ''}`}
          size="xs"
          onClick={() => setOpen((prev) => !prev)}
          aria-label={t('kernelBranchTree.tooltip')}
          aria-expanded={open}
          aria-haspopup="dialog"
          data-testid="flowchat-header-kernel-branch-tree"
          icon={<Icon glyph={GitBranch} size="sm" />}
        />
      </Tooltip>

      {open &&
        createOverlayPortal(
          <div
            ref={panelRef}
            className="kernel-branch-tree__panel"
            data-openbitfun-component="flow-chat-header"
            data-openbitfun-part="sessionTreePanel"
            data-openbitfun-native-webview-occlusion
            data-openbitfun-placement={panelLayout?.placement ?? 'bottom'}
            role="dialog"
            aria-label={t('kernelBranchTree.title')}
            data-testid="kernel-branch-tree-panel"
            style={{
              top: `${panelLayout?.top ?? 0}px`,
              left: `${panelLayout?.left ?? 0}px`,
              visibility: panelLayout ? 'visible' : 'hidden',
            }}
          >
            <div
              className="kernel-branch-tree__header"
              data-openbitfun-component="flow-chat-header"
              data-openbitfun-part="sessionTreeHeader"
            >
              <div className="kernel-branch-tree__header-title">
                <Icon glyph={GitBranch} size="xs" aria-hidden="true" />
                <span>{t('kernelBranchTree.title')}</span>
                {nodes.length > 0 ? (
                  <span className="kernel-branch-tree__meta">
                    {t('kernelBranchTree.stats', {
                      entries: nodes.length,
                      branches: Math.max(1, branchCount),
                    })}
                  </span>
                ) : null}
              </div>
              <IconButton
                size="xs"
                variant="quiet"
                onClick={() => void loadTree()}
                aria-label={t('kernelBranchTree.refresh')}
                disabled={loading}
                icon={<Icon name="refresh" size="xs" />}
              />
            </div>

            <div
              className="kernel-branch-tree__body"
              data-openbitfun-component="flow-chat-header"
              data-openbitfun-part="sessionTreeBody"
            >
              {loading && nodes.length === 0 ? (
                <div className="kernel-branch-tree__state">
                  <Spinner size="sm" />
                  <span>{t('kernelBranchTree.loading')}</span>
                </div>
              ) : error && nodes.length === 0 ? (
                <div className="kernel-branch-tree__state" data-testid="kernel-branch-tree-empty">
                  <span>{error === 'kernelBranchTree.notKernelSession' ? t(error) : error}</span>
                </div>
              ) : orderedRows.length === 0 ? (
                <div className="kernel-branch-tree__state" data-testid="kernel-branch-tree-empty">
                  <span>{t('kernelBranchTree.empty')}</span>
                </div>
              ) : (
                <ul className="kernel-branch-tree__list" role="list">
                  {orderedRows.map(({ node, depth }) => {
                    const isSelected = selectedTargetId === node.id;
                    const isSwitching = switchingId === node.id;
                    return (
                      <li
                        key={node.id}
                        className={[
                          'kernel-branch-tree__item',
                          node.isOnActivePath && 'kernel-branch-tree__item--active-path',
                          node.isActiveLeaf && 'kernel-branch-tree__item--active-leaf',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        style={{ paddingLeft: `${8 + depth * 14}px` }}
                        data-testid="kernel-branch-tree-node"
                        data-entry-id={node.id}
                        data-active-leaf={node.isActiveLeaf ? 'true' : 'false'}
                      >
                        <button
                          type="button"
                          className="kernel-branch-tree__node-btn"
                          disabled={node.isActiveLeaf || switchingId !== null}
                          onClick={() => {
                            setSelectedTargetId(isSelected ? null : node.id);
                            setBranchSummary('');
                          }}
                        >
                          <span className="kernel-branch-tree__dot" aria-hidden="true" />
                          <span className="kernel-branch-tree__kind">{node.kindLabel}</span>
                          <OverflowText className="kernel-branch-tree__preview">
                            {node.preview || node.id}
                          </OverflowText>
                          {node.childCount > 1 ? (
                            <span
                              className="kernel-branch-tree__fork-badge"
                              title={t('kernelBranchTree.forkPoint')}
                            >
                              {node.childCount}
                            </span>
                          ) : null}
                          {node.isActiveLeaf ? (
                            <span className="kernel-branch-tree__leaf-badge">
                              {t('kernelBranchTree.currentLeaf')}
                            </span>
                          ) : null}
                        </button>

                        {isSelected ? (
                          <div
                            className="kernel-branch-tree__switch-box"
                            data-testid="kernel-branch-tree-switch-box"
                          >
                            <Input
                              size="sm"
                              value={branchSummary}
                              onChange={(e) => setBranchSummary(e.target.value)}
                              placeholder={t('kernelBranchTree.summaryPlaceholder')}
                              aria-label={t('kernelBranchTree.summaryPlaceholder')}
                              disabled={isSwitching}
                            />
                            <div className="kernel-branch-tree__switch-actions">
                              <Button
                                size="xs"
                                variant="quiet"
                                disabled={isSwitching}
                                onClick={() => setSelectedTargetId(null)}
                              >
                                {t('kernelBranchTree.cancel')}
                              </Button>
                              <Button
                                size="xs"
                                variant="primary"
                                disabled={isSwitching}
                                data-testid="kernel-branch-tree-confirm-switch"
                                onClick={() => void handleConfirmSwitch(node.id)}
                              >
                                {t('kernelBranchTree.switchHere')}
                              </Button>
                            </div>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
              {error && nodes.length > 0 ? (
                <div className="kernel-branch-tree__error">{error}</div>
              ) : null}
            </div>
          </div>,
          getAppearanceOverlayHost(),
        )}
    </div>
  );
};

export default KernelBranchTreePopover;
