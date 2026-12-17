export interface StaticHtmlSource {
  html: string;
  css?: string;
  script?: string;
}

export interface StaticHtmlDesign {
  revision: number;
  label: string;
  styleResources: string[];
  viewport: { width?: number; height?: number };
}

const ALLOWED_ELEMENTS = new Set([
  'html', 'head', 'body', 'title', 'style',
  'main', 'section', 'article', 'header', 'footer', 'aside', 'nav', 'div', 'span',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'strong', 'em', 'b', 'i', 'small', 'sub', 'sup', 'code', 'pre', 'blockquote',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'figure', 'figcaption', 'details', 'summary',
  'label', 'fieldset', 'legend', 'button', 'input', 'select', 'option', 'textarea',
  'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'a', 'img', 'canvas', 'video', 'audio',
  'svg', 'g', 'path', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'rect', 'defs', 'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'pattern', 'symbol', 'text', 'tspan', 'marker', 'use',
]);

const ALLOWED_ATTRIBUTES = new Set([
  'id', 'class', 'title', 'role', 'tabindex', 'dir', 'lang', 'hidden', 'slot', 'style',
  'href', 'xlink:href', 'target', 'rel', 'download', 'src', 'alt', 'width', 'height', 'loading', 'decoding',
  'type', 'name', 'value', 'placeholder', 'checked', 'disabled', 'readonly', 'required', 'multiple', 'selected', 'min', 'max', 'step', 'rows', 'cols', 'for', 'autocomplete', 'inputmode', 'accept',
  'viewbox', 'preserveaspectratio', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'fill-rule', 'clip-rule', 'd', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'x1', 'x2', 'y', 'y1', 'y2', 'points', 'transform', 'opacity', 'offset', 'stop-color', 'stop-opacity', 'gradientunits', 'gradienttransform', 'patternunits', 'patterncontentunits', 'patterntransform', 'xmlns', 'version',
]);

