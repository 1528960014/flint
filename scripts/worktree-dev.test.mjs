import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import {
  branchFor,
  cleanupRunPlan,
  defaultWorktreeRoot,
  parseAheadBehind,
  parseWorktreeArgs,
  parseWorktreeList,
  planWorktreeCleanup,
  runWorktreeCommand,
  validateSlug,
  worktreeDirFor,
} from './worktree-dev.mjs';

const PORCELAIN = [
  'worktree C:/repo/flint',
  'HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  'branch refs/heads/main',
  '',
  'worktree C:/wt/flint-collab-room',
  'HEAD bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  'branch refs/heads/feat/collab-room',
  '',
  'worktree C:/wt/flint-merged',
  'HEAD cccccccccccccccccccccccccccccccccccccccc',
  'branch refs/heads/feat/merged',
  '',
].join('\n');

function fakeIo(responses, recorded = { git: [], lines: [] }, exists = () => false) {
  return {
    runGit: (args, options) => {
      recorded.git.push({ args, options });
      const handler = responses(args, options);
      if (!handler) throw new Error(`unexpected git args: ${args.join(' ')}`);
      return handler;
    },
    fs: { existsSync: (file) => exists(file) },
    log: (line) => recorded.lines.push(line),
    warn: (line) => recorded.lines.push(line),
    repoRoot: 'C:/repo/flint',
  };
}

