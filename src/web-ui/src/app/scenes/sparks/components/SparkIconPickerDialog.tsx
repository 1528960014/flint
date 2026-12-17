import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogHeading,
  DialogTitle,
  Icon,
} from '@openbitfun/ui';
import { Check, Search, Sparkles, X } from 'lucide-react';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { SparkMeta } from '@/infrastructure/api/service-api/SparkAPI';
import { useI18n } from '@/infrastructure/i18n';
import { pickLocalizedString } from '../utils/pickLocalizedString';
import { renderMiniAppIcon } from '../utils/miniAppIcons';
import {
  resolveSparkIconKind,
  resolveSparkIconPalette,
} from '../utils/sparkCardVisuals';
import {
  formatSkeuoIconValue,
  getSkeuoIconUrl,
  recommendSkeuoIcons,
  searchSkeuoIcons,
  SPARK_SKEUO_CATEGORIES,
  SPARK_SKEUO_ICONS,
  type SparkSkeuoCategoryId,
} from '../utils/sparkSkeuoIconCatalog';
import './SparkIconPickerDialog.scss';

interface SparkIconPickerDialogProps {
  app: SparkMeta | null;
  saving?: boolean;
  onClose: () => void;
  onConfirm: (appId: string, nextIcon: string) => void | Promise<void>;
}

type PickerTab = 'all' | SparkSkeuoCategoryId | 'custom';