const SAFE_FRAGMENT_HREF_RE = /^#[a-zA-Z_][\w:.-]*$/;
const SAFE_CSS_FRAGMENT_URL_RE = /^url\(\s*(?:'#[a-zA-Z_][\w:.-]*'|"#[a-zA-Z_][\w:.-]*"|#[a-zA-Z_][\w:.-]*)\s*\)$/i;
const UNSAFE_URI_SCHEME_RE = /^(?:https?:|data:|javascript:|vbscript:|file:|blob:|\/\/)/i;

/** Normalize a URI attribute value for scheme inspection by decoding CSS escapes and stripping ASCII control/whitespace chars. */
export function normalizeUriForSchemeCheck(value: string): string {
  return canonicalizeCssEscapes(value).replace(/[\u0000-\u0020\u007f]+/g, '');
}
/** Decode CSS backslash hex & single-character escapes (aligned with ppt-live/sanitize-slide-markup.js). */
export function canonicalizeCssEscapes(css: string): string {
  let current = String(css || '');
  for (let pass = 0; pass < 4; pass += 1) {
    const decoded = current
      .replace(/\\([0-9a-f]{1,6})(?:\r\n|[ \n\r\t\f])?/gi, (_match, hex: string) => {
        const codePoint = Number.parseInt(hex, 16);
        if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) {
          return '\uFFFD';
        }
        try {
          return String.fromCodePoint(codePoint);
        } catch {
          return '\uFFFD';
        }
      })
      .replace(/\\([^\n\r\f0-9a-f])/gi, '$1');
    if (decoded === current) break;
    current = decoded;
  }
  return current;
}

export function sanitizeCss(css: string): string {
  // Iteratively strip comments & decode CSS escapes so nested comment-splitting (`/*/**/`)
  // or escape-reconstructed comments (`\/\*`) and obfuscations like `\75rl(...)` / `u/**/rl(...)`
  // cannot survive to a second pass.
  let current = String(css || '');
  for (let pass = 0; pass < 4; pass += 1) {
    const next = canonicalizeCssEscapes(current.replace(/\/\*[\s\S]*?\*\//g, ''))
      .replace(/\/\*[\s\S]*?\*\//g, '');
    if (next === current) break;
    current = next;
  }
  // Strip any leftover unmatched comment delimiters so split tokens cannot reconstruct payloads.
  current = current.replace(/\/\*|\*\//g, '');

  // Re-run sanitization until fixed point so stripping constructs like `/*...*/` or `@import`
  // cannot splice adjacent tokens back into a forbidden directive or `url(...)`.
  for (let pass = 0; pass < 4; pass += 1) {
    const next = current
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\*|\*\//g, '')
      .replace(/@import[^;]+;?/gi, '')
      .replace(/@font-face\s*\{[^}]*\}/gi, '')
      .replace(/expression\s*\([^;{}]*\)/gi, 'none')
      .replace(/(?:behavior|-moz-binding)\s*:[^;]+;?/gi, '')
      .replace(/(?:-webkit-)?image-set\s*\([^;{}]*\)/gi, 'none')
      // Strict allowlist for CSS url(...): only in-document fragment references `url(#id)` are kept.
      // Blocks quoted-space bypasses like `url(" https://...")`, protocol-relative, data:, javascript:, relative paths, etc.
      .replace(/url\s*\((?:"[^"]*"|'[^']*'|[^)])*\)/gi, (match) => {
        const compact = match.replace(/[\u0000-\u001f\u007f]+/g, '');
        return SAFE_CSS_FRAGMENT_URL_RE.test(compact) ? compact : 'none';
      });
    if (next === current) break;
    current = next;
  }
  return current;
}

export function sanitizeStaticHtml(source: StaticHtmlSource, specification?: StaticHtmlDesign, hostStyleResourceCss = '', colorScheme: 'light' | 'dark' = 'light') {
  const diagnostics: string[] = [];
  const parsed = new DOMParser().parseFromString(source.html, 'text/html');
  parsed.querySelectorAll('*').forEach(element => {
    const tagName = element.tagName.toLowerCase();
    if (!ALLOWED_ELEMENTS.has(tagName)) {
      diagnostics.push(`Removed unsupported element: <${tagName}>`);
      element.remove();
      return;
    }
    for (const attribute of [...element.attributes]) {
      const attributeName = attribute.name.toLowerCase();
      if (attributeName.startsWith('on') || (!ALLOWED_ATTRIBUTES.has(attributeName) && !attributeName.startsWith('aria-') && !attributeName.startsWith('data-'))) {
        diagnostics.push(`Removed unsupported attribute: ${attribute.name}`);
        element.removeAttribute(attribute.name);
        continue;
      }
      if (attributeName === 'style') {
        element.setAttribute(attribute.name, sanitizeCss(attribute.value));
      }
      if (attributeName === 'href' || attributeName === 'xlink:href') {
        const trimmed = canonicalizeCssEscapes(attribute.value).trim();
        const normalizedUri = normalizeUriForSchemeCheck(attribute.value);
        if (tagName === 'use') {
          // `<svg><use>` must only reference in-document `#fragment` symbols (never external or relative SVG files).
          if (!SAFE_FRAGMENT_HREF_RE.test(trimmed) || !SAFE_FRAGMENT_HREF_RE.test(normalizedUri)) {
            diagnostics.push(`Removed non-fragment ${attribute.name} from <use>`);
            element.removeAttribute(attribute.name);
          } else {
            element.setAttribute(attribute.name, normalizedUri);
          }
          continue;
        }
        if (UNSAFE_URI_SCHEME_RE.test(normalizedUri)) {
          diagnostics.push(`Removed unsafe URL from ${attribute.name}`);
          element.removeAttribute(attribute.name);
        }
      }
      if (attributeName === 'src') {
        const normalizedSrc = normalizeUriForSchemeCheck(attribute.value);
        if (UNSAFE_URI_SCHEME_RE.test(normalizedSrc)) {
          diagnostics.push(`Removed unsafe URL from ${attribute.name}`);
          element.removeAttribute(attribute.name);
        }
      }
    }
  });
  parsed.querySelectorAll('style').forEach(style => {
    style.textContent = sanitizeCss(style.textContent ?? '');
  });
  const css = sanitizeCss(source.css ?? '');
  if (css.trim()) {
    const style = parsed.createElement('style');
    style.setAttribute('data-gen-ui-source-style', 'true');
    style.textContent = css;
    parsed.head.appendChild(style);
  }
  if (specification) {
    const identity = parsed.createElement('meta');
    identity.name = 'openbitfun-design-spec';
    identity.content = `${specification.label}@${specification.revision}`;
    parsed.head.appendChild(identity);
    const resources = parsed.createElement('meta');
    resources.name = 'openbitfun-style-resources';
    resources.content = specification.styleResources.join(',');
    parsed.head.appendChild(resources);
  }
  if (hostStyleResourceCss.trim()) {
    const style = parsed.createElement('style');
    style.setAttribute('data-gen-ui-host-style-resources', 'true');
    style.textContent = hostStyleResourceCss;
    parsed.head.appendChild(style);
  }
  const policy = parsed.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = `default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; script-src 'none'`;
  parsed.head.prepend(policy);
  if (source.script?.trim()) diagnostics.push('Controlled script execution is disabled on this host');
  return {
    document: `<!doctype html><html data-openbitfun-appearance-mode="${colorScheme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${parsed.head.innerHTML}</head><body>${parsed.body.innerHTML}</body></html>`,
    diagnostics,
  };
}
