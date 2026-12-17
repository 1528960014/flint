#!/usr/bin/env node

// OpenBitFun Web UI motion audit.
//
// Modes:
//   (default)              Print a human-readable motion inventory (review aid).
//   --check                Hard gate. Fails (exit 1) on:
//                            1. `var(--flint-(ease|dur)-*, ...)` dead fallbacks        (max: 0)
//                            2. non-whitelisted `cubic-bezier(...)` above the ratchet  (ratchet)
//                            3. layout-property animations above the ratchet           (ratchet,
//                               explicit `/* motion-allow-layout: <reason> */` exempts a line)
//                            4. `animation*` references to @keyframes that do not exist (new refs max: 0,
//                               legacy dangling refs frozen in the baseline ratchet)
//                            5. global.scss `prefers-reduced-motion: reduce` block missing
//                               `animation-duration` or `transition-duration` reset     (max: 0)
//   --update-baseline      Rewrite scripts/motion-audit-baseline.json from the live tree.
//                          Refuses to raise any ratchet number unless --force is also passed.
//   --baseline <file>      Use an alternate baseline file (defaults to scripts/motion-audit-baseline.json).
//   --self-test            Run synthetic fixtures through the analyzers and assert the gates
//                          actually fire (negative proof, touches no source file).
//
// Error output policy (Environment > Prose): every violation prints `file:line` and the
// unique correct replacement so the fix needs no tribal knowledge.

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { readFileSync, writeFileSync } from 'node:fs';

const repositoryRoot = path.resolve(import.meta.dirname, '..');
const sourceRoot = path.join(repositoryRoot, 'src/web-ui/src');
const sourceExtensions = new Set(['.css', '.scss', '.ts', '.tsx']);
const styleExtensions = new Set(['.css', '.scss']);
const excludedRoots = new Set([
  path.join(sourceRoot, 'generated'),
]);
const defaultBaselinePath = path.join(repositoryRoot, 'scripts', 'motion-audit-baseline.json');
const globalStylesRelative = 'src/web-ui/src/app/styles/global.scss';

const argv = process.argv.slice(2);
const checkMode = argv.includes('--check');
const updateBaselineMode = argv.includes('--update-baseline');
const selfTestMode = argv.includes('--self-test');
const forceUpdate = argv.includes('--force');
const baselineFlagIndex = argv.indexOf('--baseline');
const baselinePath = baselineFlagIndex >= 0
  ? path.resolve(repositoryRoot, argv[baselineFlagIndex + 1])
  : defaultBaselinePath;

function isAuditedSourceFile(file) {
  const name = path.basename(file);
  return sourceExtensions.has(path.extname(name))
    && !/\.(?:test|spec)\.(?:ts|tsx)$/.test(name);
}

async function collectFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async entry => {
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return excludedRoots.has(absolutePath) ? [] : collectFiles(absolutePath);
    }
    return isAuditedSourceFile(absolutePath) ? [absolutePath] : [];
  }));
  return nested.flat();
}

function lineNumberAt(source, index) {
  return source.slice(0, index).split('\n').length;
}

function relativePath(file) {
  return path.relative(repositoryRoot, file).split(path.sep).join('/');
}

function findMatches(source, expression) {
  return [...source.matchAll(expression)].map(match => ({
    index: match.index ?? 0,
    value: match[0],
    groups: match.slice(1),
  }));
}

// Blank out comments while preserving newlines so reported line numbers stay true.
function withoutComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, ' '))
    .replace(/(^|\s)\/\/[^\n]*/g, comment => comment.replace(/[^\n]/g, ' '));
}

function originalLineAt(source, index) {
  const lineStart = source.lastIndexOf('\n', index - 1) + 1;
  const lineEnd = source.indexOf('\n', index);
  return source.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
}

function printLocations(title, locations, limit = 80) {
  console.log(`\n${title}: ${locations.length}`);
  locations.slice(0, limit).forEach(location => {
    console.log(`  ${location.file}:${location.line}${location.detail ? ` (${location.detail})` : ''}`);
  });
  if (locations.length > limit) {
    console.log(`  ... ${locations.length - limit} more`);
  }
}

// ---------------------------------------------------------------- analyzers --

const LAYOUT_PROPERTIES = new Set([
  'width', 'height', 'min-width', 'min-height', 'max-width', 'max-height',
  'top', 'right', 'bottom', 'left',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
]);

