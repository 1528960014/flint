import {
  Button,
  Disclosure,
  FieldGroup,
  FieldAccessibilityProvider,
  FormSection,
  ScrollArea,
  Tooltip,
  type FieldGroupFieldSurface,
  type FormSectionProps,
} from '@openbitfun/ui';
import { HelpCircle, X } from 'lucide-react';
import React, { useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { formatStandaloneUiCopy } from './standaloneUiCopy';
import {
  useConfigPageSearchContext,
  useConfigPageSearchFilter,
  type ConfigPageSearchMode,
} from './configPageSearch';
import './ConfigPageLayout.scss';

export interface ConfigPageLayoutProps extends React.HTMLAttributes<HTMLDivElement> {
  children: React.ReactNode;
  className?: string;
  /** 可选页内行级搜索关键词；未显式传入时自动继承 ConfigPageSearchContext。 */
  searchQuery?: string;
  /** filter：原地筛除不匹配行并自动展开匹配折叠块；highlight：保留上下文仅高亮并展开。 */
  searchMode?: ConfigPageSearchMode;
  onClearSearch?: () => void;
}

export const ConfigPageLayout: React.FC<ConfigPageLayoutProps> = ({
  children,
  className = '',
  searchQuery,
  searchMode,
  onClearSearch,
  ...props
}) => {
  const { t } = useTranslation('settings');
  const searchContext = useConfigPageSearchContext();
  const effectiveQuery = searchQuery !== undefined ? searchQuery : searchContext.query;
  const effectiveMode = searchMode ?? searchContext.mode;
  const effectiveClear = onClearSearch ?? searchContext.onClear;
  const layoutRef = useRef<HTMLDivElement>(null);
  const searchState = useConfigPageSearchFilter(layoutRef, effectiveQuery, effectiveMode);
  const trimmedQuery = effectiveQuery.trim();

  return (
    <ScrollArea
      ref={layoutRef}
      className={`openbitfun-config-page-layout ${className}`}
      data-openbitfun-component="config"
      data-openbitfun-part="root"
      data-settings-search-active={searchState.active ? effectiveMode : undefined}
      {...props}
      data-openbitfun-product-component="config-page"
      data-openbitfun-product-part="root"
    >
      {searchState.active && trimmedQuery ? (
        <div
          className="openbitfun-config-page-search-banner"
          role="status"
          aria-live="polite"
          data-testid="config-page-search-banner"
          data-openbitfun-component="config"
          data-openbitfun-part="searchBanner"
        >
          <span className="openbitfun-config-page-search-banner__text">
            {searchState.matchCount > 0
              ? t('navigation.search.pageMatches', {
                query: trimmedQuery,
                count: searchState.matchCount,
                defaultValue: `已定位「${trimmedQuery}」· 当前页命中 ${searchState.matchCount} 项`,
              })
              : t('navigation.search.pageNoMatches', {
                query: trimmedQuery,
                defaultValue: `当前页未命中「${trimmedQuery}」，可在左侧选择其他匹配页面`,
              })}
          </span>
          {effectiveClear ? (
            <Button
              type="button"
              size="xs"
              variant="quiet"
              leadingIcon={<X size={12} aria-hidden="true" />}
              onClick={effectiveClear}
              data-testid="config-page-search-clear"
            >
              {t('navigation.search.clearFilter', { defaultValue: '清除筛选' })}
            </Button>
          ) : null}
        </div>
      ) : null}
      {children}
      {/* Real DOM spacer: keeps a guaranteed blank tail at the end of the scroll range. */}
      <div className="openbitfun-config-page-layout__scroll-end-spacer" aria-hidden="true" />
    </ScrollArea>
  );
};

export interface ConfigPageContentProps extends React.HTMLAttributes<HTMLDivElement> {
   
  children: React.ReactNode;
   
  className?: string;
  id?: string;
}

 
export const ConfigPageContent: React.FC<ConfigPageContentProps> = ({
  children,
  className = '',
  id,
  ...props
}) => {
  return (
    <div id={id} className={`openbitfun-config-page-content ${className}`} data-openbitfun-component="config" data-openbitfun-part="content" {...props}>
      <div className="openbitfun-config-page-content__inner" data-openbitfun-component="config" data-openbitfun-part="contentInner">
        {children}
      </div>
    </div>
  );
};

export interface ConfigPageSectionStackProps extends React.HTMLAttributes<HTMLDivElement> {
  children: React.ReactNode;
}

/**
 * Keeps the standard page-level spacing when sections need a shared wrapper
 * for state, test hooks, or adjacent page controls.
 */
export const ConfigPageSectionStack: React.FC<ConfigPageSectionStackProps> = ({
  children,
  className = '',
  ...props
}) => {
  return (
    <div
      {...props}
      className={`openbitfun-config-page-section-stack ${className}`.trim()}
      data-openbitfun-component="config"
      data-openbitfun-part="sectionStack"
    >
      {children}
    </div>
  );
};

export interface ConfigPageSectionProps extends Omit<React.HTMLAttributes<HTMLElement>, 'title'> {
  title: string;
  /** Renders inline after the title (e.g. status badge). */
  titleSuffix?: React.ReactNode;
  description?: React.ReactNode;
  descriptionLayout?: FormSectionProps['descriptionLayout'];
  extra?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  /** Disable when children own the surface and the standard body background/radius should be removed. */
  bodySurface?: boolean;
  /** Controls whether nested design-system fields are opaque or reuse the section surface. */
  fieldSurface?: FieldGroupFieldSurface;
}

export const ConfigPageSection: React.FC<ConfigPageSectionProps> = ({
  title,
  titleSuffix,
  description,
  descriptionLayout = 'stacked',
  extra,
  children,
  className = '',
  bodySurface = true,
  fieldSurface,
  ...props
}) => {
  const hasBody = children !== null && children !== undefined && children !== false;
  const bodyClassName = [
    'openbitfun-config-page-section__body',
    !bodySurface && 'openbitfun-config-page-section__body--flush',
  ].filter(Boolean).join(' ');
  const descriptionClassName = [
    'openbitfun-config-page-section__description',
    descriptionLayout === 'inline' && 'openbitfun-config-page-section__description--inline',
  ].filter(Boolean).join(' ');

  return (
    <FormSection
      className={`openbitfun-config-page-section ${className}`}
      data-openbitfun-component="config"
      data-openbitfun-part="section"
      headingAs="h3"
      descriptionLayout={descriptionLayout}
      title={(
        <span className="openbitfun-config-page-section__title-row" data-openbitfun-component="config" data-openbitfun-part="sectionHeader">
          <span className="openbitfun-config-page-section__title" data-openbitfun-component="config" data-openbitfun-part="sectionTitle">{title}</span>
          {titleSuffix}
        </span>
      )}
      description={description ? (
        <span className={descriptionClassName} data-openbitfun-component="config" data-openbitfun-part="sectionDescription">
          {formatStandaloneUiCopy(description)}
        </span>
      ) : undefined}
      actions={extra ? (
        <div className="openbitfun-config-page-section__extra" data-openbitfun-component="config" data-openbitfun-part="actionBar" data-openbitfun-state="toolbar">{extra}</div>
      ) : undefined}
      {...props}
    >
      {hasBody ? (
        <FieldGroup
          appearance={bodySurface ? 'subtle' : 'plain'}
          className={bodyClassName}
          data-openbitfun-product-component="config-page"
          data-openbitfun-product-part="sectionBody"
          data-openbitfun-paint-layer={bodySurface ? undefined : 'none'}
          dividers={false}
          fieldSurface={fieldSurface ?? (bodySurface ? 'ambient' : 'default')}
        >
          {children}
        </FieldGroup>
      ) : null}
    </FormSection>
  );
};

export interface ConfigPageRowProps extends React.HTMLAttributes<HTMLDivElement> {
  label: React.ReactNode;
  /** Marks the row label as required. The control still owns its native required or aria-required state. */
  required?: boolean;
  /** Inline tooltip shown via a compact `?` icon next to the label to avoid multi-line wall-of-text descriptions. */
  hint?: React.ReactNode;
  description?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  align?: 'start' | 'center';
  /** Reduced vertical padding for dense single-line controls. */
  compact?: boolean;
  /** Stack label above control for multi-line editors (textarea, code blocks, etc.) */
  multiline?: boolean;
  /** Gives long-form or complex controls a 2/8 fill layout instead of the standard field width. */
  wide?: boolean;
  /**
   * ~40% label / ~60% control — middle ground between default (7:3) and wide (2:8).
   * Use for composite controls; ordinary single-line fields retain the shared field width.
   */
  balanced?: boolean;
}

export const ConfigPageRow: React.FC<ConfigPageRowProps> = ({
  label,
  required = false,
  hint,
  description,
  children,
  className = '',
  align = 'start',
  compact = false,
  multiline = false,
  wide = false,
  balanced = false,
  ...props
}) => {
  const fieldId = useId();
  const labelId = `config-row-${fieldId}-label`;
  const descriptionId = description ? `config-row-${fieldId}-description` : undefined;
  const hasControl = children !== null && children !== undefined && children !== false;
  const cls = [
    'openbitfun-config-page-row',
    `openbitfun-config-page-row--${align}`,
    compact && 'openbitfun-config-page-row--compact',
    multiline && 'openbitfun-config-page-row--multiline',
    wide && 'openbitfun-config-page-row--wide',
    balanced && 'openbitfun-config-page-row--balanced',
    !hasControl && 'openbitfun-config-page-row--no-control',
    className,
  ].filter(Boolean).join(' ');

  return (
    <div
      className={cls}
      role="group"
      aria-labelledby={labelId}
      aria-describedby={descriptionId}
      data-openbitfun-component="config"
      data-openbitfun-part="row"
      data-openbitfun-align={align}
      data-openbitfun-layout={wide ? 'wide' : balanced ? 'balanced' : multiline ? 'multiline' : 'default'}
      data-required={required ? 'true' : 'false'}
      {...props}
    >
      <div className="openbitfun-config-page-row__meta">
        {/* div (not p): label may contain buttons; button-in-p freezes React event path */}
        <div id={labelId} className="openbitfun-config-page-row__label" data-openbitfun-component="config" data-openbitfun-part="rowLabel">
          <span className="openbitfun-config-page-row__label-text">{label}</span>
          {required ? (
            <span
              aria-hidden="true"
              className="openbitfun-config-page-row__required"
              data-openbitfun-component="config"
              data-openbitfun-part="required"
            >
              *
            </span>
          ) : null}
          {hint ? (
            <Tooltip content={formatStandaloneUiCopy(hint)}>
              <button
                type="button"
                className="openbitfun-config-page-row__hint-trigger"
                aria-label={typeof hint === 'string' ? hint : 'More information'}
              >
                <HelpCircle size={13} aria-hidden="true" />
              </button>
            </Tooltip>
          ) : null}
        </div>
        {description ? (
          <div id={descriptionId} className="openbitfun-config-page-row__description" data-openbitfun-component="config" data-openbitfun-part="rowDescription">{formatStandaloneUiCopy(description)}</div>
        ) : null}
      </div>
      {hasControl ? (
        <div className="openbitfun-config-page-row__control" data-openbitfun-component="config" data-openbitfun-part="rowControl">
          <FieldAccessibilityProvider aria-labelledby={labelId} aria-describedby={descriptionId}>
            {children}
          </FieldAccessibilityProvider>
        </div>
      ) : null}
    </div>
  );
};

export interface ConfigDisclosureGroupProps {
  title: React.ReactNode;
  /** Compact status summary rendered on the right edge while collapsed or expanded (e.g. "Concurrency 5/16 · Native"). */
  summaryValue?: React.ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  children: React.ReactNode;
}

export const ConfigDisclosureGroup: React.FC<ConfigDisclosureGroupProps> = ({
  title,
  summaryValue,
  defaultOpen = false,
  open,
  onOpenChange,
  className = '',
  children,
}) => {
  return (
    <Disclosure
      className={`openbitfun-config-disclosure-group ${className}`.trim()}
      summary={title}
      actions={summaryValue ? (
        <span className="openbitfun-config-disclosure-group__summary-value">
          {summaryValue}
        </span>
      ) : undefined}
      defaultOpen={defaultOpen}
      open={open}
      onOpenChange={onOpenChange}
    >
      <div className="openbitfun-config-disclosure-group__body">
        {children}
      </div>
    </Disclosure>
  );
};

export default ConfigPageLayout;
