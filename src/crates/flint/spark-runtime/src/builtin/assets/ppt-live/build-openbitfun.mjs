// ─────────────────────────────────────────────────────────────────────────────
// PPT Live v2 — single-pass React + TypeScript bundle build
//
// Produces dist/ui.bundle.js, which is embedded into Rust via include_str!
// (see src/crates/flint/spark-runtime/src/builtin_spec.rs → BUILTIN_SPARKS).
//
// Resolves react, react-dom, zustand from src/web-ui/node_modules so the root
// workspace lockfile stays untouched.
// ─────────────────────────────────────────────────────────────────────────────
import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const appDir = path.dirname(fileURLToPath(import.meta.url));
function findRepoRoot(startDir) {
  let current = startDir;
  for (let i = 0; i < 12; i += 1) {
    if (existsSync(path.join(current, 'pnpm-workspace.yaml')) || existsSync(path.join(current, 'src', 'web-ui', 'node_modules'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(startDir, '../../../../../../../..');
}
const repoRoot = findRepoRoot(appDir);
const webUiNodeModules = path.join(repoRoot, 'src', 'web-ui', 'node_modules');
const rootNodeModules = path.join(repoRoot, 'node_modules');
const outfile = path.join(appDir, 'dist', 'ui.bundle.js');

await mkdir(path.dirname(outfile), { recursive: true });

await build({
  entryPoints: [path.join(appDir, 'ui.js')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  loader: {
    '.js': 'js',
    '.jsx': 'jsx',
    '.ts': 'ts',
    '.tsx': 'tsx',
  },
  nodePaths: [webUiNodeModules, rootNodeModules],
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  minify: false,
  legalComments: 'none',
});

const bundledSource = await readFile(outfile, 'utf8');
await writeFile(outfile, bundledSource.replaceAll('` \n`', '" \\n"'));
