#!/usr/bin/env node
// Unified worktree governance for feature development based on
// YunMengXue42/flint@main. One tool to create, inspect and safely clean up
// feature worktrees, so branches stop living in hand-maintained fork folders.
//
// Safety contract:
//   - cleanup only ever removes worktrees whose branch is fully merged into
//     main AND whose tree is clean; dirty trees are reported, never deleted;
//   - branches are deleted with `git branch -d` (safe delete), which refuses
//     unmerged branches on its own as a second guard;
//   - cleanup never touches the main checkout or bare entries.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const WORKTREE_USAGE = `Usage: node scripts/worktree-dev.mjs <command> [args]

Commands:
  create <slug> [--base main] [--root <dir>]
      Fetch origin, then create a worktree at <root>/flint-<slug> with a new
      branch feat/<slug> based on <base>.
  list
      List every worktree with its branch, ahead/behind counts versus main,
      dirty file count, and whether it is safe to clean up.
  cleanup [--merged] [--dry-run]
      Remove worktrees whose branch is fully merged into main and whose tree
      is clean. Dirty or unmerged worktrees are only reported. --dry-run
      prints the plan without touching anything.
  help
      Show this help.

The worktrees root defaults to <repo-parent>/flint-worktrees so the main
checkout stays clean.`;

export function validateSlug(slug) {
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(slug)) {
    throw new Error(
      `Invalid worktree slug: ${slug}. Use lowercase letters, digits, dots, dashes or underscores, ` +
        'starting with a letter or digit (e.g. collab-room-2).',
    );
  }
  if (slug.includes('..')) {
    throw new Error(`Invalid worktree slug: ${slug} must not contain path traversal`);
  }
  return slug;
}

export function branchFor(slug) {
  return `feat/${validateSlug(slug)}`;
}

export function worktreeDirFor(root, slug) {
  validateSlug(slug);
  return path.join(root, `flint-${slug}`);
}

export function defaultWorktreeRoot(repoRoot) {
  return path.resolve(repoRoot, '..', 'flint-worktrees');
}

export function parseWorktreeArgs(argv) {
  const parsed = { command: undefined, slug: undefined, base: 'main', root: undefined, merged: true, dryRun: false };
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      parsed.dryRun = true;
      continue;
    }
    if (arg === '--merged') {
      parsed.merged = true;
      continue;
    }
    if (arg === '--base' || arg === '--root') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`Missing value for ${arg}\n\n${WORKTREE_USAGE}`);
      }
      i += 1;
      if (arg === '--base') parsed.base = value;
      else parsed.root = value;
      continue;
    }
    if (arg.startsWith('--')) {
      throw new Error(`Unknown option: ${arg}\n\n${WORKTREE_USAGE}`);
    }
    positionals.push(arg);
  }
  const [command, second] = positionals;
  if (!command) {
    throw new Error(`Missing command (create|list|cleanup|help)\n\n${WORKTREE_USAGE}`);
  }
  if (!['create', 'list', 'cleanup', 'help'].includes(command)) {
    throw new Error(`Unknown command: ${command} (create|list|cleanup|help)\n\n${WORKTREE_USAGE}`);
  }
  if (positionals.length > 2) {
    throw new Error(`Unexpected extra arguments: ${positionals.slice(2).join(', ')}\n\n${WORKTREE_USAGE}`);
  }
  parsed.command = command;
  if (command === 'create') {
    if (!second) {
      throw new Error(`create requires a slug: node scripts/worktree-dev.mjs create <slug>\n\n${WORKTREE_USAGE}`);
    }
    parsed.slug = second;
  } else if (second !== undefined) {
    throw new Error(`Unexpected argument: ${second}\n\n${WORKTREE_USAGE}`);
  }
  return parsed;
}

// `git worktree list --porcelain` blocks: worktree <path>, HEAD <sha>,
// branch <ref>, with `bare` or `detached` markers possible.
export function parseWorktreeList(porcelainOutput) {
  const worktrees = [];
  let current = null;
  for (const rawLine of String(porcelainOutput).split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.trim()) {
      if (current) worktrees.push(current);
      current = null;
      continue;
    }
    const [key, ...rest] = line.split(' ');
    const value = rest.join(' ');
    if (key === 'worktree') {
      if (current) worktrees.push(current);
      current = { path: value, head: null, branch: null, bare: false, detached: false };
    } else if (!current) {
      throw new Error(`Unexpected git worktree list output line: ${line}`);
    } else if (key === 'HEAD') {
      current.head = value;
    } else if (key === 'branch') {
      current.branch = value.replace(/^refs\/heads\//, '');
    } else if (key === 'bare') {
      current.bare = true;
    } else if (key === 'detached') {
      current.detached = true;
    }
  }
  if (current) worktrees.push(current);
  return worktrees;
}

// `git rev-list --left-right --count main...branch` -> "behind\tahead"
// (left = commits only in base/main, right = commits only in branch).
export function parseAheadBehind(output) {
  const parts = String(output).trim().split(/\s+/);
  if (parts.length !== 2 || parts.some((part) => !/^\d+$/.test(part))) {
    throw new Error(`Unexpected rev-list --count output: ${output}`);
  }
  return { ahead: Number(parts[1]), behind: Number(parts[0]) };
}

/**
 * Pure cleanup decisions. A worktree is removable only when it has a branch,
 * is not the base branch itself, has zero dirty files, and is fully merged
 * into the base branch (ahead === 0). Everything else is kept with a reason.
 */
export function planWorktreeCleanup({ worktrees, baseBranch = 'main', dirtyCounts, aheadBehind }) {
  const decisions = [];
  for (const worktree of worktrees) {
    const base = { path: worktree.path, branch: worktree.branch, action: 'keep', reason: '' };
    const dirty = dirtyCounts.get(worktree.path);
    const counts = aheadBehind.get(worktree.path);
    if (worktree.bare || worktree.detached || !worktree.branch) {
      base.reason = 'bare or detached checkout, not managed here';
    } else if (worktree.branch === baseBranch) {
      base.reason = 'the base checkout itself';
    } else if (dirty === undefined || dirty < 0) {
      base.reason = 'git status probe failed — refusing to delete';
    } else if (dirty > 0) {
      base.reason = `dirty tree (${dirty} entries) — never force-deleted`;
    } else if (!counts || counts.ahead < 0) {
      base.reason = `git merge probe failed against ${baseBranch} — refusing to delete`;
    } else if (counts.ahead > 0) {
      base.reason = `not fully merged into ${baseBranch} (${counts.ahead} commit(s) ahead)`;
    } else {
      base.action = 'remove';
      base.reason = `fully merged into ${baseBranch} and clean`;
    }
    decisions.push(base);
  }
  return decisions;
}

export function cleanupRunPlan(decisions) {
  return decisions.filter((decision) => decision.action === 'remove');
}

export function createDefaultIo() {
  return {
    runGit(args, { cwd = REPO_ROOT } = {}) {
      return spawnSync('git', args, { encoding: 'utf8', cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    },
    fs,
    log: (...parts) => console.log(...parts),
    warn: (...parts) => console.warn(...parts),
    repoRoot: REPO_ROOT,
  };
}

function assertOk(result, label) {
  if (result.error) {
    throw new Error(`${label} failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`${label} failed with exit code ${result.status}\n${(result.stderr || result.stdout || '').trim()}`);
  }
  return result;
}

