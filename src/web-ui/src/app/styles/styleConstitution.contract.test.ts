import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const STYLES_DIR = fileURLToPath(new URL('.', import.meta.url));
const SRC_ROOT = resolve(STYLES_DIR, '../..');
const CONSTITUTION_FILE = resolve(STYLES_DIR, 'constitution.scss');
const INDEX_FILE = resolve(STYLES_DIR, 'index.scss');

const MAX_ROGUE_CUBIC_BEZIER = 0;
const MAX_IMPORTANT_COUNT = 353;
const MAX_HEX_LITERAL_COUNT = 353;
const MAX_RGBA_LITERAL_COUNT = 269;
const MAX_LIVE_BACKDROP_FILTER_LINES = 34;

const ALLOWED_NON_FLINT_BACKDROP_TOKENS: Record<string, string> = {
  'shared/styles/_surface-recipes.scss': 'var(--openbitfun-effect-blur-medium)',
  'app/scenes/session/items/ItemsPanel.scss': 'var(--openbitfun-overlay-dialog-backdrop-blur)',
};

const PERSISTENT_CHROME_FILES: readonly string[] = [
  'app/components/NavPanel/NavPanel.scss',
  'app/scenes/personal-overview/home/VibeBarHome.scss',
  'app/scenes/super-agent/SuperAgentScene.scss',
  'flow_chat/components/ChatInput.scss',
  'flow_chat/components/ChatInputWorkspaceStrip.scss',
  'app/styles/components/forms.css',
  'app/styles/utilities/effects.css',
  'app/styles/utilities/index.css',
  'shared/context-system/components/ContextCard/ContextCard.scss',
  'app/components/panels/content-canvas/mission-control/MissionControl.scss',
  'app/components/panels/content-canvas/mission-control/ThumbnailCard.scss',
  'infrastructure/appearance/flint/prismOptics.css',
];

// Explicit selector-scoped transient overlay exceptions inside mixed chrome/scene stylesheets.
// Every other selector in PERSISTENT_CHROME_FILES must keep live backdrop-filter count at 0.
const ALLOWED_TRANSIENT_OVERLAY_SELECTORS: Record<string, readonly string[]> = {
  'app/scenes/personal-overview/home/VibeBarHome.scss': [
    '.vb-account-popover',
    '.vb-poster-card',
  ],
};

interface BackdropDeclaration {
  line: number;
  property: string;
  value: string;
  selector: string;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
}

function stripCommentsPreserveLines(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (match) => match.replace(/[^\n]/g, ''));
}

function blankSupportsConditions(source: string): string {
  let out = '';
  let idx = 0;
  while (idx < source.length) {
    if (source.startsWith('@supports', idx) && (idx === 0 || /[^a-zA-Z0-9_-]/.test(source[idx - 1]))) {
      let cursor = idx + '@supports'.length;
      while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
      if (source[cursor] === '(') {
        let depth = 0;
        let end = cursor;
        while (end < source.length) {
          if (source[end] === '(') depth += 1;
          else if (source[end] === ')') {
            depth -= 1;
            if (depth === 0) {
              end += 1;
              break;
            }
          }
          end += 1;
        }
        out += source.slice(idx, end).replace(/[^\n]/g, ' ');
        idx = end;
        continue;
      }
    }
    out += source[idx];
    idx += 1;
  }
  return out;
}

function nearestNonAtSelector(stack: readonly string[]): string {
  for (let idx = stack.length - 1; idx >= 0; idx -= 1) {
    const entry = stack[idx].trim();
    if (entry && !entry.startsWith('@')) return entry;
  }
  return '';
}

