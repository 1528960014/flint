#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const exceptions = JSON.parse(readFileSync(new URL('./outbound-hosts-allowlist.json', import.meta.url), 'utf8'));
const files = execFileSync('git', [
  'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
  'src', 'website', 'packages', 'products', 'design-system', 'OpenBitFun-Installer',
], { cwd: root, encoding: 'utf8', windowsHide: true }).split('\0').filter(Boolean);
const textSource = /\.(?:[cm]?[jt]sx?|rs|jsonc?|json5|ya?ml|html?|css|scss|toml|md|sh|ps1|cjs|mjs|py|vue|kt|ets|xml|svg)$|(?:^|\/)Dockerfile(?:\.[\w-]+)?$/i;
const testOrGenerated = /(?:^|\/)(?:__tests__|tests?|testdata|[^/]*fixtures|dist|node_modules|target)(?:\/|$)|\.(?:test|spec)\.[^/]+$/i;
const embeddedMarkdown = /\/(?:agent-content\/prompts|builtin_skills)\//;
// Domain labels, including bare host constants. A following dot + label is a
// different domain; the dot in a fully qualified DNS name is not.
const productOwner = `open${'bit'}fun`;
const retiredOwner = `${'bit'}fun-ai`;
const upstream = new RegExp(
  String.raw`(?<![\w.-])(?:[\w-]+\.)*(?:${productOwner}\.(?:com|dev)|${'bit'}fun\.ai)(?![\w-]|\.[\w-])`
  + String.raw`|(?<![\w.-])(?:www\.)?(?:github\.com|ghcr\.io|raw\.githubusercontent\.com)\/(?:${productOwner}|${retiredOwner})(?![\w-])`,
  'gi',
);

const failures = [];
let scanned = 0;
for (const file of new Set(files)) {
  if (!textSource.test(file) || testOrGenerated.test(file)) continue;
  if (file.endsWith('.md') && !embeddedMarkdown.test(file)) continue;
  let source;
  try {
    source = readFileSync(path.join(root, file), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') continue; // Tracked deletion not committed yet.
    throw error;
  }
  scanned += 1;
  const rules = Object.hasOwn(exceptions, file) ? exceptions[file] : [];
  const remaining = new Map(rules.map(({ line, count, reason }) => {
    if (!line || !reason || !Number.isSafeInteger(count) || count < 1) {
      throw new Error(`Invalid outbound host exception for ${file}.`);
    }
    return [line, count];
  }));
  for (const [index, line] of source.split(/\r?\n/).entries()) {
    const matches = Array.from(line.matchAll(upstream));
    if (matches.length === 0) continue;
    const allowed = remaining.get(line.trim()) ?? 0;
    if (allowed > 0) {
      remaining.set(line.trim(), allowed - 1);
    } else {
      failures.push(`${file}:${index + 1}: ${matches.map(([value]) => value).join(', ')}`);
    }
  }
  for (const [line, count] of remaining) {
    if (count > 0) failures.push(`${file}: stale outbound host exception: ${line}`);
  }
}

if (scanned === 0 || failures.length > 0) {
  console.error(['Unexpected upstream references in first-party runtime source:', ...failures].join('\n'));
  process.exitCode = 1;
} else {
  console.log(`Outbound host check passed (${scanned} first-party files).`);
}
