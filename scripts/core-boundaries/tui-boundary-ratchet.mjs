import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';

import {
  tuiLegacyBackendBudgets,
  tuiLegacyBackendMarkers,
  tuiForbiddenSurfaceServiceMarkers,
} from './rules/tui-boundary-rules.mjs';

const cliRoot = 'src/apps/cli';

// A desktop-only checkout omits the entire CLI. A declared member or a
// partially present CLI still owns its checks; a missing ui/ isn't an opt-out.
export function cliSurfaceIncluded(root, workspaceMembers) {
  return workspaceMembers.includes(cliRoot) || existsSync(join(root, cliRoot));
}

const scanRoots = [
  ['src/apps/cli/src/ui', 'directory'],
  ['src/apps/cli/src/modes/chat.rs', 'file'],
  ['src/apps/cli/src/modes/chat', 'directory'],
];

function countLiteral(text, marker) {
  let count = 0;
  let offset = 0;
  while ((offset = text.indexOf(marker, offset)) >= 0) {
    count += 1;
    offset += marker.length;
  }
  return count;
}

function walkFiles(dir, visit) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      walkFiles(path, visit);
    } else {
      visit(path);
    }
  }
}

export function checkTuiLegacyBackendRatchet(root) {
  const failures = [];
  const seenPaths = new Set();

  for (const [scanRoot, kind] of scanRoots) {
    const path = join(root, ...scanRoot.split('/'));
    const visit = (filePath) => {
      if (!filePath.endsWith('.rs')) return;
      const repoPath = relative(root, filePath).replace(/\\/g, '/');
      if (seenPaths.has(repoPath)) return;
      seenPaths.add(repoPath);
      const text = readFileSync(filePath, 'utf8');

      for (const marker of tuiForbiddenSurfaceServiceMarkers) {
        if (text.includes(marker)) {
          failures.push({
            path: filePath,
            line: 1,
            message:
              `TUI controllers must call existing owner/service APIs directly; remove forbidden surface-service wrapper marker ${marker}`,
          });
        }
      }

      for (const marker of tuiLegacyBackendMarkers) {
        const actual = countLiteral(text, marker);
        const allowed = tuiLegacyBackendBudgets[repoPath]?.[marker] ?? 0;
        if (actual > allowed) {
          failures.push({
            path: filePath,
            line: 1,
            message:
              `TUI backend direct-call debt must only decrease; marker ${marker} has ${actual} occurrences, budget ${allowed}. Route Runtime work through CliAgentRuntimeClient and non-Runtime work through the existing owner/service API`,
          });
        }
      }
    };

    const stat = statSync(path, { throwIfNoEntry: false });
    if (kind === 'directory' ? !stat?.isDirectory() : !stat?.isFile()) {
      failures.push({ path, line: 1, message: `Expected CLI TUI scan root to be a ${kind}` });
    } else if (kind === 'directory') {
      walkFiles(path, visit);
    } else {
      visit(path);
    }
  }

  return failures;
}
