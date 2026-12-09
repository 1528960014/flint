export {
  SHIKI_LANG_LOADERS,
  highlightCodeToTokens,
  inferLanguageFromFilePath,
  normalizeShikiLanguage,
  type HighlightedLine,
  type HighlightedToken,
  type SupportedShikiLang,
} from './adapters/shikiLazy';

export {
  analyzeCodeFences,
  shouldRunShikiHighlight,
  type CodeFenceAnalysis,
} from './codeFenceGuard';

export { CodeBlock, type CodeBlockProps } from './CodeBlock';
export { MarkdownRenderer, type MarkdownRendererProps } from './MarkdownRenderer';
export { parseLocalFileLink } from './markdownUtils';
export { ReadonlyCodeViewer, type ReadonlyCodeViewerProps } from './ReadonlyCodeViewer';
export { UnifiedDiffViewer, type UnifiedDiffViewerProps } from './UnifiedDiffViewer';
export {
  parseUnifiedDiff,
  type DiffRowKind,
  type ParsedDiffRow,
  type ParsedUnifiedDiff,
} from './diffParser';