function scanLiveBackdropDeclarations(source: string): BackdropDeclaration[] {
  const cleaned = blankSupportsConditions(stripCommentsPreserveLines(source));
  const results: BackdropDeclaration[] = [];
  const blockStack: string[] = [];

  let buffer = '';
  let bufferStartLine = 1;
  let line = 1;

  const inspectStatement = (raw: string, startLine: number) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const match = trimmed.match(/^((?:-webkit-)?backdrop-filter)\s*:\s*([\s\S]+)$/);
    if (!match) return;
    const value = match[2].replace(/\s+/g, ' ').trim().replace(/\s*!important$/, '');
    if (value === 'none' || value === 'var(--flint-backdrop-chrome)') return;

    const leadingOffset = raw.search(/\S/);
    const leadingNewlines = leadingOffset > 0 ? (raw.slice(0, leadingOffset).match(/\n/g)?.length ?? 0) : 0;
    results.push({
      line: startLine + leadingNewlines,
      property: match[1],
      value,
      selector: nearestNonAtSelector(blockStack),
    });
  };

  for (let idx = 0; idx < cleaned.length; idx += 1) {
    const ch = cleaned[idx];
    if (ch === '{') {
      blockStack.push(buffer.replace(/\s+/g, ' ').trim());
      buffer = '';
      bufferStartLine = line;
    } else if (ch === '}') {
      inspectStatement(buffer, bufferStartLine);
      blockStack.pop();
      buffer = '';
      bufferStartLine = line;
    } else if (ch === ';') {
      inspectStatement(buffer, bufferStartLine);
      buffer = '';
      bufferStartLine = line;
    } else {
      if (!buffer) bufferStartLine = line;
      buffer += ch;
    }
    if (ch === '\n') line += 1;
  }
  inspectStatement(buffer, bufferStartLine);
  return results;
}

function collectStyleFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === 'vendor' || entry === 'node_modules') continue;
      collectStyleFiles(full, out);
      continue;
    }
    if (!/\.(scss|css)$/.test(entry)) continue;
    if (/\.(test|spec)\./.test(entry)) continue;
    out.push(full);
  }
  return out;
}

