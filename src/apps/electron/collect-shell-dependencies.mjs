import { readFile } from 'node:fs/promises';
import path from 'node:path';

// electron-builder otherwise retries at the workspace root when the shell's
// production tree is empty. False skips both rebuild and dependency copying;
// keep the normal collector (including native rebuilds) for declared externals.
export default async function beforeBuild({ appDir }) {
  const pkg = JSON.parse(await readFile(path.join(appDir, 'package.json'), 'utf8'));
  if (pkg.name !== '@flint/electron-shell') {
    throw new Error(`Expected @flint/electron-shell at ${appDir}, got ${pkg.name}`);
  }
  return ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies']
    .some(key => Object.keys(pkg[key] ?? {}).length > 0);
}
