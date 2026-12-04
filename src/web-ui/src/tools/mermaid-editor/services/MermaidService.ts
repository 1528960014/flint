/**
 * Mermaid rendering service.
 * Visual configuration is projected by MermaidAppearanceAdapter.
 */

import DOMPurify from 'dompurify';
import { getMermaidConfig } from '../appearance/mermaidAppearance';
import { createModuleLoader } from '@/shared/utils/moduleLoader';

type MermaidRuntime = typeof import('mermaid')['default'];

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

const loadMermaidRuntime = createModuleLoader(() => import('mermaid').then(module => module.default));

/**
 * Mermaid falls back to HTML labels for some diagram types even when a
 * per-diagram `htmlLabels: false` is supplied. Those labels live inside
 * `<foreignObject>`, which the SVG sanitizer profile must remove, so the
 * visible text would disappear. Convert any remaining label to an SVG
 * `<text>` node before sanitizing; the config below still asks Mermaid for
 * native text labels in the first place.
 */
function replaceForeignObjectLabels(svg: string, textColor?: string): string {
  if (!svg.includes('<foreignObject')) return svg;
  try {
    const document = new DOMParser().parseFromString(svg, 'image/svg+xml');
    const root = document.documentElement;
    if (root.tagName.toLowerCase() !== 'svg') return svg;
    for (const foreignObject of Array.from(root.querySelectorAll('foreignObject'))) {
      const label = (foreignObject.textContent ?? '').replace(/\s+/g, ' ').trim();
      const text = document.createElementNS(SVG_NAMESPACE, 'text');
      const x = Number(foreignObject.getAttribute('x') ?? NaN);
      const y = Number(foreignObject.getAttribute('y') ?? NaN);
      const width = Number(foreignObject.getAttribute('width') ?? NaN);
      const height = Number(foreignObject.getAttribute('height') ?? NaN);
      const left = Number.isFinite(x) ? x : 0;
      const top = Number.isFinite(y) ? y : 0;
      text.setAttribute('x', String(left + (Number.isFinite(width) ? width / 2 : 0)));
      text.setAttribute('y', String(top + (Number.isFinite(height) ? height / 2 : 0)));
      text.setAttribute('text-anchor', 'middle');
      text.setAttribute('dominant-baseline', 'middle');
      if (textColor) text.setAttribute('fill', textColor);
      text.textContent = label;
      foreignObject.replaceWith(text);
    }
    return new XMLSerializer().serializeToString(root);
  } catch {
    return svg;
  }
}

export class MermaidService {
  private static instance: MermaidService;
  public static getInstance(): MermaidService {
    if (!MermaidService.instance) {
      MermaidService.instance = new MermaidService();
    }
    return MermaidService.instance;
  }

  /** Load and initialize Mermaid before each render. */
  private async initializeMermaid(config = getMermaidConfig()): Promise<MermaidRuntime> {
    const mermaid = await loadMermaidRuntime();
    // Labels must stay native SVG text: HTML labels become `<foreignObject>`
    // and the sanitizer has to drop that element. Apply this after the
    // appearance projection so no per-diagram override can re-enable it.
    const textLabels = {
      htmlLabels: false,
      flowchart: { ...config.flowchart, htmlLabels: false },
      class: { ...config.class, htmlLabels: false },
      state: { ...config.state, htmlLabels: false },
      sequence: { ...config.sequence, htmlLabels: false },
      er: { ...config.er, htmlLabels: false },
    };

    mermaid.initialize({
      startOnLoad: false,
      ...config,
      ...textLabels,
      securityLevel: 'strict',
    } as any);

    return mermaid;
  }