const ANIMATION_KEYWORDS = new Set([
  'none', 'inherit', 'initial', 'unset', 'revert',
  'ease', 'linear', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end',
  'normal', 'reverse', 'alternate', 'alternate-reverse',
  'infinite', 'running', 'paused', 'both', 'forwards', 'backwards',
  'var', 'calc', 'env', 'steps', 'cubic-bezier',
]);

function normalizeCubicBezier(value) {
  const inner = value.replace(/^cubic-bezier\s*\(/, '').replace(/\)\s*$/, '');
  return inner.split(',').map(part => part.trim()).join(',');
}

function splitTopLevel(value, separator = ',') {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const char of value) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === separator && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim().length > 0) parts.push(current);
  return parts;
}

function extractDeclarations(source, properties) {
  const pattern = new RegExp(`(?:^|[{;\\n])\\s*(${properties.join('|')})\\s*:\\s*([^;{}]+)`, 'g');
  return findMatches(source, pattern).map(match => {
    // The anchor can be the newline/brace *before* the declaration; report the
    // line of the property keyword itself so file:line points at the code.
    return { ...match, index: match.index + match.value.indexOf(match.groups[0]) };
  });
}

function extractBlockInterior(source, openBraceIndex) {
  let depth = 1;
  let cursor = openBraceIndex + 1;
  while (cursor < source.length && depth > 0) {
    const char = source[cursor];
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    cursor += 1;
  }
  return source.slice(openBraceIndex + 1, Math.max(openBraceIndex + 1, cursor - 1));
}

