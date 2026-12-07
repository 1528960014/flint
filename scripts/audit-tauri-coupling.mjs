#!/usr/bin/env node
/**
 * Guardrail for the Electron + Rust Daemon desktop-shell migration.
 *
 * Prevents new direct `@tauri-apps/*` imports from leaking into web-ui code
 * outside the dedicated desktop-host boundary (`infrastructure/desktop-host/*`
 * and `infrastructure/api/adapters/tauri-adapter.ts`) and the shrinking
 * legacy migration allowlist.
 *
 * Usage:
 *   node scripts/audit-tauri-coupling.mjs
 *   node scripts/audit-tauri-coupling.mjs --json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const WEB_UI_SRC = path.join(REPO_ROOT, 'src', 'web-ui', 'src');
const DESKTOP_RUST_SRC = path.join(REPO_ROOT, 'src', 'apps', 'desktop', 'src');

/** Permanent Rust host-event boundary while Tauri remains supported. */
const RUST_EMITTER_BOUNDARY = new Set([
  'host_events.rs',
]);

/**
 * Low-level Tauri-window/webview/macOS-chrome Rust modules still allowed to
 * import `tauri::Emitter` (window-targeted `emit_to` / native window lifecycle).
 * All business/service event emissions must route through `crate::host_events`.
 */
const RUST_EMITTER_ALLOWLIST = new Set([
  'api/file_drop_preview_api.rs',
  'external_control/http.rs',
  'figure_verifier.rs',
  'lib.rs',
  'macos_window_chrome.rs',
  'macos_window_resize.rs',
]);

/** Permanent host-adapter boundary while Tauri fallback remains supported. */
const HOST_ADAPTER_BOUNDARY = new Set([
  'infrastructure/api/adapters/tauri-adapter.ts',
  'infrastructure/desktop-host/clipboard.ts',
  'infrastructure/desktop-host/dialog.ts',
  'infrastructure/desktop-host/events.ts',
  'infrastructure/desktop-host/fs.ts',
  'infrastructure/desktop-host/invoke.ts',
  'infrastructure/desktop-host/opener.ts',
  'infrastructure/desktop-host/path.ts',
  'infrastructure/desktop-host/window.ts',
]);

/**
 * Shrinking allowlist of existing non-test files with direct `@tauri-apps/*`
 * imports. Do NOT add new entries here — route new code through
 * `@/infrastructure/desktop-host` or `getTransportAdapter()` instead.
 *
 * Remaining 6 files are low-level Tauri window-geometry, native fs-watch, and
 * bootstrap logger implementations scheduled for Wave 4 Electron parity.
 */
const LEGACY_ALLOWLIST = new Set([
  'flow_chat/components/toolbar-mode/ToolbarModeProvider.tsx',
  'infrastructure/appearance/flint/localSkinFiles.ts',
  'infrastructure/runtime/window.ts',
  'infrastructure/runtime/windowVisibility.ts',
  'shared/utils/logger.ts',
]);

const TAURI_IMPORT_RE = /(?:from\s+|import\s*\(\s*)['"](@tauri-apps\/[^'"]+)['"]/g;
const TEST_FILE_RE = /\.test\.tsx?$/;

function walk(dir, results = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, results);
    } else if (
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !TEST_FILE_RE.test(entry.name)
    ) {
      results.push(full);
    }
  }
  return results;
}

const files = walk(WEB_UI_SRC);
const detected = new Map();

for (const file of files) {
  const content = fs.readFileSync(file, 'utf8');
  if (!content.includes('@tauri-apps/')) {
    continue;
  }
  const modules = new Set();
  for (const match of content.matchAll(TAURI_IMPORT_RE)) {
    modules.add(match[1]);
  }
  if (modules.size > 0) {
    const rel = path.relative(WEB_UI_SRC, file).replace(/\\/g, '/');
    detected.set(rel, [...modules].sort());
  }
}

const violations = [];
const boundaryMatches = [];
const legacyMatches = [];

