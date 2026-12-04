#!/usr/bin/env node
/**
 * Flint S0 IPC contract check.
 *
 * Compares the Tauri commands registered by `generate_handler!` against the
 * commands the production Web UI invokes. The check is intentionally static:
 * Rust is never compiled, and the Web UI is never bundled.
 *
 * Two failure directions:
 *   1. registered-not-invoked: a command exists in the handler table but no
 *      production frontend call site can ever invoke it (dead registration).
 *   2. invoked-not-registered: the frontend invokes a command that is not in
 *      any handler table (runtime "command not found").
 *
 * Dynamic call sites such as `api.invoke(commandName, args)` cannot be resolved
 * statically. They are counted and reported, not treated as violations. Command
 * maps (`*_COMMANDS`) are resolved because the repo uses them as the only
 * indirection for several feature areas.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '../..');
const FRONTEND_ROOT = 'src/web-ui/src';
const GENERATED_FRONTEND_DIR = 'src/web-ui/src/infrastructure/api/generated/';
const ALLOWLIST_PATH = 'scripts/qa/ipc-allowlist.json';

const SKIP_DIRS = new Set([
  '.git',
  'build',
  'coverage',
  'dist',
  'node_modules',
  'target',
]);

const FRONTEND_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx']);
const TEST_PATH_PATTERN = /(?:^|\/)(?:__tests__|__mocks__)\/|\.(?:test|spec)\.[^.]+$/;

function parseArgs(argv) {
  const options = {
    root: DEFAULT_ROOT,
    json: false,
    help: false,
    allowlist: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--root') options.root = path.resolve(argv[++index]);
    else if (arg === '--allowlist') options.allowlist = path.resolve(argv[++index]);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function usage() {
  console.log(`Usage: node scripts/qa/ipc-dangling-check.mjs [--json] [--root <dir>] [--allowlist <file>]

Exit code 0 when registered and invoked command sets agree (after allowlist),
1 when an unallowlisted dangling registration or unresolved invocation exists.
`);
}

function toPosix(file) {
  return file.replace(/\\/g, '/');
}

function listFiles(root, relativeDir, predicate, output = []) {
  const absoluteDir = path.join(root, relativeDir);
  if (!existsSync(absoluteDir)) return output;
  for (const entry of readdirSync(absoluteDir, { withFileTypes: true })) {
    const relative = toPosix(path.posix.join(relativeDir, entry.name));
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      listFiles(root, relative, predicate, output);
      continue;
    }
    if (!entry.isFile()) continue;
    if (predicate(relative)) output.push(relative);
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

function splitTopLevel(text, separator) {
  const parts = [];
  let start = 0;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (char === separator && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * Replace Rust comments with spaces, preserving string contents and newlines.
 * When `maskStrings` is true, string and character literal contents are blanked
 * too so macros quoted inside test fixtures are not mistaken for code.
 */
function stripRustComments(source, maskStrings = false) {
  const output = source.split('');
  let index = 0;
  const blank = (from, to) => {
    for (let cursor = from; cursor < to; cursor += 1) {
      if (output[cursor] !== '\n' && output[cursor] !== '\r') output[cursor] = ' ';
    }
  };
  const rawStringStart = (at) => {
    let cursor = at;
    if (source.startsWith('br', cursor) || source.startsWith('cr', cursor)) cursor += 2;
    else if (source[cursor] === 'r') cursor += 1;
    else return null;
    if (source[cursor] !== '"' && source[cursor] !== '#') return null;
    let hashes = 0;
    while (source[cursor] === '#') {
      hashes += 1;
      cursor += 1;
    }
    if (source[cursor] !== '"') return null;
    return { start: at, contentStart: cursor + 1, hashes };
  };
  const normalStringStart = (at) => {
    if (source[at] === '"') return { start: at, contentStart: at + 1 };
    if (source[at] === 'b' && source[at + 1] === '"') return { start: at, contentStart: at + 2 };
    return null;
  };
  while (index < source.length) {
    if (source.startsWith('//', index)) {
      const end = source.indexOf('\n', index);
      const stop = end === -1 ? source.length : end;
      blank(index, stop);
      index = stop;
      continue;
    }
    if (source.startsWith('/*', index)) {
      const start = index;
      let depth = 1;
      index += 2;
      while (index < source.length && depth > 0) {
        if (source.startsWith('/*', index)) {
          depth += 1;
          index += 2;
        } else if (source.startsWith('*/', index)) {
          depth -= 1;
          index += 2;
        } else {
          index += 1;
        }
      }
      blank(start, index);
      continue;
    }
    const raw = rawStringStart(index);
    if (raw) {
      const terminator = `"${'#'.repeat(raw.hashes)}`;
      const end = source.indexOf(terminator, raw.contentStart);
      const literalEnd = end === -1 ? source.length : end + terminator.length;
      if (maskStrings) blank(index, literalEnd);
      index = literalEnd;
      continue;
    }
    const normal = normalStringStart(index);
    if (normal) {
      const literalStart = index;
      index = normal.contentStart;
      while (index < source.length) {
        if (source[index] === '\\') {
          index += 2;
          continue;
        }
        if (source[index] === '"') {
          index += 1;
          break;
        }
        index += 1;
      }
      if (maskStrings) blank(literalStart, index);
      continue;
    }
    if (source[index] === "'") {
      const charLiteral = source.slice(index).match(/^'(?:\\.[^']*|[^'\\])'/s);
      const literalLength = charLiteral ? charLiteral[0].length : 1;
      if (maskStrings) blank(index, index + literalLength);
      index += literalLength;
      continue;
    }
    index += 1;
  }
  return output.join('');
}

