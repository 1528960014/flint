import React, { useEffect, useRef, useState } from 'react';
import { resolveThemeTokens } from '../../ir/deck-ir-themes.js';
import { sanitizeSlideMarkup } from '../../sanitize-slide-markup.js';
import { resolveDeckRasterImage } from '../host-controller';
import { useDeckStore } from '../store';
import type { ContentBlock, SlideNode, ThemeConfig } from '../types';
import { IconArrowDown, IconArrowUp, IconSparkles, IconTrash } from './Icons';

interface SlideRendererProps {
  slide: SlideNode;
  theme: ThemeConfig;
  mode?: 'edit' | 'thumb' | 'present';
  selectedBlockId?: string;
  affectedBlockIds?: string[];
  stageRef?: React.RefObject<HTMLDivElement | null>;
  onSelectBlock?: (blockId: string) => void;
  onUpdateSlide?: (patch: Partial<SlideNode>) => void;
  onUpdateBlock?: (blockId: string, patch: Partial<ContentBlock>) => void;
  onDeleteBlock?: (blockId: string) => void;
  onMoveBlock?: (blockId: string, dir: -1 | 1) => void;
  onOpenCommandBar?: (scope: 'slide' | 'block', blockId?: string) => void;
}

const SAFE_RADIUS_MAP = { none: '0px', sm: '6px', md: '12px', lg: '20px' };