for (const [rel, modules] of [...detected.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  if (HOST_ADAPTER_BOUNDARY.has(rel)) {
    boundaryMatches.push({ file: rel, modules });
  } else if (LEGACY_ALLOWLIST.has(rel)) {
    legacyMatches.push({ file: rel, modules });
  } else {
    violations.push({ file: rel, modules });
  }
}

const staleAllowlist = [...LEGACY_ALLOWLIST]
  .filter(rel => !detected.has(rel))
  .sort();

// ── Rust desktop `tauri::Emitter` coupling check ──────────────────────────
const RUST_EMITTER_IMPORT_RE = /^\s*use\s+tauri::[^;]*\bEmitter\b/m;

function walkRust(dir, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkRust(full, results);
    } else if (entry.name.endsWith('.rs')) {
      results.push(full);
    }
  }
  return results;
}

const rustDetected = new Set();
for (const file of walkRust(DESKTOP_RUST_SRC)) {
  const content = fs.readFileSync(file, 'utf8');
  if (RUST_EMITTER_IMPORT_RE.test(content)) {
    rustDetected.add(path.relative(DESKTOP_RUST_SRC, file).replace(/\\/g, '/'));
  }
}

const rustViolations = [];
const rustBoundaryMatches = [];
const rustLegacyMatches = [];

for (const rel of [...rustDetected].sort()) {
  if (RUST_EMITTER_BOUNDARY.has(rel)) {
    rustBoundaryMatches.push(rel);
  } else if (RUST_EMITTER_ALLOWLIST.has(rel)) {
    rustLegacyMatches.push(rel);
  } else {
    rustViolations.push(rel);
  }
}

const rustStaleAllowlist = [...RUST_EMITTER_ALLOWLIST]
  .filter(rel => !rustDetected.has(rel))
  .sort();

const report = {
  boundaryCount: boundaryMatches.length,
  legacyRemaining: legacyMatches.length,
  legacyBaseline: LEGACY_ALLOWLIST.size,
  violations,
  staleAllowlist,
  rustEmitter: {
    boundaryCount: rustBoundaryMatches.length,
    legacyRemaining: rustLegacyMatches.length,
    legacyBaseline: RUST_EMITTER_ALLOWLIST.size,
    violations: rustViolations,
    staleAllowlist: rustStaleAllowlist,
  },
};

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(
    `[audit-tauri-coupling] web(boundary=${report.boundaryCount} legacy=${report.legacyRemaining}/${report.legacyBaseline} violations=${violations.length} stale=${staleAllowlist.length}) rust-emitter(boundary=${report.rustEmitter.boundaryCount} legacy=${report.rustEmitter.legacyRemaining}/${report.rustEmitter.legacyBaseline} violations=${rustViolations.length} stale=${rustStaleAllowlist.length})`,
  );
  if (violations.length > 0) {
    console.error('\nNew direct @tauri-apps/* imports detected outside desktop-host boundary:');
    for (const v of violations) {
      console.error(`  - ${v.file} (${v.modules.join(', ')})`);
    }
    console.error('\nRoute desktop capabilities through @/infrastructure/desktop-host instead.');
  }
  if (rustViolations.length > 0) {
    console.error('\nNew direct `tauri::Emitter` imports detected outside Rust host_events boundary:');
    for (const rel of rustViolations) {
      console.error(`  - src/apps/desktop/src/${rel}`);
    }
    console.error('\nRoute Rust host events through crate::host_events instead.');
  }
  if (staleAllowlist.length > 0) {
    console.warn('\nMigrated web files that can be removed from LEGACY_ALLOWLIST:');
    for (const rel of staleAllowlist) {
      console.warn(`  - ${rel}`);
    }
  }
  if (rustStaleAllowlist.length > 0) {
    console.warn('\nMigrated Rust files that can be removed from RUST_EMITTER_ALLOWLIST:');
    for (const rel of rustStaleAllowlist) {
      console.warn(`  - ${rel}`);
    }
  }
}

if (violations.length > 0 || rustViolations.length > 0) {
  process.exit(1);
}
