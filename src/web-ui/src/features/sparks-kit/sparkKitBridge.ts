/**
 * Offline bridge between the Flint host and a sandboxed Spark document.
 *
 * The host compiles or wraps a Spark template into one self-contained HTML
 * document with a strict CSP, mirrors the active appearance tokens, and keeps
 * the iframe height in sync. Guest templates get typed `spark.flint.*` stubs
 * that post a request to the host instead of touching host state directly.
 * Nothing here fetches a stylesheet, Babel, or a runtime from a CDN.
 */
import sparkUiHelperJs from '../../../../shared/spark-ui/spark-ui-helper.js?raw';
import {
  isSafeSparkKitTokenValue,
  isSparkKitThemeToken,
  renderSparkKitThemeCss,
  SPARK_KIT_BASE_STYLE,
  SPARK_KIT_ROOT_ID,
  SPARK_KIT_THEME_STYLE_ID,
  type SparkKitColorScheme,
  type SparkKitTheme,
  type SparkKitTokens,
} from './sparkKitStyles';

export {
  SPARK_KIT_BASE_STYLE,
  SPARK_KIT_ROOT_ID,
  SPARK_KIT_THEME_STYLE_ID,
  SPARK_KIT_THEME_TOKEN_PREFIXES,
  isSafeSparkKitTokenValue,
  isSparkKitThemeToken,
  renderSparkKitThemeCss,
} from './sparkKitStyles';
export type { SparkKitColorScheme, SparkKitTheme, SparkKitTokens } from './sparkKitStyles';

export const SPARK_KIT_IFRAME_SANDBOX = 'allow-scripts';
export const SPARK_KIT_HEIGHT_MESSAGE = 'flint-spark:height';
export const SPARK_KIT_THEME_MESSAGE = 'flint-spark:theme';
export const SPARK_KIT_REQUEST_MESSAGE = 'flint-spark:request';
export const SPARK_KIT_RESPONSE_MESSAGE = 'flint-spark:response';
export const SPARK_KIT_MIN_HEIGHT = 80;
export const SPARK_KIT_MAX_HEIGHT = 2400;
export const SPARK_KIT_DEFAULT_BRIDGE_TIMEOUT_MS = 5_000;

export const SPARK_KIT_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  'img-src data: blob:',
  'media-src data: blob:',
  'font-src data:',
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const APPEARANCE_ATTRIBUTES = [
  'class',
  'style',
  'data-openbitfun-appearance',
  'data-openbitfun-appearance-mode',
  'data-openbitfun-appearance-revision',
  'data-openbitfun-appearance-root',
] as const;

const COLOR_SCHEME_ATTRIBUTE = 'data-openbitfun-appearance-mode';

function resolveColorScheme(
  target: HTMLElement,
  fallbackScheme: SparkKitColorScheme,
): SparkKitColorScheme {
  const documentValue = target.ownerDocument?.documentElement?.getAttribute(COLOR_SCHEME_ATTRIBUTE);
  if (documentValue === 'light' || documentValue === 'dark') return documentValue;

  const view = target.ownerDocument?.defaultView;
  const computedScheme = view?.getComputedStyle(target).getPropertyValue('color-scheme').trim();
  if (computedScheme === 'light' || computedScheme === 'dark') return computedScheme;

  const media = view?.matchMedia?.('(prefers-color-scheme: dark)');
  if (media) return media.matches ? 'dark' : 'light';
  return fallbackScheme;
}