const SlideRasterImage: React.FC<{
  src: string;
  alt?: string;
  fit?: 'contain' | 'cover';
  caption?: string;
  sourceNote?: string;
}> = ({ src, alt, fit = 'cover', caption, sourceNote }) => {
  const cached = useDeckStore((s) => s.imageCache[src]);
  const [resolved, setResolved] = useState<string | null>(() => {
    if (/^data:image\//i.test(src) || /^https:\/\//i.test(src)) return src;
    return cached || null;
  });

  useEffect(() => {
    let alive = true;
    if (/^data:image\//i.test(src) || /^https:\/\//i.test(src)) {
      setResolved(src);
      return;
    }
    if (cached) {
      setResolved(cached);
      return;
    }
    void resolveDeckRasterImage(src).then((url) => {
      if (alive) setResolved(url);
    });
    return () => {
      alive = false;
    };
  }, [src, cached]);

  return (
    <figure className="ir-image-wrap">
      {resolved ? (
        <img
          src={resolved}
          alt={alt || caption || '幻灯片配图'}
          referrerPolicy="no-referrer"
          style={{ objectFit: fit }}
          draggable={false}
        />
      ) : (
        <div className="ir-image-placeholder">
          <strong>{alt || '配图槽位'}</strong>
          <span>{src}</span>
        </div>
      )}
      {(caption || sourceNote) && (
        <figcaption className="ir-image-caption">
          {caption}
          {sourceNote ? `${caption ? ' · ' : ''}来源：${sourceNote}` : ''}
        </figcaption>
      )}
    </figure>
  );
};

const NativeSvgChart: React.FC<{
  block: Extract<ContentBlock, { type: 'chart' }>;
  primary: string;
  accent: string;
  ink: string;
  muted: string;
  border: string;
}> = ({ block, primary, accent, ink, muted, border }) => {
  const palette = [primary, accent, '#4F7CAC', '#0D9488', '#D97706', '#7C3AED'];
  const cats = block.categories || [];
  const series = block.series || [];

  if (block.chartType === 'pie' || block.chartType === 'doughnut') {
    const vals = series[0]?.values || [];
    const total = Math.max(1e-6, vals.reduce((a, b) => a + Math.max(0, b), 0));
    const cx = 180;
    const cy = 120;
    const r = 88;
    const innerR = block.chartType === 'doughnut' ? 50 : 0;
    let angle = -Math.PI / 2;

    const slices = vals.map((val, idx) => {
      const fraction = Math.max(0, val) / total;
      const start = angle;
      const end = angle + fraction * Math.PI * 2;
      angle = end;
      const large = fraction > 0.5 ? 1 : 0;
      const x1 = cx + r * Math.cos(start);
      const y1 = cy + r * Math.sin(start);
      const x2 = cx + r * Math.cos(end);
      const y2 = cy + r * Math.sin(end);
      if (!innerR) {
        return {
          d: `M ${cx} ${cy} L ${x1} ${y1} A ${r} ${r} 0 ${large} 1 ${x2} ${y2} Z`,
          color: palette[idx % palette.length],
          label: cats[idx] || `#${idx + 1}`,
          pct: Math.round(fraction * 100),
          val,
        };
      }
      const ix1 = cx + innerR * Math.cos(end);
      const iy1 = cy + innerR * Math.sin(end);
      const ix2 = cx + innerR * Math.cos(start);
      const iy2 = cy + innerR * Math.sin(start);
      return {
        d: `M ${x1} ${y1} A ${r} ${r} 0 ${large} 1 ${x2} ${y2} L ${ix1} ${iy1} A ${innerR} ${innerR} 0 ${large} 0 ${ix2} ${iy2} Z`,
        color: palette[idx % palette.length],
        label: cats[idx] || `#${idx + 1}`,
        pct: Math.round(fraction * 100),
        val,
      };
    });

    return (
      <div className="ir-chart-box">
        <svg viewBox="0 0 540 240" className="ir-chart-svg">
          {slices.map((slice, i) => (
            <path key={i} d={slice.d} fill={slice.color} />
          ))}
          {slices.map((slice, i) => (
            <g key={`leg-${i}`} transform={`translate(320, ${44 + i * 28})`}>
              <rect width="12" height="12" rx="3" fill={slice.color} />
              <text x="20" y="10" fill={ink} fontSize="14">{slice.label}</text>
              <text x="155" y="10" fill={muted} fontSize="13" textAnchor="end">{slice.val} ({slice.pct}%)</text>
            </g>
          ))}
        </svg>
        {block.caption && <div className="ir-chart-caption">{block.caption}</div>}
      </div>
    );
  }

  const allVals = series.flatMap((s) => s.values);
  const maxVal = Math.max(1, ...allVals);
  const minVal = Math.min(0, ...allVals);
  const range = Math.max(1, maxVal - minVal);
  const chartW = 460;
  const chartH = 165;
  const ox = 50;
  const oy = 24;
  const groupW = cats.length > 0 ? chartW / cats.length : chartW;

  return (
    <div className="ir-chart-box">
      <svg viewBox="0 0 540 240" className="ir-chart-svg">
        {[0, 0.25, 0.5, 0.75, 1].map((t) => {
          const y = oy + chartH - t * chartH;
          const label = Math.round(minVal + t * range);
          return (
            <g key={t}>
              <line x1={ox} y1={y} x2={ox + chartW} y2={y} stroke={border} strokeWidth="1" strokeDasharray={t === 0 ? undefined : '4 4'} />
              <text x={ox - 10} y={y + 4} fill={muted} fontSize="11" textAnchor="end">{label}</text>
            </g>
          );
        })}

        {block.chartType === 'line' ? (
          series.map((s, sIdx) => {
            const color = palette[sIdx % palette.length];
            const pts = s.values.map((val, cIdx) => {
              const x = ox + cIdx * groupW + groupW / 2;
              const y = oy + chartH - ((val - minVal) / range) * chartH;
              return `${x},${y}`;
            });
            return (
              <g key={s.name}>
                <polyline points={pts.join(' ')} fill="none" stroke={color} strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
                {s.values.map((val, cIdx) => {
                  const x = ox + cIdx * groupW + groupW / 2;
                  const y = oy + chartH - ((val - minVal) / range) * chartH;
                  return <circle key={cIdx} cx={x} cy={y} r="4.5" fill={color} />;
                })}
              </g>
            );
          })
        ) : (
          cats.map((cat, cIdx) => {
            const barCount = Math.max(1, series.length);
            const barW = Math.min(42, (groupW * 0.66) / barCount);
            const startX = ox + cIdx * groupW + (groupW - barW * barCount) / 2;
            return (
              <g key={cat}>
                {series.map((s, sIdx) => {
                  const val = s.values[cIdx] ?? 0;
                  const barH = Math.max(2, ((val - minVal) / range) * chartH);
                  const x = startX + sIdx * barW;
                  const y = oy + chartH - barH;
                  return (
                    <rect
                      key={`${s.name}-${cIdx}`}
                      x={x}
                      y={y}
                      width={Math.max(4, barW - 3)}
                      height={barH}
                      rx="4"
                      fill={palette[sIdx % palette.length]}
                    />
                  );
                })}
              </g>
            );
          })
        )}

        {cats.map((cat, cIdx) => (
          <text
            key={`cat-${cIdx}`}
            x={ox + cIdx * groupW + groupW / 2}
            y={oy + chartH + 22}
            fill={muted}
            fontSize="12"
            textAnchor="middle"
          >
            {cat}
          </text>
        ))}

        {series.map((s, sIdx) => (
          <g key={`legend-${s.name}`} transform={`translate(${ox + sIdx * 120}, 228)`}>
            <rect width="10" height="10" rx="2" fill={palette[sIdx % palette.length]} y="-9" />
            <text x="16" y="0" fill={ink} fontSize="12">{s.name}</text>
          </g>
        ))}
      </svg>
      {block.caption && <div className="ir-chart-caption">{block.caption}</div>}
    </div>
  );
};

const LegacyHtmlSandbox: React.FC<{ html: string }> = ({ html }) => {
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '';
    const wrapper = document.createElement('div');
    wrapper.style.cssText = 'all:initial;display:block;position:relative;width:1280px;height:720px;overflow:hidden;background:white;';
    wrapper.innerHTML = sanitizeSlideMarkup(html || '');
    shadow.appendChild(wrapper);
  }, [html]);

  return <div ref={hostRef} className="ir-legacy-html-host" />;
};

