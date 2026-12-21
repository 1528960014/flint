/**
 * CollabDiffViewer — lightweight collapsed unified-diff renderer for
 * `artifact.ref` delivery cards.
 *
 * InlineDiffPreview in flow_chat renders original/modified content pairs, but
 * artifact diffs arrive as pre-computed unified diff text from
 * `collab_get_artifact_diff`, so a dedicated compact renderer keeps the room
 * bundle free of flow-chat dependencies. All colors come from the design
 * system's code-diff semantic tokens (`--openbitfun-color-code-diff-*`).
 */

import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';

export interface CollabDiffViewerProps {
  diffText: string;
  /** Optional file list fallback when the diff text is unavailable. */
  files?: string[];
  /** Start expanded (defaults to collapsed). */
  defaultExpanded?: boolean;
  t: (key: string, options?: Record<string, unknown>) => string;
}

interface DiffLine {
  type: 'context' | 'added' | 'removed' | 'hunk' | 'meta';
  text: string;
}

function classifyDiffLine(rawLine: string): DiffLine {
  if (rawLine.startsWith('@@')) return { type: 'hunk', text: rawLine };
  if (rawLine.startsWith('+')) return { type: 'added', text: rawLine };
  if (rawLine.startsWith('-')) return { type: 'removed', text: rawLine };
  if (rawLine.startsWith('diff ') || rawLine.startsWith('index ')) {
    return { type: 'meta', text: rawLine };
  }
  return { type: 'context', text: rawLine };
}

function countDiffChanges(diffText: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const rawLine of diffText.split('\n')) {
    if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) added += 1;
    else if (rawLine.startsWith('-') && !rawLine.startsWith('---')) removed += 1;
  }
  return { added, removed };
}

export const CollabDiffViewer: React.FC<CollabDiffViewerProps> = ({
  diffText,
  files = [],
  defaultExpanded = false,
  t,
}) => {
  const [expanded, setExpanded] = useState(defaultExpanded);

  const lines = useMemo<DiffLine[]>(
    () => diffText.split('\n').map(classifyDiffLine),
    [diffText],
  );
  const changes = useMemo(() => countDiffChanges(diffText), [diffText]);
  const hasDiff = diffText.trim().length > 0;

  const summaryParts: string[] = [];
  if (changes.added > 0) summaryParts.push(t('collabRoom.diff.added', { count: changes.added }));
  if (changes.removed > 0) {
    summaryParts.push(t('collabRoom.diff.removed', { count: changes.removed }));
  }
  if (!hasDiff && files.length > 0) {
    summaryParts.push(t('collabRoom.diff.fileCount', { count: files.length }));
  }

  return (
    <div className="collab-room__diff-viewer" data-testid="collab-diff-viewer">
      <button
        type="button"
        className="collab-room__diff-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}
      >
        {expanded ? (
          <ChevronDown size={12} aria-hidden="true" />
        ) : (
          <ChevronRight size={12} aria-hidden="true" />
        )}
        <span>{t('collabRoom.diff.toggle')}</span>
        {summaryParts.length > 0 && (
          <span className="collab-room__diff-stats">
            {summaryParts.map((part, idx) => (
              <span key={part} className={idx === 0 ? 'is-added' : 'is-removed'}>
                {part}
              </span>
            ))}
          </span>
        )}
      </button>
      {expanded && (
        hasDiff ? (
          <pre className="collab-room__diff-code" data-testid="collab-diff-code">
            {lines.map((line, idx) => (
              <span
                key={idx}
                className={`collab-room__diff-line is-${line.type}`}
              >
                {line.text || '\u00A0'}
              </span>
            ))}
          </pre>
        ) : (
          <p className="collab-room__diff-empty">{t('collabRoom.diff.empty')}</p>
        )
      )}
    </div>
  );
};

export default CollabDiffViewer;