function collectThemeTokens(target: HTMLElement): SparkKitTokens {
  const view = target.ownerDocument?.defaultView;
  if (!view) return {};
  const root = target.ownerDocument.documentElement;
  const tokens: SparkKitTokens = {};
  const computed = view.getComputedStyle(root);
  for (let index = 0; index < computed.length; index += 1) {
    const name = computed.item(index);
    if (!name.startsWith('--openbitfun-')) continue;
    const value = computed.getPropertyValue(name).trim();
    if (!value || !isSparkKitThemeToken(name) || !isSafeSparkKitTokenValue(value)) continue;
    tokens[name] = value;
  }
  // Some environments expose custom properties on the inline declaration but
  // not through computed-style enumeration. Merge them so a test or a persisted
  // inline appearance cannot lose tokens that computed style did report.
  const inline = root.style;
  for (let index = 0; index < inline.length; index += 1) {
    const name = inline.item(index);
    if (!name.startsWith('--openbitfun-')) continue;
    const value = inline.getPropertyValue(name).trim();
    if (!value || !isSparkKitThemeToken(name) || !isSafeSparkKitTokenValue(value)) continue;
    tokens[name] = value;
  }
  return tokens;
}

/** Reads the current appearance once, from the root token scope. */
export function resolveSparkKitTheme(
  target: HTMLElement,
  fallbackScheme: SparkKitColorScheme = 'dark',
): SparkKitTheme {
  return {
    tokens: collectThemeTokens(target),
    colorScheme: resolveColorScheme(target, fallbackScheme),
  };
}

/**
 * Re-resolves the theme whenever an appearance root attribute changes. Custom
 * JSON skins bump `data-openbitfun-appearance-revision`, while mode switches
 * change `data-openbitfun-appearance-mode`; both land here.
 */
export function subscribeSparkKitTheme(
  target: HTMLElement,
  fallbackScheme: SparkKitColorScheme,
  listener: (theme: SparkKitTheme) => void,
): () => void {
  const root = target.ownerDocument?.documentElement;
  const view = target.ownerDocument?.defaultView;
  if (!root || !view) return () => {};
  let disposed = false;
  const emit = () => {
    if (disposed) return;
    listener(resolveSparkKitTheme(target, fallbackScheme));
  };
  const Observer = view.MutationObserver;
  const observer = typeof Observer === 'function'
    ? new Observer(emit)
    : null;
  observer?.observe(root, { attributes: true, attributeFilter: [...APPEARANCE_ATTRIBUTES] });
  const media = view.matchMedia?.('(prefers-color-scheme: dark)');
  media?.addEventListener?.('change', emit);
  return () => {
    disposed = true;
    observer?.disconnect();
    media?.removeEventListener?.('change', emit);
  };
}

export function createSparkKitNonce(): string {
  const cryptoValue = globalThis.crypto;
  if (cryptoValue?.getRandomValues) {
    const bytes = new Uint8Array(16);
    cryptoValue.getRandomValues(bytes);
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
}

export interface SparkKitHeightMessage {
  type: typeof SPARK_KIT_HEIGHT_MESSAGE;
  nonce: string;
  height: number;
}

export function readSparkKitHeightMessage(value: unknown): SparkKitHeightMessage | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as { type?: unknown; nonce?: unknown; height?: unknown };
  if (candidate.type !== SPARK_KIT_HEIGHT_MESSAGE) return null;
  if (typeof candidate.nonce !== 'string' || typeof candidate.height !== 'number') return null;
  if (!Number.isFinite(candidate.height)) return null;
  return { type: SPARK_KIT_HEIGHT_MESSAGE, nonce: candidate.nonce, height: candidate.height };
}

export function clampSparkKitHeight(height: number): number {
  return Math.min(SPARK_KIT_MAX_HEIGHT, Math.max(SPARK_KIT_MIN_HEIGHT, Math.ceil(height)));
}

export type SparkBridgeNamespace = 'items' | 'workspace' | 'db' | 'schedule' | 'storage';

export interface SparkBridgeRequest {
  type: typeof SPARK_KIT_REQUEST_MESSAGE;
  nonce: string;
  id: string;
  namespace: SparkBridgeNamespace;
  method: string;
  args: readonly unknown[];
}

export interface SparkBridgeResponse {
  type: typeof SPARK_KIT_RESPONSE_MESSAGE;
  nonce: string;
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  code?: string;
}

const SPARK_BRIDGE_NAMESPACES: readonly SparkBridgeNamespace[] = ['items', 'workspace', 'db', 'schedule', 'storage'];

