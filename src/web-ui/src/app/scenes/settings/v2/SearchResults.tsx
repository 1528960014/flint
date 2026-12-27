import { ChevronRight } from 'lucide-react';
import { Spinner } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { useSettingsDraftSnapshot } from '@/infrastructure/config/settingsDraftRegistry';
import { labels } from '../catalog/labels';
import { type Groups } from '../catalog/search';
import { useSettingsStore } from '../settingsStore';
import { SettingsPageHeader, SettingsRowGroup } from './primitives';
import { useActivation } from './navigation';

function Highlight({ text, query, clip }: { text: string; query: string; clip?: boolean }) {
  const terms = query.trim().split(/\s+/).map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(${terms.join('|')})`, 'ig');
  const from = clip ? Math.max(0, text.search(re) - 20) : 0;
  const to = clip ? from + 96 : text.length;
  return <>{from > 0 && '…'}{text.slice(from, to).split(re).map((part, i) =>
    i % 2 ? <mark key={i} data-openbitfun-component="settings-nav" data-openbitfun-part="highlight">{part}</mark> : part)}{to < text.length && '…'}</>;
}

export function SearchResults({ groups, query, onNavigate }: { groups: Groups; query: string; onNavigate?: () => void }) {
  const { t, i18n } = useTranslation('settings');
  const copy = labels(i18n.language);
  const { activate, pending } = useActivation(onNavigate);
  const { resources } = useSettingsDraftSnapshot();
  return <div className="sv-sheet" id="settings-nav-results"
    data-openbitfun-component="settings-nav" data-openbitfun-part="searchResults"
    onKeyDown={event => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-result]'));
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    const search = document.querySelector<HTMLInputElement>('.openbitfun-settings-nav input');
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = index + (event.key === 'ArrowDown' ? 1 : -1);
      (next < 0 ? search : buttons[next])?.focus();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      useSettingsStore.getState().setSearchQuery('');
      search?.focus();
    }
  }}>
    <SettingsPageHeader title={copy.results} />
    {!groups.size && <p role="status" data-openbitfun-component="settings-nav" data-openbitfun-part="searchEmpty">{t('navigation.search.empty')}</p>}
    {Array.from(groups, ([page, rows]) => <SettingsRowGroup key={page} title={copy[page]} count={rows.length}>
      {rows.map(({ entry, title, description, destination, keywords }) => {
        const keyword = keywords.find(word => word.toLowerCase().includes(query.trim().toLowerCase()));
        const detail = keyword && !`${title} ${description}`.toLowerCase().includes(query.trim().toLowerCase())
          ? `${keyword} · ${description}` : description;
        return <button type="button" data-result={entry.id} className="sv-row sv-drill" data-glide="" key={entry.id}
          data-openbitfun-component="settings-nav" data-openbitfun-part="searchResult"
          aria-busy={pending === entry.id || undefined}
          onClick={() => activate(destination, { rowId: entry.id, flash: true, ...(entry.subPage && { subPage: entry.subPage }) }, entry.id)}>
          <span className="sv-info">
            <Highlight text={title} query={query} />
            <span className="sv-desc"><Highlight text={detail} query={query} clip /></span>
          </span>
          <span>
            {pending === entry.id ? <Spinner size="sm" /> : resources.some(r => (
              r.dirty
              && r.pageId === destination.pageId
              && (r.viewId === undefined || r.viewId === destination.viewId)
              && (r.subPage === undefined || r.subPage === entry.subPage)
            ))
              && <span className="openbitfun-settings-nav__dirty-marker" data-openbitfun-component="settings-nav" data-openbitfun-part="dirtyMarker" title={t('changeGuard.unsavedPage')} />}
          </span>
          <ChevronRight size={15} />
        </button>;
      })}
    </SettingsRowGroup>)}
  </div>;
}
