#!/usr/bin/env node

/**
 * Brand scan for user-visible surfaces.
 *
 * The product ships as Flint. OpenBitFun may remain in internal contracts
 * (types, environment variables, URI schemes, persisted paths, command ids,
 * external service names), but it must not leak into prompts, skills, tool
 * descriptions, locale values, window titles, or capability catalog copy.
 *
 * Every allowance is explicit in scripts/qa/brand-allowlist.json with a
 * reason. A new user-visible occurrence should be removed, not allowlisted.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '../..');
const ALLOWLIST_PATH = 'scripts/qa/brand-allowlist.json';
const TOKEN_PATTERN = /OpenBitFun|OPENBITFUN|openbitfun/g;
const TEXT_EXTENSIONS = new Set([
  '.css',
  '.html',
  '.js',
  '.json',
  '.md',
  '.mjs',
  '.py',
  '.rs',
  '.toml',
  '.ts',
  '.tsx',
  '.txt',
  '.yaml',
  '.yml',
]);
const SKIP_DIRS = new Set(['.git', 'build', 'coverage', 'dist', 'node_modules', 'target']);

const SCOPES = [
  {
    id: 'prompts',
    roots: ['src/crates/assembly/agent-content/prompts'],
    extensions: new Set(['.md']),
  },
  {
    id: 'cli-prompts',
    roots: ['src/apps/cli/prompts', 'src/apps/cli/src/prompts.rs'],
    extensions: new Set(['.md', '.rs']),
    rustStrings: true,
  },
  {
    id: 'builtin-skills',
    roots: ['src/crates/assembly/core/builtin_skills'],
    extensions: TEXT_EXTENSIONS,
    jsonValues: true,
  },
  {
    id: 'tool-descriptions',
    roots: ['src/crates/assembly/core/src/agentic/tools'],
    extensions: new Set(['.rs']),
    rustStrings: true,
    skipRustTests: true,
  },
  {
    id: 'web-ui-locales',
    roots: ['src/web-ui/src/locales'],
    extensions: new Set(['.json']),
    jsonValues: true,
  },
  {
    id: 'desktop-titles',
    roots: ['src/apps/desktop/src'],
    extensions: new Set(['.rs']),
    titleLines: true,
  },
  {
    id: 'interactive-catalog',
    roots: ['src/shared/interactive-capabilities/catalog.json'],
    extensions: new Set(['.json']),
    jsonValues: true,
  },
];

function parseArgs(argv) {
  const options = {
    root: DEFAULT_ROOT,
    json: false,
    allowlist: null,
    maxSamples: 8,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--root') options.root = path.resolve(argv[++index]);
    else if (arg === '--allowlist') options.allowlist = path.resolve(argv[++index]);
    else if (arg === '--max-samples') options.maxSamples = Math.max(1, Number(argv[++index]) || 8);
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

function usage() {
  console.log(`Usage: node scripts/qa/brand-scan.mjs [--json] [--root <dir>] [--allowlist <file>] [--max-samples <n>]

Scans user-visible surfaces for the retired OpenBitFun product name. Internal
contracts must be listed with a reason in scripts/qa/brand-allowlist.json.

Exit 0 when no user-visible occurrences remain, 1 otherwise.`);
}

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function listFiles(root, relativePath, extensions, output = []) {
  const absolute = path.join(root, relativePath);
  if (!existsSync(absolute)) return output;
  let entries;
  try {
    entries = readdirSync(absolute, { withFileTypes: true });
  } catch {
    if (extensions.has(path.posix.extname(relativePath))) output.push(toPosix(relativePath));
    return output;
  }
  for (const entry of entries) {
    const relative = toPosix(path.posix.join(relativePath, entry.name));
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) listFiles(root, relative, extensions, output);
      continue;
    }
    if (!entry.isFile()) continue;
    if (extensions.has(path.posix.extname(entry.name))) output.push(relative);
  }
  return output;
}

function lineAt(text, index) {
  let line = 1;
  for (let cursor = 0; cursor < index && cursor < text.length; cursor += 1) {
    if (text.charCodeAt(cursor) === 10) line += 1;
  }
  return line;
}

function loadAllowlist(root, explicitPath) {
  const allowlistPath = explicitPath ?? path.join(root, ALLOWLIST_PATH);
  if (!existsSync(allowlistPath)) {
    return { rules: [], errors: [`allowlist missing: ${toPosix(path.relative(root, allowlistPath))}`] };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(allowlistPath, 'utf8'));
  } catch (error) {
    return { rules: [], errors: [`allowlist is not valid JSON: ${error.message}`] };
  }
  if (!parsed || !Array.isArray(parsed.allow)) {
    return { rules: [], errors: ['allowlist must be an object with an "allow" array'] };
  }
  const errors = [];
  const rules = [];
  for (const [index, entry] of parsed.allow.entries()) {
    if (!entry || typeof entry.id !== 'string' || !entry.id.trim()) {
      errors.push(`allow[${index}] has no id`);
      continue;
    }
    if (typeof entry.pattern !== 'string' || !entry.pattern.trim()) {
      errors.push(`allow[${index}] (${entry.id}) has no pattern`);
      continue;
    }
    if (typeof entry.reason !== 'string' || entry.reason.trim().length < 10) {
      errors.push(`allow[${index}] (${entry.id}) needs a reason of at least 10 characters`);
      continue;
    }
    try {
      const regex = new RegExp(entry.pattern, 'giu');
      rules.push({ id: entry.id.trim(), reason: entry.reason.trim(), regex });
    } catch (error) {
      errors.push(`allow[${index}] (${entry.id}) is not a valid regular expression: ${error.message}`);
    }
  }
  return { rules, errors };
}

function coveredByAllowlist(text, index, length, rules) {
  for (const rule of rules) {
    rule.regex.lastIndex = 0;
    for (const match of text.matchAll(rule.regex)) {
      if (match.index <= index && index + length <= match.index + match[0].length) return rule;
    }
  }
  return null;
}

function findViolations(text, rules, context) {
  const violations = [];
  TOKEN_PATTERN.lastIndex = 0;
  for (const match of text.matchAll(TOKEN_PATTERN)) {
    if (coveredByAllowlist(text, match.index, match[0].length, rules)) continue;
    const start = Math.max(0, match.index - 48);
    const end = Math.min(text.length, match.index + match[0].length + 48);
    violations.push({
      ...context,
      column: match.index + 1,
      token: match[0],
      excerpt: text.slice(start, end).replace(/\s+/g, ' ').trim(),
    });
  }
  return violations;
}

function scanLines(source, file, scope, rules) {
  const violations = [];
  let line = 1;
  for (const text of source.split(/\r?\n/)) {
    if (TOKEN_PATTERN.test(text)) {
      TOKEN_PATTERN.lastIndex = 0;
      violations.push(...findViolations(text, rules, { scope, file, line }));
    }
    TOKEN_PATTERN.lastIndex = 0;
    line += 1;
  }
  return violations;
}

function scanJsonValues(source, file, scope, rules) {
  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    return {
      violations: [],
      errors: [`${file}: invalid JSON: ${error.message}`],
    };
  }
  const violations = [];
  const walk = (value, keyPath) => {
    if (typeof value === 'string') {
      const line = lineAt(source, Math.max(0, source.indexOf(value)));
      violations.push(...findViolations(value, rules, { scope, file, line, path: keyPath }));
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${keyPath}[${index}]`));
      return;
    }
    if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) walk(item, keyPath ? `${keyPath}.${key}` : key);
    }
  };
  walk(parsed, '');
  return { violations, errors: [] };
}

/** Extract Rust string literals, including raw and byte-string variants. */
function rustStringLiterals(source) {
  const literals = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === '/' && source[index + 1] === '/') {
      const end = source.indexOf('\n', index);
      index = end === -1 ? source.length : end + 1;
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }
    const rawMatch = /^(?:br|r)(#*)"/.exec(source.slice(index));
    if (rawMatch) {
      const terminator = `"${rawMatch[1]}`;
      const contentStart = index + rawMatch[0].length;
      const contentEnd = source.indexOf(terminator, contentStart);
      if (contentEnd === -1) break;
      literals.push({
        content: source.slice(contentStart, contentEnd),
        line: lineAt(source, contentStart),
      });
      index = contentEnd + terminator.length;
      continue;
    }
    if (char === '"') {
      const start = index + 1;
      index += 1;
      while (index < source.length) {
        if (source[index] === '\\') index += 2;
        else if (source[index] === '"') break;
        else index += 1;
      }
      literals.push({ content: source.slice(start, index), line: lineAt(source, start) });
      if (index < source.length) index += 1;
      continue;
    }
    index += 1;
  }
  return literals;
}