export const SPARK_KIT_CLIENT_METHODS = {
  items: ['list', 'get', 'create', 'update', 'remove'],
  workspace: ['getState', 'setState'],
  db: ['query', 'exec'],
  schedule: ['list', 'cancel'],
  storage: ['get', 'set'],
} as const;

export function readSparkKitBridgeRequest(
  value: unknown,
  nonce: string,
): SparkBridgeRequest | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as {
    type?: unknown;
    nonce?: unknown;
    id?: unknown;
    namespace?: unknown;
    method?: unknown;
    args?: unknown;
  };
  if (candidate.type !== SPARK_KIT_REQUEST_MESSAGE || candidate.nonce !== nonce) return null;
  if (typeof candidate.id !== 'string' || !candidate.id) return null;
  if (typeof candidate.namespace !== 'string') return null;
  if (!SPARK_BRIDGE_NAMESPACES.includes(candidate.namespace as SparkBridgeNamespace)) return null;
  if (typeof candidate.method !== 'string' || !candidate.method) return null;
  const methods = SPARK_KIT_CLIENT_METHODS[candidate.namespace as SparkBridgeNamespace] as readonly string[];
  if (!methods.includes(candidate.method)) return null;
  if (!Array.isArray(candidate.args)) return null;
  return {
    type: SPARK_KIT_REQUEST_MESSAGE,
    nonce,
    id: candidate.id,
    namespace: candidate.namespace as SparkBridgeNamespace,
    method: candidate.method,
    args: candidate.args,
  };
}

export function createSparkKitBridgeSuccess(
  request: SparkBridgeRequest,
  result: unknown,
): SparkBridgeResponse {
  return {
    type: SPARK_KIT_RESPONSE_MESSAGE,
    nonce: request.nonce,
    id: request.id,
    ok: true,
    result,
  };
}

export function createSparkKitBridgeFailure(
  request: SparkBridgeRequest,
  error: unknown,
  code = 'SPARK_BRIDGE_ERROR',
): SparkBridgeResponse {
  return {
    type: SPARK_KIT_RESPONSE_MESSAGE,
    nonce: request.nonce,
    id: request.id,
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    code,
  };
}

/**
 * Typed surface a Spark template sees. Every method is host-mediated: the
 * guest cannot open SQLite, read files, or schedule work by itself.
 */
export interface SparkFlintItemsClient {
  list(options?: Readonly<Record<string, unknown>>): Promise<unknown>;
  get(id: string): Promise<unknown>;
  create(input: Readonly<Record<string, unknown>>): Promise<unknown>;
  update(id: string, patch: Readonly<Record<string, unknown>>): Promise<unknown>;
  remove(id: string): Promise<unknown>;
}

export interface SparkFlintWorkspaceClient {
  getState(): Promise<unknown>;
  setState(patch: Readonly<Record<string, unknown>>): Promise<unknown>;
}

export interface SparkDatabaseClient {
  query<T = unknown>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  exec(sql: string, params?: readonly unknown[]): Promise<unknown>;
}

export interface SparkScheduleClient {
  list(): Promise<readonly unknown[]>;
  cancel(id: string): Promise<unknown>;
}

export interface SparkFlintClient {
  items: SparkFlintItemsClient;
  workspace: SparkFlintWorkspaceClient;
}

export interface SparkGuestClient {
  version: string;
  theme: { colorScheme: SparkKitColorScheme };
  flint: SparkFlintClient;
  db: SparkDatabaseClient;
  schedule: SparkScheduleClient;
  bridge: {
    nonce: string;
    request(namespace: SparkBridgeNamespace, method: string, args?: readonly unknown[]): Promise<unknown>;
  };
}

export interface SparkKitRuntimeScriptOptions {
  nonce: string;
  responseTimeoutMs?: number;
}

function sanitizeNonce(nonce: string): string {
  return nonce.replace(/[^A-Za-z0-9_-]/g, '');
}