function extractRustStrings(source) {
  const strings = [];
  let index = 0;
  const readNormal = (start, contentStart) => {
    let cursor = contentStart;
    let value = '';
    while (cursor < source.length) {
      if (source[cursor] === '\\') {
        value += source.slice(cursor, cursor + 2);
        cursor += 2;
        continue;
      }
      if (source[cursor] === '"') {
        strings.push({ value, line: lineAt(source, start) });
        return cursor + 1;
      }
      value += source[cursor];
      cursor += 1;
    }
    return cursor;
  };
  while (index < source.length) {
    if (source.startsWith('//', index)) {
      const end = source.indexOf('\n', index);
      index = end === -1 ? source.length : end;
      continue;
    }
    if (source.startsWith('/*', index)) {
      let depth = 1;
      index += 2;
      while (index < source.length && depth > 0) {
        if (source.startsWith('/*', index)) {
          depth += 1;
          index += 2;
        } else if (source.startsWith('*/', index)) {
          depth -= 1;
          index += 2;
        } else {
          index += 1;
        }
      }
      continue;
    }
    let rawCursor = index;
    let rawKind = false;
    if (source.startsWith('br', rawCursor) || source.startsWith('cr', rawCursor)) {
      rawCursor += 2;
      rawKind = true;
    } else if (source[rawCursor] === 'r') {
      rawCursor += 1;
      rawKind = true;
    } else if (source[rawCursor] === 'b' && (source[rawCursor + 1] === '"' || source[rawCursor + 1] === 'r')) {
      rawCursor += 1;
      rawKind = source[rawCursor] === 'r';
      if (!rawKind) {
        index = readNormal(index, rawCursor + 1);
        continue;
      }
    }
    if (rawKind) {
      let hashes = 0;
      while (source[rawCursor] === '#') {
        hashes += 1;
        rawCursor += 1;
      }
      if (source[rawCursor] === '"') {
        const contentStart = rawCursor + 1;
        const terminator = `"${'#'.repeat(hashes)}`;
        const end = source.indexOf(terminator, contentStart);
        const stop = end === -1 ? source.length : end;
        strings.push({ value: source.slice(contentStart, stop), line: lineAt(source, index) });
        index = end === -1 ? source.length : end + terminator.length;
        continue;
      }
    }
    if (source[index] === '"') {
      index = readNormal(index, index + 1);
      continue;
    }
    if (source[index] === 'b' && source[index + 1] === '"') {
      index = readNormal(index, index + 2);
      continue;
    }
    if (source[index] === "'") {
      const charLiteral = source.slice(index).match(/^'(?:\\.[^']*|[^'\\])'/s);
      index += charLiteral ? charLiteral[0].length : 1;
      continue;
    }
    index += 1;
  }
  return strings;
}

/** Strip TS/JS comments, preserving strings/templates and newlines. */
function stripTsComments(source) {
  const output = source.split('');
  let index = 0;
  const blank = (from, to) => {
    for (let cursor = from; cursor < to; cursor += 1) {
      if (output[cursor] !== '\n' && output[cursor] !== '\r') output[cursor] = ' ';
    }
  };
  const skipString = (quote) => {
    index += 1;
    while (index < source.length) {
      if (source[index] === '\\') {
        index += 2;
        continue;
      }
      if (source[index] === quote) {
        index += 1;
        return;
      }
      index += 1;
    }
  };
  while (index < source.length) {
    if (source.startsWith('//', index)) {
      const end = source.indexOf('\n', index);
      const stop = end === -1 ? source.length : end;
      blank(index, stop);
      index = stop;
      continue;
    }
    if (source.startsWith('/*', index)) {
      const start = index;
      const end = source.indexOf('*/', index + 2);
      index = end === -1 ? source.length : end + 2;
      blank(start, index);
      continue;
    }
    if (source[index] === '"' || source[index] === "'" || source[index] === '`') {
      skipString(source[index]);
      continue;
    }
    index += 1;
  }
  return output.join('');
}

/** `/` begins a regex literal only where an expression may start. */
function isRegexStart(source, index) {
  let previous = index - 1;
  while (previous >= 0 && /\s/.test(source[previous])) previous -= 1;
  if (previous < 0) return true;
  const char = source[previous];
  if ('([{=,:;!&|?+-*%^~<>'.includes(char)) return true;
  if (char === ')' || char === ']' || char === '}') return false;
  if (/[\w$]/.test(char)) {
    let start = previous;
    while (start >= 0 && /[\w$]/.test(source[start])) start -= 1;
    const word = source.slice(start + 1, previous + 1);
    return new Set([
      'return', 'case', 'typeof', 'delete', 'void', 'instanceof', 'in',
      'of', 'yield', 'await', 'else', 'do', 'new', 'throw',
    ]).has(word);
  }
  return false;
}