export const SparkIconPickerDialog: React.FC<SparkIconPickerDialogProps> = ({
  app,
  saving = false,
  onClose,
  onConfirm,
}) => {
  const { t, currentLanguage } = useI18n('scenes/spark');
  const isZh = currentLanguage.toLowerCase().startsWith('zh');
  const [selectedIcon, setSelectedIcon] = useState('');
  const [customDraft, setCustomDraft] = useState('');
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<PickerTab>('all');
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!app) return;
    const initial = app.icon || 'box';
    setSelectedIcon(initial);
    setCustomDraft(initial.startsWith('skeuo:') ? '' : initial);
    setQuery('');
    setTab('all');
  }, [app]);

  const localizedName = app ? pickLocalizedString(app, currentLanguage, 'name') : '';
  const localizedDescription = app ? pickLocalizedString(app, currentLanguage, 'description') : '';

  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = { all: SPARK_SKEUO_ICONS.length };
    for (const item of SPARK_SKEUO_ICONS) {
      counts[item.category] = (counts[item.category] ?? 0) + 1;
    }
    return counts;
  }, []);

  const recommended = useMemo(() => {
    if (!app) return [];
    return recommendSkeuoIcons(
      `${localizedName} ${app.name} ${localizedDescription} ${(app.tags ?? []).join(' ')}`,
      8,
    );
  }, [app, localizedDescription, localizedName]);

  const filteredIcons = useMemo(() => {
    if (tab === 'custom') return [];
    return searchSkeuoIcons(query, tab === 'all' ? 'all' : tab);
  }, [query, tab]);

  const effectiveIcon = selectedIcon.trim() || (app?.icon || 'box');
  const previewKind = resolveSparkIconKind(effectiveIcon);
  const previewPalette = app ? resolveSparkIconPalette({ id: app.id, icon: effectiveIcon }) : 'indigo';
  const unchanged = Boolean(app && effectiveIcon === (app.icon || 'box'));

  const handleSave = (nextIcon = effectiveIcon) => {
    if (!app || saving) return;
    const trimmed = nextIcon.trim();
    if (!trimmed) return;
    void onConfirm(app.id, trimmed);
  };

  return (
    <Dialog
      open={app !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !saving) onClose();
      }}
      size="lg"
      closeOnPointerOutside={!saving}
      data-testid="spark-icon-picker-dialog"
    >
      <DialogHeader>
        <DialogHeading>
          <DialogTitle>{t('iconPicker.title')}</DialogTitle>
        </DialogHeading>
        <DialogClose />
      </DialogHeader>

      <DialogBody className="spark-icon-picker">
        {app ? (
          <>
            <div className="spark-icon-picker__top" data-openbitfun-component="spark-surfaces" data-openbitfun-part="iconPicker">
              <div className="spark-icon-picker__preview" data-openbitfun-component="spark-surfaces" data-openbitfun-part="iconPickerPreview">
                <span
                  className="spark-icon-picker__preview-tile"
                  data-icon-kind={previewKind}
                  data-palette={previewPalette}
                  aria-hidden="true"
                >
                  {renderMiniAppIcon(effectiveIcon, previewKind === 'skeuo' ? 44 : 22)}
                </span>
                <div className="spark-icon-picker__preview-meta">
                  <span className="spark-icon-picker__preview-name">{localizedName}</span>
                  <span className="spark-icon-picker__preview-code">{effectiveIcon}</span>
                </div>
              </div>

              <div className="spark-icon-picker__search-wrap" data-openbitfun-component="spark-surfaces" data-openbitfun-part="iconPickerSearch">
                <Icon glyph={Search} size="sm" className="spark-icon-picker__search-icon" aria-hidden="true" />
                <input
                  ref={searchInputRef}
                  type="search"
                  className="spark-icon-picker__search-input"
                  value={query}
                  placeholder={t('iconPicker.searchPlaceholder')}
                  aria-label={t('iconPicker.searchPlaceholder')}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    if (tab === 'custom') setTab('all');
                  }}
                />
                {query ? (
                  <button
                    type="button"
                    className="spark-icon-picker__search-clear"
                    onClick={() => {
                      setQuery('');
                      searchInputRef.current?.focus();
                    }}
                    aria-label={t('iconPicker.clearSearch')}
                  >
                    <Icon glyph={X} size="xs" aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            </div>

            <div className="spark-icon-picker__tabs" role="tablist" aria-label={t('iconPicker.categoriesLabel')}>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'all'}
                className={`spark-icon-picker__tab${tab === 'all' ? ' is-active' : ''}`}
                onClick={() => setTab('all')}
              >
                <span>{t('iconPicker.allTab')}</span>
                <span className="spark-icon-picker__tab-count">{categoryCounts.all}</span>
              </button>
              {SPARK_SKEUO_CATEGORIES.map((category) => (
                <button
                  key={category.id}
                  type="button"
                  role="tab"
                  aria-selected={tab === category.id}
                  className={`spark-icon-picker__tab${tab === category.id ? ' is-active' : ''}`}
                  onClick={() => setTab(category.id)}
                >
                  <span>{isZh ? category.labelZh : category.labelEn}</span>
                  <span className="spark-icon-picker__tab-count">{categoryCounts[category.id] ?? 0}</span>
                </button>
              ))}
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'custom'}
                className={`spark-icon-picker__tab${tab === 'custom' ? ' is-active' : ''}`}
                onClick={() => setTab('custom')}
              >
                <span>{t('iconPicker.customTab')}</span>
              </button>
            </div>

            {tab === 'custom' ? (
              <div className="spark-icon-picker__custom">
                <label className="spark-icon-picker__custom-label" htmlFor="spark-custom-icon-input">
                  {t('iconPicker.customHint')}
                </label>
                <div className="spark-icon-picker__custom-row">
                  <input
                    id="spark-custom-icon-input"
                    type="text"
                    className="spark-icon-picker__custom-input"
                    value={customDraft}
                    maxLength={48}
                    placeholder="🍅 / sparkles / terminal / skeuo:clock"
                    onChange={(event) => {
                      setCustomDraft(event.target.value);
                      if (event.target.value.trim()) {
                        setSelectedIcon(event.target.value.trim());
                      }
                    }}
                  />
                </div>
              </div>
            ) : (
              <div className="spark-icon-picker__scroll" data-openbitfun-component="spark-surfaces" data-openbitfun-part="iconPickerGrid">
                {!query.trim() && tab === 'all' && recommended.length > 0 ? (
                  <section className="spark-icon-picker__section">
                    <div className="spark-icon-picker__section-head">
                      <Icon glyph={Sparkles} size="xs" aria-hidden="true" />
                      <span>{t('iconPicker.recommended')}</span>
                    </div>
                    <div className="spark-icon-picker__grid spark-icon-picker__grid--compact">
                      {recommended.map((entry) => {
                        const val = formatSkeuoIconValue(entry.id);
                        const isSelected = effectiveIcon === val;
                        return (
                          <button
                            key={`rec-${entry.id}`}
                            type="button"
                            className={`spark-icon-picker__item${isSelected ? ' is-selected' : ''}`}
                            title={entry.label}
                            aria-pressed={isSelected}
                            onClick={() => setSelectedIcon(val)}
                            onDoubleClick={() => handleSave(val)}
                          >
                            <img
                              className="spark-icon-picker__img"
                              src={getSkeuoIconUrl(entry.id)}
                              alt={entry.label}
                              loading="lazy"
                              decoding="async"
                              draggable={false}
                            />
                            <span className="spark-icon-picker__label">{entry.label}</span>
                            {isSelected ? (
                              <span className="spark-icon-picker__check" aria-hidden="true">
                                <Icon glyph={Check} size="2xs" />
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  </section>
                ) : null}

                <section className="spark-icon-picker__section">
                  {filteredIcons.length === 0 ? (
                    <p className="spark-icon-picker__empty">{t('iconPicker.empty')}</p>
                  ) : (
                    <div className="spark-icon-picker__grid" data-testid="spark-icon-picker-grid">
                      {filteredIcons.map((entry) => {
                        const val = formatSkeuoIconValue(entry.id);
                        const isSelected = effectiveIcon === val;
                        return (
                          <button
                            key={entry.id}
                            type="button"
                            className={`spark-icon-picker__item${isSelected ? ' is-selected' : ''}`}
                            title={`${entry.label} (${entry.id})`}
                            aria-pressed={isSelected}
                            data-icon-id={entry.id}
                            onClick={() => setSelectedIcon(val)}
                            onDoubleClick={() => handleSave(val)}
                          >
                            <img
                              className="spark-icon-picker__img"
                              src={getSkeuoIconUrl(entry.id)}
                              alt={entry.label}
                              loading="lazy"
                              decoding="async"
                              draggable={false}
                            />
                            <span className="spark-icon-picker__label">{entry.label}</span>
                            {isSelected ? (
                              <span className="spark-icon-picker__check" aria-hidden="true">
                                <Icon glyph={Check} size="2xs" />
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </section>
              </div>
            )}
          </>
        ) : null}
      </DialogBody>

      <DialogFooter className="spark-icon-picker__footer">
        <span className="spark-icon-picker__footer-hint">{t('iconPicker.doubleClickHint')}</span>
        <div className="spark-icon-picker__footer-actions">
          <Button variant="fill" size="sm" onClick={onClose} disabled={saving}>
            {t('iconPicker.cancel')}
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() => handleSave()}
            disabled={saving || unchanged}
            loading={saving}
            data-testid="spark-icon-picker-confirm"
          >
            {t('iconPicker.apply')}
          </Button>
        </div>
      </DialogFooter>
    </Dialog>
  );
};