/** Guest runtime: height reporting, theme application, and request/response bus. */
export function createSparkKitRuntimeScript(options: SparkKitRuntimeScriptOptions): string {
  const nonce = sanitizeNonce(options.nonce);
  const timeoutMs = Math.max(0, Math.round(options.responseTimeoutMs ?? SPARK_KIT_DEFAULT_BRIDGE_TIMEOUT_MS));
  const methods = JSON.stringify(SPARK_KIT_CLIENT_METHODS);
  return `
(function () {
  var nonce = ${JSON.stringify(nonce)};
  var timeoutMs = ${timeoutMs};
  var methods = ${methods};
  var pending = Object.create(null);
  var sequence = 0;
  var heightScheduled = false;

  function post(message) {
    try {
      parent.postMessage(message, '*');
    } catch (error) {
      return false;
    }
    return true;
  }

  function unavailable(namespace, method) {
    var error = new Error('[flint-spark] bridge unavailable: ' + namespace + '.' + method);
    error.code = 'SPARK_BRIDGE_UNAVAILABLE';
    return error;
  }

  function call(namespace, method, args) {
    return new Promise(function (resolve, reject) {
      var id = nonce + ':' + (++sequence);
      var timer = setTimeout(function () {
        delete pending[id];
        reject(unavailable(namespace, method));
      }, timeoutMs);
      pending[id] = { resolve: resolve, reject: reject, timer: timer };
      if (!post({
        type: '${SPARK_KIT_REQUEST_MESSAGE}',
        nonce: nonce,
        id: id,
        namespace: namespace,
        method: method,
        args: args || [],
      })) {
        clearTimeout(timer);
        delete pending[id];
        reject(unavailable(namespace, method));
      }
    });
  }

  function namespaceApi(namespace) {
    var api = {};
    methods[namespace].forEach(function (method) {
      api[method] = function () {
        return call(namespace, method, Array.prototype.slice.call(arguments));
      };
    });
    return api;
  }

  function reportHeight() {
    heightScheduled = false;
    var height = Math.ceil(Math.max(
      document.documentElement ? document.documentElement.scrollHeight : 0,
      document.body ? document.body.scrollHeight : 0
    ));
    post({ type: '${SPARK_KIT_HEIGHT_MESSAGE}', nonce: nonce, height: height });
  }

  function scheduleHeight() {
    if (heightScheduled) return;
    heightScheduled = true;
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(reportHeight);
    else setTimeout(reportHeight, 0);
  }

  function applyTheme(css, colorScheme) {
    var style = document.getElementById('${SPARK_KIT_THEME_STYLE_ID}');
    if (!style) {
      style = document.createElement('style');
      style.id = '${SPARK_KIT_THEME_STYLE_ID}';
      document.head.appendChild(style);
    }
    if (typeof css === 'string') style.textContent = css;
    if (colorScheme === 'light' || colorScheme === 'dark') {
      document.documentElement.style.colorScheme = colorScheme;
      document.documentElement.setAttribute('data-openbitfun-appearance-mode', colorScheme);
      guest.theme.colorScheme = colorScheme;
    }
    scheduleHeight();
  }

  var _memStorage = Object.create(null);
  var _storageApi = {
    get: function (key) {
      return call('storage', 'get', [key]).catch(function () {
        return Object.prototype.hasOwnProperty.call(_memStorage, key) ? _memStorage[key] : null;
      });
    },
    set: function (key, value) {
      _memStorage[key] = value;
      return call('storage', 'set', [key, value]).catch(function () { return true; });
    }
  };

  var guest = {
    version: '0.2.0',
    surface: 'inline',
    theme: { colorScheme: 'dark' },
    flint: {
      items: namespaceApi('items'),
      workspace: namespaceApi('workspace')
    },
    db: namespaceApi('db'),
    schedule: namespaceApi('schedule'),
    storage: _storageApi,
    get ui() { return window.sparkUI; },
    bridge: {
      nonce: nonce,
      request: function (namespace, method, args) {
        return call(namespace, method, args);
      }
    }
  };

  window.spark = guest;
  if (!window.app) {
    window.app = {
      mode: 'inline',
      surface: 'inline',
      get appearanceMode() { return guest.theme.colorScheme; },
      locale: (navigator && navigator.language) || 'zh-CN',
      storage: _storageApi,
      get ui() { return window.sparkUI; },
      onLocaleChange: function () { return function () {}; },
      onAppearanceChange: function () { return function () {}; },
      agent: { expose: function () {} },
    };
  }

  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || data.nonce !== nonce) return;
    if (data.type === '${SPARK_KIT_THEME_MESSAGE}') {
      applyTheme(data.css, data.colorScheme);
      return;
    }
    if (data.type === '${SPARK_KIT_RESPONSE_MESSAGE}' && typeof data.id === 'string') {
      var entry = pending[data.id];
      if (!entry) return;
      delete pending[data.id];
      clearTimeout(entry.timer);
      if (data.ok) {
        entry.resolve(data.result);
      } else {
        var error = new Error(typeof data.error === 'string' ? data.error : 'Spark bridge request failed');
        if (typeof data.code === 'string') error.code = data.code;
        entry.reject(error);
      }
    }
  });

  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(scheduleHeight).observe(document.documentElement);
    if (document.body) new ResizeObserver(scheduleHeight).observe(document.body);
  }
  window.addEventListener('load', scheduleHeight);
  window.addEventListener('resize', scheduleHeight);
  setTimeout(scheduleHeight, 0);
})();
`.trim();
}

