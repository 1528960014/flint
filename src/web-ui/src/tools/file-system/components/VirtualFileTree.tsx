import React, { useCallback, useEffect, useMemo, useRef, forwardRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { VirtualFileTreeProps, FlatFileNode, FileSystemNode } from '../types';
import { useI18n } from '@/infrastructure/i18n';
import { expandedFoldersContains, repositoryPathKey } from '@/shared/utils/pathUtils';
import { getMotionAwareScrollBehavior } from '@/shared/utils/motionPreference';
import { findFileTreeRevealIndex } from '../utils/fileTreeReveal';
import { FileTreeItem } from './FileTreeItem';

export interface VirtualFileTreeHandle {
  scrollToIndex: (options: {
    index: number;
    align?: 'start' | 'center' | 'end' | 'auto';
    behavior?: 'auto' | 'smooth';
  }) => void;
}

interface VirtualFileRowProps {
  node: FlatFileNode;
  isSelected: boolean;
  isExpanded: boolean;
  onSelect: (node: FlatFileNode) => void;
  onToggleExpand: (path: string) => void;
  renamingPath?: string | null;
  onRename?: (oldPath: string, newName: string) => void;
  onCancelRename?: () => void;
  renderContent?: (node: FileSystemNode, level: number) => React.ReactNode;
  renderActions?: (node: FileSystemNode) => React.ReactNode;
}

const VirtualFileRow = React.memo<VirtualFileRowProps>(({
  node,
  isSelected,
  isExpanded,
  onSelect,
  onToggleExpand,
  renamingPath,
  onRename,
  onCancelRename,
  renderContent,
  renderActions,
}) => {
  const indentPx = node.depth * 20 + 16;

  const nodeForIcon: FileSystemNode = useMemo(() => ({
    path: node.path,
    name: node.name,
    isDirectory: node.isDirectory,
    extension: node.extension,
    size: node.size,
    lastModified: node.lastModified,
    isCompressed: node.isCompressed,
  }), [node]);

  return (
    <div className="openbitfun-file-explorer__node">
      <FileTreeItem
        node={nodeForIcon}
        level={node.depth}
        indentPx={indentPx}
        isSelected={isSelected}
        isExpanded={isExpanded}
        isLoading={node.isLoading}
        renamingPath={renamingPath}
        onRename={onRename}
        onCancelRename={onCancelRename}
        onSelect={() => onSelect(node)}
        onToggleExpand={() => onToggleExpand(node.path)}
        renderContent={renderContent}
        renderActions={renderActions}
      />
    </div>
  );
});

VirtualFileRow.displayName = 'VirtualFileRow';

export const VirtualFileTree = forwardRef<VirtualFileTreeHandle, VirtualFileTreeProps>(({
  flatNodes,
  selectedFile,
  revealTarget,
  workspacePath,
  expandedFolders,
  onNodeSelect,
  onToggleExpand,
  height = '100%',
  className = '',
  renamingPath,
  onRename,
  onCancelRename,
  renderNodeContent,
  renderNodeActions,
}, ref) => {
  const { t } = useI18n('tools');
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const completedReveal = useRef<typeof revealTarget>(undefined);

  const rowVirtualizer = useVirtualizer({
    count: flatNodes.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 24,
    getItemKey: (index) => flatNodes[index]?.path ?? index,
    overscan: 16,
  });

  useEffect(() => {
    if (!revealTarget || completedReveal.current === revealTarget || !scrollContainerRef.current) return;
    let index = findFileTreeRevealIndex(flatNodes, revealTarget.path);
    if (index < 0 && workspacePath && repositoryPathKey(workspacePath) === repositoryPathKey(revealTarget.path)) index = 0;
    if (index < 0 || flatNodes.length === 0) return;
    rowVirtualizer.scrollToIndex(index, {
      align: 'center',
      behavior: getMotionAwareScrollBehavior('smooth'),
    });
    completedReveal.current = revealTarget;
  }, [flatNodes, revealTarget, workspacePath, rowVirtualizer]);

  React.useImperativeHandle(ref, () => ({
    scrollToIndex: ({ index, align = 'auto', behavior = 'auto' }) => {
      rowVirtualizer.scrollToIndex(index, { align, behavior });
    },
  }), [rowVirtualizer]);

  const handleNodeSelect = useCallback((node: FlatFileNode) => {
    onNodeSelect?.(node);
  }, [onNodeSelect]);

  const handleToggleExpand = useCallback((path: string) => {
    onToggleExpand?.(path);
  }, [onToggleExpand]);

  if (flatNodes.length === 0) {
    return (
      <div className={`openbitfun-file-explorer__tree openbitfun-file-explorer__tree--empty ${className}`}>
        <div className="openbitfun-file-explorer__empty-message">
          <p>{t('fileTree.empty')}</p>
        </div>
      </div>
    );
  }

  return (
    <div
      className={`openbitfun-file-explorer__tree openbitfun-file-explorer__tree--virtual ${className}`}
      style={{ height }}
      tabIndex={0}
    >
      <div
        ref={scrollContainerRef}
        style={{ height: '100%', overflow: 'auto' }}
      >
        <div
          style={{
            height: `${rowVirtualizer.getTotalSize()}px`,
            width: '100%',
            position: 'relative',
          }}
        >
          {rowVirtualizer.getVirtualItems().map((virtualRow) => {
            const node = flatNodes[virtualRow.index];
            if (!node) return null;
            const isSelected = Boolean(selectedFile && findFileTreeRevealIndex([node], selectedFile) === 0);
            const isExpanded = expandedFoldersContains(expandedFolders, node.path);

            return (
              <div
                key={node.path}
                data-index={virtualRow.index}
                ref={rowVirtualizer.measureElement}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${virtualRow.start}px)`,
                }}
              >
                <VirtualFileRow
                  node={node}
                  isSelected={isSelected}
                  isExpanded={isExpanded}
                  onSelect={handleNodeSelect}
                  onToggleExpand={handleToggleExpand}
                  renamingPath={renamingPath}
                  onRename={onRename}
                  onCancelRename={onCancelRename}
                  renderContent={renderNodeContent}
                  renderActions={renderNodeActions}
                />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
});

VirtualFileTree.displayName = 'VirtualFileTree';

export default VirtualFileTree;