function analyzeFlintTokenDeadFallbacks(searchableSource) {
  return findMatches(searchableSource, /var\(\s*--flint-(?:ease|dur)-[\w-]+\s*,/g);
}

function analyzeCubicBezier(searchableSource) {
  return findMatches(searchableSource, /cubic-bezier\(\s*[-0-9.,\s]+\)/g);
}

function analyzeTransitions(searchableSource) {
  const violations = [];
  for (const match of extractDeclarations(searchableSource, ['transition', 'transition-property'])) {
    for (const segment of splitTopLevel(match.groups[1])) {
      const propertyToken = segment.trim().split(/\s+/)[0] ?? '';
      if (!propertyToken) continue;
      if (/^(?:none|all|inherit|initial|unset|revert)$/.test(propertyToken)) continue;
      if (propertyToken.includes('(') || propertyToken.startsWith('--')) continue;
      if (propertyToken.startsWith('$') || propertyToken.includes('#{')) continue;
      if (LAYOUT_PROPERTIES.has(propertyToken)) {
        violations.push({ index: match.index, property: propertyToken, kind: 'transition' });
      }
    }
  }
  return violations;
}

function analyzeKeyframesInteriors(searchableSource) {
  const violations = [];
  const pattern = /@(?:-webkit-)?keyframes\s+[\w-]+\s*\{/g;
  for (const match of findMatches(searchableSource, pattern)) {
    const open = searchableSource.indexOf('{', match.index);
    if (open === -1) continue;
    const interior = extractBlockInterior(searchableSource, open);
    for (const propertyMatch of interior.matchAll(/\b([\w-]+)\s*:\s*/g)) {
      if (LAYOUT_PROPERTIES.has(propertyMatch[1])) {
        violations.push({
          index: open + 1 + propertyMatch.index,
          property: propertyMatch[1],
          kind: 'keyframes',
        });
      }
    }
  }
  return violations;
}

function analyzeKeyframesIntegrity(searchableSource, definedNames, interpolatedPatterns = []) {
  const unresolved = [];
  for (const match of extractDeclarations(searchableSource, ['animation', 'animation-name'])) {
    // Repeatedly strip innermost parenthesized groups so nested functions like
    // calc(var(--x) * 2) leave no fragments ("*", "2)") masquerading as names.
    let flattened = match.groups[1];
    let previous;
    do {
      previous = flattened;
      flattened = flattened.replace(/\([^()]*\)/g, ' § ');
    } while (flattened !== previous);
    for (const token of flattened.split(/\s+/)) {
      const candidate = token.replace(/[,;]$/, '').trim();
      // Only real CSS identifiers can be animation names; rejects fragments
      // like "*", "2)", "!important" and "( )".
      if (!/^[A-Za-z_][\w-]*$/.test(candidate)) continue;
      if (candidate.startsWith('$') || candidate.includes('#{')) continue;
      if (ANIMATION_KEYWORDS.has(candidate)) continue;
      if (definedNames.has(candidate)) continue;
      if (interpolatedPatterns.some(pattern => pattern.test(candidate))) continue;
      unresolved.push({ index: match.index, name: candidate, declaration: match.groups[1] });
    }
  }
  return unresolved;
}

function analyzeReducedMotionCompleteness(searchableSource) {
  const mediaPattern = /@media[^{]*prefers-reduced-motion\s*:\s*reduce[^{]*\{/g;
  const blocks = [];
  for (const match of findMatches(searchableSource, mediaPattern)) {
    const open = searchableSource.indexOf('{', match.index);
    if (open === -1) continue;
    blocks.push(extractBlockInterior(searchableSource, open));
  }
  return {
    blocks: blocks.length,
    resetsAnimationDuration: blocks.some(block => /\banimation-duration\s*:/.test(block)),
    resetsTransitionDuration: blocks.some(block => /\btransition-duration\s*:/.test(block)),
  };
}

function locationKey(file, snippet) {
  return `${file}::${snippet.replace(/\s+/g, ' ').trim().slice(0, 160)}`;
}

function layoutExemptionReason(line) {
  // A bare "/* motion-allow-layout: */" (no reason) must NOT exempt anything.
  for (const comment of line.match(/\/\*[\s\S]*?\*\//g) ?? []) {
    const directive = comment.match(/motion-allow-layout\s*:\s*([\s\S]*?)\s*\*\/\s*$/);
    if (directive && directive[1].trim().length > 0) return directive[1].trim();
  }
  return '';
}

function isExemptFromLayoutGate(originalSource, index) {
  return layoutExemptionReason(originalLineAt(originalSource, index)).length > 0;
}

// ------------------------------------------------------------------ main run --

async function collectFindings() {
  const files = await collectFiles(sourceRoot);
  const transitionAll = [];
  const scaleZero = [];
  const smoothScroll = [];
  const unguardedInfinite = [];
  const keyframes = new Map();
  const flintDeadFallbacks = [];
  const cubicBezier = [];
  const layoutAnimations = [];
  const keyframesUnresolved = [];
  let interactiveHandlers = 0;
  let motionOptIns = 0;
  let reducedMotion = { blocks: 0, resetsAnimationDuration: false, resetsTransitionDuration: false };

  const definedKeyframeNames = new Set();
  const interpolatedPatterns = [];
  const styleFileSources = new Map();

  for (const file of files) {
    const source = await readFile(file, 'utf8');
    const searchableSource = withoutComments(source);
    const fileName = relativePath(file);
    const extension = path.extname(file);

    if (extension === '.tsx') {
      interactiveHandlers += findMatches(searchableSource, /\bon(?:Click|DoubleClick|ContextMenu|PointerDown|MouseDown|KeyDown)\s*=/g).length;
      motionOptIns += findMatches(searchableSource, /\bdata-motion\s*=/g).length;
    }

    for (const match of findMatches(searchableSource, /\btransition\s*:\s*all\b/g)) {
      transitionAll.push({ file: fileName, line: lineNumberAt(source, match.index) });
    }
    for (const match of findMatches(searchableSource, /\bscale\(\s*0(?:\.0+)?\s*\)/g)) {
      scaleZero.push({ file: fileName, line: lineNumberAt(source, match.index) });
    }
    for (const match of findMatches(searchableSource, /\bbehavior\s*:\s*['"]smooth['"]/g)) {
      smoothScroll.push({ file: fileName, line: lineNumberAt(source, match.index) });
    }

    for (const match of analyzeFlintTokenDeadFallbacks(searchableSource)) {
      flintDeadFallbacks.push({
        file: fileName,
        line: lineNumberAt(source, match.index),
        detail: match.value.trim(),
      });
    }

    for (const match of analyzeCubicBezier(searchableSource)) {
      cubicBezier.push({
        file: fileName,
        line: lineNumberAt(source, match.index),
        value: normalizeCubicBezier(match.value),
      });
    }

    if (!styleExtensions.has(extension)) continue;
    styleFileSources.set(file, { source, searchableSource, fileName });

    for (const match of findMatches(searchableSource, /@(?:-webkit-)?keyframes\s+((?:[^#\s{}]|#\{[^}]*\})+)/g)) {
      const name = match.groups[0];
      if (name.includes('#{')) {
        // SCSS builds keyframe names by interpolation (e.g. flint-effort-orbit-#{$beat}).
        // Freeze the generated-name family as a prefix pattern.
        const prefix = name.slice(0, name.indexOf('#{'));
        const patternSource = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\\w-]*';
        interpolatedPatterns.push(new RegExp(`^${patternSource}$`));
      } else {
        definedKeyframeNames.add(name);
      }
      const definitions = keyframes.get(name) ?? [];
      definitions.push({ file: fileName, line: lineNumberAt(source, match.index) });
      keyframes.set(name, definitions);
    }

    const hasInfiniteAnimation = /\banimation(?:-[\w-]+)?\s*:[^;{}]*\binfinite\b/.test(searchableSource);
    const hasReducedMotionRule = /@media\s*\([^)]*prefers-reduced-motion\s*:\s*reduce[^)]*\)/.test(searchableSource);
    if (hasInfiniteAnimation && !hasReducedMotionRule) {
      unguardedInfinite.push({ file: fileName, line: 1 });
    }
  }

  for (const { source, searchableSource, fileName } of styleFileSources.values()) {
    const transitionHits = analyzeTransitions(searchableSource);
    const keyframesHits = analyzeKeyframesInteriors(searchableSource);
    for (const hit of [...transitionHits, ...keyframesHits]) {
      if (isExemptFromLayoutGate(source, hit.index)) continue;
      layoutAnimations.push({
        file: fileName,
        line: lineNumberAt(source, hit.index),
        key: locationKey(fileName, hit.kind === 'transition'
          ? `transition ${hit.property}`
          : `@keyframes ${hit.property}`),
      });
    }
    for (const hit of analyzeKeyframesIntegrity(searchableSource, definedKeyframeNames, interpolatedPatterns)) {
      keyframesUnresolved.push({
        file: fileName,
        line: lineNumberAt(source, hit.index),
        name: hit.name,
        key: locationKey(fileName, `animation ${hit.name}`),
        declaration: hit.declaration.replace(/\s+/g, ' ').trim(),
      });
    }
  }

  const globalStyles = styleFileSources.get(path.join(repositoryRoot, globalStylesRelative));
  if (globalStyles) {
    reducedMotion = analyzeReducedMotionCompleteness(globalStyles.searchableSource);
  }

  const duplicateKeyframes = [...keyframes.entries()]
    .filter(([, definitions]) => definitions.length > 1)
    .sort((left, right) => right[1].length - left[1].length);

  return {
    files,
    inventory: {
      transitionAll,
      scaleZero,
      smoothScroll,
      unguardedInfinite,
      keyframes,
      duplicateKeyframes,
      interactiveHandlers,
      motionOptIns,
    },
    gates: {
      flintDeadFallbacks,
      cubicBezier,
      layoutAnimations,
      keyframesUnresolved,
      reducedMotion,
      globalStylesPresent: Boolean(globalStyles),
    },
  };
}

function summarizeCubicBezier(cubicBezier, whitelist) {
  const byValue = new Map();
  const nonWhitelisted = [];
  for (const entry of cubicBezier) {
    const allowed = whitelist.has(entry.value);
    const bucket = byValue.get(entry.value) ?? { count: 0, allowed };
    bucket.count += 1;
    byValue.set(entry.value, bucket);
    if (!allowed) nonWhitelisted.push(entry);
  }
  return { byValue, nonWhitelisted };
}

function multisetSurplus(liveKeys, frozenKeys) {
  const frozenCounts = new Map();
  for (const key of frozenKeys) {
    frozenCounts.set(key, (frozenCounts.get(key) ?? 0) + 1);
  }
  const surplus = [];
  for (const key of liveKeys) {
    const remaining = frozenCounts.get(key) ?? 0;
    if (remaining > 0) frozenCounts.set(key, remaining - 1);
    else surplus.push(key);
  }
  const stale = [];
  for (const [key, remaining] of frozenCounts) {
    for (let index = 0; index < remaining; index += 1) stale.push(key);
  }
  return { surplus, stale };
}

// -------------------------------------------------------------- gate output --

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

function runGateCheck(findings, baseline) {
  const { gates } = findings;
  const whitelist = new Set(baseline.cubicBezierWhitelist ?? []);
  const cubic = summarizeCubicBezier(gates.cubicBezier, whitelist);
  let failures = 0;

  // Gate 1: dead fallbacks on sanctioned motion tokens are never allowed.
  if (gates.flintDeadFallbacks.length > 0) {
    failures += 1;
    console.error(`\n[GATE flint-token-dead-fallback] ${gates.flintDeadFallbacks.length} violation(s), max: 0`);
    gates.flintDeadFallbacks.forEach(location => {
      console.error(`  ${location.file}:${location.line}: ${location.detail}`);
      console.error('    Fix: drop the fallback -> var(--flint-...) tokens are always defined in flintCraft.css :root. Write exactly: var(--flint-ease-spring) / var(--flint-dur-fast) ...');
    });
  }

  // Gate 2: non-whitelisted cubic-bezier is ratcheted (only decreases).
  const cubicMax = baseline.cubicBezierNonWhitelistedMax ?? Number.POSITIVE_INFINITY;
  if (cubic.nonWhitelisted.length > cubicMax) {
    failures += 1;
    console.error(`\n[GATE cubic-bezier-ratchet] ${cubic.nonWhitelisted.length} non-whitelisted cubic-bezier(...) > frozen max ${cubicMax}`);
    const seen = new Set();
    cubic.nonWhitelisted.forEach(location => {
      console.error(`  ${location.file}:${location.line}: cubic-bezier(${location.value})`);
      if (!seen.has(location.value)) {
        seen.add(location.value);
        console.error('    Fix: replace with the sanctioned token: var(--flint-ease-spring) | var(--flint-ease-arc) | var(--flint-ease-snappy) | var(--flint-ease-exit). New canonical curves belong in flintCraft.css, not inline.');
      }
    });
  }

  // Gate 3: layout-property animations are ratcheted (only decreases).
  const { surplus } = multisetSurplus(
    gates.layoutAnimations.map(location => location.key),
    baseline.layoutPropAnimationLocations ?? [],
  );
  if (surplus.length > 0) {
    failures += 1;
    console.error(`\n[GATE layout-prop-animation-ratchet] ${surplus.length} layout-property animation(s) not in the frozen baseline`);
    const liveByKey = new Map(gates.layoutAnimations.map(location => [location.key, location]));
    [...new Set(surplus)].forEach(key => {
      const live = liveByKey.get(key);
      console.error(`  ${live.file}:${live.line}: ${live.key.split('::')[1]}`);
      console.error('    Fix: animate transform/opacity instead (e.g. transform: translateY(...), scale(...)); or, for a genuinely unavoidable layout animation, mark the line with /* motion-allow-layout: <reason> */.');
    });
  }

  // Gate 4: every referenced keyframe must exist. New dangling references fail hard;
  // legacy dangling references are frozen in the baseline ratchet (only decreases).
  const { surplus: keyframeSurplus } = multisetSurplus(
    gates.keyframesUnresolved.map(location => location.key),
    baseline.unresolvedKeyframesLocations ?? [],
  );
  if (keyframeSurplus.length > 0) {
    failures += 1;
    console.error(`\n[GATE keyframes-reference-integrity] ${keyframeSurplus.length} animation reference(s) without a matching @keyframes definition outside the frozen legacy set`);
    const liveByKey = new Map(gates.keyframesUnresolved.map(location => [location.key, location]));
    [...new Set(keyframeSurplus)].forEach(key => {
      const live = liveByKey.get(key);
      console.error(`  ${live.file}:${live.line}: animation uses "${live.name}" (decl: ${live.declaration})`);
      console.error(`    Fix: define @keyframes ${live.name} { ... } in a style file (or correct the name/typo in the animation declaration).`);
    });
  }

  // Gate 5: global reduced-motion reset must kill both animation and transition durations.
  const reduced = gates.reducedMotion;
  if (!gates.globalStylesPresent || reduced.blocks === 0 || !reduced.resetsAnimationDuration || !reduced.resetsTransitionDuration) {
    failures += 1;
    console.error(`\n[GATE reduced-motion-completeness] ${globalStylesRelative} prefers-reduced-motion: reduce coverage broken`);
    console.error(`  blocks found: ${reduced.blocks}, resets animation-duration: ${reduced.resetsAnimationDuration}, resets transition-duration: ${reduced.resetsTransitionDuration}`);
    console.error(`  Fix: inside @media (prefers-reduced-motion: reduce) in ${globalStylesRelative} keep BOTH declarations: animation-duration: 0.01ms !important; and transition-duration: 0.01ms !important;`);
  }

  // Ratchet hygiene: dropping counts should shrink the baseline, not leave slack.
  const staleCubic = cubicMax - cubic.nonWhitelisted.length;
  const staleLayout = (baseline.layoutPropAnimationLocations ?? []).length - gates.layoutAnimations.length;
  const staleKeyframes = (baseline.unresolvedKeyframesLocations ?? []).length - gates.keyframesUnresolved.length;
  if (!failures && (staleCubic > 0 || staleLayout > 0)) {
    console.log(`\n[ratchet notice] live counts dropped below the frozen baseline (cubic-bezier: -${staleCubic}, layout-anim: -${staleLayout}, dangling-keyframes: -${staleKeyframes}).`);
    console.log('Tighten scripts/motion-audit-baseline.json with `node scripts/audit-web-motion.mjs --update-baseline` so removed debt cannot return.');
  }

  if (failures > 0) {
    console.error(`\nmotion audit --check: FAIL (${failures} gate(s) tripped)`);
    process.exitCode = 1;
    return;
  }
  console.log('\nmotion audit --check: PASS');
  console.log('  flint token dead fallbacks : 0 / 0 (hard gate)');
  console.log(`  non-whitelisted cubic-bezier: ${cubic.nonWhitelisted.length} / ${cubicMax}`);
  console.log(`  layout-prop animations     : ${gates.layoutAnimations.length} / ${(baseline.layoutPropAnimationLocations ?? []).length}`);
  console.log(`  dangling @keyframes refs   : ${gates.keyframesUnresolved.length} / ${(baseline.unresolvedKeyframesLocations ?? []).length} (new refs hard-fail)`);
  console.log('  reduced-motion completeness: ok (global.scss)');
}

function runUpdateBaseline(findings) {
  const { gates } = findings;
  let previous = null;
  try {
    previous = JSON.parse(readFileSync(baselinePath, 'utf8'));
  } catch {
    previous = null;
  }
  const whitelist = new Set(previous?.cubicBezierWhitelist ?? []);
  const effectiveWhitelist = whitelist.size > 0 ? whitelist : new Set([
    normalizeCubicBezier('cubic-bezier(0.22, 1, 0.36, 1)'),
    normalizeCubicBezier('cubic-bezier(0.2, 1.08, 0.32, 1)'),
    normalizeCubicBezier('cubic-bezier(0.2, 0.8, 0.2, 1)'),
    normalizeCubicBezier('cubic-bezier(0.3, 0, 1, 1)'),
  ]);
  const cubic = summarizeCubicBezier(gates.cubicBezier, effectiveWhitelist);
  const next = {
    _comment: 'Ratchet baseline for `node scripts/audit-web-motion.mjs --check` (pnpm run motion:audit:check). Hard max:0 gates: flint token dead fallbacks + reduced-motion completeness in global.scss. Ratcheted (only decrease): non-whitelisted cubic-bezier count, layout-property animation locations, dangling @keyframes references. Raise numbers only with --force and a written reason.',
    cubicBezierWhitelist: [...effectiveWhitelist].sort(),
    cubicBezierNonWhitelistedMax: cubic.nonWhitelisted.length,
    // Multiset semantics: repeated occurrences of the same key each need their
    // own frozen slot, so removals shrink the list and additions grow it.
    layoutPropAnimationLocations: gates.layoutAnimations.map(location => location.key).sort(),
    unresolvedKeyframesLocations: gates.keyframesUnresolved.map(location => location.key).sort(),
  };
  if (previous && !forceUpdate) {
    const regressions = [];
    if (next.cubicBezierNonWhitelistedMax > previous.cubicBezierNonWhitelistedMax) regressions.push(`cubicBezierNonWhitelistedMax ${previous.cubicBezierNonWhitelistedMax} -> ${next.cubicBezierNonWhitelistedMax}`);
    if (next.layoutPropAnimationLocations.length > previous.layoutPropAnimationLocations.length) regressions.push(`layoutPropAnimationLocations ${previous.layoutPropAnimationLocations.length} -> ${next.layoutPropAnimationLocations.length}`);
    if (next.unresolvedKeyframesLocations.length > (previous.unresolvedKeyframesLocations ?? []).length) regressions.push(`unresolvedKeyframesLocations ${(previous.unresolvedKeyframesLocations ?? []).length} -> ${next.unresolvedKeyframesLocations.length}`);
    if (regressions.length > 0) {
      fail(`--update-baseline refused, live tree would raise the ratchet: ${regressions.join('; ')}. Fix the tree first, or rerun with --force plus a written reason.`);
      return;
    }
  }
  writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`Baseline written: ${relativePath(baselinePath)}`);
  console.log(`  cubicBezierNonWhitelistedMax: ${next.cubicBezierNonWhitelistedMax}`);
  console.log(`  layoutPropAnimationLocations: ${next.layoutPropAnimationLocations.length}`);
  console.log(`  unresolvedKeyframesLocations: ${next.unresolvedKeyframesLocations.length}`);
}

function runSelfTest() {
  const cases = [];
  const assert = (name, condition) => cases.push({ name, ok: Boolean(condition) });

  const deadFallback = analyzeFlintTokenDeadFallbacks(withoutComments('a { transition: var(--flint-ease-spring, cubic-bezier(0.22, 1, 0.36, 1)); }'));
  assert('dead-fallback analyzer fires on var(--flint-ease-spring, ...)', deadFallback.length === 1);
  assert('clean token use passes dead-fallback analyzer', analyzeFlintTokenDeadFallbacks(withoutComments('a { transition: var(--flint-ease-spring); }')).length === 0);

  const layoutHit = analyzeTransitions(withoutComments('a { transition: width 200ms ease; }'));
  assert('transition layout-property analyzer fires on `transition: width ...`', layoutHit.length === 1 && layoutHit[0].property === 'width');
  assert('transition analyzer ignores transform', analyzeTransitions(withoutComments('a { transition: transform 200ms var(--flint-ease-spring); }')).length === 0);
  assert('transition analyzer ignores `all` shorthand', analyzeTransitions(withoutComments('a { transition: all 200ms ease; }')).length === 0);

  const exemptSource = 'a { transition: width 200ms ease; /* motion-allow-layout: virtualized row measurement */ }';
  const exemptHit = analyzeTransitions(withoutComments(exemptSource));
  assert('motion-allow-layout exemption recognized (with reason)', exemptHit.length === 1 && isExemptFromLayoutGate(exemptSource, exemptHit[0].index));
  const bareExempt = 'a { transition: width 200ms ease; /* motion-allow-layout: */ }';
  const bareHit = analyzeTransitions(withoutComments(bareExempt));
  assert('bare motion-allow-layout (no reason) is NOT exempt', bareHit.length === 1 && !isExemptFromLayoutGate(bareExempt, bareHit[0].index));

  const kfInterior = analyzeKeyframesInteriors(withoutComments('@keyframes grow { from { width: 0; } to { width: 100px; } }'));
  assert('keyframes interior analyzer fires on width inside @keyframes', kfInterior.length >= 1);
  assert('keyframes interior analyzer ignores opacity', analyzeKeyframesInteriors(withoutComments('@keyframes fade { from { opacity: 0; } to { opacity: 1; } }')).length === 0);

  const defs = new Set(['known-anim']);
  assert('unresolved keyframes reference detected', analyzeKeyframesIntegrity(withoutComments('a { animation: does-not-exist 200ms var(--flint-ease-spring) both; }'), defs).length === 1);
  assert('resolved keyframes reference passes', analyzeKeyframesIntegrity(withoutComments('a { animation: known-anim 200ms infinite alternate; }'), defs).length === 0);
  assert('timing tokens are not mistaken for names', analyzeKeyframesIntegrity(withoutComments('a { animation: known-anim 200ms cubic-bezier(0.22, 1, 0.36, 1) both; }'), defs).length === 0);
  assert('!important is not mistaken for a name', analyzeKeyframesIntegrity(withoutComments('a { animation: none !important; }'), new Set()).length === 0);
  assert('nested calc() fragments are not mistaken for names', analyzeKeyframesIntegrity(withoutComments('a { animation: known-anim calc(var(--loop) * 2) var(--ease) infinite; }'), defs).length === 0);
  const interpolatedPatterns = [new RegExp('^flint-effort-orbit-[\\w-]*$')];
  assert('SCSS-interpolated keyframe family resolves', analyzeKeyframesIntegrity(withoutComments('a { animation: flint-effort-orbit-a 480ms ease-out; }'), new Set(), interpolatedPatterns).length === 0);
  assert('name outside the interpolated family still fails', analyzeKeyframesIntegrity(withoutComments('a { animation: unrelated-orbit 480ms; }'), new Set(), interpolatedPatterns).length === 1);

  const reducedComplete = analyzeReducedMotionCompleteness('@media (prefers-reduced-motion: reduce) { * { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; } }');
  assert('reduced-motion completeness passes a complete block', reducedComplete.blocks === 1 && reducedComplete.resetsAnimationDuration && reducedComplete.resetsTransitionDuration);
  const reducedPartial = analyzeReducedMotionCompleteness('@media (prefers-reduced-motion: reduce) { * { animation-duration: 0.01ms !important; } }');
  assert('reduced-motion completeness fails without transition-duration reset', !reducedPartial.resetsTransitionDuration);

  const failed = cases.filter(item => !item.ok);
  cases.forEach(item => console.log(`  ${item.ok ? 'PASS' : 'FAIL'}  ${item.name}`));
  if (failed.length > 0) {
    fail(`motion audit --self-test: ${failed.length}/${cases.length} fixture assertion(s) failed`);
    return;
  }
  console.log(`motion audit --self-test: PASS (${cases.length}/${cases.length} fixtures)`);
}

// -------------------------------------------------------------------- entry --

if (selfTestMode) {
  runSelfTest();
} else {
  const findings = await collectFindings();
  const { inventory, gates } = findings;

  console.log('OpenBitFun Web UI motion inventory');
  console.log(`Scanned ${findings.files.length} source files under src/web-ui/src.`);
  console.log(`Interactive handler attributes: ${inventory.interactiveHandlers}`);
  console.log(`Explicit data-motion opt-ins: ${inventory.motionOptIns}`);
  printLocations('transition: all', inventory.transitionAll);
  printLocations('scale(0)', inventory.scaleZero);
  printLocations('JavaScript smooth scrolling (verify keyboard and reduced-motion paths)', inventory.smoothScroll);
  printLocations('Files with infinite animation and no local reduced-motion rule', inventory.unguardedInfinite);

  const whitelistForInventory = new Set([
    normalizeCubicBezier('cubic-bezier(0.22, 1, 0.36, 1)'),
    normalizeCubicBezier('cubic-bezier(0.2, 1.08, 0.32, 1)'),
    normalizeCubicBezier('cubic-bezier(0.2, 0.8, 0.2, 1)'),
    normalizeCubicBezier('cubic-bezier(0.3, 0, 1, 1)'),
  ]);
  const cubicInventory = summarizeCubicBezier(gates.cubicBezier, whitelistForInventory);
  console.log(`\nflint ease/dur token dead fallbacks (var(--flint-…, <fallback>)): ${gates.flintDeadFallbacks.length} (hard gate max: 0)`);
  printLocations('flint token dead fallbacks', gates.flintDeadFallbacks);
  console.log(`\nnon-whitelisted cubic-bezier(...) occurrences: ${cubicInventory.nonWhitelisted.length}`);
  [...cubicInventory.byValue.entries()]
    .sort((left, right) => right[1].count - left[1].count)
    .forEach(([value, bucket]) => console.log(`  cubic-bezier(${value}): ${bucket.count}${bucket.allowed ? ' [whitelisted]' : ''}`));
  printLocations('non-whitelisted cubic-bezier locations', cubicInventory.nonWhitelisted);
  printLocations('layout-property animations (transition/@keyframes interior)', gates.layoutAnimations);
  printLocations('animation references without a matching @keyframes definition', gates.keyframesUnresolved);

  console.log(`\nDuplicate global keyframe names: ${inventory.duplicateKeyframes.length}`);
  inventory.duplicateKeyframes.slice(0, 40).forEach(([name, definitions]) => {
    console.log(`  ${name}: ${definitions.length}`);
    definitions.forEach(definition => console.log(`    ${definition.file}:${definition.line}`));
  });
  if (inventory.duplicateKeyframes.length > 40) {
    console.log(`  ... ${inventory.duplicateKeyframes.length - 40} more`);
  }

  if (checkMode || updateBaselineMode) {
    let baseline = null;
    try {
      baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
    } catch {
      baseline = null;
    }
    if (updateBaselineMode) {
      runUpdateBaseline(findings);
    } else if (!baseline) {
      fail(`motion audit --check: baseline file missing (${relativePath(baselinePath)}). Generate it once with --update-baseline after reviewing the inventory above.`);
    } else {
      runGateCheck(findings, baseline);
    }
  } else {
    console.log('\nThis command is an inventory by default. Pass --check to enforce the ratchet gates, --update-baseline to refresh scripts/motion-audit-baseline.json, or --self-test to prove the analyzers fire on synthetic violations.');
  }
}
