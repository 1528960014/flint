import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// ---- Main-stage typography contract (Lane D) ----
// Executable form of "the four highest-traffic stage sheets stay tokenized":
//   1. no half-pixel font sizes (sub-pixel sizes shimmer across DPI scales);
//   2. no raw `font-size: <N>px` — type must come from --openbitfun-type-*
//      tokens. Sanctioned icon/badge exceptions live in ALLOWED_BARE_PX
//      (multiset `file::declaration`) and may only shrink; the target is 0;
//   3. no 800/900 display weights — weight comes from --openbitfun-type-*-font-weight.
// Every failure message points at 文件:行号 and the token replacement.
// The ratchets below only decrease. NEVER add entries or raise the stock.

const SOURCE_ROOT = resolve(process.cwd(), 'src');

const MAIN_STAGE_SHEETS = [
  'app/scenes/personal-overview/home/VibeBarHome.scss',
  'app/scenes/super-agent/SuperAgentScene.scss',
  'features/collab-room/CollabRoomWorkspace.scss',
  'flow_chat/components/ChatInput.scss',
] as const;

// Ratchet, only decreases (target 0): multiset of `file::font-size: Npx` for
// sanctioned icon/badge stock. New bare px values must use
// var(--openbitfun-type-*) instead of being added here.
const ALLOWED_BARE_PX: readonly string[] = [];

const TOKEN_GUIDE =
  '改用 design-system 字号/字重 token var(--openbitfun-type-*)'
  + '（例如 --openbitfun-type-flow-control-font-size、--openbitfun-type-flow-support-font-size、'
  + '--openbitfun-type-label-sm-font-weight；定义见 design-system/packages/design-tokens）。';

interface Violation {
  file: string;
  line: number;
  text: string;
}

// Comment-stripping keeps line structure intact so reported line numbers stay
// real: block comments become blank columns, `// …` is dropped per line
// (skipping `://` inside url(...)).
function stripComments(source: string): string[] {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, block => block.replace(/[^\n]/g, ' '))
    .split(/\r?\n/)
    .map(line => line.replace(/(^|\s)(?<!:)\/\/.*$/, '$1'));
}

function collectViolations(sheet: string, pattern: RegExp): Violation[] {
  const file = resolve(SOURCE_ROOT, sheet);
  const lines = stripComments(readFileSync(file, 'utf8'));
  const found: Violation[] = [];
  lines.forEach((line, index) => {
    const match = line.match(pattern);
    if (!match) return;
    found.push({ file: sheet, line: index + 1, text: match[0].replace(/\s+/g, ' ').trim() });
  });
  return found;
}

function collectAllViolations(pattern: RegExp): Violation[] {
  return MAIN_STAGE_SHEETS.flatMap(sheet => collectViolations(sheet, pattern));
}

const format = (violations: Violation[]) =>
  violations.map(v => `  ${v.file}:${v.line}: ${v.text}`).join('\n');

// Half pixel: `14.5px`, `.5px` — any fractional px inside a font-size value.
const HALF_PX_FONT_SIZE = /\bfont-size\s*:[^;{}]*?(?:\d+)?\.\d+px\b/;
// Raw px: integer px directly as the font-size value (token or calc allowed).
const RAW_PX_FONT_SIZE = /\bfont-size\s*:\s*\d+px\b(?![\w.%-])/;
// Display weights 800/900 are reserved for display type tokens, not SCSS stock.
const HEAVY_FONT_WEIGHT = /\bfont-weight\s*:\s*(?:800|900)\b(?![\w.-])/;
const TYPE_TOKEN_USE = /--openbitfun-type-[\w-]+/;

const barePxKeys = (violations: Violation[]) =>
  violations.map(v => `${v.file}::${v.text}`);

function multisetSurplus(liveKeys: string[], frozenKeys: readonly string[]): string[] {
  const frozen = new Map<string, number>();
  for (const key of frozenKeys) frozen.set(key, (frozen.get(key) ?? 0) + 1);
  const surplus: string[] = [];
  for (const key of liveKeys) {
    const remaining = frozen.get(key) ?? 0;
    if (remaining > 0) frozen.set(key, remaining - 1);
    else surplus.push(key);
  }
  return surplus;
}

function multisetStale(liveKeys: string[], frozenKeys: readonly string[]): string[] {
  return multisetSurplus([...frozenKeys], liveKeys);
}

describe('main-stage typography stays tokenized', () => {
  it('bans half-pixel font sizes in the four main-stage sheets', () => {
    const violations = collectAllViolations(HALF_PX_FONT_SIZE);
    expect(
      violations,
      `发现半像素字号（DPI 缩放下发虚、跨平台渲染抖动）：\n${format(violations)}\n${TOKEN_GUIDE}半像素同样被禁，存量只减不增。`,
    ).toEqual([]);
  });

  it('bans new raw px font sizes (ratchet exceptions may only shrink, target 0)', () => {
    const violations = collectAllViolations(RAW_PX_FONT_SIZE);
    const live = barePxKeys(violations);
    const surplus = multisetSurplus(live, ALLOWED_BARE_PX);
    expect(
      surplus,
      `发现棘轮之外新增的裸 font-size: <N>px：\n${format(violations.filter(v => surplus.includes(`${v.file}::${v.text}`)))}\n${TOKEN_GUIDE}例外须冻结在测试内 ALLOWED_BARE_PX（只减不增，目标 0）。`,
    ).toEqual([]);
  });

  it('bans 800/900 display weights in the four main-stage sheets', () => {
    const violations = collectAllViolations(HEAVY_FONT_WEIGHT);
    expect(
      violations,
      `发现越阶字重 font-weight: 800/900：\n${format(violations)}\n${TOKEN_GUIDE}字重经 --openbitfun-type-*-font-weight token 表达，存量只减不增。`,
    ).toEqual([]);
  });

  it('keeps the ratchets honest and the sheets real', () => {
    // The four sheets must exist and stay genuinely tokenized, so renaming a
    // sheet or gutting it cannot silently bypass the contract above.
    for (const sheet of MAIN_STAGE_SHEETS) {
      const source = readFileSync(resolve(SOURCE_ROOT, sheet), 'utf8');
      const tokenUses = (source.match(new RegExp(TYPE_TOKEN_USE, 'g')) ?? []).length;
      expect(
        tokenUses,
        `${sheet} 中 --openbitfun-type-* 使用数为 0：文件被改名或清空会让上述字号禁令空转，主舞台必须保持 token 化。`,
      ).toBeGreaterThan(0);
    }
    // Ratchet hygiene: entries in ALLOWED_BARE_PX that no longer exist in the
    // sources must be removed, so cleaned debt cannot sneak back in.
    const stale = multisetStale(barePxKeys(collectAllViolations(RAW_PX_FONT_SIZE)), ALLOWED_BARE_PX);
    expect(
      stale,
      `棘轮可以收紧：以下 ALLOWED_BARE_PX 条目在源码中已消失，请从测试常量中删除对应行，防止已清理的债务回流：\n${stale.join('\n')}`,
    ).toEqual([]);
  });
});