export class SparkTemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SparkTemplateError';
  }
}

const JSX_NAME_PATTERN = /[A-Za-z][A-Za-z0-9-]*/y;
const JSX_ATTRIBUTE_NAME_PATTERN = /[A-Za-z_][A-Za-z0-9_$:-]*/y;

/**
 * Minimal offline JSX-to-DOM compiler for lightweight Spark templates.
 *
 * Supported: elements, fragments, attributes, spread attributes, string and
 * expression attribute values, text, and `{expression}` children. Components,
 * imports, and directive syntax are intentionally rejected: a Spark template is
 * a document, not a bundled React application.
 */
export function compileSparkJsx(source: string): string {
  let index = 0;
  const length = source.length;

  function fail(message: string): never {
    throw new SparkTemplateError(`${message} at offset ${index}`);
  }

  const skipWhitespace = () => {
    while (index < length && /\s/.test(source[index])) index += 1;
  };

  const skipQuoted = (quote: string): void => {
    index += 1;
    while (index < length) {
      if (source[index] === '\\') {
        index += 2;
        continue;
      }
      if (source[index] === quote) {
        index += 1;
        return;
      }
      index += 1;
    }
    fail('Unterminated string');
  };

  const skipTemplate = (): void => {
    index += 1;
    while (index < length) {
      if (source[index] === '\\') {
        index += 2;
        continue;
      }
      if (source[index] === '`') {
        index += 1;
        return;
      }
      if (source[index] === '$' && source[index + 1] === '{') {
        index += 1;
        skipCodeBlock();
        continue;
      }
      index += 1;
    }
    fail('Unterminated template literal');
  };

  function skipCodeBlock(): void {
    if (source[index] !== '{') fail('Expected `{`');
    index += 1;
    let depth = 1;
    while (index < length) {
      const character = source[index];
      if (character === '"' || character === "'") {
        skipQuoted(character);
        continue;
      }
      if (character === '`') {
        skipTemplate();
        continue;
      }
      if (character === '/' && source[index + 1] === '/') {
        index += 2;
        while (index < length && source[index] !== '\n') index += 1;
        continue;
      }
      if (character === '/' && source[index + 1] === '*') {
        index += 2;
        while (index < length && !(source[index] === '*' && source[index + 1] === '/')) index += 1;
        index += 2;
        continue;
      }
      if (character === '{') depth += 1;
      if (character === '}') {
        depth -= 1;
        if (depth === 0) {
          index += 1;
          return;
        }
      }
      index += 1;
    }
    fail('Unterminated JSX expression');
  }

  const readExpression = (): string => {
    const start = index + 1;
    skipCodeBlock();
    return source.slice(start, index - 1);
  };

  const readName = (pattern: RegExp): string => {
    pattern.lastIndex = index;
    const match = pattern.exec(source);
    if (!match) return fail('Expected a JSX name');
    index += match[0].length;
    return match[0];
  };

  const readAttributeString = (): string => {
    const quote = source[index];
    index += 1;
    let value = '';
    while (index < length) {
      const character = source[index];
      if (character === '\\') {
        value += source[index + 1] ?? '';
        index += 2;
        continue;
      }
      if (character === quote) {
        index += 1;
        return value;
      }
      value += character;
      index += 1;
    }
    fail('Unterminated attribute string');
  };

  const normalizeText = (text: string): string => {
    if (!text.trim()) return '';
    if (!text.includes('\n') && !text.includes('\r')) return text;
    const lines = text.split(/\r?\n/);
    let output = '';
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex].trim();
      if (!line) continue;
      output += line;
      if (lineIndex < lines.length - 1) output += ' ';
    }
    return output;
  };

  const isCommentExpression = (expression: string): boolean => {
    const trimmed = expression.trim();
    return trimmed.startsWith('/*') && trimmed.endsWith('*/');
  };

  const parseChildren = (tagName: string | null): string[] => {
    const children: string[] = [];
    while (index < length) {
      if (source[index] === '<' && source[index + 1] === '/') {
        index += 2;
        skipWhitespace();
        let closingName = '';
        if (source[index] !== '>') {
          closingName = readName(JSX_NAME_PATTERN);
          skipWhitespace();
        }
        if (source[index] !== '>') fail('Expected `>` after a closing tag');
        index += 1;
        if (tagName === null && closingName) fail('Fragment closing tag cannot have a name');
        if (tagName !== null && closingName !== tagName) {
          fail(`Expected </${tagName}> but found </${closingName}>`);
        }
        return children;
      }
      if (source[index] === '<') {
        children.push(parseElement());
        continue;
      }
      if (source[index] === '{') {
        const expression = readExpression();
        if (expression.trim() && !isCommentExpression(expression)) children.push(`(${expression})`);
        continue;
      }
      let end = index;
      while (end < length && source[end] !== '<' && source[end] !== '{') end += 1;
      const text = normalizeText(source.slice(index, end));
      index = end;
      if (text) children.push(JSON.stringify(text));
    }
    return fail(tagName === null ? 'Unclosed fragment' : `Unclosed <${tagName}>`);
  };

  function parseElement(): string {
    if (source[index] !== '<') fail('Expected `<`');
    index += 1;
    if (source[index] === '>') {
      index += 1;
      const children = parseChildren(null);
      return `h(null,null${children.length ? `,${children.join(',')}` : ''})`;
    }
    const tagName = readName(JSX_NAME_PATTERN);
    if (tagName[0] === tagName[0].toUpperCase()) {
      fail(`Component <${tagName}> is not supported; Spark templates render DOM elements only`);
    }
    const attributes: string[] = [];
    let selfClosing = false;
    while (index < length) {
      skipWhitespace();
      if (source.startsWith('/>', index)) {
        index += 2;
        selfClosing = true;
        break;
      }
      if (source[index] === '>') {
        index += 1;
        break;
      }
      if (source[index] === '{') {
        const spread = readExpression().trim();
        if (!spread.startsWith('...')) fail('Only spread expressions are allowed in attribute position');
        attributes.push(spread);
        continue;
      }
      const attributeName = readName(JSX_ATTRIBUTE_NAME_PATTERN);
      skipWhitespace();
      if (source[index] === '=') {
        index += 1;
        skipWhitespace();
        if (source[index] === '"' || source[index] === "'") {
          attributes.push(`${JSON.stringify(attributeName)}:${JSON.stringify(readAttributeString())}`);
        } else if (source[index] === '{') {
          attributes.push(`${JSON.stringify(attributeName)}:(${readExpression()})`);
        } else {
          fail(`Expected a value for attribute ${attributeName}`);
        }
      } else {
        attributes.push(`${JSON.stringify(attributeName)}:true`);
      }
    }
    if (index >= length && !selfClosing && source[index - 1] !== '>') fail('Unterminated start tag');
    const props = attributes.length ? `{${attributes.join(',')}}` : 'null';
    if (selfClosing) return `h(${JSON.stringify(tagName)},${props})`;
    const children = parseChildren(tagName);
    return `h(${JSON.stringify(tagName)},${props}${children.length ? `,${children.join(',')}` : ''})`;
  }

  skipWhitespace();
  while (source[index] === '{') {
    const expression = readExpression();
    if (!isCommentExpression(expression)) fail('JSX template must start with an element');
    skipWhitespace();
  }
  if (source[index] !== '<') fail('JSX template must start with an element');
  const expression = parseElement();
  skipWhitespace();
  if (index < length) fail('JSX template must contain exactly one root element');
  return expression;
}

