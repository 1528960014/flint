import React, { useMemo } from 'react';
import { FileCode2 } from 'lucide-react';
import type { FlowItem, FlowToolItem } from '../../types/flow-chat';
import { getEffectiveToolName } from '../../utils/toolInvocationIdentity';
import './TurnChangedFilesBar.scss';

export interface ChangedFileChip {
  path: string;
  fileName: string;
  added: number;
  removed: number;
}

const FILE_EDIT_TOOL_NAMES = new Set([
  'edit',
  'write',
  'create',
  'patch',
  'multiedit',
  'strreplace',
  'edit_file',
  'write_file',
  'create_file',
  'replace_in_file',
  'apply_patch',
  'fileedit',
  'filewrite',
  'notebookedit',
]);

function countLines(value: unknown): number {
  if (typeof value !== 'string' || value.length === 0) return 0;
  return value.split(/\r?\n/).length;
}

function asNonNegativeInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.round(value);
  }
  return null;
}

function extractFilePath(input: Record<string, unknown> | undefined): string | null {
  if (!input || typeof input !== 'object') return null;
  for (const key of ['file_path', 'filePath', 'target_file', 'TargetFile', 'path', 'Path']) {
    const candidate = input[key];
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

function extractDiffStats(toolItem: FlowToolItem): { added: number; removed: number } {
  const result = toolItem.toolResult?.result as Record<string, unknown> | undefined;
  if (result && typeof result === 'object') {
    const statsObj = (result.stats && typeof result.stats === 'object'
      ? result.stats
      : result) as Record<string, unknown>;
    const added =
      asNonNegativeInt(statsObj.linesAdded)
      ?? asNonNegativeInt(statsObj.additions)
      ?? asNonNegativeInt(statsObj.added)
      ?? asNonNegativeInt(statsObj.lines_added);
    const removed =
      asNonNegativeInt(statsObj.linesRemoved)
      ?? asNonNegativeInt(statsObj.deletions)
      ?? asNonNegativeInt(statsObj.removed)
      ?? asNonNegativeInt(statsObj.lines_removed);
    if (added !== null || removed !== null) {
      return { added: added ?? 0, removed: removed ?? 0 };
    }
  }

  const input = toolItem.toolCall?.input as Record<string, unknown> | undefined;
  if (input && typeof input === 'object') {
    const oldText = input.old_string ?? input.oldText ?? input.TargetContent ?? input.search;
    const newText = input.new_string ?? input.newText ?? input.ReplacementContent ?? input.content ?? input.Content;
    const oldLines = countLines(oldText);
    const newLines = countLines(newText);
    if (oldLines > 0 || newLines > 0) {
      return { added: newLines, removed: oldLines };
    }
  }

  return { added: 0, removed: 0 };
}

export function collectChangedFilesFromItems(items: readonly FlowItem[]): ChangedFileChip[] {
  const byPath = new Map<string, ChangedFileChip>();

  for (const item of items) {
    if (item.type !== 'tool') continue;
    const toolItem = item as FlowToolItem;
    const rawName = getEffectiveToolName(toolItem).toLowerCase().replace(/[\s-]/g, '');
    if (!FILE_EDIT_TOOL_NAMES.has(rawName)) continue;

    const filePath = extractFilePath(toolItem.toolCall?.input as Record<string, unknown> | undefined);
    if (!filePath) continue;

    const { added, removed } = extractDiffStats(toolItem);
    const fileName = filePath.split(/[/\\]/).pop() || filePath;
    const existing = byPath.get(filePath);
    if (existing) {
      existing.added += added;
      existing.removed += removed;
    } else {
      byPath.set(filePath, {
        path: filePath,
        fileName,
        added,
        removed,
      });
    }
  }

  return Array.from(byPath.values());
}

export interface TurnChangedFilesBarProps {
  items: readonly FlowItem[];
  onOpenFile?: (filePath: string, fileName: string) => void;
}

export const TurnChangedFilesBar: React.FC<TurnChangedFilesBarProps> = ({
  items,
  onOpenFile,
}) => {
  const files = useMemo(() => collectChangedFilesFromItems(items), [items]);
  if (files.length === 0) return null;

  return (
    <div
      className="flint-turn-changed-files"
      data-openbitfun-component="turn-changed-files"
      data-openbitfun-part="root"
      data-testid="turn-changed-files-bar"
    >
      {files.map(file => (
        <button
          key={file.path}
          type="button"
          className="flint-turn-changed-files__chip"
          data-openbitfun-component="turn-changed-files"
          data-openbitfun-part="chip"
          title={file.path}
          onClick={() => onOpenFile?.(file.path, file.fileName)}
        >
          <FileCode2 size={12} className="flint-turn-changed-files__icon" aria-hidden="true" />
          <span
            className="flint-turn-changed-files__name"
            data-openbitfun-component="turn-changed-files"
            data-openbitfun-part="name"
          >
            {file.fileName}
          </span>
          {(file.added > 0 || file.removed > 0) && (
            <span
              className="flint-turn-changed-files__stats"
              data-openbitfun-component="turn-changed-files"
              data-openbitfun-part="stats"
            >
              {file.added > 0 && (
                <span className="flint-turn-changed-files__added">+{file.added}</span>
              )}
              {file.removed > 0 && (
                <span className="flint-turn-changed-files__removed">-{file.removed}</span>
              )}
            </span>
          )}
        </button>
      ))}
    </div>
  );
};

export default TurnChangedFilesBar;
