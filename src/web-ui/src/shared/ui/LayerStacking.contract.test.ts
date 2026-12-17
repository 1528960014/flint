import { readFileSync, readdirSync } from 'node:fs';
import { resolve, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

// ---- Layer stacking & palette ownership contract (Arc Lane C) ----
// Executable form of "one stacking order, one palette":
//  1. hardcoded z-index >= 10 stock is frozen (ratchet, only decreases);
//  2. `var(--openbitfun-layer-*, <number>)` literal fallbacks are frozen and
//     banned for new code (the layer tokens are always defined upstream);
//  3. private --vb-*/--spark-*/--tqs-* palette declarations are frozen and
//     banned for new code (colors belong to design-system tokens).
// Existing offenders live in layer-stacking.ratchet.json and may only shrink.

const sourceRoot = resolve(process.cwd(), 'src');
const ratchetPath = resolve(process.cwd(), 'src/shared/ui/layer-stacking.ratchet.json');
const ratchet = JSON.parse(readFileSync(ratchetPath, 'utf8')) as {
  hardcodedZIndexLocations: string[];
  layerTokenLiteralFallbacks: string[];
  privatePaletteDeclarations: string[];
};

const sourceExtensions = new Set(['.css', '.scss', '.ts', '.tsx']);
const styleExtensions = new Set(['.css', '.scss']);

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      return entry.name === 'generated' ? [] : sources(path);
    }
    return sourceExtensions.has(entry.name.slice(entry.name.lastIndexOf('.')))
      && !/\.(test|spec)\./.test(entry.name)
      ? [path]
      : [];
  });
}

function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, ' '))
    .replace(/(^|\s)\/\/[^\n]*/g, comment => comment.replace(/[^\n]/g, ' '));
}

function locationKey(file: string, snippet: string): string {
  return `${file}::${snippet.replace(/\s+/g, ' ').trim().slice(0, 160)}`;
}

function multisetSurplus(liveKeys: string[], frozenKeys: string[]): string[] {
  const frozenCounts = new Map<string, number>();
  for (const key of frozenKeys) {
    frozenCounts.set(key, (frozenCounts.get(key) ?? 0) + 1);
  }
  const surplus: string[] = [];
  for (const key of liveKeys) {
    const remaining = frozenCounts.get(key) ?? 0;
    if (remaining > 0) frozenCounts.set(key, remaining - 1);
    else surplus.push(key);
  }
  return surplus;
}

function multisetStale(liveKeys: string[], frozenKeys: string[]): string[] {
  return multisetSurplus(frozenKeys, liveKeys);
}

function collectMatches(
  expression: RegExp,
  filter?: (matchText: string, extension: string) => boolean,
): string[] {
  const keys: string[] = [];
  for (const file of sources(sourceRoot)) {
    const extension = file.slice(file.lastIndexOf('.'));
    const source = withoutComments(readFileSync(file, 'utf8'));
    const searchable = extension.startsWith('.ts') && !styleExtensions.has(extension)
      ? source
      : styleExtensions.has(extension)
        ? source.replace(/\[style\*?=?[^\]]*\]/g, match => match.replace(/[^\n]/g, ' '))
        : source;
    for (const match of searchable.matchAll(expression)) {
      const matchText = match[0];
      if (filter && !filter(matchText, extension)) continue;
      keys.push(locationKey(relative(sourceRoot, file).split(sep).join('/'), matchText));
    }
  }
  return keys;
}

function collectHardcodedZIndex(): string[] {
  return [
    ...collectMatches(/\bz-index\s*:\s*(\d+)/g, matchText => Number(matchText.replace(/^\D+/, '')) >= 10),
    ...collectMatches(/\bzIndex\s*:\s*(\d+)/g, matchText => Number(matchText.replace(/^\D+/, '')) >= 10),
  ];
}

function collectLayerLiteralFallbacks(): string[] {
  return collectMatches(/\bvar\(\s*--openbitfun-layer-[\w-]+\s*,\s*\d+\s*\)/g);
}

function collectPrivatePaletteDeclarations(): string[] {
  return collectMatches(/--(?:vb|spark|tqs)-[\w-]+\s*:/g);
}

describe('layer stacking and palette ownership', () => {
  it('freezes the hardcoded z-index >= 10 stock (ratchet, only decreases)', () => {
    const surplus = multisetSurplus(collectHardcodedZIndex(), ratchet.hardcodedZIndexLocations);
    expect(
      surplus,
      '发现棘轮之外的新增硬编码 z-index>=10：改用层叠 token z-index: var(--openbitfun-layer-<role>)，或降层到 < 10 的局部层级。存量只减不增，基线在 src/web-ui/src/shared/ui/layer-stacking.ratchet.json。',
    ).toEqual([]);
  });

  it('keeps --openbitfun-layer-* tokens free of literal numeric fallbacks (ratchet)', () => {
    const surplus = multisetSurplus(collectLayerLiteralFallbacks(), ratchet.layerTokenLiteralFallbacks);
    expect(
      surplus,
      '发现新的 var(--openbitfun-layer-*, <数字>) 字面量 fallback：直接写 var(--openbitfun-layer-<role>)，token 已在 design-system 层定义，fallback 会让层叠值偏离协调器分配。基线在 src/web-ui/src/shared/ui/layer-stacking.ratchet.json。',
    ).toEqual([]);
  });

  it('freezes private --vb-*/--spark-*/--tqs-* palette declarations (no new ones)', () => {
    const surplus = multisetSurplus(collectPrivatePaletteDeclarations(), ratchet.privatePaletteDeclarations);
    expect(
      surplus,
      '发现新增的私有色板声明（--vb-*/--spark-*/--tqs-*）：把颜色提升为 design-system 的 --openbitfun-color-* token 或组件内 SCSS 变量，不要再造第三个私有调色板。基线在 src/web-ui/src/shared/ui/layer-stacking.ratchet.json。',
    ).toEqual([]);
  });

  it('keeps the ratchets honest (trim entries that no longer exist)', () => {
    const stale = [
      ...multisetStale(collectHardcodedZIndex(), ratchet.hardcodedZIndexLocations).map(key => `hardcodedZIndexLocations: ${key}`),
      ...multisetStale(collectLayerLiteralFallbacks(), ratchet.layerTokenLiteralFallbacks).map(key => `layerTokenLiteralFallbacks: ${key}`),
      ...multisetStale(collectPrivatePaletteDeclarations(), ratchet.privatePaletteDeclarations).map(key => `privatePaletteDeclarations: ${key}`),
    ];
    expect(
      stale,
      '棘轮可以收紧：以下条目在源码中已消失，请从 layer-stacking.ratchet.json 删除对应行，防止已清理的债务回流。',
    ).toEqual([]);
  });
});