export const SlideRenderer: React.FC<SlideRendererProps> = ({
  slide,
  theme,
  mode = 'edit',
  selectedBlockId,
  affectedBlockIds = [],
  stageRef,
  onSelectBlock,
  onUpdateSlide,
  onUpdateBlock,
  onDeleteBlock,
  onMoveBlock,
  onOpenCommandBar,
}) => {
  const tokens = resolveThemeTokens(theme, slide.styleOverride);
  const { palette, typography, density, surfaceStyle, radius } = tokens;
  const editable = mode === 'edit';
  const affectedSet = new Set(affectedBlockIds);

  const stageStyle = {
    '--slide-canvas': palette.canvas,
    '--slide-surface': palette.surface,
    '--slide-ink': palette.ink,
    '--slide-muted': palette.muted,
    '--slide-primary': palette.primary,
    '--slide-accent': palette.accent,
    '--slide-border': palette.border,
    '--slide-heading-font': typography.headingFont,
    '--slide-body-font': typography.bodyFont,
    '--slide-mono-font': typography.monoFont,
    '--slide-radius': SAFE_RADIUS_MAP[radius as keyof typeof SAFE_RADIUS_MAP] || '6px',
  } as React.CSSProperties;

  if (slide.layout === 'custom-html' && slide.customHtml) {
    return (
      <div
        ref={stageRef}
        className={`ir-slide-stage ir-slide-stage--legacy ir-mode--${mode}`}
        style={stageStyle}
      >
        <LegacyHtmlSandbox html={slide.customHtml} />
      </div>
    );
  }

  const isCover = ['cover-hero', 'cover-split', 'section-divider', 'closing-cta'].includes(slide.layout);
  const isCentered = slide.layout === 'cover-hero' || slide.layout === 'closing-cta';

  const renderBlockContent = (block: ContentBlock) => {
    switch (block.type) {
      case 'heading':
        return (
          <h3
            className="ir-block-heading"
            contentEditable={editable}
            suppressContentEditableWarning
            onBlur={(e) => onUpdateBlock?.(block.id, { text: e.currentTarget.textContent || '' })}
          >
            {block.text}
          </h3>
        );
      case 'text':
        return (
          <p
            className="ir-block-text"
            contentEditable={editable}
            suppressContentEditableWarning
            onBlur={(e) => onUpdateBlock?.(block.id, { text: e.currentTarget.textContent || '' })}
          >
            {block.text}
          </p>
        );
      case 'bullets':
        return (
          <ul className="ir-block-bullets">
            {block.items.map((item, idx) => (
              <li
                key={idx}
                contentEditable={editable}
                suppressContentEditableWarning
                onBlur={(e) => {
                  const next = [...block.items];
                  next[idx] = e.currentTarget.textContent || '';
                  onUpdateBlock?.(block.id, { items: next });
                }}
              >
                {item}
              </li>
            ))}
          </ul>
        );
      case 'metric':
        return (
          <div className={`ir-panel ir-surface--${surfaceStyle} ir-metric`}>
            <div
              className="ir-metric__value"
              contentEditable={editable}
              suppressContentEditableWarning
              onBlur={(e) => onUpdateBlock?.(block.id, { value: e.currentTarget.textContent || '' })}
            >
              {String(block.value)}
            </div>
            <div
              className="ir-metric__label"
              contentEditable={editable}
              suppressContentEditableWarning
              onBlur={(e) => onUpdateBlock?.(block.id, { label: e.currentTarget.textContent || '' })}
            >
              {block.label}
            </div>
            {block.detail && (
              <div
                className="ir-metric__detail"
                contentEditable={editable}
                suppressContentEditableWarning
                onBlur={(e) => onUpdateBlock?.(block.id, { detail: e.currentTarget.textContent || '' })}
              >
                {block.detail}
              </div>
            )}
          </div>
        );
      case 'quote':
        return (
          <blockquote className={`ir-panel ir-surface--${surfaceStyle} ir-quote`}>
            <p
              contentEditable={editable}
              suppressContentEditableWarning
              onBlur={(e) => onUpdateBlock?.(block.id, { text: e.currentTarget.textContent || '' })}
            >
              “{block.text}”
            </p>
            {block.attribution && <cite>— {block.attribution}</cite>}
          </blockquote>
        );
      case 'code':
        return (
          <pre className={`ir-panel ir-surface--${surfaceStyle} ir-code`}>
            <code>{block.text}</code>
          </pre>
        );
      case 'card-grid':
      case 'comparison':
      case 'timeline':
      case 'process': {
        const sequential = block.type === 'timeline' || block.type === 'process';
        return (
          <div className={`ir-subgrid ir-subgrid--${block.type}`}>
            {block.items.map((item, idx) => (
              <div key={idx} className={`ir-panel ir-surface--${surfaceStyle} ir-subcard`}>
                <span className="ir-subcard__label">
                  {item.label || (sequential ? String(idx + 1).padStart(2, '0') : '')}
                </span>
                <strong
                  className="ir-subcard__title"
                  contentEditable={editable}
                  suppressContentEditableWarning
                  onBlur={(e) => {
                    const next = [...block.items];
                    next[idx] = { ...item, title: e.currentTarget.textContent || '' };
                    onUpdateBlock?.(block.id, { items: next });
                  }}
                >
                  {item.title}
                </strong>
                {item.body && (
                  <p
                    className="ir-subcard__body"
                    contentEditable={editable}
                    suppressContentEditableWarning
                    onBlur={(e) => {
                      const next = [...block.items];
                      next[idx] = { ...item, body: e.currentTarget.textContent || '' };
                      onUpdateBlock?.(block.id, { items: next });
                    }}
                  >
                    {item.body}
                  </p>
                )}
              </div>
            ))}
          </div>
        );
      }
      case 'chart':
        return (
          <NativeSvgChart
            block={block}
            primary={palette.primary}
            accent={palette.accent}
            ink={palette.ink}
            muted={palette.muted}
            border={palette.border}
          />
        );
      case 'table':
        return (
          <div className={`ir-panel ir-surface--${surfaceStyle} ir-table-wrap`}>
            <table className="ir-table">
              <thead>
                <tr>
                  {block.columns.map((col, idx) => (
                    <th key={idx}>{col}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rIdx) => (
                  <tr key={rIdx}>
                    {row.map((cell, cIdx) => (
                      <td key={cIdx}>{String(cell)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case 'image':
        return (
          <SlideRasterImage
            src={block.src}
            alt={block.alt}
            fit={block.fit}
            caption={block.caption}
            sourceNote={block.sourceNote}
          />
        );
    }
  };

  return (
    <div
      ref={stageRef}
      className={`ir-slide-stage ir-layout--${slide.layout} ir-density--${density} ir-mode--${mode} ${isCover ? 'is-cover' : ''} ${isCentered ? 'is-centered' : ''}`}
      style={stageStyle}
      onClick={() => editable && onSelectBlock?.('')}
    >
      <header className="ir-slide-header" data-audit-block-id={`${slide.id}:header`} data-audit-label="标题区" data-audit-kind="header">
        <div className="ir-slide-kicker-row">
          <span className="ir-slide-accent-bar" />
          {(slide.kicker || editable) && (
            <span
              className="ir-slide-kicker"
              contentEditable={editable}
              suppressContentEditableWarning
              onBlur={(e) => onUpdateSlide?.({ kicker: e.currentTarget.textContent || '' })}
            >
              {slide.kicker || ''}
            </span>
          )}
        </div>
        <h2
          className="ir-slide-title"
          contentEditable={editable}
          suppressContentEditableWarning
          onBlur={(e) => onUpdateSlide?.({ title: e.currentTarget.textContent || '' })}
        >
          {slide.title}
        </h2>
        {(slide.subtitle || (editable && isCover)) && (
          <p
            className="ir-slide-subtitle"
            contentEditable={editable}
            suppressContentEditableWarning
            onBlur={(e) => onUpdateSlide?.({ subtitle: e.currentTarget.textContent || '' })}
          >
            {slide.subtitle || ''}
          </p>
        )}
      </header>

      {slide.blocks.length > 0 && (
        <section className={`ir-slide-content ir-content-count-${Math.min(slide.blocks.length, 4)}`}>
          {slide.blocks.map((block, index) => {
            const selected = editable && selectedBlockId === block.id;
            const hasIssue = affectedSet.has(block.id);
            return (
              <div
                key={block.id}
                data-audit-block-id={block.id}
                data-audit-label={block.type}
                data-audit-kind="block"
                className={`ir-block-slot ir-block-type--${block.type} ${selected ? 'is-selected' : ''} ${hasIssue ? 'has-layout-issue' : ''}`}
                onClick={(e) => {
                  if (!editable) return;
                  e.stopPropagation();
                  onSelectBlock?.(block.id);
                }}
              >
                {renderBlockContent(block)}
                {selected && (
                  <div className="ir-block-toolbar" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      title="AI 改写当前块 (⌘K)"
                      onClick={() => onOpenCommandBar?.('block', block.id)}
                    >
                      <IconSparkles size={12} />
                      <span>改写</span>
                    </button>
                    <button
                      type="button"
                      disabled={index === 0}
                      title="上移"
                      onClick={() => onMoveBlock?.(block.id, -1)}
                    >
                      <IconArrowUp size={12} />
                    </button>
                    <button
                      type="button"
                      disabled={index === slide.blocks.length - 1}
                      title="下移"
                      onClick={() => onMoveBlock?.(block.id, 1)}
                    >
                      <IconArrowDown size={12} />
                    </button>
                    <button
                      type="button"
                      className="is-danger"
                      title="删除块"
                      onClick={() => onDeleteBlock?.(block.id)}
                    >
                      <IconTrash size={12} />
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </section>
      )}

      {Array.isArray(slide.overlays) && slide.overlays.map((overlay) => (
        <div
          key={overlay.id}
          className={`ir-overlay ir-overlay--${overlay.type}`}
          style={{
            left: `${overlay.x * 100}%`,
            top: `${overlay.y * 100}%`,
            width: `${overlay.w * 100}%`,
            height: `${overlay.h * 100}%`,
            transform: overlay.rotation ? `rotate(${overlay.rotation}deg)` : undefined,
            color: overlay.color,
            background: overlay.type === 'shape' ? overlay.color || palette.accent : undefined,
            borderRadius: overlay.shape === 'ellipse' ? '999px' : overlay.shape === 'roundRect' ? '12px' : undefined,
          }}
        >
          {overlay.type === 'text' ? overlay.text : null}
        </div>
      ))}
    </div>
  );
};
