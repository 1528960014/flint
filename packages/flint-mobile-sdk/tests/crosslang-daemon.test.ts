import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import readline from 'node:readline';
import { describe, expect, it } from 'vitest';
import { WebSocket as WsImpl } from 'ws';
import { FlintMobileClient, generateDeviceIdentity } from '../src/index.js';

const DAEMON_BIN = process.env.FLINT_CROSSLANG_DAEMON_BIN;
const shouldRun = Boolean(DAEMON_BIN && existsSync(DAEMON_BIN));

function createDaemonHarness(binPath: string) {
  const tempRoot = mkdtempSync(join(tmpdir(), 'flint-mobile-crosslang-'));
  const proc = spawn(binPath, ['--stdio'], {
    env: {
      ...process.env,
      FLINT_DATA_DIR: tempRoot,
      OPENBITFUN_USER_ROOT: tempRoot,
      OPENBITFUN_HOME: tempRoot,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const events: Array<{ event: string; payload: unknown }> = [];
  let seq = 0;

  const rl = readline.createInterface({ input: proc.stdout });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: any;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const h = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (msg.error) {
        h.reject(new Error(`RPC ${msg.id} error: ${msg.error.message}`));
      } else {
        h.resolve(msg.result);
      }
    } else if (msg.method === 'host/event' && msg.params) {
      events.push(msg.params);
    }
  });

  let stderrBuf = '';
  proc.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
  });

  function call(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = `rpc_${++seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout calling ${method}. stderr=${stderrBuf.slice(-400)}`));
      }, 20000);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async function close() {
    try {
      proc.stdin.end();
    } catch {}
    await new Promise<void>((r) => {
      const t = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {}
        r();
      }, 3000);
      proc.once('exit', () => {
        clearTimeout(t);
        r();
      });
    });
    rmSync(tempRoot, { recursive: true, force: true });
  }

  return { call, events, close, getStderr: () => stderrBuf };
}

describe.skipIf(!shouldRun)('Cross-language E2E: real Rust flint-daemon.exe <-> @flint/mobile-sdk', () => {
  it('pairs over LAN WS, invokes encrypted mobile/v1 RPCs, resumes without QR, and honors revoke', async () => {
    const daemon = createDaemonHarness(DAEMON_BIN!);
    try {
      const initial = await daemon.call('mobile_gateway_status', {});
      expect(initial.enabled).toBe(false);
      expect(typeof initial.hostId).toBe('string');

      const configured = await daemon.call('mobile_gateway_configure', {
        enabled: true,
        lanPort: 0,
        hostName: 'Flint-Test-CrossLang-Smoke',
      });
      expect(configured.enabled).toBe(true);
      expect(configured.lanListening).toBe(true);
      expect(configured.lanPort).toBeGreaterThan(0);
      expect(configured.lanUrls.length).toBeGreaterThan(0);

      const qr = await daemon.call('mobile_gateway_create_pairing_qr', { ttlSecs: 300 });
      expect(qr.qrUri).toMatch(/^flint:\/\/pair\/v1\?d=/);
      expect(qr.qrSvg).toContain('<svg');

      const identity = generateDeviceIdentity();
      const client = new FlintMobileClient({
        identity,
        webSocketFactory: (url: string) => new WsImpl(url) as unknown as WebSocket,
        lanProbeTimeoutMs: 2500,
      });

      const pairedHost = await client.pair(qr.qrUri, 'Android-CrossLang-Smoke');
      expect(pairedHost.hostName).toBe('Flint-Test-CrossLang-Smoke');
      expect(client.getState()).toBe('connected_lan');

      const status = await client.getHostStatus();
      expect(status.hostName).toBe('Flint-Test-CrossLang-Smoke');
      expect(typeof status.epoch).toBe('number');

      const assistants = await client.listAssistants();
      expect(Array.isArray(assistants.assistants)).toBe(true);

      const approvals = await client.listApprovals({ includeResolved: true });
      expect(Array.isArray(approvals.pending)).toBe(true);

      const cockpit = await client.getCockpitOverview();
      expect(Array.isArray(cockpit.missions)).toBe(true);
      expect(Array.isArray(cockpit.bgJobs)).toBe(true);

      // Resume without QR via auth_hello
      client.disconnect();
      await client.connect(pairedHost);
      expect(client.getState()).toBe('connected_lan');
      const resumedStatus = await client.getHostStatus();
      expect(resumedStatus.hostId).toBe(status.hostId);

      // Revoke from desktop and verify rejection
      const revoked = await daemon.call('mobile_gateway_revoke_device', {
        clientId: identity.deviceId,
      });
      expect(revoked.ok).toBe(true);
      expect(revoked.revoked).toBe(true);

      client.disconnect();
      await expect(client.connect(pairedHost)).rejects.toThrow();
    } finally {
      await daemon.close();
    }
  }, 45000);
});
