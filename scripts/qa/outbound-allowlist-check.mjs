// Static outbound-endpoint gate.
//
// The product may only reach infrastructure the user selected (model provider,
// git remote, package registry) or a local service. It must not call a retired
// OpenBitFun deployment. This check scans executable first-party sources for
// concrete OpenBitFun hosts and accepts only explicit, documented allowlist
// entries. It is static evidence, not runtime proof: dynamic URLs built from
// user configuration cannot be resolved here.
//
// Usage:
//   node scripts/qa/outbound-allowlist-check.mjs [--json] [--root <dir>]
//     [--allowlist <file>] [--max-samples <n>]
//
// Exit 0 when no unallowlisted upstream endpoint is found, 1 otherwise.

import { readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const DEFAULT_ROOT = resolve(HERE, '..', '..', 'src');
const DEFAULT_ALLOWLIST = join(HERE, 'outbound-allowlist.json');

const SOURCE_EXTENSIONS = new Set(['.rs', '.ts', '.tsx', '.js', '.mjs', '.cjs', '.html']);
const SKIP_DIRECTORIES = new Set([
  '.git', 'node_modules', 'target', 'dist', 'build', 'coverage', 'generated',
  '__tests__', 'tests', 'test', 'fixtures', 'testdata', 'benches', 'examples',
]);
const SKIP_FILE = /(?:\.test|\.spec)\.[cm]?[jt]sx?$|(?:_tests?|_test)\.rs$|\.bundle\.[cm]?js$|\.min\.(?:js|css)$|\.map$/;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*|#(?!\[))/;
const UPSTREAM_HOST = /(?:^|\.)openbitfun\.com$/i;
const BARE_UPSTREAM = /\b(?:[a-z0-9-]+\.)*openbitfun\.com\b/gi;
const URL_LITERAL = /\bhttps?:\/\/[^\s"'`<>)\]}]+/gi;

function parseArgs(argv) {
  const options = {
    root: DEFAULT_ROOT,
    allowlist: DEFAULT_ALLOWLIST,
    json: false,
    maxSamples: 200,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') options.json = true;
    else if (arg === '--root') options.root = resolve(argv[++i] ?? '');
    else if (arg === '--allowlist') options.allowlist = resolve(argv[++i] ?? '');
    else if (arg === '--max-samples') options.maxSamples = Number(argv[++i] ?? 0) || options.maxSamples;
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/qa/outbound-allowlist-check.mjs [--json] [--root <dir>] [--allowlist <file>] [--max-samples <n>]');
      process.exit(0);
    } else {
      console.error(`outbound-allowlist: unknown argument ${arg}`);
      process.exit(2);
    }
  }
  return options;
}

function toPosix(path) {
  return path.split(sep).join('/');
}

/** Minimal glob: `*` stays inside one path segment, `**` crosses segments. */
function globToRegExp(glob) {
  let pattern = '';
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i];
    if (char === '*') {
      if (glob[i + 1] === '*') {
        pattern += '.*';
        i += 1;
      } else {
        pattern += '[^/]*';
      }
    } else if (char === '?') {
      pattern += '[^/]';
    } else {
      pattern += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${pattern}$`);
}

function validateAllowlist(entries, allowlistPath) {
  if (!Array.isArray(entries)) throw new Error(`${allowlistPath}: "allow" must be an array`);
  const errors = [];
  const normalized = [];
  for (const [index, entry] of entries.entries()) {
    const where = `${allowlistPath}: allow[${index}]`;
    if (!entry || typeof entry !== 'object') {
      errors.push(`${where}: entry must be an object`);
      continue;
    }
    if (typeof entry.reason !== 'string' || entry.reason.trim().length < 12) {
      errors.push(`${where}: a specific reason is required`);
    }
    if (typeof entry.host !== 'string' && typeof entry.token !== 'string') {
      errors.push(`${where}: host or token is required`);
    }
    if (typeof entry.host === 'string' && (!/^[a-z0-9.-]+$/i.test(entry.host) || entry.host.includes('*'))) {
      errors.push(`${where}: host must be one exact hostname without wildcards or scheme`);
    }
    if (typeof entry.token === 'string' && entry.token.length < 4) {
      errors.push(`${where}: token must be at least four characters`);
    }
    if (entry.files !== undefined && (!Array.isArray(entry.files) || entry.files.length === 0)) {
      errors.push(`${where}: files must be a non-empty array when present`);
    }
    normalized.push({
      id: typeof entry.id === 'string' ? entry.id : `allow-${index}`,
      host: typeof entry.host === 'string' ? entry.host.toLowerCase() : undefined,
      token: typeof entry.token === 'string' ? entry.token : undefined,
      files: entry.files?.map((file) => globToRegExp(toPosix(file))),
      reason: entry.reason ?? '',
    });
  }
  return { entries: normalized, errors };
}

async function loadAllowlist(path) {
  if (!existsSync(path)) {
    return { entries: [], errors: [`allowlist not found: ${path}`] };
  }
  let parsed;
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    return { entries: [], errors: [`allowlist is not valid JSON: ${path}: ${error.message}`] };
  }
  return validateAllowlist(parsed.allow, path);
}

async function collectSourceFiles(root) {
  const files = [];
  async function walk(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name)) continue;
        await walk(join(directory, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      if (SKIP_FILE.test(entry.name)) continue;
      if (!SOURCE_EXTENSIONS.has(extname(entry.name))) continue;
      files.push(join(directory, entry.name));
    }
  }
  await walk(root);
  return files.sort();
}

function hostFromUrl(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function isAllowed(entry, file, host, token) {
  if (entry.host !== undefined && entry.host !== host) return false;
  if (entry.token !== undefined && !token.includes(entry.token)) return false;
  if (entry.files && !entry.files.some((pattern) => pattern.test(file))) return false;
  return true;
}

/**
 * Hide top-level `#[cfg(test)]` modules. A test-only helper function is not a
 * module: masking it to the next column-zero brace would swallow production
 * code, so only an actual `mod ... {` after the attribute starts a masked range.
 * Rustfmt keeps the module's closing brace at its declaration indentation.
 */
function maskRustTestModules(source) {
  const lines = source.split('\n');
  let inTest = false;
  let moduleIndent = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (!inTest && lines[i].trim() === '#[cfg(test)]') {
      let next = i + 1;
      while (
        next < lines.length
        && (lines[next].trim() === ''
          || lines[next].trim().startsWith('//')
          || lines[next].trim().startsWith('#['))
      ) {
        next += 1;
      }
      const item = lines[next]?.trim() ?? '';
      if (!/^(?:pub(?:\([^)]*\))?\s+)?mod\s+[A-Za-z0-9_]+\s*\{/.test(item)) continue;
      inTest = true;
      moduleIndent = (lines[next].match(/^\s*/) ?? [''])[0].length;
      lines[i] = '';
      continue;
    }
    if (inTest) {
      const trimmed = lines[i].trim();
      const indent = (lines[i].match(/^\s*/) ?? [''])[0].length;
      const closesModule = trimmed === '}' && indent <= moduleIndent;
      lines[i] = '';
      if (closesModule) inTest = false;
    }
  }
  return lines.join('\n');
}

function scanFile(file, source, allowEntries) {
  const violations = [];
  const allowed = [];
  const lines = (file.endsWith('.rs') ? maskRustTestModules(source) : source).split('\n');
  for (const [index, line] of lines.entries()) {
    const lineNumber = index + 1;
    if (COMMENT_LINE.test(line)) continue;

    const tokens = [];
    for (const match of line.matchAll(URL_LITERAL)) {
      const host = hostFromUrl(match[0]);
      if (host && UPSTREAM_HOST.test(host)) {
        tokens.push({ token: match[0], host });
      }
    }
    for (const match of line.matchAll(BARE_UPSTREAM)) {
      if (!tokens.some((candidate) => candidate.token.includes(match[0]))) {
        tokens.push({ token: match[0], host: match[0].toLowerCase() });
      }
    }

    for (const candidate of tokens) {
      const matching = allowEntries.filter((entry) => isAllowed(entry, file, candidate.host, candidate.token));
      const record = { file, line: lineNumber, token: candidate.token, host: candidate.host };
      if (matching.length > 0) {
        allowed.push({ ...record, allow: matching.map((entry) => entry.id), reason: matching.map((entry) => entry.reason).join(' | ') });
      } else {
        violations.push(record);
      }
    }
  }
  return { violations, allowed };
}

function formatPlain(report, maxSamples) {
  const lines = [];
  if (report.errors.length > 0) {
    for (const error of report.errors) lines.push(`outbound-allowlist: error: ${error}`);
  }
  lines.push(
    `outbound-allowlist: scanned ${report.filesScanned} files under ${report.root}`,
  );
  lines.push(
    `outbound-allowlist: ${report.violations.length} unallowlisted upstream endpoint(s), ${report.allowed.length} allowed`,
  );
  for (const violation of report.violations.slice(0, maxSamples)) {
    lines.push(`  ${violation.file}:${violation.line}  ${violation.host}  ${violation.token}`);
  }
  if (report.violations.length > maxSamples) {
    lines.push(`  ... ${report.violations.length - maxSamples} more`);
  }
  for (const entry of report.allowed.slice(0, maxSamples)) {
    lines.push(`  allowed ${entry.file}:${entry.line}  ${entry.host}  [${entry.allow.join(',')}] ${entry.reason}`);
  }
  lines.push(`outbound-allowlist: ${report.violations.length === 0 && report.errors.length === 0 ? 'PASS' : 'FAIL'}`);
  return lines.join('\n');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const started = Date.now();
  const root = options.root;
  const allowlist = await loadAllowlist(options.allowlist);
  const files = await collectSourceFiles(root);
  const violations = [];
  const allowed = [];

  for (const file of files) {
    const relativeFile = toPosix(relative(root, file));
    const source = await readFile(file, 'utf8');
    const result = scanFile(relativeFile, source, allowlist.entries);
    violations.push(...result.violations);
    allowed.push(...result.allowed);
  }

  const report = {
    root,
    allowlist: options.allowlist,
    filesScanned: files.length,
    violations,
    allowed,
    errors: allowlist.errors,
    durationMs: Date.now() - started,
  };

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatPlain(report, options.maxSamples));
  }
  const failed = report.violations.length > 0 || report.errors.length > 0;
  process.exit(report.errors.length > 0 ? 2 : failed ? 1 : 0);
}

main().catch((error) => {
  console.error(`outbound-allowlist: internal error: ${error.stack ?? error.message}`);
  process.exit(2);
});
