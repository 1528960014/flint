import type { HighlighterCore, LanguageRegistration } from 'shiki/core';

export type SupportedShikiLang =
  | 'typescript'
  | 'tsx'
  | 'javascript'
  | 'jsx'
  | 'json'
  | 'rust'
  | 'python'
  | 'bash'
  | 'css'
  | 'html'
  | 'markdown'
  | 'yaml'
  | 'sql'
  | 'go'
  | 'diff';

type LangModuleLoader = () => Promise<{ default: LanguageRegistration[] }>;

/**
 * Curated ~15 common language grammars loaded strictly on demand via dynamic import().
 * Never imports full `shiki` bundle or Oniguruma WASM.
 */
export const SHIKI_LANG_LOADERS: Readonly<Record<SupportedShikiLang, LangModuleLoader>> = {
  typescript: () => import('shiki/langs/typescript.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  bash: () => import('shiki/langs/bash.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  diff: () => import('shiki/langs/diff.mjs'),
};

const LANG_ALIASES: Readonly<Record<string, SupportedShikiLang>> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  typescript: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  javascript: 'javascript',
  jsx: 'jsx',
  json: 'json',
  jsonc: 'json',
  rs: 'rust',
  rust: 'rust',
  py: 'python',
  python: 'python',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  bash: 'bash',
  ps1: 'bash',
  css: 'css',
  html: 'html',
  htm: 'html',
  xml: 'html',
  svg: 'html',
  md: 'markdown',
  mdx: 'markdown',
  markdown: 'markdown',
  yml: 'yaml',
  yaml: 'yaml',
  sql: 'sql',
  go: 'go',
  golang: 'go',
  diff: 'diff',
  patch: 'diff',
};

export interface HighlightedToken {
  content: string;
  color?: string;
  fontStyle?: number;
}

export type HighlightedLine = HighlightedToken[];

const FLINT_THEME_NAME = 'flint-css-vars';

let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedLangs = new Set<SupportedShikiLang>();
const loadingLangPromises = new Map<SupportedShikiLang, Promise<void>>();

export function normalizeShikiLanguage(raw?: string | null): SupportedShikiLang | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase().replace(/^language-/, '');
  return Object.hasOwn(LANG_ALIASES, cleaned) ? LANG_ALIASES[cleaned]! : null;
}

export function inferLanguageFromFilePath(filePath?: string | null): SupportedShikiLang | null {
  if (!filePath) return null;
  const base = filePath.split(/[\\/]/).pop() ?? '';
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx < 0) return null;
  return normalizeShikiLanguage(base.slice(dotIdx + 1));
}

async function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = (async () => {
      const [{ createHighlighterCore, createCssVariablesTheme }, { createJavaScriptRegexEngine }] =
        await Promise.all([import('shiki/core'), import('shiki/engine/javascript')]);

      const cssVarsTheme = createCssVariablesTheme({
        name: FLINT_THEME_NAME,
        variablePrefix: '--flint-shiki-',
        variableDefaults: {},
        fontStyle: true,
      });

      return createHighlighterCore({
        themes: [cssVarsTheme],
        langs: [],
        engine: createJavaScriptRegexEngine(),
      });
    })();
  }
  return highlighterPromise;
}

async function ensureLanguageLoaded(
  highlighter: HighlighterCore,
  lang: SupportedShikiLang,
): Promise<void> {
  if (loadedLangs.has(lang)) return;
  const inflight = loadingLangPromises.get(lang);
  if (inflight) {
    await inflight;
    return;
  }

  const task = (async () => {
    const mod = await SHIKI_LANG_LOADERS[lang]();
    await highlighter.loadLanguage(mod.default);
    loadedLangs.add(lang);
  })().finally(() => {
    loadingLangPromises.delete(lang);
  });

  loadingLangPromises.set(lang, task);
  await task;
}

export async function highlightCodeToTokens(
  code: string,
  rawLang?: string | null,
): Promise<HighlightedLine[] | null> {
  const lang = normalizeShikiLanguage(rawLang);
  if (!lang || !code) return null;

  const highlighter = await getHighlighter();
  await ensureLanguageLoaded(highlighter, lang);
  const { tokens } = highlighter.codeToTokens(code, {
    lang,
    theme: FLINT_THEME_NAME,
  });

  return tokens.map(line =>
    line.map(token => ({
      content: token.content,
      color: token.color,
      fontStyle: token.fontStyle,
    })),
  );
}

export function getLoadedShikiLanguagesForTests(): SupportedShikiLang[] {
  return Array.from(loadedLangs);
}
