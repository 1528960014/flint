import { useEffect, useState } from 'react';
import { readVisualPalette } from '@/domains/visual-tools/palette';

/** Observe the projection, not the skin name (custom revisions can keep the same name). */
export function useVisualPalette() {
  const [palette, setPalette] = useState(readVisualPalette);
  useEffect(() => {
    const update = () => {
      const next = readVisualPalette();
      setPalette(prev => prev.revision === next.revision ? prev : next);
    };
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'data-color-scheme', 'data-flint-skin','data-flint-reduced-motion'] });
    const media=globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
    media?.addEventListener('change', update);update();
    return () => {observer.disconnect();media?.removeEventListener('change',update);};
  }, []);
  return palette;
}
