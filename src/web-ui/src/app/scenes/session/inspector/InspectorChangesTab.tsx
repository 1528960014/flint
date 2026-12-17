import React, { useMemo, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, FileCode2, Search } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';

export type ChangeGroupKind = 'staged' | 'unstaged' | 'untracked' | 'session';

export interface InspectorChangeRow {
  path: string;
  dir: string;
  name: string;
  status: string;
  group: ChangeGroupKind;
  added?: number;
  removed?: number;
}

export interface InspectorChangesTabProps {
  rows: InspectorChangeRow[];
  onOpenFile: (row: InspectorChangeRow) => void;
}

const GROUP_ORDER: readonly ChangeGroupKind[] = ['staged', 'unstaged', 'untracked', 'session'];

/**
 * Cap synchronously rendered DOM rows per group to prevent massive untracked
 * repositories (e.g. tens of thousands of files) from exploding the DOM tree
 * and freezing the Electron renderer.
 */
export const INSPECTOR_CHANGES_INITIAL_LIMIT = 200;
export const INSPECTOR_CHANGES_PAGE_SIZE = 200;

export const InspectorChangesTab: React.FC<InspectorChangesTabProps> = ({
  rows,
  onOpenFile,
}) => {
  const { t } = useI18n('components');
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<'all' | 'staged'>('all');
  const [collapsed, setCollapsed] = useState<Partial<Record<ChangeGroupKind, boolean>>>({});
  const [visibleLimits, setVisibleLimits] = useState<Partial<Record<ChangeGroupKind, number>>>({});

  const stagedCount = useMemo(() => rows.filter(r => r.group === 'staged').length, [rows]);

  const filteredRows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows.filter(row => {
      if (scope === 'staged' && row.group !== 'staged') return false;
      if (needle && !row.path.toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [rows, query, scope]);

  const grouped = useMemo(() => {
    return GROUP_ORDER
      .map(id => ({
        id,
        items: filteredRows.filter(row => row.group === id),
      }))
      .filter(group => group.items.length > 0);
  }, [filteredRows]);

  if (rows.length === 0) {
    return (
      <div className="flint-conductor-inspector__empty-card" data-testid="inspector-changes-empty">
        <span className="flint-conductor-inspector__empty-icon is-success" aria-hidden="true">
          <CheckCircle2 size={16} />
        </span>
        <span className="flint-conductor-inspector__empty-title">{t('inspector.noChanges')}</span>
      </div>
    );
  }

  return (
    <div className="flint-conductor-inspector__changes-pane">
      <div className="flint-conductor-inspector__subbar">
        <div className="flint-conductor-inspector__search-wrap">
          <Search size={12} className="flint-conductor-inspector__search-icon" aria-hidden="true" />
          <input
            type="text"
            className="flint-conductor-inspector__search-input"
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder={t('inspector.searchChanges')}
            aria-label={t('inspector.searchChanges')}
            data-testid="inspector-changes-search"
          />
        </div>
        {stagedCount > 0 && (
          <div className="flint-conductor-inspector__inline-filters" role="group">
            <button
              type="button"
              className={`flint-conductor-inspector__inline-filter${scope === 'all' ? ' is-active' : ''}`}
              onClick={() => setScope('all')}
            >
              {t('inspector.scopeAll')}
            </button>
            <button
              type="button"
              className={`flint-conductor-inspector__inline-filter${scope === 'staged' ? ' is-active' : ''}`}
              onClick={() => setScope('staged')}
            >
              {t('inspector.scopeStaged')}
            </button>
          </div>
        )}
      </div>

      {grouped.length === 0 ? (
        <div className="flint-conductor-inspector__empty-note">
          <span>{t('inspector.noMatchingChanges')}</span>
        </div>
      ) : (
        <div className="flint-conductor-inspector__changes-scroll" data-testid="inspector-changes-list">
          {grouped.map(group => {
            const isCollapsed = Boolean(collapsed[group.id]);
            const showGroupHeader = grouped.length > 1 || group.id !== 'unstaged';
            const groupLimit = visibleLimits[group.id] ?? INSPECTOR_CHANGES_INITIAL_LIMIT;
            const visibleItems = group.items.length > groupLimit
              ? group.items.slice(0, groupLimit)
              : group.items;
            const hiddenCount = group.items.length - visibleItems.length;
            return (
              <section key={group.id} className="flint-conductor-inspector__change-group">
                {showGroupHeader && (
                  <button
                    type="button"
                    className="flint-conductor-inspector__section-toggle"
                    aria-expanded={!isCollapsed}
                    onClick={() => setCollapsed(prev => ({ ...prev, [group.id]: !prev[group.id] }))}
                  >
                    {isCollapsed ? <ChevronRight size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
                    <span className="flint-conductor-inspector__section-label">
                      {t(`inspector.changeGroup.${group.id}`)}
                    </span>
                    <span className="flint-conductor-inspector__section-count">{group.items.length}</span>
                  </button>
                )}
                {!isCollapsed && (
                  <ul className="flint-conductor-inspector__file-list">
                    {visibleItems.map(row => (
                      <li key={`${group.id}:${row.path}`}>
                        <button
                          type="button"
                          className="flint-conductor-inspector__file-row"
                          title={row.path}
                          onClick={() => onOpenFile(row)}
                        >
                          <span
                            className={`flint-conductor-inspector__status-badge is-${row.status.toLowerCase()}`}
                            aria-hidden="true"
                          >
                            {row.status}
                          </span>
                          <FileCode2 size={13} className="flint-conductor-inspector__file-icon" aria-hidden="true" />
                          <span className="flint-conductor-inspector__file-path">
                            {row.dir && <span className="flint-conductor-inspector__file-dir">{row.dir}</span>}
                            <span className="flint-conductor-inspector__file-name">{row.name}</span>
                          </span>
                          <span className="flint-conductor-inspector__file-meta">
                            {(row.added ?? 0) > 0 && (
                              <span className="flint-conductor-inspector__stat-added">+{row.added}</span>
                            )}
                            {(row.removed ?? 0) > 0 && (
                              <span className="flint-conductor-inspector__stat-removed">-{row.removed}</span>
                            )}
                          </span>
                        </button>
                      </li>
                    ))}
                    {hiddenCount > 0 && (
                      <li>
                        <button
                          type="button"
                          className="flint-conductor-inspector__inline-filter"
                          data-testid={`inspector-changes-more-${group.id}`}
                          onClick={() => setVisibleLimits(prev => ({
                            ...prev,
                            [group.id]: (prev[group.id] ?? INSPECTOR_CHANGES_INITIAL_LIMIT) + INSPECTOR_CHANGES_PAGE_SIZE,
                          }))}
                        >
                          +{Math.min(INSPECTOR_CHANGES_PAGE_SIZE, hiddenCount)} ({visibleItems.length}/{group.items.length})
                        </button>
                      </li>
                    )}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default InspectorChangesTab;
