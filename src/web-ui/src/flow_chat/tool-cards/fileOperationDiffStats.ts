import { diffLines } from 'diff';
import { splitFilePathAndContent } from '@/shared/utils/partialJsonParser';
import type { FlowToolItem } from '../types/flow-chat';
import { projectEffectiveToolItem } from '../utils/toolInvocationIdentity';
import { getToolCardStatus } from './toolCardStatus';

export interface FileOperationDiffStats {
  additions: number;
  deletions: number;
}

export const EMPTY_FILE_DIFF_STATS: FileOperationDiffStats = { additions: 0, deletions: 0 };

function extractAcpDiffContent(result: unknown): { oldText: string; newText: string } | null {
  if (!result || typeof result !== 'object') return null;
  const content = (result as Record<string, unknown>).content;
  if (!Array.isArray(content)) return null;
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    if (record.type === 'diff') {
      const oldText = typeof record.oldText === 'string'
        ? record.oldText
        : (typeof record.old_text === 'string' ? record.old_text : '');
      const newText = typeof record.newText === 'string'
        ? record.newText
        : (typeof record.new_text === 'string' ? record.new_text : '');
      if (oldText || newText) {
        return { oldText, newText };
      }
    }
  }
  return null;
}

export function fileOperationPreview(item: FlowToolItem) {
  const tool = projectEffectiveToolItem(item);
  const params = tool.partialParams || tool.toolCall?.input;
  const string = (value: unknown) => typeof value === 'string' ? value : '';
  const acpDiff = extractAcpDiffContent(tool.toolResult?.result);

  const paramOld = string(params?.old_string)
    || string(params?.oldString)
    || string(params?.Target)
    || string(params?.target);
  const paramNew = string(params?.new_string)
    || string(params?.newString)
    || string(params?.Replacement)
    || string(params?.replacement);
  const paramContent = splitFilePathAndContent(params?.payload)?.content
    ?? (typeof params?.payload === 'string'
      ? params.payload
      : string(params?.content) || string(params?.contents) || string(params?.Content));

  const oldStringContent = paramOld || (paramNew ? '' : (acpDiff?.oldText ?? ''));
  const newStringContent = paramNew
    || (paramOld ? '' : (acpDiff?.newText || (tool.toolName === 'Edit' ? paramContent : '')));
  const contentPreview = paramContent || acpDiff?.newText || '';
  const isFullFileDiff = !paramOld && !paramNew && Boolean(acpDiff);

  return {
    oldStringContent,
    newStringContent,
    contentPreview,
    isFullFileDiff,
  };
}

/** The same per-operation fallback used by a native card and its collection. */
export function localFileOperationDiffStats(item: FlowToolItem): FileOperationDiffStats {
  const tool = projectEffectiveToolItem(item);
  if (getToolCardStatus(tool) === 'error') return EMPTY_FILE_DIFF_STATS;
  const { oldStringContent, newStringContent, contentPreview } = fileOperationPreview(tool);
  if (tool.toolName === 'Write' && contentPreview) {
    const lines = contentPreview.split('\n');
    return { additions: lines.length - (lines.at(-1) === '' ? 1 : 0), deletions: 0 };
  }
  if (tool.toolName === 'Edit' && (oldStringContent || newStringContent)) {
    const stats = { additions: 0, deletions: 0 };
    for (const change of diffLines(oldStringContent, newStringContent)) {
      if (change.added) stats.additions += change.count ?? 0;
      else if (change.removed) stats.deletions += change.count ?? 0;
    }
    return stats;
  }
  return EMPTY_FILE_DIFF_STATS;
}

export function sumFileOperationDiffStats(stats: Iterable<FileOperationDiffStats>): FileOperationDiffStats {
  const total = { additions: 0, deletions: 0 };
  for (const item of stats) {
    total.additions += item.additions;
    total.deletions += item.deletions;
  }
  return total;
}