  /** Render a Mermaid diagram. */
  public async renderDiagram(sourceCode: string): Promise<string> {
    // Reinitialize per render so the active Appearance projection is used.
    const config = getMermaidConfig();
    const mermaid = await this.initializeMermaid(config);

    try {
      if (!sourceCode.trim()) {
        throw new Error('Source code is empty');
      }

      await mermaid.parse(sourceCode);

      const id = `mermaid-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
      
      const result = await mermaid.render(id, sourceCode);
      const textLabels = replaceForeignObjectLabels(
        result.svg,
        config.themeVariables?.textColor,
      );
      return DOMPurify.sanitize(textLabels, {
        USE_PROFILES: { svg: true, svgFilters: true },
        FORBID_TAGS: ['animate', 'animateMotion', 'animateTransform', 'set', 'use', 'foreignObject'],
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      throw new Error(`Render failed: ${errorMessage}`);
    }
  }

  /** Validate Mermaid code (boolean result). */
  public async validateSourceCode(sourceCode: string): Promise<boolean> {
    try {
      if (!sourceCode.trim()) return false;
      const mermaid = await this.initializeMermaid();
      await mermaid.parse(sourceCode);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Validate Mermaid code with detailed error information.
   * Used by auto-fix to surface parsing errors.
   */
  public async validateMermaidCode(sourceCode: string): Promise<{ valid: boolean; error?: string }> {
    try {
      if (!sourceCode.trim()) {
        return { valid: false, error: 'Source code is empty' };
      }
      const mermaid = await this.initializeMermaid();
      await mermaid.parse(sourceCode);
      return { valid: true };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return { valid: false, error: errorMessage };
    }
  }

  /** Get default template. */
  public getDefaultTemplate(): string {
    return `flowchart TD
    A[Start] --> B[Process Data]
    B --> C{Successful?}
    C -->|Yes| D[Save Result]
    C -->|No| E[Handle Error]
    D --> F[End]
    E --> F`;
  }

  /** Export as SVG. */
  public async exportAsSVG(sourceCode: string): Promise<string> {
    return this.renderDiagram(sourceCode);
  }

  /**
   * Export as PNG by loading the self-contained SVG markup into an Image
   * element, drawing it onto a canvas, and extracting the result as a Blob.
   *
   * This avoids html-to-image which re-serializes the DOM and often breaks
   * foreignObject content and inline styles.
   */
  public async exportAsPNG(
    sourceCode: string,
    scale: number = 2,
    svgMarkup?: string,
    dims?: { width: number; height: number }
  ): Promise<Blob> {
    let svgContent = svgMarkup;
    let width = dims?.width ?? 0;
    let height = dims?.height ?? 0;

    if (!svgContent) {
      svgContent = await this.exportAsSVG(sourceCode);
    }

    if (!width || !height) {
      const parser = new DOMParser();
      const doc = parser.parseFromString(svgContent, 'image/svg+xml');
      const svg = doc.documentElement;
      const viewBox = svg.getAttribute('viewBox');
      if (viewBox) {
        const parts = viewBox.trim().split(/[\s,]+/).map(Number);
        if (parts.length >= 4) {
          width = width || parts[2];
          height = height || parts[3];
        }
      }
      if (!width) width = parseFloat(svg.getAttribute('width') ?? '0') || 800;
      if (!height) height = parseFloat(svg.getAttribute('height') ?? '0') || 600;
    }

    const e2eDelayMs = Number((window as Window & {
      __OPENBITFUN_E2E_PNG_EXPORT_DELAY_MS__?: number;
    }).__OPENBITFUN_E2E_PNG_EXPORT_DELAY_MS__ ?? 0);

    if (e2eDelayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, e2eDelayMs));
    }

    const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgContent)}`;

    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(
        () => reject(new Error('PNG export timed out')),
        15000,
      );
      img.onload = () => { window.clearTimeout(timeout); resolve(); };
      img.onerror = () => { window.clearTimeout(timeout); reject(new Error('Unable to load SVG as image')); };
      img.src = dataUrl;
    });

    const canvas = document.createElement('canvas');
    canvas.width = width * scale;
    canvas.height = height * scale;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Unable to create canvas');

    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0, width, height);

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(result => {
        if (result) resolve(result);
        else reject(new Error('Unable to generate PNG blob'));
      }, 'image/png');
    });

    return blob;
  }

}

export const mermaidService = MermaidService.getInstance();