function factsIo(recorded, { dirty = {}, ahead = {} } = {}) {
  return fakeIo(
    (args, options) => {
      if (args[0] === 'worktree' && args[1] === 'list') return { status: 0, stdout: PORCELAIN, stderr: '' };
      if (args[0] === 'status') {
        const lines = dirty[options?.cwd] ?? [];
        return { status: 0, stdout: `${lines.join('\n')}${lines.length ? '\n' : ''}`, stderr: '' };
      }
      if (args[0] === 'rev-list') {
        const branch = args[3].split('...')[1];
        const counts = ahead[branch] ?? { ahead: 0, behind: 0 };
        return { status: 0, stdout: `${counts.behind}\t${counts.ahead}`, stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'remove') return { status: 0, stdout: '', stderr: '' };
      if (args[0] === 'branch' && args[1] === '-d') return { status: 0, stdout: '', stderr: '' };
      return null;
    },
    recorded,
  );
}

test('validateSlug keeps slugs repository-safe', () => {
  for (const slug of ['collab-room-2', 'k6', 'fix_bug', 'a.b']) {
    assert.equal(validateSlug(slug), slug);
  }
  for (const slug of ['', 'Collab-Room', '-lead', 'has space', 'a/b', 'a..b', '.']) {
    assert.throws(() => validateSlug(slug), /Invalid worktree slug/);
  }
  assert.equal(branchFor('collab-room-2'), 'feat/collab-room-2');
  assert.equal(worktreeDirFor('C:/wt', 'collab-room-2'), path.join('C:/wt', 'flint-collab-room-2'));
  assert.equal(defaultWorktreeRoot('/repo/flint'), path.resolve('/repo', 'flint-worktrees'));
});

test('parseWorktreeArgs understands the three commands and their flags', () => {
  const create = parseWorktreeArgs(['create', 'collab-room-2']);
  assert.equal(create.command, 'create');
  assert.equal(create.slug, 'collab-room-2');
  assert.equal(create.base, 'main');

  const custom = parseWorktreeArgs(['create', 'k6', '--base', 'release-1.2', '--root', 'D:/wt']);
  assert.equal(custom.base, 'release-1.2');
  assert.equal(custom.root, 'D:/wt');

  const list = parseWorktreeArgs(['list']);
  assert.equal(list.command, 'list');

  const cleanup = parseWorktreeArgs(['cleanup', '--dry-run']);
  assert.equal(cleanup.command, 'cleanup');
  assert.equal(cleanup.dryRun, true);
  assert.equal(cleanup.merged, true);

  assert.throws(() => parseWorktreeArgs([]), /Missing command/);
  assert.throws(() => parseWorktreeArgs(['explode']), /Unknown command/);
  assert.throws(() => parseWorktreeArgs(['create']), /requires a slug/);
  assert.throws(() => parseWorktreeArgs(['create', 'a', 'b', 'c']), /Unexpected extra arguments/);
  assert.throws(() => parseWorktreeArgs(['list', 'stray']), /Unexpected argument/);
  assert.throws(() => parseWorktreeArgs(['cleanup', '--force']), /Unknown option/);
  assert.throws(() => parseWorktreeArgs(['create', 'x', '--base']), /Missing value/);
});

test('parseWorktreeList and parseAheadBehind read git porcelain output', () => {
  const worktrees = parseWorktreeList(PORCELAIN);
  assert.deepEqual(worktrees, [
    { path: 'C:/repo/flint', head: 'a'.repeat(40), branch: 'main', bare: false, detached: false },
    { path: 'C:/wt/flint-collab-room', head: 'b'.repeat(40), branch: 'feat/collab-room', bare: false, detached: false },
    { path: 'C:/wt/flint-merged', head: 'c'.repeat(40), branch: 'feat/merged', bare: false, detached: false },
  ]);
  const bare = parseWorktreeList('worktree C:/git\nbare\n');
  assert.deepEqual(bare, [{ path: 'C:/git', head: null, branch: null, bare: true, detached: false }]);
  const detached = parseWorktreeList('worktree C:/git\nHEAD abcd\ndetached\n');
  assert.equal(detached[0].detached, true);
  assert.throws(() => parseWorktreeList('garbage-line'), /Unexpected git worktree list output/);
  assert.deepEqual(parseAheadBehind('2\t0'), { ahead: 0, behind: 2 });
  assert.deepEqual(parseAheadBehind('0\t1'), { ahead: 1, behind: 0 });
  assert.throws(() => parseAheadBehind('nonsense'), /Unexpected rev-list --count output/);
});

test('planWorktreeCleanup only removes merged and clean worktrees', () => {
  const worktrees = parseWorktreeList(PORCELAIN);
  const dirtyCounts = new Map([
    ['C:/repo/flint', 0],
    ['C:/wt/flint-collab-room', 3],
    ['C:/wt/flint-merged', 0],
  ]);
  const aheadBehind = new Map([
    ['C:/repo/flint', { ahead: 0, behind: 0 }],
    ['C:/wt/flint-collab-room', { ahead: 1, behind: 0 }],
    ['C:/wt/flint-merged', { ahead: 0, behind: 2 }],
  ]);
  const decisions = planWorktreeCleanup({ worktrees, baseBranch: 'main', dirtyCounts, aheadBehind });
  assert.equal(decisions[0].action, 'keep');
  assert.match(decisions[0].reason, /base checkout itself/);
  assert.equal(decisions[1].action, 'keep');
  assert.match(decisions[1].reason, /dirty tree \(3 entries\)/);
  assert.equal(decisions[2].action, 'remove');
  assert.match(decisions[2].reason, /fully merged into main and clean/);
  assert.deepEqual(cleanupRunPlan(decisions), [decisions[2]]);

  const unmerged = planWorktreeCleanup({
    worktrees: [{ path: 'C:/wt/x', branch: 'feat/x', bare: false, detached: false }],
    dirtyCounts: new Map([['C:/wt/x', 0]]),
    aheadBehind: new Map([['C:/wt/x', { ahead: 2, behind: 0 }]]),
  });
  assert.equal(unmerged[0].action, 'keep');
  assert.match(unmerged[0].reason, /not fully merged into main \(2 commit\(s\) ahead\)/);
  assert.deepEqual(cleanupRunPlan(unmerged), [], 'unmerged branches are never removable');

  const detached = planWorktreeCleanup({
    worktrees: [{ path: 'C:/wt/d', branch: null, bare: false, detached: true }],
    dirtyCounts: new Map(),
    aheadBehind: new Map(),
  });
  assert.equal(detached[0].action, 'keep');
  assert.match(detached[0].reason, /bare or detached/);
});

test('runWorktreeCommand create fetches origin and adds the worktree on a new branch', async () => {
  const recorded = { git: [], lines: [] };
  const io = fakeIo(
    (args) => {
      if (args[0] === 'fetch') return { status: 0, stdout: '', stderr: '' };
      if (args[0] === 'worktree' && args[1] === 'add') return { status: 0, stdout: '', stderr: '' };
      return null;
    },
    recorded,
  );
  const result = await runWorktreeCommand(parseWorktreeArgs(['create', 'collab-room-2', '--root', 'C:/wt']), io);
  assert.equal(result.dir, path.join('C:/wt', 'flint-collab-room-2'));
  assert.equal(result.branch, 'feat/collab-room-2');
  assert.deepEqual(recorded.git.map((entry) => entry.args), [
    ['fetch', 'origin', '--prune'],
    ['worktree', 'add', '-b', 'feat/collab-room-2', path.join('C:/wt', 'flint-collab-room-2'), 'main'],
  ]);

  const existingRecorded = { git: [], lines: [] };
  const existing = fakeIo(() => null, existingRecorded, () => true);
  await assert.rejects(() => runWorktreeCommand(parseWorktreeArgs(['create', 'collab-room-2', '--root', 'C:/wt']), existing),
    /already exists/,
  );
  assert.equal(existingRecorded.git.length, 0, 'no git call happens when the directory already exists');

  const fetchRecorded = { git: [], lines: [] };
  const fetchFails = fakeIo((args) => (args[0] === 'fetch' ? { status: 128, stdout: '', stderr: 'no remote' } : null), fetchRecorded);
  await assert.rejects(
    () => runWorktreeCommand(parseWorktreeArgs(['create', 'collab-room-2', '--root', 'C:/wt']), fetchFails),
    /git fetch origin failed with exit code 128/,
  );
  assert.equal(fetchRecorded.git.length, 1, 'worktree add never runs when the fetch fails');
});

test('runWorktreeCommand list reports ahead/behind, dirty files, and safety', async () => {
  const recorded = { git: [], lines: [] };
  const io = factsIo(recorded, {
    dirty: { 'C:/wt/flint-collab-room': ['M src/a.ts', '?? src/b.ts'] },
    ahead: {
      'feat/collab-room': { ahead: 1, behind: 2 },
      'feat/merged': { ahead: 0, behind: 5 },
    },
  });
  const result = await runWorktreeCommand(parseWorktreeArgs(['list']), io);
  assert.equal(result.rows.length, 3);
  const main = result.rows[0];
  const feature = result.rows[1];
  const merged = result.rows[2];
  assert.equal(main.safeToClean, false, 'the base checkout is never cleanable');
  assert.equal(feature.dirty, 2);
  assert.equal(feature.ahead, 1);
  assert.equal(feature.behind, 2);
  assert.equal(feature.safeToClean, false);
  assert.equal(merged.dirty, 0);
  assert.equal(merged.ahead, 0);
  assert.equal(merged.safeToClean, true);
  assert.match(recorded.lines.join('\n'), /WORKTREE  BRANCH  AHEAD  BEHIND  DIRTY  SAFE-TO-CLEAN/);
});

test('runWorktreeCommand cleanup refuses dirty trees, removes only merged ones, and honours --dry-run', async () => {
  const dirty = { 'C:/wt/flint-collab-room': ['M src/a.ts'] };
  const ahead = {
    'feat/collab-room': { ahead: 0, behind: 0 },
    'feat/merged': { ahead: 0, behind: 9 },
  };

  const realRecorded = { git: [], lines: [] };
  const result = await runWorktreeCommand(parseWorktreeArgs(['cleanup']), factsIo(realRecorded, { dirty, ahead }));
  assert.deepEqual(result.removed.map((decision) => decision.branch), ['feat/merged']);
  const mutating = realRecorded.git.filter((entry) => entry.args[0] === 'worktree' && entry.args[1] === 'remove');
  assert.equal(mutating.length, 1);
  assert.deepEqual(mutating[0].args, ['worktree', 'remove', 'C:/wt/flint-merged']);
  assert.deepEqual(realRecorded.git.at(-1).args, ['branch', '-d', 'feat/merged'], 'branch deleted with safe -d');
  assert.match(realRecorded.lines.at(-1), /1 worktree\(s\) removed, 2 kept/);

  const dryRecorded = { git: [], lines: [] };
  const dryResult = await runWorktreeCommand(parseWorktreeArgs(['cleanup', '--dry-run']), factsIo(dryRecorded, { dirty, ahead }));
  assert.equal(dryResult.removed.length, 0, 'dry-run removes nothing');
  assert.equal(dryRecorded.git.filter((entry) => entry.args[0] === 'worktree' && entry.args[1] === 'remove').length, 0);
  assert.match(dryRecorded.lines.join('\n'), /would-remove: C:\/wt\/flint-merged/);
  assert.match(dryRecorded.lines.join('\n'), /dirty tree \(1 entries\)/);
});

test('help prints the usage without touching git', async () => {
  const recorded = { git: [], lines: [] };
  const io = fakeIo(() => null, recorded);
  const result = await runWorktreeCommand(parseWorktreeArgs(['help']), io);
  assert.equal(result, null);
  assert.equal(recorded.git.length, 0);
  assert.match(recorded.lines.join('\n'), /cleanup \[--merged\] \[--dry-run\]/);
});

test('planWorktreeCleanup fails closed when git status or rev-list probes return -1 or missing entries', () => {
  const decisions = planWorktreeCleanup({
    worktrees: [
      { path: 'C:/wt/probe-dirty-fail', branch: 'feat/a', bare: false, detached: false },
      { path: 'C:/wt/probe-ahead-fail', branch: 'feat/b', bare: false, detached: false },
      { path: 'C:/wt/probe-missing', branch: 'feat/c', bare: false, detached: false },
    ],
    dirtyCounts: new Map([
      ['C:/wt/probe-dirty-fail', -1],
      ['C:/wt/probe-ahead-fail', 0],
    ]),
    aheadBehind: new Map([
      ['C:/wt/probe-dirty-fail', { ahead: 0, behind: 0 }],
      ['C:/wt/probe-ahead-fail', { ahead: -1, behind: -1 }],
    ]),
  });
  assert.deepEqual(cleanupRunPlan(decisions), [], 'probe failures must never schedule a worktree for deletion');
  assert.match(decisions[0].reason, /git status probe failed/);
  assert.match(decisions[1].reason, /git merge probe failed/);
  assert.match(decisions[2].reason, /git status probe failed/);
});
