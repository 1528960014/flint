import { useEffect, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, NavigationPanel, NavigationPanelBody, NavigationPanelContent, NavigationPanelHeader,
  NavigationPanelItem, NavigationPanelSection, OverflowText, SearchField, Spinner } from '@openbitfun/ui';
import { RefreshCw } from 'lucide-react';
import { useSettingsDraftSnapshot } from '@/infrastructure/config/settingsDraftRegistry';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { labels } from './catalog/labels';
import { home, isHub, members, segments } from './catalog/pagesComposer';
import { useResults } from './catalog/search';
import { getSettingsPageManifest, preloadSettingsPage } from './settingsRegistry';
import { useSettingsStore } from './settingsStore';
import { useActivation, useRoute } from './v2/navigation';
import { SearchResults } from './v2/SearchResults';
import './SettingsNav.scss';
import './v2/nav.scss';

export { buildSettingsSearchIndex, findSettingsResults, type SettingsSearchRow } from './catalog/search';
interface SettingsNavProps {
  revealSearch?: () => void;
  onNavigate?: () => void;
  scopeSlot?: ReactNode;
  /** Render SearchResults inside the nav drawer (narrow viewports or standalone). */
  inlineResults?: boolean;
}

export default function SettingsNav({ revealSearch, onNavigate, scopeSlot, inlineResults = true }: SettingsNavProps) {
  const { t, i18n } = useTranslation('settings');
  const { t: components } = useI18n('components');
  const { searchQuery, setSearchQuery } = useSettingsStore();
  const search = useRef<HTMLInputElement>(null);
  const { resources } = useSettingsDraftSnapshot();
  const { activate, pending } = useActivation(onNavigate);
  const route = useRoute();
  const copy = labels(i18n.language);
  const query = searchQuery.trim();
  const groups = useResults(query);
  useEffect(() => {
    const find = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.shiftKey || event.altKey
        || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'f') return;
      const field = search.current;
      if (!field?.isConnected || !document.querySelector('.openbitfun-settings-scene[data-settings-active="true"]')) return;
      if (Array.from(document.querySelectorAll('[data-openbitfun-overlay-modal="true"]')).some(layer => !layer.contains(field))) return;
      event.preventDefault();
      if (revealSearch) revealSearch();
      else { field.focus(); field.select(); }
    };
    window.addEventListener('keydown', find);
    return () => window.removeEventListener('keydown', find);
  }, [revealSearch]);

  return <NavigationPanel className="openbitfun-settings-nav" data-testid="settings-nav" aria-label={t('shared:features.settings')}
    data-openbitfun-component="settings-nav" data-openbitfun-part="root">
    <NavigationPanelHeader className="openbitfun-settings-nav__panel-header">
      <div className="sv-nav-title" data-openbitfun-component="settings-nav" data-openbitfun-part="header">{t('shared:features.settings')}</div>
      <div className="openbitfun-settings-nav__search" data-openbitfun-component="settings-nav" data-openbitfun-part="search">
        <SearchField ref={search} className="openbitfun-settings-nav__search-field" size="sm"
          value={searchQuery} onValueChange={setSearchQuery} placeholder={t('navigation.search.placeholder')}
          aria-label={t('navigation.search.placeholder')} aria-controls={query ? 'settings-nav-results' : undefined}
          leadingIcon={<Icon name="search" size="sm" />} clearLabel={components('search.clear')}
          onClear={searchQuery ? () => { setSearchQuery(''); search.current?.focus(); } : undefined}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === 'Escape') {
              event.preventDefault(); event.stopPropagation();
              if (searchQuery) setSearchQuery('');
              else event.currentTarget.blur();
            } else if (query && (event.key === 'ArrowDown' || event.key === 'Enter')) {
              event.preventDefault();
              const first = document.querySelector<HTMLButtonElement>('#settings-nav-results [data-result]');
              if (event.key === 'ArrowDown') first?.focus();
              else first?.click();
            }
          }} />
      </div>
    </NavigationPanelHeader>
    <NavigationPanelBody>
      <NavigationPanelContent className="openbitfun-settings-nav__content">
        {segments.map((segment, index) => <NavigationPanelSection key={segment[0]} data-segment={index}>
          {index === 1 && scopeSlot}
          <div className="openbitfun-settings-nav__items" data-openbitfun-component="settings-nav" data-openbitfun-part="items">
            {segment.map(page => {
              const destination = home(page);
              const manifest = getSettingsPageManifest(destination.pageId);
              const dirty = resources.some(item => item.dirty && members(page).some(id => id === item.pageId));
              const hits = groups.get(page)?.length ?? 0;
              const selected = route.page === page;
              const preload = () => { if (!isHub(page)) void preloadSettingsPage(destination.pageId).catch(() => undefined); };
              return <NavigationPanelItem data-overflow-trigger key={page} data-testid="settings-nav-page"
                data-settings-page={destination.pageId} data-v2-page={page} data-dim={!!query && !hits}
                data-openbitfun-component="settings-nav" data-openbitfun-part="item"
                data-openbitfun-state={selected ? 'active' : undefined} selected={selected}
                className="openbitfun-settings-nav__item" aria-busy={pending === page || undefined}
                leading={<Icon glyph={page === 'updates-about' ? RefreshCw : manifest.icon} size="sm" />}
                metadata={pending === page ? <Spinner size="sm" /> : query && hits ? <span className="sv-count">{hits}</span>
                  : dirty ? <span className="openbitfun-settings-nav__dirty-marker" data-openbitfun-component="settings-nav" data-openbitfun-part="dirtyMarker"
                    aria-label={t('changeGuard.unsavedPage')} title={t('changeGuard.unsavedPage')} /> : undefined}
                onClick={() => activate(destination, { hub: isHub(page) }, page)} onPointerEnter={preload} onFocus={preload}>
                <OverflowText className="openbitfun-settings-nav__item-label">{copy[page]}</OverflowText>
              </NavigationPanelItem>;
            })}
          </div>
        </NavigationPanelSection>)}
      </NavigationPanelContent>
    </NavigationPanelBody>
    {query && inlineResults && <div className="sv-narrow-results"><SearchResults groups={groups} query={query} onNavigate={onNavigate} /></div>}
  </NavigationPanel>;
}
