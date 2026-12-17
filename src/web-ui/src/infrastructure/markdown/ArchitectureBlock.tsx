/**
 * ArchitectureBlock
 * Native inline Bento card block for lightweight `arch` / `flint-arch` fenced specs.
 * Supports incremental streaming updates without waiting for the fence to close.
 */

import React, { useCallback, useMemo, useState } from 'react';
import { Icon as CatalogIcon } from '@openbitfun/ui';
import { Code2 } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import { createLogger } from '@/shared/utils/logger';
import { parseArchSpec } from './mermaidArchitectureParser';
import { ArchitectureBentoView } from './ArchitectureBentoView';
import './MermaidBlock.scss';

const log = createLogger('ArchitectureBlock');

export interface ArchitectureBlockProps {
  code: string;
  isStreaming?: boolean;
  className?: string;
}

export const ArchitectureBlock: React.FC<ArchitectureBlockProps> = ({
  code,
  isStreaming = false,
  className = '',
}) => {
  const { t } = useI18n('components');
  const [showCode, setShowCode] = useState(false);
  const [copied, setCopied] = useState(false);

  const model = useMemo(() => parseArchSpec(code), [code]);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      log.error('Failed to copy arch code', err);
    }
  }, [code]);

  if (!model) {
    return (
      <div className={`mermaid-block mermaid-block--streaming ${className}`}>
        <div className="mermaid-block__streaming">
          <div className="mermaid-block__code-preview">
            <pre className="mermaid-code">
              <code>{code}</code>
              {isStreaming && <span className="streaming-cursor">█</span>}
            </pre>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className={`mermaid-block mermaid-block--rendered ${className}`}
      data-openbitfun-component="mermaid-block"
      data-openbitfun-part="root"
    >
      <div className="mermaid-block__rendered" data-openbitfun-component="mermaid-block" data-openbitfun-part="rendered">
        <ArchitectureBentoView
          model={model}
          isStreaming={isStreaming}
          headerActions={(
            <div className="mermaid-block__actions-inline" data-openbitfun-component="mermaid-block" data-openbitfun-part="actions">
              <button
                type="button"
                className={`mermaid-icon-btn ${showCode ? 'is-active' : ''}`}
                data-openbitfun-component="mermaid-block"
                data-openbitfun-part="action"
                onClick={() => setShowCode(v => !v)}
                title={showCode ? t('mermaidBlock.hideCode') : t('mermaidBlock.showCode')}
                aria-label={showCode ? t('mermaidBlock.hideCode') : t('mermaidBlock.showCode')}
              >
                <Code2 size={14} />
              </button>
              <button
                type="button"
                className={`mermaid-icon-btn ${copied ? 'copied' : ''}`}
                onClick={handleCopy}
                title={t('mermaidBlock.copyCode')}
                aria-label={t('mermaidBlock.copyCode')}
              >
                {copied ? <CatalogIcon name="check-line" size="sm" /> : <CatalogIcon name="duplicate" size="sm" />}
              </button>
            </div>
          )}
        />
        {showCode && (
          <div className="mermaid-block__source" data-openbitfun-component="mermaid-block" data-openbitfun-part="source">
            <pre className="mermaid-code">
              <code>{code}</code>
            </pre>
          </div>
        )}
      </div>
    </div>
  );
};

export default ArchitectureBlock;