/** Mask comments, string/template contents, and regex bodies with spaces, preserving offsets. */
function maskTsAll(source) {
  const output = source.split('');
  let index = 0;
  const blank = (from, to) => {
    for (let cursor = from; cursor < to; cursor += 1) {
      if (output[cursor] !== '\n' && output[cursor] !== '\r') output[cursor] = ' ';
    }
  };
  while (index < source.length) {
    if (source.startsWith('//', index)) {
      const end = source.indexOf('\n', index);
      const stop = end === -1 ? source.length : end;
      blank(index, stop);
      index = stop;
      continue;
    }
    if (source.startsWith('/*', index)) {
      const start = index;
      const end = source.indexOf('*/', index + 2);
      index = end === -1 ? source.length : end + 2;
      blank(start, index);
      continue;
    }
    if (source[index] === '/' && isRegexStart(source, index)) {
      const start = index;
      index += 1;
      let inClass = false;
      while (index < source.length) {
        if (source[index] === '\\') {
          index += 2;
          continue;
        }
        if (source[index] === '[') inClass = true;
        else if (source[index] === ']') inClass = false;
        else if (source[index] === '/' && !inClass) break;
        else if (source[index] === '\n') break;
        index += 1;
      }
      if (source[index] === '/') index += 1;
      while (index < source.length && /[a-z]/i.test(source[index])) index += 1;
      blank(start, index);
      continue;
    }
    if (source[index] === '"' || source[index] === "'" || source[index] === '`') {
      const quote = source[index];
      const contentStart = index + 1;
      index += 1;
      while (index < source.length) {
        if (source[index] === '\\') {
          index += 2;
          continue;
        }
        if (source[index] === quote) {
          break;
        }
        index += 1;
      }
      // Keep the delimiters so callers can recover literal offsets, but blank
      // the contents so brackets/commas inside strings do not affect parsing.
      blank(contentStart, Math.min(index, source.length));
      if (index < source.length) index += 1;
      continue;
    }
    index += 1;
  }
  return output.join('');
}

