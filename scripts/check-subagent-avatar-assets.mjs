#!/usr/bin/env node

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const registry = readJson(path.join(root, 'scripts/frontend-color-surface-registry.json'));

// 1. Verify subagent hatch egg SVG in design-system-ui.
const allowedTags = new Set(['svg', 'title', 'rect', 'path', 'circle', 'g', 'ellipse']);
const hatchPath = 'design-system/packages/ui/src/brand/assets';
const hatchPalette = readJson(path.join(root, hatchPath, 'subagent-egg.palette.json'));
assert.equal(hatchPalette.version, 1);
assert.equal(hatchPalette.file, 'subagent-egg.svg');
assert.ok(hatchPalette.owner && hatchPalette.reason.length >= 60);
const hatchSource = fs.readFileSync(path.join(root, hatchPath, hatchPalette.file), 'utf8');
const hatchColors = Object.values(hatchPalette.colors);
assert.ok(hatchColors.every(color => /^#[0-9A-F]{6}$/.test(color)));
const usedHatchColors = [...hatchSource.matchAll(/\b(?:fill|stroke)="([^"]+)"/g)]
  .map(match => match[1]).filter(color => color !== 'none');
assert.deepEqual([...new Set(usedHatchColors)].sort(), [...new Set(hatchColors)].sort());
assert.doesNotMatch(hatchSource, /\s(?:style|on\w+|(?:xlink:)?href)\s*=/i);
for (const [, tag] of hatchSource.matchAll(/<\/?([\w:-]+)\b/g)) assert.ok(allowedTags.has(tag));
for (const part of ['egg', 'peek', 'eyes', 'lid', 'shell-left', 'shell-right']) {
  assert.ok(hatchSource.includes(`data-hatch-part="${part}"`), `The hatch rig needs ${part}.`);
}
const ui = registry.surfaces.find(surface => surface.id === 'design-system-ui');
assert.deepEqual((ui.audit.excludePaths ?? []).filter(file => file.includes('subagent-egg')), ['src/brand/assets/subagent-egg.svg']);
assert.ok(fs.readFileSync(path.join(root, hatchPalette.consumer), 'utf8').includes('../assets/subagent-egg.svg?raw'));

// 2. Verify built-in scene-graph character packs (tufts + heroes).
const packsRoot = path.join(root, 'src/web-ui/public/character-packs');
const packIndex = readJson(path.join(packsRoot, 'index.json'));
assert.equal(packIndex.formatVersion, 1);
assert.deepEqual(packIndex.packs.map(p => p.id), ['tufts', 'heroes']);

let totalCharacters = 0;
for (const entry of packIndex.packs) {
  const manifestPath = path.join(packsRoot, entry.id, 'manifest.json');
  assert.ok(fs.existsSync(manifestPath), `Missing manifest for built-in pack ${entry.id}`);
  const manifest = readJson(manifestPath);
  assert.equal(manifest.formatVersion, 1);
  assert.equal(manifest.id, entry.id);
  assert.equal(manifest.characters.length, entry.characterCount);
  totalCharacters += manifest.characters.length;
}

console.log(`[subagent-avatar-assets] ok: hatch SVG + ${packIndex.packs.length} built-in character packs (${totalCharacters} characters) verified.`);