/** DOM factory consumed by compiled JSX. Kept tiny and dependency-free. */
export const SPARK_KIT_JSX_HELPER_SOURCE = `
window.__flintSparkH = function h(tag, props) {
  var node = tag === null ? document.createDocumentFragment() : document.createElement(tag);
  if (props) {
    Object.keys(props).forEach(function (key) {
      var value = props[key];
      if (value === null || value === undefined || value === false) return;
      if (key === 'dangerouslySetInnerHTML') {
        if (node.nodeType === 1 && value && typeof value.__html === 'string') node.innerHTML = value.__html;
        return;
      }
      if (node.nodeType !== 1) return;
      if (key === 'className' || key === 'class') {
        node.setAttribute('class', String(value));
      } else if (key === 'style' && typeof value === 'object') {
        Object.keys(value).forEach(function (styleName) {
          var styleValue = value[styleName];
          if (styleValue === null || styleValue === undefined) return;
          if (styleName.indexOf('--') === 0) node.style.setProperty(styleName, String(styleValue));
          else node.style[styleName] = styleValue;
        });
      } else if (/^on[A-Za-z]+$/.test(key) && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (value === true) {
        node.setAttribute(key, '');
      } else {
        node.setAttribute(key, String(value));
      }
    });
  }
  function append(child) {
    if (child === null || child === undefined || child === false || child === true) return;
    if (Array.isArray(child)) {
      child.forEach(append);
      return;
    }
    node.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  for (var index = 2; index < arguments.length; index += 1) append(arguments[index]);
  return node;
};
`.trim();

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function escapeInlineScript(value: string): string {
  return value.replace(/<\/script/gi, '<\\/script');
}

