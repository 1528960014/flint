import { useEffect, useRef, useState } from 'react';
import type { PointerEvent } from 'react';
import { Maximize2, Minimize2, Minus, Plus, RotateCcw } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import './MermaidViewport.scss';

const FIT = { scale: 1, x: 0, y: 0 };

export function MermaidViewport({ svg }: { svg: string }) {
  const { t } = useI18n('components');
  const [view, setView] = useState(FIT);
  const [expanded, setExpanded] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; y: number }>();

  useEffect(() => {
    if (expanded) dialog.current?.showModal();
  }, [expanded]);

  useEffect(() => {
    const surface = viewport.current;
    if (!surface) return;
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      const { left, top } = surface.getBoundingClientRect();
      const x = event.clientX - left;
      const y = event.clientY - top;
      const distance = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? surface.clientHeight : 1);
      setView(previous => {
        const scale = Math.min(6, Math.max(0.5, previous.scale * Math.exp(-distance * 0.0015)));
        const ratio = scale / previous.scale;
        return { scale, x: x - (x - previous.x) * ratio, y: y - (y - previous.y) * ratio };
      });
    };
    surface.addEventListener('wheel', handleWheel, { passive: false });
    return () => surface.removeEventListener('wheel', handleWheel);
  }, [expanded]);

  const startPan = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
  };
  const pan = (event: PointerEvent<HTMLDivElement>) => {
    const previous = drag.current;
    if (previous?.id !== event.pointerId) return;
    const dx = event.clientX - previous.x;
    const dy = event.clientY - previous.y;
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    setView(view => ({ ...view, x: view.x + dx, y: view.y + dy }));
  };
  const zoom = (factor: number) => {
    const x = (viewport.current?.clientWidth ?? 0) / 2;
    const y = (viewport.current?.clientHeight ?? 0) / 2;
    setView(previous => {
      const scale = Math.min(6, Math.max(0.5, previous.scale * factor));
      const ratio = scale / previous.scale;
      return { scale, x: x - (x - previous.x) * ratio, y: y - (y - previous.y) * ratio };
    });
  };
  const toggleExpanded = () => {
    setView(FIT);
    setExpanded(value => !value);
  };
  const content = <div className="mermaid-viewport" data-testid="mermaid-viewport">
    <div className="mermaid-viewport__tools">
      <button type="button" aria-label={t('mermaidBlock.zoomOut')} title={t('mermaidBlock.zoomOut')} onClick={() => zoom(0.8)}><Minus size={14} /></button>
      <button type="button" aria-label={t('mermaidBlock.zoomIn')} title={t('mermaidBlock.zoomIn')} onClick={() => zoom(1.25)}><Plus size={14} /></button>
      <button type="button" aria-label={t('mermaidBlock.reset')} title={t('mermaidBlock.reset')} onClick={() => setView(FIT)}><RotateCcw size={14} /></button>
      <button type="button" aria-label={t(expanded ? 'mermaidBlock.closeFullscreen' : 'mermaidBlock.fullscreen')} title={t(expanded ? 'mermaidBlock.closeFullscreen' : 'mermaidBlock.fullscreen')} onClick={expanded ? () => dialog.current?.close() : toggleExpanded}>
        {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
      </button>
    </div>
    <div ref={viewport} className="mermaid-viewport__surface" onPointerDown={startPan} onPointerMove={pan} onLostPointerCapture={() => { drag.current = undefined; }}>
      <div className="mermaid-viewport__drawing" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }} dangerouslySetInnerHTML={{ __html: svg }} />
    </div>
  </div>;

  return expanded ? <dialog ref={dialog} className="mermaid-viewport__lightbox" aria-label={t('mermaidBlock.fullscreen')} onClose={() => { setView(FIT); setExpanded(false); }}>{content}</dialog> : content;
}