export async function runWorktreeCommand(parsed, io = createDefaultIo()) {
  switch (parsed.command) {
    case 'help':
      io.log(WORKTREE_USAGE);
      return null;
    case 'create':
      return createWorktree(parsed, io);
    case 'list':
      return listWorktrees(parsed, io);
    case 'cleanup':
      return cleanupWorktrees(parsed, io);
    default:
      throw new Error(`Unknown command: ${parsed.command}`);
  }
}

function createWorktree(parsed, io) {
  const slug = validateSlug(parsed.slug);
  const branch = branchFor(slug);
  const root = parsed.root || defaultWorktreeRoot(io.repoRoot);
  const dir = worktreeDirFor(root, slug);
  if (io.fs.existsSync(dir)) {
    throw new Error(`Worktree directory already exists: ${dir}`);
  }
  assertOk(io.runGit(['fetch', 'origin', '--prune']), 'git fetch origin');
  assertOk(io.runGit(['worktree', 'add', '-b', branch, dir, parsed.base]), 'git worktree add');
  io.log(`[worktree-dev] created ${dir} on ${branch} (base ${parsed.base})`);
  return { command: 'create', dir, branch };
}

function collectWorktreeFacts(parsed, io) {
  const porcelain = assertOk(io.runGit(['worktree', 'list', '--porcelain']), 'git worktree list').stdout;
  const worktrees = parseWorktreeList(porcelain);
  const dirtyCounts = new Map();
  const aheadBehind = new Map();
  for (const worktree of worktrees) {
    if (worktree.bare || worktree.detached || !worktree.branch || worktree.branch === parsed.base) continue;
    const status = io.runGit(['status', '--porcelain'], { cwd: worktree.path });
    dirtyCounts.set(worktree.path, status.status === 0 ? status.stdout.split('\n').filter((line) => line.trim()).length : -1);
    const count = io.runGit(['rev-list', '--left-right', '--count', `${parsed.base}...${worktree.branch}`]);
    aheadBehind.set(worktree.path, count.status === 0 ? parseAheadBehind(count.stdout) : { ahead: -1, behind: -1 });
  }
  return { worktrees, dirtyCounts, aheadBehind };
}