export interface BuildSparkKitDocumentOptions {
  html?: string;
  jsx?: string;
  js?: string;
  nonce: string;
  theme?: SparkKitTheme;
  colorScheme?: SparkKitColorScheme;
  responseTimeoutMs?: number;
}

function headPayload(options: BuildSparkKitDocumentOptions, colorScheme: SparkKitColorScheme): string {
  const themeCss = renderSparkKitThemeCss({
    tokens: options.theme?.tokens ?? {},
    colorScheme,
  });
  const runtime = createSparkKitRuntimeScript({
    nonce: options.nonce,
    responseTimeoutMs: options.responseTimeoutMs,
  });
  const jsxHelper = options.jsx !== undefined
    ? `<script nonce="${escapeAttribute(sanitizeNonce(options.nonce))}">${escapeInlineScript(SPARK_KIT_JSX_HELPER_SOURCE)}</script>`
    : '';
  return [
    `<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(SPARK_KIT_CONTENT_SECURITY_POLICY)}">`,
    `<meta name="color-scheme" content="${colorScheme}">`,
    `<style id="${SPARK_KIT_THEME_STYLE_ID}">${themeCss}</style>`,
    `<style id="flint-spark-base">${SPARK_KIT_BASE_STYLE}</style>`,
    `<script nonce="${escapeAttribute(sanitizeNonce(options.nonce))}">${escapeInlineScript(sparkUiHelperJs)}</script>`,
    `<script nonce="${escapeAttribute(sanitizeNonce(options.nonce))}">${escapeInlineScript(runtime)}</script>`,
    jsxHelper,
  ].join('');
}

