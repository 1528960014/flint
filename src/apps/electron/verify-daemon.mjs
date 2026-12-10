#!/usr/bin/env node
// Exercise the binary that will actually ship, not the file name, mtime or Cargo log.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRoot, sandboxEnv, seed } from './tests/regression/sandbox.mjs';

const self = fileURLToPath(import.meta.url);

export function verifyDaemon(binary) {
  const bin = fs.realpathSync(binary);
  const root = createRoot();
  try {
    const env = sandboxEnv(root, bin, 9);
    seed(root, env);
    const run = spawnSync(process.execPath, [self, '--probe'], {
      env,
      cwd: root,
      stdio: 'inherit',
      windowsHide: true,
      timeout: 90_000,
    });
    if (run.error) throw run.error;
    assert.equal(run.status, 0, 'Flint configuration probe failed: ' + bin);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === self) {
  if (process.argv[2] === '--probe') {
    assert.equal(process.cwd(), process.env.FLINT_GATE_ROOT);
    const { FlintDaemonClient } = await import('./src/daemonClient.ts');
    const daemon = new FlintDaemonClient({ onHostEvent() {}, requestTimeoutMs: 30_000 });
    daemon.start();
    try {
      await daemon.invoke('initialize_acp_clients');
      const clients = await daemon.invoke('get_acp_clients');
      assert.ok(
        Array.isArray(clients) && clients.some(c => c.id === 'gate'),
        'isolated Flint ACP config was not loaded',
      );
      console.log(
        '[verify-daemon] Flint config initialized and isolated ACP client found:',
        process.env.FLINT_DAEMON_BIN,
      );
    } finally {
      await daemon.stopAndWait();
    }
  } else {
    verifyDaemon(process.argv[2]);
  }
}
