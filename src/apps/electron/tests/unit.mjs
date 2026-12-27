import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRoot, resolveDaemon, sandboxEnv, shell } from './regression/sandbox.mjs';

// Some unit tests import main.ts (which reads the saved UI track), and the optional
// daemonClient test spawns a real sidecar. Isolate both even with no env overrides.
const daemon = resolveDaemon(false);
const root = createRoot();
try {
  const env = sandboxEnv(root, daemon, 9);
  const { status, error } = spawnSync(process.execPath,
    ['--experimental-test-module-mocks', '--test', ...process.argv.slice(2), 'src/*.test.ts', 'tests/unit/*.test.ts', 'tests/unit/*.test.mjs'],
    { cwd: shell, stdio: 'inherit', windowsHide: true, env });
  if (error) throw error;
  process.exitCode = status ?? 1;
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}
