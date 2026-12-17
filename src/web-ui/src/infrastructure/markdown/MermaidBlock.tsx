import { BoundedResourceCache } from '@/shared/utils/BoundedResourceCache';
import { Icon as CatalogIcon } from '@openbitfun/ui';
/**
 * MermaidBlock component
 * Renders Mermaid diagrams in Markdown.
 * Clean hierarchical trees / fan-out architectures / mindmaps automatically upgrade
 * to a chat-friendly Bento card view with one-click toggle back to the raw Mermaid diagram.
 */

import React, { useEffect, useState, useCallback, useMemo } from 'react';
import { useI18n } from '@/infrastructure/i18n';
import type { MermaidService } from '@/tools/mermaid-editor/services/MermaidService';
import { mermaidAppearanceAdapter } from '@/infrastructure/appearance/adapters/MermaidAppearanceAdapter';
import { Loader2, AlertCircle, Code2, LayoutGrid, GitBranch } from 'lucide-react';
import { createLogger } from '@/shared/utils/logger';
import { createModuleLoader } from '@/shared/utils/moduleLoader';
import { parseMermaidAsBento } from './mermaidArchitectureParser';
import { ArchitectureBentoView } from './ArchitectureBentoView';
import './MermaidBlock.scss';
import { MermaidViewport } from './MermaidViewport';

const log = createLogger('MermaidBlock');

const loadMermaidService = createModuleLoader<MermaidService>(() =>
  import('@/tools/mermaid-editor/services/MermaidService').then(
    ({ MermaidService }) => MermaidService.getInstance(),
  ),
);

const svgCache = new BoundedResourceCache<string, string>(8 * 1024 * 1024);

let appearanceRevision = 0;

const getCacheKey = (code: string): string => {
  return `${appearanceRevision}:${code.trim()}`;
};

const clearCache = () => {
  svgCache.clear();
  appearanceRevision = mermaidAppearanceAdapter.getRevision();
  log.debug('Cache cleared', { revision: appearanceRevision });
};

export interface MermaidBlockProps {
  code: string;
  isStreaming?: boolean;
  className?: string;
}

type RenderState = 'streaming' | 'loading' | 'rendered' | 'error';
type ViewMode = 'bento' | 'diagram';

