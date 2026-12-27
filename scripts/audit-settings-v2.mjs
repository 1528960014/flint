#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const SETTINGS_ROOT = path.join(ROOT, 'src/web-ui/src/app/scenes/settings');
const SCAN_DIRS = ['v2', 'catalog', 'hooks'].map((d) => path.join(SETTINGS_ROOT, d));
const MAX_TOP_LEVEL_ITEMS = 17;
const MAX_LINES = 350;

const RAW_COLOR_RE = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\s*\(/g;
const NATIVE_SELECT_RE = /<select\b/;

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(?:ts|tsx|scss)$/.test(entry.name) && !/\.test\./.test(entry.name)) out.push(full);
  }
  return out;
}

function stripComments(source, isScss) {
  let out = source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  out = out.replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length));
  if (isScss) return out;
  return out;
}

const errors = [];

// 1. Top-level nav items <= 15
const composerPath = path.join(SETTINGS_ROOT, 'catalog/pagesComposer.ts');
const composerText = fs.readFileSync(composerPath, 'utf8');
const segMatch = composerText.match(/export const segments\s*=\s*\[([\s\S]*?)\]\s*as const/);
if (!segMatch) {
  errors.push('Could not parse `segments` in catalog/pagesComposer.ts');
} else {
  const navItems = [...segMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  if (navItems.length === 0 || navItems.length > MAX_TOP_LEVEL_ITEMS) {
    errors.push(`Top-level settings nav items must be 1..=${MAX_TOP_LEVEL_ITEMS}, found ${navItems.length}: ${navItems.join(', ')}`);
  }
  console.log(`[settings:v2:audit] Top-level nav items: ${navItems.length} / ${MAX_TOP_LEVEL_ITEMS}`);
}

// 2 & 3. File line cap <= 350, zero raw color literals, zero native <select>
let scanned = 0;
for (const dir of SCAN_DIRS) {
  for (const file of walk(dir)) {
    scanned += 1;
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    const raw = fs.readFileSync(file, 'utf8');
    const lineCount = raw.split(/\r?\n/).length;
    if (lineCount > MAX_LINES) {
      errors.push(`${rel}: ${lineCount} lines exceeds max ${MAX_LINES}`);
    }
    const cleaned = stripComments(raw, file.endsWith('.scss'));
    const colorMatches = cleaned.match(RAW_COLOR_RE);
    if (colorMatches) {
      errors.push(`${rel}: raw color literal(s) found: ${[...new Set(colorMatches)].slice(0, 5).join(', ')}`);
    }
    if (!file.endsWith('.scss') && NATIVE_SELECT_RE.test(cleaned)) {
      errors.push(`${rel}: native <select> element is forbidden in Settings v2; use @openbitfun/ui Select/Combobox`);
    }
  }
}
console.log(`[settings:v2:audit] Scanned ${scanned} non-test files under settings/{v2,catalog,hooks}`);

// 4. Catalog route validity & non-empty search metadata
const pagesBlock = composerText.match(/const pages\s*=\s*\{([\s\S]*?)\}\s*as const/);
const validPageIds = new Set(pagesBlock ? [...pagesBlock[1].matchAll(/'([^']+)'\s*:/g)].map((m) => m[1]) : []);
const legacyFieldsText = fs.readFileSync(path.join(SETTINGS_ROOT, 'catalog/legacyFields.ts'), 'utf8');
const fieldMatches = [...legacyFieldsText.matchAll(/field\(\s*([^,]+),\s*'([^']+)',\s*'([^']*)',\s*\[([\s\S]*?)\]/g)];
const varMap = { models: 'ai.models', policy: 'ai.permissions', backup: 'data.backup' };
for (const match of fieldMatches) {
  const rawPage = match[1].trim().replace(/^'|'$/g, '');
  const pageId = varMap[rawPage] ?? rawPage;
  const rowId = match[2];
  const titleKey = match[3];
  const aliases = [...match[4].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  if (!validPageIds.has(pageId)) {
    errors.push(`catalog/legacyFields.ts: entry '${rowId}' points to unknown pageId '${pageId}'`);
  }
  if (!titleKey.trim() || aliases.length === 0) {
    errors.push(`catalog/legacyFields.ts: entry '${rowId}' is missing titleKey or search aliases`);
  }
}
console.log(`[settings:v2:audit] Verified ${fieldMatches.length} catalog legacyFields entries against ${validPageIds.size} valid pageIds`);

// 5. Anti-nesting: forbid legacy card/page components inside <SettingsRowGroup> in v2/
const LEGACY_TAG_RE = /<([A-Z]\w*(?:SettingsPage|SettingsSection|Section))\b/g;
const LEGACY_SHELL_RE = /<(?:ConfigPageSection|ConfigPageLayout|ConfigPageHeader|SettingsPage)\b/;
const IMPORT_RE = /import\s+(?:(\w+)(?:\s*,\s*\{([^}]+)\})?|\{([^}]+)\})\s+from\s+['"]([^'"]+)['"]/g;
const ROW_GROUP_BLOCK_RE = /<SettingsRowGroup\b[^>]*>([\s\S]*?)<\/SettingsRowGroup>/g;

function buildImportMap(source, filePath) {
  const map = new Map();
  for (const m of source.matchAll(IMPORT_RE)) {
    const specifier = m[4];
    if (!specifier.startsWith('.')) continue;
    const base = path.resolve(path.dirname(filePath), specifier);
    const candidates = [base, `${base}.tsx`, `${base}.ts`, path.join(base, 'index.tsx'), path.join(base, 'index.ts')];
    const resolved = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
    if (!resolved) continue;
    if (m[1]) map.set(m[1], resolved);
    const named = `${m[2] ?? ''},${m[3] ?? ''}`;
    for (const part of named.split(',')) {
      const cleaned = part.trim().replace(/^type\s+/, '');
      if (!cleaned) continue;
      const [orig, alias] = cleaned.split(/\s+as\s+/).map((s) => s.trim());
      map.set(alias || orig, resolved);
    }
  }
  return map;
}

const legacyShellCache = new Map();
function rendersLegacyShell(targetPath) {
  if (legacyShellCache.has(targetPath)) return legacyShellCache.get(targetPath);
  const text = stripComments(fs.readFileSync(targetPath, 'utf8'), false);
  const hasShell = LEGACY_SHELL_RE.test(text);
  legacyShellCache.set(targetPath, hasShell);
  return hasShell;
}

let nestingChecked = 0;
for (const file of walk(path.join(SETTINGS_ROOT, 'v2'))) {
  if (!file.endsWith('.tsx')) continue;
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  const cleaned = stripComments(fs.readFileSync(file, 'utf8'), false);
  const imports = buildImportMap(cleaned, file);
  for (const groupMatch of cleaned.matchAll(ROW_GROUP_BLOCK_RE)) {
    const body = groupMatch[1];
    for (const tagMatch of body.matchAll(LEGACY_TAG_RE)) {
      nestingChecked += 1;
      const tag = tagMatch[1];
      const target = imports.get(tag);
      if (!target || rendersLegacyShell(target)) {
        errors.push(`${rel}: <${tag} /> must not be wrapped inside <SettingsRowGroup> (renders card/page shell; use .sv-embedded instead)`);
      }
    }
  }
}
console.log(`[settings:v2:audit] Anti-nesting check inspected ${nestingChecked} embedded component tag(s) inside <SettingsRowGroup>`);

if (errors.length > 0) {
  console.error('\n[settings:v2:audit] FAIL:');
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}
console.log('[settings:v2:audit] PASS');