function stripRustTests(source) {
  const testStart = source.search(/#\[cfg\(test\)\]/);
  return testStart === -1 ? source : source.slice(0, testStart);
}

function scanRustStrings(source, file, scope, rules, skipTests) {
  const body = skipTests ? stripRustTests(source) : source;
  const violations = [];
  for (const literal of rustStringLiterals(body)) {
    if (!TOKEN_PATTERN.test(literal.content)) {
      TOKEN_PATTERN.lastIndex = 0;
      continue;
    }
    TOKEN_PATTERN.lastIndex = 0;
    violations.push(
      ...findViolations(literal.content, rules, { scope, file, line: literal.line }),
    );
  }
  return violations;
}

function scanTitleLines(source, file, scope, rules) {
  const violations = [];
  let line = 1;
  for (const text of source.split(/\r?\n/)) {
    if (/(?:title|app_name|product_name|window_title)/i.test(text) && TOKEN_PATTERN.test(text)) {
      TOKEN_PATTERN.lastIndex = 0;
      const literals = rustStringLiterals(text);
      if (literals.length === 0) {
        violations.push(...findViolations(text, rules, { scope, file, line }));
      } else {
        for (const literal of literals) {
          violations.push(...findViolations(literal.content, rules, { scope, file, line }));
        }
      }
    }
    TOKEN_PATTERN.lastIndex = 0;
    line += 1;
  }
  return violations;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return;
  }
  const root = options.root;
  const { rules, errors: allowlistErrors } = loadAllowlist(root, options.allowlist);
  const errors = [...allowlistErrors];
  const violations = [];
  const scopeCounts = {};

  for (const scope of SCOPES) {
    const files = new Set();
    for (const relative of scope.roots) {
      for (const file of listFiles(root, relative, scope.extensions)) files.add(file);
    }
    let count = 0;
    for (const file of [...files].sort()) {
      const source = readFileSync(path.join(root, file), 'utf8');
      let found = [];
      if (scope.jsonValues && file.endsWith('.json')) {
        const json = scanJsonValues(source, file, scope.id, rules);
        errors.push(...json.errors);
        found = json.violations;
      } else if (scope.rustStrings && file.endsWith('.rs')) {
        found = scanRustStrings(source, file, scope.id, rules, scope.skipRustTests);
      } else if (scope.titleLines && file.endsWith('.rs')) {
        found = scanTitleLines(source, file, scope.id, rules);
      } else {
        found = scanLines(source, file, scope.id, rules);
      }
      count += found.length;
      violations.push(...found);
    }
    scopeCounts[scope.id] = { files: files.size, violations: count };
  }

  const byScope = {};
  for (const violation of violations) {
    byScope[violation.scope] ??= [];
    byScope[violation.scope].push(violation);
  }

  const report = {
    scannedScopes: scopeCounts,
    totalViolations: violations.length,
    allowlistRules: rules.length,
    allowlistErrors,
    byScope: Object.fromEntries(
      Object.entries(byScope).map(([scope, list]) => [
        scope,
        { count: list.length, samples: list.slice(0, options.maxSamples) },
      ]),
    ),
  };

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('Brand scan: user-visible OpenBitFun occurrences must be zero.');
    for (const scope of SCOPES) {
      const counts = scopeCounts[scope.id];
      const status = counts.violations === 0 ? 'PASS' : 'FAIL';
      console.log(`  ${status} ${scope.id}: ${counts.violations} violation(s) across ${counts.files} file(s)`);
    }
    for (const [scope, list] of Object.entries(byScope)) {
      console.log(`\n${scope}:`);
      for (const sample of list.slice(0, options.maxSamples)) {
        console.log(`  ${sample.file}:${sample.line} ${sample.excerpt}`);
      }
      if (list.length > options.maxSamples) {
        console.log(`  ... ${list.length - options.maxSamples} more`);
      }
    }
    console.log(`\nAllowlist rules: ${rules.length}`);
    if (allowlistErrors.length) {
      console.log('Allowlist errors:');
      for (const error of allowlistErrors) console.log(`  - ${error}`);
    }
  }

  if (allowlistErrors.length || errors.length || violations.length) {
    process.exitCode = 1;
  }
}

main();