function listWorktrees(parsed, io) {
  const { worktrees, dirtyCounts, aheadBehind } = collectWorktreeFacts(parsed, io);
  io.log('WORKTREE  BRANCH  AHEAD  BEHIND  DIRTY  SAFE-TO-CLEAN');
  const rows = worktrees.map((worktree) => {
    const dirty = dirtyCounts.get(worktree.path) ?? 0;
    const counts = aheadBehind.get(worktree.path) ?? { ahead: 0, behind: 0 };
    const safe = worktree.branch && worktree.branch !== parsed.base && dirty === 0 && counts.ahead === 0;
    io.log(
      [
        worktree.path,
        worktree.branch || (worktree.bare ? '(bare)' : '(detached)'),
        counts.ahead,
        counts.behind,
        dirty < 0 ? '?' : dirty,
        safe ? 'yes' : 'no',
      ].join('  '),
    );
    return { path: worktree.path, branch: worktree.branch, ...counts, dirty, safeToClean: Boolean(safe) };
  });
  return { command: 'list', rows };
}

function cleanupWorktrees(parsed, io) {
  const { worktrees, dirtyCounts, aheadBehind } = collectWorktreeFacts(parsed, io);
  const decisions = planWorktreeCleanup({ worktrees, baseBranch: parsed.base, dirtyCounts, aheadBehind });
  const removed = [];
  for (const decision of decisions) {
    const label = parsed.dryRun && decision.action === 'remove' ? 'would-remove' : decision.action;
    io.log(`[worktree-dev] ${label}: ${decision.path} (${decision.branch || 'no branch'}) — ${decision.reason}`);
    if (decision.action !== 'remove' || parsed.dryRun) continue;
    assertOk(io.runGit(['worktree', 'remove', decision.path]), 'git worktree remove');
    // Safe delete: -d refuses to drop commits that are not merged anywhere.
    assertOk(io.runGit(['branch', '-d', decision.branch]), 'git branch -d');
    removed.push(decision);
  }
  io.log(`[worktree-dev] cleanup: ${removed.length} worktree(s) removed, ${decisions.length - removed.length} kept`);
  return { command: 'cleanup', dryRun: parsed.dryRun, removed, decisions };
}

export async function main(argv) {
  const parsed = parseWorktreeArgs(argv);
  return runWorktreeCommand(parsed, createDefaultIo());
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then(() => {
      process.exitCode = 0;
    })
    .catch((error) => {
      console.error(`[worktree-dev] ${error.message || error}`);
      process.exitCode = 1;
    });
}
