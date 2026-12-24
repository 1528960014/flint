import React, {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';

export type ConfigPageSearchMode = 'filter' | 'highlight';

export interface ConfigPageSearchContextValue {
  query: string;
  mode: ConfigPageSearchMode;
  onClear?: () => void;
}

const DEFAULT_CONTEXT: ConfigPageSearchContextValue = {
  query: '',
  mode: 'filter',
};

export const ConfigPageSearchContext = createContext<ConfigPageSearchContextValue>(DEFAULT_CONTEXT);

export interface ConfigPageSearchProviderProps {
  query: string;
  mode?: ConfigPageSearchMode;
  onClear?: () => void;
  children: React.ReactNode;
}

export const ConfigPageSearchProvider: React.FC<ConfigPageSearchProviderProps> = ({
  query,
  mode = 'filter',
  onClear,
  children,
}) => (
  <ConfigPageSearchContext.Provider value={{ query, mode, onClear }}>
    {children}
  </ConfigPageSearchContext.Provider>
);

export function useConfigPageSearchContext(): ConfigPageSearchContextValue {
  return useContext(ConfigPageSearchContext);
}

/** 将搜索关键词按空白拆分为规范化小写词项。 */
export function tokenizeSettingsQuery(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

/** 多词 AND 匹配；拉丁词首避免命中无关单词内部（如 knowledge 里的 edge）。 */
export function matchesSettingsSearchText(haystack: string, query: string): boolean {
  const tokens = tokenizeSettingsQuery(query);
  if (tokens.length === 0) return false;
  const lower = haystack.toLowerCase();
  return tokens.every((token) => {
    const latin = /^[a-z0-9]/.test(token);
    let at = lower.indexOf(token);
    while (at !== -1) {
      if (!latin || at === 0 || !/[a-z0-9]/.test(lower[at - 1])) {
        return true;
      }
      at = lower.indexOf(token, at + 1);
    }
    return false;
  });
}

function collectElementSearchText(element: Element): string {
  const parts: string[] = [];
  const keywords = element.getAttribute('data-settings-search-keywords');
  if (keywords) parts.push(keywords);
  const text = element.textContent;
  if (text) parts.push(text);
  const controls = element.querySelectorAll('input, textarea, select, [aria-label], [placeholder], [data-settings-search-keywords]');
  for (const node of controls) {
    const nodeKeywords = node.getAttribute('data-settings-search-keywords');
    if (nodeKeywords) parts.push(nodeKeywords);
    const placeholder = node.getAttribute('placeholder');
    if (placeholder) parts.push(placeholder);
    const ariaLabel = node.getAttribute('aria-label');
    if (ariaLabel) parts.push(ariaLabel);
    if (node instanceof HTMLInputElement && node.type !== 'password' && node.value) {
      parts.push(node.value);
    }
  }
  return parts.join(' ');
}

function getDisclosureTrigger(disclosure: Element): HTMLButtonElement | null {
  const header = disclosure.querySelector(':scope > [data-openbitfun-part="header"]');
  if (header) {
    return header.querySelector<HTMLButtonElement>(':scope > button[aria-expanded]');
  }
  return disclosure.querySelector<HTMLButtonElement>(':scope > button[aria-expanded]');
}

/** 识别表单/区块底部的保存、丢弃、提交或状态反馈操作行，在所属区块有命中时必须保留可见。 */
function isFormActionOrFeedbackRow(row: HTMLElement): boolean {
  if (row.getAttribute('data-settings-search-preserve') === 'true') {
    return true;
  }
  if (
    row.querySelector(
      '.openbitfun-config-action-bar, [data-openbitfun-part="actionBar"], [role="status"], [role="alert"], button[type="submit"]',
    )
  ) {
    return true;
  }
  return false;
}

export interface ConfigPageSearchResult {
  active: boolean;
  matchCount: number;
  hasRows: boolean;
}

/**
 * 原语级行级搜索过滤与折叠区自动展开协调器。
 * 同时兼容全局设置页与助理设置页中的受控/非受控 Disclosure 与 ConfigDisclosureGroup。
 */
export function useConfigPageSearchFilter(
  rootRef: RefObject<HTMLElement | null>,
  query: string,
  mode: ConfigPageSearchMode = 'filter',
): ConfigPageSearchResult {
  const trimmed = query.trim();
  const [summary, setSummary] = useState<ConfigPageSearchResult>({
    active: false,
    matchCount: 0,
    hasRows: false,
  });
  // 记录由搜索自动展开的折叠块，清空搜索时自动还原
  const autoExpandedRef = useRef<Set<Element>>(new Set());
  const programmaticToggleRef = useRef(false);
  const lastScrolledQueryRef = useRef<string>('');

  // 用户手动切换折叠区时，放弃对该折叠块的自动回收控制权
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onPointerClick = (event: Event) => {
      if (programmaticToggleRef.current) return;
      const target = event.target as Element | null;
      const trigger = target?.closest('button[aria-expanded]');
      const disclosure = trigger?.closest('[data-openbitfun-component="disclosure"]');
      if (disclosure && autoExpandedRef.current.has(disclosure)) {
        autoExpandedRef.current.delete(disclosure);
      }
    };
    root.addEventListener('click', onPointerClick, true);
    return () => root.removeEventListener('click', onPointerClick, true);
  }, [rootRef]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    const clearMarkers = () => {
      const marked = root.querySelectorAll('[data-settings-search-hidden], [data-settings-search-match]');
      for (const el of marked) {
        el.removeAttribute('data-settings-search-hidden');
        el.removeAttribute('data-settings-search-match');
      }
    };

    const restoreAutoExpanded = () => {
      if (autoExpandedRef.current.size === 0) return;
      const toRestore = Array.from(autoExpandedRef.current);
      autoExpandedRef.current.clear();
      programmaticToggleRef.current = true;
      try {
        for (const disclosure of toRestore) {
          if (!disclosure.isConnected) continue;
          if (disclosure.getAttribute('data-open') === 'true') {
            const trigger = getDisclosureTrigger(disclosure);
            if (trigger && trigger.getAttribute('aria-expanded') === 'true' && !trigger.disabled) {
              trigger.click();
            }
          }
        }
      } finally {
        programmaticToggleRef.current = false;
      }
    };

    if (!trimmed) {
      lastScrolledQueryRef.current = '';
      clearMarkers();
      restoreAutoExpanded();
      setSummary((prev) => (prev.active ? { active: false, matchCount: 0, hasRows: false } : prev));
      return;
    }

    let applying = false;

    const applyFilter = () => {
      if (applying || !root.isConnected) return;
      applying = true;
      try {
        const contentRoot = root.querySelector('.openbitfun-config-page-content') ?? root;
        const rows = Array.from(contentRoot.querySelectorAll<HTMLElement>('.openbitfun-config-page-row'));
        const sections = Array.from(contentRoot.querySelectorAll<HTMLElement>('.openbitfun-config-page-section'));
        const disclosures = Array.from(contentRoot.querySelectorAll<HTMLElement>('[data-openbitfun-component="disclosure"]'));

        let matchCount = 0;
        let firstMatch: HTMLElement | null = null;
        const matchedRowSet = new Set<HTMLElement>();

        // 1. 判定行级命中
        for (const row of rows) {
          const text = collectElementSearchText(row);
          if (matchesSettingsSearchText(text, trimmed)) {
            row.setAttribute('data-settings-search-match', 'true');
            row.removeAttribute('data-settings-search-hidden');
            matchedRowSet.add(row);
            matchCount += 1;
            if (!firstMatch) firstMatch = row;
          } else {
            row.removeAttribute('data-settings-search-match');
          }
        }

        // 2. 判定 section 级可见性与标题命中（若分组标题命中，则该组下行保持可见）
        const titleMatchedSections = new Set<HTMLElement>();
        for (const section of sections) {
          const headerEl = section.querySelector(':scope > [data-openbitfun-part="header"]')
            ?? section.querySelector('.openbitfun-config-page-section__title-row');
          const headerText = headerEl ? collectElementSearchText(headerEl) : '';
          const sectionRows = Array.from(section.querySelectorAll<HTMLElement>('.openbitfun-config-page-row'));
          const hasMatchedRow = sectionRows.some((row) => matchedRowSet.has(row));
          const headerMatched = Boolean(headerText && matchesSettingsSearchText(headerText, trimmed));

          if (headerMatched) {
            titleMatchedSections.add(section);
            if (!hasMatchedRow) {
              matchCount += 1;
              if (!firstMatch) firstMatch = section;
            }
          }

          if (sectionRows.length > 0) {
            const sectionVisible = hasMatchedRow || headerMatched;
            for (const row of sectionRows) {
              const rowMatches = matchedRowSet.has(row);
              const preserveActionBar = sectionVisible && isFormActionOrFeedbackRow(row);
              if (mode === 'filter' && !rowMatches && !headerMatched && !preserveActionBar) {
                row.setAttribute('data-settings-search-hidden', 'true');
              } else {
                row.removeAttribute('data-settings-search-hidden');
              }
            }
            if (mode === 'filter' && !sectionVisible) {
              section.setAttribute('data-settings-search-hidden', 'true');
            } else {
              section.removeAttribute('data-settings-search-hidden');
              // 若区块有任意命中行，显式保留该区块下的独立操作栏与反馈条
              const preservedBars = section.querySelectorAll<HTMLElement>(
                '.openbitfun-config-action-bar, [data-openbitfun-part="actionBar"], .openbitfun-config-message',
              );
              for (const bar of preservedBars) {
                bar.removeAttribute('data-settings-search-hidden');
              }
            }
          } else {
            // 自定义内容区块（无 ConfigPageRow，例如快捷键表、存储表、插件列表）按整块文本匹配
            const fullText = collectElementSearchText(section);
            const blockMatched = headerMatched || matchesSettingsSearchText(fullText, trimmed);
            if (blockMatched) {
              section.removeAttribute('data-settings-search-hidden');
              section.setAttribute('data-settings-search-match', 'true');
              if (!headerMatched) {
                matchCount += 1;
                if (!firstMatch) firstMatch = section;
              }
            } else {
              section.removeAttribute('data-settings-search-match');
              if (mode === 'filter') {
                section.setAttribute('data-settings-search-hidden', 'true');
              } else {
                section.removeAttribute('data-settings-search-hidden');
              }
            }
          }
        }

        // 不在 ConfigPageSection 内的游离行
        for (const row of rows) {
          if (row.closest('.openbitfun-config-page-section')) continue;
          if (mode === 'filter' && !matchedRowSet.has(row)) {
            row.setAttribute('data-settings-search-hidden', 'true');
          } else {
            row.removeAttribute('data-settings-search-hidden');
          }
        }

        // 3. 自动展开包含命中项的 Disclosure（同时同步隐藏完全无命中的折叠区）
        const disclosuresToOpen: HTMLElement[] = [];
        for (const disclosure of disclosures) {
          const summaryEl = disclosure.querySelector(':scope > [data-openbitfun-part="header"]');
          const contentEl = disclosure.querySelector(':scope > [data-openbitfun-part="content"]');
          const summaryText = summaryEl ? collectElementSearchText(summaryEl) : '';
          const summaryMatched = Boolean(summaryText && matchesSettingsSearchText(summaryText, trimmed));
          const contentRows = contentEl ? Array.from(contentEl.querySelectorAll<HTMLElement>('.openbitfun-config-page-row')) : [];
          const hasMatchedDescendantRow = contentRows.some((row) => matchedRowSet.has(row));
          const hasMatchedDescendantSection = contentEl
            ? Array.from(contentEl.querySelectorAll<HTMLElement>('.openbitfun-config-page-section'))
                .some((sec) => titleMatchedSections.has(sec) || sec.getAttribute('data-settings-search-match') === 'true')
            : false;
          const contentTextMatched = !contentRows.length && contentEl
            ? matchesSettingsSearchText(collectElementSearchText(contentEl), trimmed)
            : false;

          const hasInnerMatch = hasMatchedDescendantRow || hasMatchedDescendantSection || contentTextMatched;

          if (hasInnerMatch) {
            disclosure.removeAttribute('data-settings-search-hidden');
            // 如果该折叠区位于某被隐藏的父 section 内，确保父 section 恢复可见
            const parentSection = disclosure.closest<HTMLElement>('.openbitfun-config-page-section');
            if (parentSection) parentSection.removeAttribute('data-settings-search-hidden');
            if (disclosure.getAttribute('data-open') === 'false') {
              disclosuresToOpen.push(disclosure);
            }
            if (!hasMatchedDescendantRow && !hasMatchedDescendantSection) {
              matchCount += 1;
              if (!firstMatch) firstMatch = disclosure;
            }
          } else if (summaryMatched) {
            disclosure.removeAttribute('data-settings-search-hidden');
            if (contentEl) {
              // 仅命中 Disclosure 摘要标题时，递归恢复内部嵌套 section、行与操作栏，避免展开空白
              for (const hiddenDescendant of contentEl.querySelectorAll<HTMLElement>('[data-settings-search-hidden]')) {
                hiddenDescendant.removeAttribute('data-settings-search-hidden');
              }
            }
            for (const row of contentRows) {
              row.removeAttribute('data-settings-search-hidden');
            }
            const parentSection = disclosure.closest<HTMLElement>('.openbitfun-config-page-section');
            if (parentSection) parentSection.removeAttribute('data-settings-search-hidden');
            if (disclosure.getAttribute('data-open') === 'false') {
              disclosuresToOpen.push(disclosure);
            }
            matchCount += 1;
            if (!firstMatch) firstMatch = disclosure;
          } else if (mode === 'filter') {
            disclosure.setAttribute('data-settings-search-hidden', 'true');
          } else {
            disclosure.removeAttribute('data-settings-search-hidden');
          }
        }

        if (disclosuresToOpen.length > 0) {
          programmaticToggleRef.current = true;
          try {
            for (const disclosure of disclosuresToOpen) {
              const trigger = getDisclosureTrigger(disclosure);
              if (trigger && trigger.getAttribute('aria-expanded') === 'false' && !trigger.disabled) {
                autoExpandedRef.current.add(disclosure);
                trigger.click();
              }
            }
          } finally {
            programmaticToggleRef.current = false;
          }
        }

        if (firstMatch && lastScrolledQueryRef.current !== `${mode}:${trimmed}`) {
          lastScrolledQueryRef.current = `${mode}:${trimmed}`;
          firstMatch.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        }

        setSummary((prev) => {
          const next = { active: true, matchCount, hasRows: rows.length > 0 || sections.length > 0 };
          return prev.active === next.active
            && prev.matchCount === next.matchCount
            && prev.hasRows === next.hasRows
            ? prev
            : next;
        });
      } finally {
        applying = false;
      }
    };

    applyFilter();

    // 异步配置加载完毕后自动重跑过滤/展开
    const observer = typeof MutationObserver === 'undefined'
      ? null
      : new MutationObserver(() => {
          if (!applying) applyFilter();
        });
    observer?.observe(root, { childList: true, subtree: true });

    return () => {
      observer?.disconnect();
    };
  }, [mode, rootRef, trimmed]);

  return summary;
}
