import type { CSSProperties } from 'react';
import { APPEARANCE_PRISM_TOKENS } from '@/infrastructure/appearance/appearanceDomainTokens';

type PrismBlockStyles = {
  pre: CSSProperties;
  code: CSSProperties;
};

const PRE_KEY = 'pre[class*="language-"]' as const;
const CODE_KEY = 'code[class*="language-"]' as const;

export function buildSharedPrismStyle(
  isLight: boolean,
  blockStyles: PrismBlockStyles,
): Record<string, CSSProperties> {
  const colors = isLight
    ? APPEARANCE_PRISM_TOKENS.light
    : APPEARANCE_PRISM_TOKENS.dark;

  return {
    [PRE_KEY]: {
      ...blockStyles.pre,
      color: colors.foreground,
      background: 'transparent',
    },
    [CODE_KEY]: {
      ...blockStyles.code,
      color: colors.foreground,
      background: 'transparent',
    },
    comment: { color: colors.comment, fontStyle: 'italic' },
    prolog: { color: colors.comment },
    doctype: { color: colors.comment },
    cdata: { color: colors.comment },
    punctuation: { color: colors.punctuation },
    'template-punctuation': { color: colors.punctuation },
    property: { color: colors.property },
    'literal-property': { color: colors.property },
    'property-access': { color: colors.property },
    key: { color: colors.property },
    lifetime: { color: colors.property },
    tag: { color: colors.tag },
    boolean: { color: colors.number },
    number: { color: colors.number },
    constant: { color: colors.number },
    symbol: { color: colors.number },
    nil: { color: colors.number },
    selector: { color: colors.tag },
    'attr-name': { color: colors.property },
    string: { color: colors.string },
    'template-string': { color: colors.string },
    char: { color: colors.string },
    builtin: { color: colors.functionName },
    inserted: { color: colors.tag },
    operator: { color: isLight ? colors.number : colors.foreground },
    entity: { color: colors.string },
    url: { color: colors.string },
    atrule: { color: colors.keyword },
    'attr-value': { color: colors.string },
    keyword: { color: colors.keyword },
    'control-flow': { color: colors.keyword },
    module: { color: colors.keyword },
    function: { color: colors.functionName },
    'function-variable': { color: colors.functionName },
    'generic-function': { color: colors.functionName },
    decorator: { color: colors.functionName },
    annotation: { color: colors.functionName },
    'class-name': { color: colors.functionName },
    'maybe-class-name': { color: colors.functionName },
    macro: { color: colors.functionName },
    namespace: { color: colors.property },
    regex: { color: colors.string },
    important: { color: colors.keyword, fontWeight: 'var(--openbitfun-type-label-selected-font-weight)' },
    variable: { color: colors.property },
    deleted: { color: colors.keyword },
  };
}