export const MermaidBlock: React.FC<MermaidBlockProps> = ({
  code,
  isStreaming = false,
  className = '',
}) => {
  const { t } = useI18n('components');
  const trimmedCode = code.trim();
  const bentoModel = useMemo(
    () => (isStreaming ? null : parseMermaidAsBento(trimmedCode)),
    [trimmedCode, isStreaming],
  );
  const hasBento = bentoModel !== null;

  const [preferredView, setPreferredView] = useState<ViewMode>('bento');
  useEffect(() => {
    setPreferredView('bento');
  }, [trimmedCode]);
  const activeView: ViewMode = hasBento ? preferredView : 'diagram';
  const showingBento = !isStreaming && hasBento && activeView === 'bento';

  const cacheKey = getCacheKey(trimmedCode);
  const cachedSvg = svgCache.get(cacheKey);

  const [state, setState] = useState<RenderState>(() => {
    if (isStreaming) return 'streaming';
    if (cachedSvg) return 'rendered';
    return 'loading';
  });
  const [svgContent, setSvgContent] = useState<string>(cachedSvg || '');
  const [error, setError] = useState<string>('');
  const [showCode, setShowCode] = useState(false);
  const [copied, setCopied] = useState(false);

  const [currentAppearanceRevision, setCurrentAppearanceRevision] = useState(
    mermaidAppearanceAdapter.getRevision(),
  );

  useEffect(() => {
    if (isStreaming) {
      setState('streaming');
      return;
    }

    // When showing the native Bento architecture view, defer Mermaid SVG rendering
    // until the user explicitly switches to the diagram view.
    if (showingBento) {
      return;
    }

    const key = getCacheKey(trimmedCode);
    const cached = svgCache.get(key);
    if (cached) {
      setSvgContent(cached);
      setState('rendered');
      return;
    }

    // The Mermaid parser owns supported syntax. A completed code fence must
    // either render or report a real parse error, never wait for more content.
    let cancelled = false;
    setState('loading');
    setError('');
    const timeout = setTimeout(() => {
      void loadMermaidService()
        .then(service => service.renderDiagram(trimmedCode))
        .then(svg => {
          if (cancelled) return;
          svgCache.set(key, svg, (key.length + svg.length) * 2);
          setSvgContent(svg);
          setState('rendered');
        })
        .catch(err => {
          if (cancelled) return;
          setError(err instanceof Error ? err.message : t('mermaidBlock.renderFailed'));
          setState('error');
        });
    }, 200);
    return () => { cancelled = true; clearTimeout(timeout); };
  }, [trimmedCode, isStreaming, showingBento, t, currentAppearanceRevision]);

  useEffect(() => {
    return mermaidAppearanceAdapter.subscribe(() => {
      clearCache();
      setCurrentAppearanceRevision(mermaidAppearanceAdapter.getRevision());
      setSvgContent('');
      setState('loading');
    });
  }, []);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      log.error('Failed to copy code', err);
    }
  }, [code]);

  const viewToggle = hasBento ? (
    <div
      className="mermaid-block__view-switch"
      role="group"
      aria-label={t('mermaidBlock.viewMode')}
    >
      <button
        type="button"
        className={`mermaid-block__view-btn ${activeView === 'bento' ? 'is-active' : ''}`}
        aria-pressed={activeView === 'bento'}
        onClick={() => setPreferredView('bento')}
        title={t('mermaidBlock.viewCards')}
      >
        <LayoutGrid size={12} />
        <span>{t('mermaidBlock.viewCards')}</span>
      </button>
      <button
        type="button"
        className={`mermaid-block__view-btn ${activeView === 'diagram' ? 'is-active' : ''}`}
        aria-pressed={activeView === 'diagram'}
        onClick={() => setPreferredView('diagram')}
        title={t('mermaidBlock.viewDiagram')}
      >
        <GitBranch size={12} />
        <span>{t('mermaidBlock.viewDiagram')}</span>
      </button>
    </div>
  ) : null;

  const sourceAndCopyActions = (
    <div data-openbitfun-component="mermaid-block" data-openbitfun-part="actions" className="mermaid-block__actions-inline">
      <button
        type="button"
        data-openbitfun-component="mermaid-block"
        data-openbitfun-part="action"
        className={`mermaid-icon-btn ${showCode ? 'is-active' : ''}`}
        onClick={() => setShowCode(!showCode)}
        title={showCode ? t('mermaidBlock.hideCode') : t('mermaidBlock.showCode')}
        aria-label={showCode ? t('mermaidBlock.hideCode') : t('mermaidBlock.showCode')}
      >
        <Code2 size={14} />
      </button>
      <button
        type="button"
        data-openbitfun-component="mermaid-block"
        data-openbitfun-part="action"
        data-openbitfun-state={copied ? 'copied' : undefined}
        className={`mermaid-icon-btn ${copied ? 'copied' : ''}`}
        onClick={handleCopy}
        title={t('mermaidBlock.copyCode')}
        aria-label={t('mermaidBlock.copyCode')}
      >
        {copied ? <CatalogIcon name="check-line" size="sm" /> : <CatalogIcon name="duplicate" size="sm" />}
      </button>
    </div>
  );

  const effectiveState: RenderState = showingBento ? 'rendered' : state;

  const renderContent = () => {
    if (showingBento && bentoModel) {
      return (
        <div data-openbitfun-component="mermaid-block" data-openbitfun-part="rendered" className="mermaid-block__rendered">
          <ArchitectureBentoView
            model={bentoModel}
            headerActions={(
              <>
                {viewToggle}
                {sourceAndCopyActions}
              </>
            )}
          />
          {showCode && (
            <div data-openbitfun-component="mermaid-block" data-openbitfun-part="source" className="mermaid-block__source">
              <pre data-openbitfun-component="mermaid-block" data-openbitfun-part="code" className="mermaid-code">
                <code>{code}</code>
              </pre>
            </div>
          )}
        </div>
      );
    }

    switch (state) {
      case 'streaming':
        return (
          <div data-openbitfun-component="mermaid-block" data-openbitfun-part="streaming" className="mermaid-block__streaming">
            <div data-openbitfun-component="mermaid-block" data-openbitfun-part="codePreview" className="mermaid-block__code-preview">
              <pre data-openbitfun-component="mermaid-block" data-openbitfun-part="code" className="mermaid-code">
                <code>{code}</code>
                <span className="streaming-cursor">█</span>
              </pre>
            </div>
          </div>
        );

      case 'loading':
        return (
          <div data-openbitfun-component="mermaid-block" data-openbitfun-part="loading" className="mermaid-block__loading">
            {viewToggle && (
              <div className="mermaid-block__loading-bar">
                {viewToggle}
              </div>
            )}
            <div className="mermaid-block__loading-indicator">
              <Loader2 size={20} className="spinning" />
              <span>{t('mermaidBlock.rendering')}</span>
            </div>
          </div>
        );

      case 'rendered':
        return (
          <div data-openbitfun-component="mermaid-block" data-openbitfun-part="rendered" className="mermaid-block__rendered">
            <MermaidViewport
              svg={svgContent}
              leadingTools={viewToggle}
              trailingTools={sourceAndCopyActions}
            />
            {showCode && (
              <div data-openbitfun-component="mermaid-block" data-openbitfun-part="source" className="mermaid-block__source">
                <pre data-openbitfun-component="mermaid-block" data-openbitfun-part="code" className="mermaid-code">
                  <code>{code}</code>
                </pre>
              </div>
            )}
          </div>
        );

      case 'error':
        return (
          <div data-openbitfun-component="mermaid-block" data-openbitfun-part="error" className="mermaid-block__error">
            <div className="mermaid-block__error-message" role="alert">
              <AlertCircle size={16} />
              <span>{t('mermaidBlock.renderFailed')}: {error}</span>
            </div>
            <div data-openbitfun-component="mermaid-block" data-openbitfun-part="codePreview" className="mermaid-block__code-preview">
              <pre data-openbitfun-component="mermaid-block" data-openbitfun-part="code" className="mermaid-code">
                <code>{code}</code>
              </pre>
            </div>
            <div data-openbitfun-component="mermaid-block" data-openbitfun-part="actions" className="mermaid-block__actions">
              {viewToggle}
              <button
                type="button"
                data-openbitfun-component="mermaid-block"
                data-openbitfun-part="action"
                data-openbitfun-state={copied ? 'copied' : undefined}
                className={`mermaid-icon-btn ${copied ? 'copied' : ''}`}
                onClick={handleCopy}
                title={t('mermaidBlock.copyCode')}
                aria-label={t('mermaidBlock.copyCode')}
              >
                {copied ? <CatalogIcon name="check-line" size="sm" /> : <CatalogIcon name="duplicate" size="sm" />}
              </button>
            </div>
          </div>
        );

      default:
        return null;
    }
  };

  return (
    <div
      className={`mermaid-block mermaid-block--${effectiveState} ${className}`}
      data-openbitfun-component="mermaid-block"
      data-openbitfun-part="root"
      data-openbitfun-state={
        effectiveState === 'error'
          ? 'error'
          : effectiveState === 'streaming'
            ? 'streaming'
            : effectiveState === 'loading'
              ? 'loading'
              : undefined
      }
    >
      {renderContent()}
    </div>
  );
};

export default MermaidBlock;
