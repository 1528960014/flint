import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const STYLES_DIR = fileURLToPath(new URL('.', import.meta.url));
const SRC_ROOT = resolve(STYLES_DIR, '../..');
const CONSTITUTION_FILE = resolve(STYLES_DIR, 'constitution.scss');
const INDEX_FILE = resolve(STYLES_DIR, 'index.scss');

const MAX_ROGUE_CUBIC_BEZIER = 0;
const MAX_IMPORTANT_COUNT = 475;
const MAX_HEX_LITERAL_COUNT = 445;

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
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
  it('defines canonical radii, elevation, hairlines, 4 curves, 3 durations, and reduced-motion in constitution.scss', () => {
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
    expect(constitution).toContain('@media (prefers-reduced-motion: reduce)');
    expect(stripComments(constitution)).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it('prevents rogue cubic-bezier(), !important, and hex literal regressions', () => {
    const files = collectStyleFiles(SRC_ROOT);
    const rogueBezierFiles: Array<{ file: string; count: number }> = [];
    let rogueBezierTotal = 0;
    let importantTotal = 0;
    let hexTotal = 0;

    for (const file of files) {
      const code = stripComments(readFileSync(file, 'utf8'));
      const importantMatches = code.match(/!important\b/g);
      if (importantMatches) importantTotal += importantMatches.length;

      const hexMatches = code.match(/#[0-9a-fA-F]{3,8}\b/g);
      if (hexMatches) hexTotal += hexMatches.length;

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
  });
});
