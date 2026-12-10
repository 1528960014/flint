import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { buildCustomCardDocument, customFrameFeatures, snapshotMessage } from './customCardDocument';

function appearance() {
  const root = document.documentElement;
  const css = getComputedStyle(root);
  const colors: Record<string, string> = {};
  for (const role of ['canvas', 'surface', 'surface-elevated', 'text', 'text-muted', 'accent', 'border', 'success', 'warning', 'danger', 'info']) {
    const name = '--flint-' + role;
    colors[name] = css.getPropertyValue(name).trim();
  }
  return { colors, reduce: root.dataset.flintReducedMotion === 'reduce' };
}

export interface CustomCardFrameProps {
  id: string;
  title: string;
  subtitle?: string;
  html: string;
  data: unknown;
  error?: string;
}

export function CustomCardFrame({ id, title, subtitle, html, data, error }: CustomCardFrameProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [theme, setTheme] = useState(appearance);
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(appearance()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'data-flint-reduced-motion', 'data-flint-skin'] });
    return () => observer.disconnect();
  }, []);
  const doc = useMemo(() => {
    try { return buildCustomCardDocument(html, theme.colors, theme.reduce); }
    catch { return null; }
  }, [html, theme]);
  const payload = useMemo(() => {
    const result = { card: { id, title, subtitle }, data, error };
    try {
      if (new TextEncoder().encode(JSON.stringify(data) ?? '').byteLength > 64 * 1024) return null;
      return snapshotMessage(result);
    } catch { return null; }
  }, [id, title, subtitle, data, error]);
  // Data only, sent in one direction to this exact relay. No listener on the
  // privileged page; a widget cannot request files, navigation, refresh or IPC.
  const deliver = useCallback(() => { if (payload) frame.current?.contentWindow?.postMessage(payload, '*'); }, [payload]);
  useEffect(deliver, [deliver]);
  if (!doc || !payload) return <p role="alert" className="text-sm text-danger">自定义模板或数据超过卡片大小限制，未执行。</p>;
  return <iframe ref={frame} data-slot="desktop-card-custom-frame" title={title || '自定义卡片'}
    className="block min-h-32 w-full border-0 bg-transparent" sandbox="allow-scripts"
    referrerPolicy="no-referrer" allow={customFrameFeatures} srcDoc={doc} onLoad={deliver} />;
}