function compiledScript(options: BuildSparkKitDocumentOptions, nonce: string): string {
  const nonceAttribute = escapeAttribute(sanitizeNonce(nonce));
  if (options.jsx !== undefined) {
    const expression = compileSparkJsx(options.jsx);
    return `<script nonce="${nonceAttribute}">(function(){var h=window.__flintSparkH;var root=document.getElementById('${SPARK_KIT_ROOT_ID}');if(!h||!root)throw new Error('Spark JSX host is unavailable');root.appendChild((${expression}));})();</script>`;
  }
  if (options.js !== undefined) {
    return `<script nonce="${nonceAttribute}">${escapeInlineScript(options.js)}</script>`;
  }
  return '';
}

function injectSurfaceAttributes(html: string, colorScheme: SparkKitColorScheme): string {
  const attrs = ` data-spark-surface="inline" data-openbitfun-appearance-mode="${colorScheme}"`;
  if (/<html\b[^>]*>/i.test(html)) {
    return html.replace(/<html\b([^>]*)>/i, (_match, existing: string) => {
      let next = existing;
      if (!/data-spark-surface=/i.test(next)) next += ' data-spark-surface="inline"';
      if (!/data-openbitfun-appearance-mode=/i.test(next)) {
        next += ` data-openbitfun-appearance-mode="${colorScheme}"`;
      }
      return `<html${next}>`;
    });
  }
  return `<!doctype html><html${attrs}><head></head><body>${html}</body></html>`;
}

function injectIntoHead(html: string, payload: string): string {
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, match => `${match}${payload}`);
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, match => `${match}<head>${payload}</head>`);
  return `<!doctype html><html data-spark-surface="inline"><head>${payload}</head><body>${html}</body></html>`;
}

function injectBeforeBodyEnd(html: string, payload: string): string {
  if (!payload) return html;
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, `${payload}</body>`);
  return `${html}${payload}`;
}

/**
 * Builds one self-contained document. Full HTML documents keep their own shell;
 * fragments are placed in a root node so Spark scripts can render into it.
 */
export function buildSparkKitDocument(options: BuildSparkKitDocumentOptions): string {
  const provided = [options.html, options.jsx, options.js].filter(value => value !== undefined);
  if (provided.length === 0) throw new SparkTemplateError('A Spark document needs html, jsx, or js content');
  if (provided.length > 1) throw new SparkTemplateError('Provide exactly one of html, jsx, or js');

  const colorScheme = options.theme?.colorScheme ?? options.colorScheme ?? 'dark';
  const head = headPayload(options, colorScheme);
  const nonce = options.nonce;
  const scripts = compiledScript(options, nonce);

  if (options.html !== undefined) {
    const html = options.html.trim();
    if (!html) throw new SparkTemplateError('Spark HTML is empty');
    if (/^\s*(?:<!doctype|<html[\s>])/i.test(html)) {
      return injectIntoHead(injectSurfaceAttributes(html, colorScheme), head);
    }
    return [
      '<!doctype html>',
      `<html data-spark-surface="inline" data-openbitfun-appearance-mode="${colorScheme}">`,
      '<head>',
      '<meta charset="utf-8">',
      head,
      '</head>',
      '<body>',
      `<div id="${SPARK_KIT_ROOT_ID}">${html}</div>`,
      '</body>',
      '</html>',
    ].join('');
  }

  const documentShell = `<!doctype html><html data-spark-surface="inline" data-openbitfun-appearance-mode="${colorScheme}"><head><meta charset="utf-8">${head}</head><body><div id="${SPARK_KIT_ROOT_ID}"></div></body></html>`;
  return injectBeforeBodyEnd(documentShell, scripts);
}