describe('Flint Visual & Motion Constitution', () => {
  it('defines canonical radii, elevation, hairlines, 4 curves, 3 durations, backdrop tokens, and reduced-motion in constitution.scss', () => {
    const indexCss = readFileSync(INDEX_FILE, 'utf8');
    expect(indexCss).toMatch(/@use\s+['"]\.\/constitution\.scss['"];/);

    const constitution = readFileSync(CONSTITUTION_FILE, 'utf8');
    const requiredTokens = [
      '--flint-radius-xs',
      '--flint-radius-sm',
      '--flint-radius-md',
      '--flint-radius-lg',
      '--flint-radius-pill',
      '--flint-ease-snappy',
      '--flint-ease-spring',
      '--flint-ease-gentle',
      '--flint-ease-exit',
      '--flint-ease-arc',
      '--flint-dur-fast',
      '--flint-dur-mid',
      '--flint-dur-slow',
      '--flint-dur-panel',
      '--flint-backdrop-chrome',
      '--flint-backdrop-floating',
      '--flint-hairline',
      '--flint-hairline-elevated',
      '--flint-specular-top',
      '--flint-specular-subtle',
      '--flint-shadow-card',
      '--flint-shadow-composer',
      '--flint-shadow-floating',
    ];
    for (const token of requiredTokens) {
      expect(constitution, `constitution.scss must declare ${token}`).toContain(`${token}:`);
    }
    expect(constitution).toMatch(/--flint-backdrop-chrome:\s*none;/);
    expect(constitution).toContain('@media (prefers-reduced-motion: reduce)');
    expect(stripComments(constitution)).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it('prevents rogue cubic-bezier(), !important, hex literal, and rgb/rgba regressions', () => {
    const files = collectStyleFiles(SRC_ROOT);
    const rogueBezierFiles: Array<{ file: string; count: number }> = [];
    let rogueBezierTotal = 0;
    let importantTotal = 0;
    let hexTotal = 0;
    let rgbaTotal = 0;

    for (const file of files) {
      const code = stripComments(readFileSync(file, 'utf8'));
      const importantMatches = code.match(/!important\b/g);
      if (importantMatches) importantTotal += importantMatches.length;

      const hexMatches = code.match(/#[0-9a-fA-F]{3,8}\b/g);
      if (hexMatches) hexTotal += hexMatches.length;

      const rgbaMatches = code.match(/\brgba?\s*\(/g);
      if (rgbaMatches) rgbaTotal += rgbaMatches.length;

      if (resolve(file) !== CONSTITUTION_FILE) {
        const bezierMatches = code.match(/cubic-bezier\s*\(/g);
        if (bezierMatches) {
          rogueBezierTotal += bezierMatches.length;
          rogueBezierFiles.push({
            file: relative(SRC_ROOT, file).replace(/\\/g, '/'),
            count: bezierMatches.length,
          });
        }
      }
    }

    expect(
      rogueBezierTotal,
      `Rogue cubic-bezier() found outside constitution.scss: ${JSON.stringify(rogueBezierFiles)}`,
    ).toBeLessThanOrEqual(MAX_ROGUE_CUBIC_BEZIER);
    expect(importantTotal).toBeLessThanOrEqual(MAX_IMPORTANT_COUNT);
    expect(hexTotal).toBeLessThanOrEqual(MAX_HEX_LITERAL_COUNT);
    expect(rgbaTotal).toBeLessThanOrEqual(MAX_RGBA_LITERAL_COUNT);
  });

  it('enforces 165Hz backdrop-filter discipline (multiline scan, no hardcoded blur(), no chrome creep)', () => {
    const files = collectStyleFiles(SRC_ROOT);
    const violations: string[] = [];
    const chromeViolations: string[] = [];
    const liveByFile = new Map<string, BackdropDeclaration[]>();
    let liveBackdropLines = 0;

    for (const file of files) {
      const rel = relative(SRC_ROOT, file).replace(/\\/g, '/');
      const decls = scanLiveBackdropDeclarations(readFileSync(file, 'utf8'));
      liveByFile.set(rel, decls);

      for (const decl of decls) {
        liveBackdropLines += 1;
        const allowedExtra = ALLOWED_NON_FLINT_BACKDROP_TOKENS[rel];
        if (decl.value !== 'var(--flint-backdrop-floating)' && decl.value !== allowedExtra) {
          violations.push(`${rel}:${decl.line}: disallowed live backdrop-filter value "${decl.value}"`);
        }
      }
    }

    for (const rel of PERSISTENT_CHROME_FILES) {
      expect(liveByFile.has(rel), `Missing persistent chrome stylesheet: ${rel}`).toBe(true);
      const decls = liveByFile.get(rel) ?? [];
      const allowedSelectors = ALLOWED_TRANSIENT_OVERLAY_SELECTORS[rel] ?? [];
      for (const decl of decls) {
        if (!allowedSelectors.includes(decl.selector)) {
          chromeViolations.push(`${rel}:${decl.line} (${decl.selector || '<root>'}): ${decl.property}: ${decl.value}`);
        }
      }
    }

    expect(violations, `Disallowed backdrop-filter declarations:\n${violations.join('\n')}`).toEqual([]);
    expect(chromeViolations, `Persistent chrome stylesheets must keep live backdrop-filter count at 0:\n${chromeViolations.join('\n')}`).toEqual([]);
    expect(liveBackdropLines).toBeLessThanOrEqual(MAX_LIVE_BACKDROP_FILTER_LINES);
  });

  it('catches multiline and brace-terminated backdrop-filter declarations while ignoring comments and @supports', () => {
    const sample = [
      '/* backdrop-filter: blur(20px); */',
      '// -webkit-backdrop-filter: blur(20px);',
      '@supports ((-webkit-backdrop-filter: blur(1px)) or (backdrop-filter: blur(1px))) {',
      '  .chrome {',
      '    backdrop-filter: none;',
      '    -webkit-backdrop-filter: var(--flint-backdrop-chrome);',
      '  }',
      '  .multiline {',
      '    backdrop-filter:',
      '      blur(12px);',
      '  }',
      '  .no-semi {',
      '    -webkit-backdrop-filter:',
      '      blur(8px)',
      '  }',
      '}',
    ].join('\n');

    expect(scanLiveBackdropDeclarations(sample)).toEqual([
      { line: 9, property: 'backdrop-filter', value: 'blur(12px)', selector: '.multiline' },
      { line: 13, property: '-webkit-backdrop-filter', value: 'blur(8px)', selector: '.no-semi' },
    ]);
  });
});