function collectCommandAliases(source) {
  const aliases = new Map();
  const pattern = /\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*(['"])([^'"\n]+)\2/g;
  for (const match of source.matchAll(pattern)) {
    if (!/(?:COMMAND|CMD)/i.test(match[1])) continue;
    if (!commandShaped(match[3])) continue;
    if (!aliases.has(match[1])) aliases.set(match[1], match[3]);
  }
  return aliases;
}

/** Template literals can carry executable bridge scripts (inspector/webdriver). */
function collectTemplateContents(source) {
  const templates = [];
  let index = 0;
  while (index < source.length) {
    if (source.startsWith('//', index)) {
      const end = source.indexOf('\n', index);
      index = end === -1 ? source.length : end + 1;
      continue;
    }
    if (source.startsWith('/*', index)) {
      const end = source.indexOf('*/', index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }
    if (source[index] === '/' && isRegexStart(source, index)) {
      index += 1;
      let inClass = false;
      while (index < source.length) {
        if (source[index] === '\\') index += 2;
        else if (source[index] === '[') { inClass = true; index += 1; }
        else if (source[index] === ']') { inClass = false; index += 1; }
        else if (source[index] === '/' && !inClass) { index += 1; break; }
        else index += 1;
      }
      continue;
    }
    if (source[index] === '"' || source[index] === "'") {
      const quote = source[index];
      index += 1;
      while (index < source.length) {
        if (source[index] === '\\') index += 2;
        else if (source[index] === quote) { index += 1; break; }
        else index += 1;
      }
      continue;
    }
    if (source[index] === '`') {
      const start = index;
      index += 1;
      while (index < source.length) {
        if (source[index] === '\\') index += 2;
        else if (source[index] === '`') break;
        else index += 1;
      }
      templates.push({ content: source.slice(start + 1, index), line: lineAt(source, start) });
      if (index < source.length) index += 1;
      continue;
    }
    index += 1;
  }
  return templates;
}

function findMatching(text, start, openChar, closeChar) {
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    if (text[index] === openChar) depth += 1;
    else if (text[index] === closeChar) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function parseRegistrations(root) {
  const files = listFiles(root, 'src', (file) => file.endsWith('.rs'));
  const registrations = [];
  const sites = [];
  for (const file of files) {
    const source = readFileSync(path.join(root, file), 'utf8');
    const masked = stripRustComments(source, true);
    const pattern = /generate_handler!\s*\[/g;
    for (const match of masked.matchAll(pattern)) {
      const bracketStart = match.index + match[0].length - 1;
      const bracketEnd = findMatching(masked, bracketStart, '[', ']');
      if (bracketEnd === -1) {
        sites.push({ file, line: lineAt(source, match.index), error: 'unterminated generate_handler! list' });
        continue;
      }
      const bodyStart = bracketStart + 1;
      const body = masked.slice(bodyStart, bracketEnd);
      const entries = splitTopLevel(body, ',');
      let cursor = bodyStart;
      for (const rawEntry of entries) {
        const entryOffset = body.indexOf(rawEntry, cursor - bodyStart);
        cursor = bodyStart + entryOffset + rawEntry.length + 1;
        const entry = rawEntry.replace(/^\s*(?:#!?\[[^\]]*\]\s*)*/, '').trim();
        if (!entry) continue;
        const name = entry.split('::').pop().trim().replace(/,$/, '');
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
          sites.push({ file, line: lineAt(source, bodyStart + entryOffset), error: `unparsed handler entry: ${entry}` });
          continue;
        }
        registrations.push({ name, file, line: lineAt(source, bodyStart + entryOffset) });
      }
      sites.push({ file, line: lineAt(source, match.index), entries: entries.length });
    }
  }
  return { registrations, sites };
}

function parseCommandDeclarations(root) {
  const files = listFiles(root, 'src', (file) => file.endsWith('.rs'));
  const declarations = [];
  for (const file of files) {
    const source = readFileSync(path.join(root, file), 'utf8');
    const masked = stripRustComments(source);
    const pattern = /#\[tauri::command(?:\s*\([^)]*\))?\]/g;
    for (const match of masked.matchAll(pattern)) {
      const after = masked.slice(match.index + match[0].length, match.index + match[0].length + 1200);
      const modifiers = after.match(
        /^\s*(?:(?:#!?\[[^\]]*\]|pub(?:\([^)]*\))?|async|unsafe|const|extern(?:\s+"[^"]*")?)\s*)*fn\s+([A-Za-z_][A-Za-z0-9_]*)/,
      );
      if (!modifiers) continue;
      declarations.push({
        name: modifiers[1],
        file,
        line: lineAt(source, match.index + match[0].length + after.indexOf(modifiers[1])),
      });
    }
  }
  return declarations;
}

function literalAt(text, index) {
  const quote = text[index];
  if (quote !== '"' && quote !== "'" && quote !== '`') return null;
  let cursor = index + 1;
  let value = '';
  while (cursor < text.length) {
    if (text[cursor] === '\\') {
      value += text.slice(cursor, cursor + 2);
      cursor += 2;
      continue;
    }
    if (text[cursor] === quote) {
      return { value, start: index, end: cursor + 1, dynamic: quote === '`' && value.includes('${') };
    }
    if (text[cursor] === '\n') return null;
    value += text[cursor];
    cursor += 1;
  }
  return null;
}

function commandShaped(value, { requireUnderscore = false } = {}) {
  if (!value || /\s/.test(value)) return false;
  if (value.startsWith('plugin:')) return true;
  if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(value)) return false;
  if (requireUnderscore) return value.includes('_');
  return true;
}

function record(map, name, detail) {
  const existing = map.get(name);
  if (existing) {
    existing.count += 1;
    return;
  }
  map.set(name, { name, count: 1, ...detail });
}

function findGenericEnd(text, start) {
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (char === '<') depth += 1;
    else if (char === '>' && text[index - 1] !== '=') {
      depth -= 1;
      if (depth === 0) return index;
    } else if ((char === ';' || char === ')') && depth === 0) {
      return -1;
    }
  }
  return -1;
}

function parseInvokeArguments(masked, source, parenStart, restrictToFirstArg) {
  const parenEnd = findMatching(masked, parenStart, '(', ')');
  if (parenEnd === -1) return null;
  const args = splitTopLevel(masked.slice(parenStart + 1, parenEnd), ',');
  const literals = [];
  const identifiers = [];
  let argCursor = parenStart + 1;
  for (const [argIndex, arg] of args.entries()) {
    if (restrictToFirstArg && argIndex > 0) break;
    const offset = masked.indexOf(arg, argCursor);
    argCursor = offset + arg.length + 1;
    const trimmedStart = arg.search(/\S/);
    if (trimmedStart === -1) continue;
    const absolute = offset + trimmedStart;
    const literal = literalAt(source, absolute);
    if (!literal) {
      const identifier = arg.trim();
      if (/^[A-Za-z_$][\w$]*$/.test(identifier)) {
        identifiers.push({ name: identifier, line: lineAt(source, absolute) });
      }
      continue;
    }
    // Accept an exact literal (optionally `as const` / `!`); reject concatenation.
    const tail = masked.slice(literal.end, offset + arg.length).trim();
    if (tail && !/^(?:as\s+const|!)$/.test(tail)) continue;
    literals.push({ ...literal, line: lineAt(source, absolute), raw: arg.trim() });
  }
  return {
    literals,
    identifiers,
    dynamic: literals.length === 0 && identifiers.length === 0,
    firstArg: args[0]?.trim().slice(0, 120) ?? '',
  };
}

function collectInvokeSites(source) {
  // Structure is read from the masked source so brackets/commas inside string
  // literals cannot split a call. Literal values still come from the original.
  const masked = maskTsAll(source);
  const calls = [];
  // Match an identifier chain followed by either a generic argument list or the
  // call paren. Generic arguments are balanced separately because they can nest
  // (`invoke<Record<string, unknown>>(...)`) and contain function types.
  const pattern = /\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*(?=[<(])/g;
  for (const match of masked.matchAll(pattern)) {
    const callee = match[1];
    const last = callee.split('.').pop();
    if (!/invoke/i.test(last) && last !== 'request') continue;
    // Named helpers whose argument is a window action, not a Tauri command.
    if (last === 'invokeWindowControl') continue;
    let cursor = match.index + match[0].length;
    if (masked[cursor] === '<') {
      const genericEnd = findGenericEnd(masked, cursor);
      if (genericEnd === -1) continue;
      cursor = genericEnd + 1;
      while (cursor < masked.length && /\s/.test(masked[cursor])) cursor += 1;
    }
    if (masked[cursor] !== '(') continue;
    const parsed = parseInvokeArguments(masked, source, cursor, last === 'request');
    if (!parsed) continue;
    calls.push({ callee, line: lineAt(source, match.index), ...parsed });
  }
  // Bound transports: `(session.invoke ?? api.invoke.bind(api))('command')`.
  const boundPattern = /\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\.invoke)\s*\.bind\s*\([^()]*\)\s*\)?\s*\(\s*/g;
  for (const match of masked.matchAll(boundPattern)) {
    const parenStart = match.index + match[0].lastIndexOf('(');
    const parsed = parseInvokeArguments(masked, source, parenStart, false);
    if (!parsed) continue;
    calls.push({ callee: `${match[1]}.bind`, line: lineAt(source, match.index), ...parsed });
  }
  return calls;
}

function extractWrapperDefinitions(source) {
  const masked = maskTsAll(source);
  const definitions = [];
  const candidates = [];
  const functionPattern = /\b(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/g;
  for (const match of masked.matchAll(functionPattern)) {
    candidates.push({ name: match[1], line: lineAt(source, match.index), parenStart: match.index + match[0].length - 1 });
  }
  const arrowPattern = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?\(/g;
  for (const match of masked.matchAll(arrowPattern)) {
    candidates.push({ name: match[1], line: lineAt(source, match.index), parenStart: match.index + match[0].length - 1 });
  }
  const singleParamArrowPattern = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?([A-Za-z_$][\w$]*)\s*=>/g;
  for (const match of masked.matchAll(singleParamArrowPattern)) {
    candidates.push({
      name: match[1],
      line: lineAt(source, match.index),
      parenStart: null,
      singleParam: match[2],
      arrowAt: match.index + match[0].length - 2,
    });
  }
  // Class methods with an accessor/async modifier, for example
  // `private async runSearchStream(commandName, ...)`.
  const methodPattern = /(?:^|\n)[ \t]*(?:(?:public|private|protected|static|async|override|readonly)\s+)+([A-Za-z_$][\w$]*)\s*\(/g;
  for (const match of masked.matchAll(methodPattern)) {
    candidates.push({
      name: match[1],
      line: lineAt(source, match.index + match[0].indexOf(match[1])),
      parenStart: match.index + match[0].length - 1,
    });
  }

  for (const candidate of candidates) {
    let firstParam = candidate.singleParam;
    let bodyStart;
    if (candidate.parenStart !== null) {
      const parenEnd = findMatching(masked, candidate.parenStart, '(', ')');
      if (parenEnd === -1) continue;
      const params = splitTopLevel(masked.slice(candidate.parenStart + 1, parenEnd), ',');
      const first = params[0]?.trim();
      if (!first) continue;
      firstParam = first.replace(/^\.\.\./, '').match(/^([A-Za-z_$][\w$]*)/)?.[1];
      if (!firstParam) continue;
      let cursor = parenEnd + 1;
      // Skip optional return type and whitespace.
      while (cursor < masked.length && /\s/.test(masked[cursor])) cursor += 1;
      if (masked[cursor] === ':') {
        while (cursor < masked.length && masked[cursor] !== '{' && masked[cursor] !== '=' && masked[cursor] !== ';') cursor += 1;
      }
      if (masked[cursor] === '=' && masked[cursor + 1] === '>') {
        cursor += 2;
        while (cursor < masked.length && /\s/.test(masked[cursor])) cursor += 1;
      }
      if (masked[cursor] === '{') bodyStart = cursor;
      else bodyStart = cursor;
    } else {
      bodyStart = candidate.arrowAt + 2;
    }
    if (!firstParam || !/^(?:command|cmd|commandName|ipcCommand)$/i.test(firstParam)) continue;
    let bodyEnd;
    if (masked[bodyStart] === '{') {
      bodyEnd = findMatching(masked, bodyStart, '{', '}');
      if (bodyEnd === -1) continue;
    } else {
      // Expression-bodied arrow: stop at the first top-level semicolon.
      let depth = 0;
      bodyEnd = bodyStart;
      while (bodyEnd < masked.length) {
        const char = masked[bodyEnd];
        if (char === '(' || char === '[' || char === '{') depth += 1;
        else if (char === ')' || char === ']' || char === '}') depth -= 1;
        else if (char === ';' && depth === 0) break;
        bodyEnd += 1;
      }
    }
    const body = masked.slice(bodyStart, bodyEnd);
    const escapedParam = firstParam.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const passesCommand = new RegExp(
      `(?:\\b|\\.)invoke\\w*\\s*(?:<[^>]*>)?\\s*\\(\\s*${escapedParam}\\b`,
    ).test(body);
    if (!passesCommand) continue;
    definitions.push({ name: candidate.name, param: firstParam, file: '', line: candidate.line });
  }
  return definitions;
}

function extractCommandMaps(source) {
  const structure = maskTsAll(source);
  const entries = [];
  const pattern = /\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*/g;
  for (const match of structure.matchAll(pattern)) {
    const name = match[1];
    if (!/(?:^|_)COMMANDS?$/.test(name)) continue;
    // Policy sets such as HIGH_PRIORITY_COMMANDS are named like command maps
    // but are only queried with `.has(command)`; they are not invocation
    // sources. A real map is dereferenced by member (`MAP.list`,
    // `MAP['list']`) and passed to the invoke boundary.
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const memberAccess = new RegExp(
      `\\b${escaped}\\s*(?:\\.\\s*(?!has\\b|size\\b|values\\b|entries\\b|keys\\b|add\\b|delete\\b|clear\\b|forEach\\b)[A-Za-z_$][\\w$]*|\\[)`,
    );
    if (!memberAccess.test(structure)) continue;
    let cursor = match.index + match[0].length;
    while (cursor < structure.length && /\s/.test(structure[cursor])) cursor += 1;
    let openIndex = -1;
    let openChar = '';
    let closeChar = '';
    if (structure[cursor] === '{' || structure[cursor] === '[') {
      openIndex = cursor;
      openChar = structure[cursor];
      closeChar = openChar === '{' ? '}' : ']';
    } else if (structure.startsWith('new Set(', cursor)) {
      const setParen = structure.indexOf('(', cursor);
      let inner = setParen + 1;
      while (inner < structure.length && /\s/.test(structure[inner])) inner += 1;
      if (structure[inner] === '[') {
        openIndex = inner;
        openChar = '[';
        closeChar = ']';
      }
    } else if (structure.startsWith('Object.freeze(', cursor)) {
      let inner = structure.indexOf('(', cursor) + 1;
      while (inner < structure.length && /\s/.test(structure[inner])) inner += 1;
      if (structure[inner] === '{' || structure[inner] === '[') {
        openIndex = inner;
        openChar = structure[inner];
        closeChar = openChar === '{' ? '}' : ']';
      }
    }
    if (openIndex === -1) continue;
    const openEnd = findMatching(structure, openIndex, openChar, closeChar);
    if (openEnd === -1) continue;
    const body = source.slice(openIndex, openEnd + 1);
    const base = openIndex;
    const stringPattern = /(['"`])([^'"`\n]+)\1/g;
    for (const literal of body.matchAll(stringPattern)) {
      const value = literal[2];
      if (!commandShaped(value, { requireUnderscore: true })) continue;
      // Sets such as RETRYABLE_READ_COMMANDS hold prefixes (`get_`, `read_`),
      // not command names.
      if (value.endsWith('_')) continue;
      const absolute = base + literal.index;
      const before = structure.slice(Math.max(0, absolute - 80), absolute);
      const after = structure.slice(absolute + literal[0].length, absolute + literal[0].length + 20);
      const kind = /:\s*$/.test(before) && !/^\s*:/.test(after) ? 'key' : 'value';
      entries.push({
        map: name,
        value,
        kind,
        line: lineAt(source, absolute),
        file: '',
      });
    }
  }
  return entries;
}

function loadAllowlist(root, explicitPath) {
  const allowlistPath = explicitPath ?? path.join(root, ALLOWLIST_PATH);
  if (!existsSync(allowlistPath)) {
    return { entries: [], errors: [`allowlist missing: ${toPosix(path.relative(root, allowlistPath))}`] };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(allowlistPath, 'utf8'));
  } catch (error) {
    return { entries: [], errors: [`allowlist is not valid JSON: ${error.message}`] };
  }
  if (!parsed || !Array.isArray(parsed.allow)) {
    return { entries: [], errors: ['allowlist must be an object with an "allow" array'] };
  }
  const errors = [];
  const entries = [];
  const directions = new Set(['registered-not-invoked', 'invoked-not-registered', 'both']);
  for (const [index, entry] of parsed.allow.entries()) {
    if (!entry || typeof entry.command !== 'string' || !entry.command.trim()) {
      errors.push(`allow[${index}] has no command`);
      continue;
    }
    if (!directions.has(entry.direction)) {
      errors.push(`allow[${index}] (${entry.command}) has invalid direction`);
      continue;
    }
    if (typeof entry.reason !== 'string' || entry.reason.trim().length < 10) {
      errors.push(`allow[${index}] (${entry.command}) needs a reason of at least 10 characters`);
      continue;
    }
    entries.push({
      command: entry.command.trim(),
      direction: entry.direction,
      reason: entry.reason.trim(),
      file: entry.file ? toPosix(entry.file) : null,
    });
  }
  return { entries, errors };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return;
  }
  const root = options.root;
  const { registrations, sites } = parseRegistrations(root);
  const declarations = parseCommandDeclarations(root);
  const registered = new Map();
  for (const registration of registrations) {
    if (!registered.has(registration.name)) registered.set(registration.name, registration);
  }

  const frontendFiles = listFiles(root, FRONTEND_ROOT, (file) => {
    if (TEST_PATH_PATTERN.test(file)) return false;
    if (file.startsWith(GENERATED_FRONTEND_DIR)) return false;
    return FRONTEND_EXTENSIONS.has(path.posix.extname(file));
  });
  const entryHtml = 'src/web-ui/index.html';
  if (existsSync(path.join(root, entryHtml))) frontendFiles.push(entryHtml);

  const commandAliases = new Map();
  for (const file of frontendFiles) {
    const source = readFileSync(path.join(root, file), 'utf8');
    for (const [name, value] of collectCommandAliases(source)) {
      if (!commandAliases.has(name)) commandAliases.set(name, value);
    }
  }

  const direct = new Map();
  const maps = new Map();
  const dynamicSites = [];
  const mapEntries = [];
  const wrapperCalls = new Map();
  for (const file of frontendFiles) {
    const source = readFileSync(path.join(root, file), 'utf8');
    for (const call of collectInvokeSites(source)) {
      if (call.dynamic) {
        dynamicSites.push({ file, line: call.line, callee: call.callee, firstArg: call.firstArg });
        continue;
      }
      for (const literal of call.literals) {
        if (!commandShaped(literal.value)) continue;
        record(direct, literal.value, { file, line: literal.line, via: call.callee });
      }
      for (const identifier of call.identifiers) {
        const value = commandAliases.get(identifier.name);
        if (!value) continue;
        record(direct, value, {
          file,
          line: identifier.line,
          via: `${call.callee}(${identifier.name})`,
        });
      }
    }
    // Embedded bridge scripts execute in production, so their invoke calls
    // count even though the outer file sees them as template text.
    for (const template of collectTemplateContents(source)) {
      for (const call of collectInvokeSites(template.content)) {
        if (call.dynamic) continue;
        for (const literal of call.literals) {
          if (!commandShaped(literal.value)) continue;
          record(direct, literal.value, {
            file,
            line: template.line + literal.line - 1,
            via: `${call.callee}#template`,
          });
        }
      }
    }
    // Wrapper definitions are file-local. A same-named helper in another file
    // must not make a literal (for example a menu `runCommand('copy')`) look
    // like an IPC command.
    const fileWrappers = extractWrapperDefinitions(source);
    if (fileWrappers.length) {
      const stripped = stripTsComments(source);
      for (const wrapper of fileWrappers) {
        const pattern = new RegExp(`\\b${wrapper.name}\\s*(?:<[^>]*>)?\\(\\s*(['"\`])([^'"\`\\n]+)\\1`, 'g');
        for (const match of stripped.matchAll(pattern)) {
          const value = match[2];
          if (!commandShaped(value)) continue;
          const absolute = match.index + match[0].indexOf(match[1]);
          record(wrapperCalls, value, { file, line: lineAt(source, absolute), via: wrapper.name });
        }
      }
    }
    for (const entry of extractCommandMaps(source)) mapEntries.push({ ...entry, file });
  }
  for (const entry of mapEntries) record(maps, entry.value, { file: entry.file, line: entry.line, via: entry.map });

  const invoked = new Map();
  for (const source of [direct, wrapperCalls, maps]) {
    for (const [name, detail] of source) {
      if (!invoked.has(name)) invoked.set(name, { ...detail, sources: [] });
      invoked.get(name).sources.push(sourceName(source, direct, wrapperCalls, maps));
    }
  }

  const allowlist = loadAllowlist(root, options.allowlist);
  const allowByCommand = new Map();
  for (const entry of allowlist.entries) {
    if (!allowByCommand.has(entry.command)) allowByCommand.set(entry.command, []);
    allowByCommand.get(entry.command).push(entry);
  }
  const usedAllow = new Set();
  const isAllowed = (command, direction) => {
    const entries = allowByCommand.get(command);
    if (!entries) return null;
    const match = entries.find((entry) => entry.direction === 'both' || entry.direction === direction);
    if (match) usedAllow.add(match);
    return match ?? null;
  };

  const dangling = [];
  const danglingAllowed = [];
  for (const [name, registration] of registered) {
    if (invoked.has(name)) continue;
    const allow = isAllowed(name, 'registered-not-invoked');
    if (allow) danglingAllowed.push({ ...registration, reason: allow.reason });
    else dangling.push(registration);
  }

  const unresolved = [];
  const unresolvedAllowed = [];
  for (const [name, detail] of invoked) {
    if (registered.has(name) || name.startsWith('plugin:')) continue;
    const allow = isAllowed(name, 'invoked-not-registered');
    if (allow) unresolvedAllowed.push({ ...detail, reason: allow.reason });
    else unresolved.push(detail);
  }

  const declaredByName = new Set(declarations.map((declaration) => declaration.name));
  const registeredNames = new Set(registered.keys());
  const declaredNotRegistered = declarations.filter((declaration) => !registeredNames.has(declaration.name));
  const registeredNotDeclared = [...registered.values()].filter((registration) => !declaredByName.has(registration.name));
  const unknownAllowEntries = allowlist.entries.filter(
    (entry) => !registered.has(entry.command) && !invoked.has(entry.command),
  );

  const report = {
    root: toPosix(root),
    frontendFilesScanned: frontendFiles.length,
    registrationSites: sites,
    registeredCommands: registered.size,
    declaredCommands: declarations.length,
    directInvokeCommands: direct.size,
    wrapperCallCommands: wrapperCalls.size,
    commandMapCommands: maps.size,
    invokedCommands: invoked.size,
    dynamicInvokeSites: dynamicSites.length,
    dangling: dangling.map((item) => ({ command: item.name, file: item.file, line: item.line })),
    danglingAllowlisted: danglingAllowed.map((item) => ({ command: item.name, reason: item.reason })),
    unresolved: unresolved.map((item) => ({ command: item.name, file: item.file, line: item.line, via: item.via })),
    unresolvedAllowlisted: unresolvedAllowed.map((item) => ({ command: item.name, reason: item.reason })),
    declaredNotRegistered: declaredNotRegistered.map((item) => ({ command: item.name, file: item.file, line: item.line })),
    registeredNotDeclared: registeredNotDeclared.map((item) => ({ command: item.name, file: item.file, line: item.line })),
    allowlistErrors: allowlist.errors,
    unknownAllowEntries: unknownAllowEntries.map((entry) => entry.command),
  };

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('Flint IPC contract check');
    console.log(`  frontend files scanned: ${report.frontendFilesScanned}`);
    console.log(`  registered commands: ${report.registeredCommands}`);
    console.log(`  declared #[tauri::command] functions: ${report.declaredCommands}`);
    console.log(`  commands reached from frontend: ${report.invokedCommands} (direct ${report.directInvokeCommands}, wrappers ${report.wrapperCallCommands}, maps ${report.commandMapCommands})`);
    console.log(`  dynamic invoke sites (unresolved by design): ${report.dynamicInvokeSites}`);
    if (report.dangling.length) {
      console.log(`  FAIL registered-but-not-invoked: ${report.dangling.length}`);
      for (const item of report.dangling) console.log(`    - ${item.command} (${item.file}:${item.line})`);
    } else {
      console.log('  PASS registered-but-not-invoked: 0');
    }
    if (report.danglingAllowlisted.length) {
      console.log(`  allowlisted registered-but-not-invoked: ${report.danglingAllowlisted.length}`);
      for (const item of report.danglingAllowlisted) console.log(`    - ${item.command}: ${item.reason}`);
    }
    if (report.unresolved.length) {
      console.log(`  FAIL invoked-but-not-registered: ${report.unresolved.length}`);
      for (const item of report.unresolved) console.log(`    - ${item.command} (${item.file}:${item.line}, ${item.via})`);
    } else {
      console.log('  PASS invoked-but-not-registered: 0');
    }
    if (report.unresolvedAllowlisted.length) {
      console.log(`  allowlisted invoked-but-not-registered: ${report.unresolvedAllowlisted.length}`);
      for (const item of report.unresolvedAllowlisted) console.log(`    - ${item.command}: ${item.reason}`);
    }
    if (report.declaredNotRegistered.length) {
      console.log(`  diagnostic declared-but-not-registered: ${report.declaredNotRegistered.length}`);
      for (const item of report.declaredNotRegistered) console.log(`    - ${item.command} (${item.file}:${item.line})`);
    }
    if (report.registeredNotDeclared.length) {
      console.log(`  diagnostic registered-but-not-declared: ${report.registeredNotDeclared.length}`);
      for (const item of report.registeredNotDeclared) console.log(`    - ${item.command} (${item.file}:${item.line})`);
    }
    if (report.allowlistErrors.length) {
      console.log('  FAIL allowlist:');
      for (const error of report.allowlistErrors) console.log(`    - ${error}`);
    }
    if (report.unknownAllowEntries.length) {
      console.log('  FAIL stale allowlist entries (command is neither registered nor invoked):');
      for (const entry of report.unknownAllowEntries) console.log(`    - ${entry}`);
    }
  }

  if (
    report.dangling.length
    || report.unresolved.length
    || report.allowlistErrors.length
    || report.unknownAllowEntries.length
  ) {
    process.exitCode = 1;
  }
}

function sourceName(source, direct, wrapperCalls, maps) {
  if (source === direct) return 'direct-invoke';
  if (source === wrapperCalls) return 'wrapper-call';
  return 'command-map';
}

main();
