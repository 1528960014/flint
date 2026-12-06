import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Search, X } from 'lucide-react';
import { Button } from '@openbitfun/ui';
import {
  localizeMemoryStatus,
  localizeMemoryTrack,
  type ChiefMemorySearchResponse,
  type GlobalTimelineEntry,
} from '@/core/super-agent';
import {
  formatRelativeTime,
  type AssistantViewItem,
} from './superAgentViewModel';

export interface SuperAgentMemorySectionProps {
  vectorEnabled: boolean;
  searching: boolean;
  searchResult: ChiefMemorySearchResponse | null;
  recentTimeline: GlobalTimelineEntry[];
  findAssistant: (candidateId: string) => AssistantViewItem | undefined;
  onSearchMemory: (query: string, includeSuperseded: boolean) => void;
  onClearMemorySearch: () => void;
  onQuoteToChief: (label: string, text?: string) => void;
}

const SuperAgentMemorySection: React.FC<SuperAgentMemorySectionProps> = ({
  vectorEnabled,
  searching,
  searchResult,
  recentTimeline,
  findAssistant,
  onSearchMemory,
  onClearMemorySearch,
  onQuoteToChief,
}) => {
  const { t } = useTranslation('scenes/profile');
  const [memoryQuery, setMemoryQuery] = useState('');
  const [includeSuperseded, setIncludeSuperseded] = useState(false);

  const handleMemorySubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const q = memoryQuery.trim();
    if (!q) {
      onClearMemorySearch();
      return;
    }
    onSearchMemory(q, includeSuperseded);
  };

  return (
    <section className="sa2-section">
      <form className="sa2-search-form" onSubmit={handleMemorySubmit}>
        <div className="sa2-search-box">
          <Search size={13} className="sa2-search-box__icon" />
          <input
            type="text"
            value={memoryQuery}
            onChange={(e) => setMemoryQuery(e.target.value)}
            placeholder="搜索跨助理沉淀的决策、偏好与脉络…"
            data-testid="sa-memory-search-input"
          />
          {memoryQuery && (
            <button
              type="button"
              className="sa2-icon-btn"
              onClick={() => {
                setMemoryQuery('');
                onClearMemorySearch();
              }}
              aria-label="清空搜索"
            >
              <X size={12} />
            </button>
          )}
        </div>
        <Button type="submit" variant="outline" size="xs" disabled={searching}>
          {searching ? '检索中…' : '检索'}
        </Button>
      </form>

      <div className="sa2-memory-meta-bar">
        <label className="sa2-check-label">
          <input
            type="checkbox"
            checked={includeSuperseded}
            onChange={(e) => setIncludeSuperseded(e.target.checked)}
          />
          <span>包含已替代条目</span>
        </label>
        <span className="sa2-ops-summary">
          {vectorEnabled ? '混合检索已开启' : 'FTS5 全文检索'}
        </span>
      </div>

      {searchResult ? (
        <div className="sa2-card-stack">
          {searchResult.hits.length === 0 ? (
            <div className="sa2-empty-mini">没有匹配「{searchResult.query}」的全局记忆。</div>
          ) : (
            searchResult.hits.map(({ entry, matchedBy }) => {
              const owner = findAssistant(entry.assistantId);
              return (
                <article key={entry.id} className="sa2-card">
                  <div className="sa2-card-top">
                    <div className="sa2-card-meta">
                      <span className="sa2-owner-tag">
                        <span
                          className="sa2-mini-dot"
                          style={{ background: owner?.color ?? 'var(--openbitfun-color-content-muted)' }}
                        />
                        来自 {owner?.displayLabel ?? entry.assistantId}
                      </span>
                      <span>· {formatRelativeTime(entry.updatedAt)}</span>
                    </div>
                    <span className="sa2-pill sa2-pill--muted">{matchedBy}</span>
                  </div>
                  <h4 className="sa2-card-title">{entry.title}</h4>
                  <p className="sa2-card-summary">{entry.summary}</p>
                  {entry.tags.length > 0 && (
                    <div className="sa2-tag-row">
                      {entry.tags.slice(0, 5).map((tag) => (
                        <span key={tag} className="sa2-tag">#{tag}</span>
                      ))}
                    </div>
                  )}
                  <div className="sa2-card-foot">
                    <span className="sa2-card-foot-left">
                      {localizeMemoryStatus(entry.status, t)}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => onQuoteToChief(`记忆：${entry.title}`, `${entry.title}\n${entry.summary}`)}
                    >
                      引用到左对话
                    </Button>
                  </div>
                </article>
              );
            })
          )}
        </div>
      ) : (
        <div className="sa2-card-stack">
          {recentTimeline.length === 0 ? (
            <div className="sa2-empty-mini">
              尚未沉淀跨助理全局记忆。各助理完成任务或对话冷却后会自动汇总到这里。
            </div>
          ) : (
            recentTimeline.slice(0, 20).map((entry) => {
              const owner = findAssistant(entry.assistantId);
              return (
                <article key={entry.id} className="sa2-card">
                  <div className="sa2-card-top">
                    <div className="sa2-card-meta">
                      <span className="sa2-owner-tag">
                        <span
                          className="sa2-mini-dot"
                          style={{ background: owner?.color ?? 'var(--openbitfun-color-content-muted)' }}
                        />
                        来自 {owner?.displayLabel ?? entry.assistantId}
                      </span>
                      <span>· {formatRelativeTime(entry.updatedAt)}</span>
                    </div>
                    <span className="sa2-pill sa2-pill--muted">
                      {localizeMemoryTrack(entry.track, t)}
                    </span>
                  </div>
                  <h4 className="sa2-card-title">{entry.title}</h4>
                  <p className="sa2-card-summary">{entry.summary}</p>
                  {entry.tags.length > 0 && (
                    <div className="sa2-tag-row">
                      {entry.tags.slice(0, 5).map((tag) => (
                        <span key={tag} className="sa2-tag">#{tag}</span>
                      ))}
                    </div>
                  )}
                  <div className="sa2-card-foot">
                    <span className="sa2-card-foot-left">{localizeMemoryStatus(entry.status, t)}</span>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => onQuoteToChief(`记忆：${entry.title}`, `${entry.title}\n${entry.summary}`)}
                    >
                      引用到左对话
                    </Button>
                  </div>
                </article>
              );
            })
          )}
        </div>
      )}
    </section>
  );
};

export default SuperAgentMemorySection;
