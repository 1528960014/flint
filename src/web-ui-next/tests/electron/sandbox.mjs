import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const shell = fileURLToPath(new URL('../../../apps/electron/', import.meta.url));
export function resolveDaemon() {
  const name = process.platform === 'win32' ? 'flint-daemon.exe' : 'flint-daemon';
  const target = process.env.CARGO_TARGET_DIR ?? path.resolve(shell, '../../../target');
  const candidates = process.env.FLINT_DAEMON_BIN ? [path.resolve(process.env.FLINT_DAEMON_BIN)] : [
    path.join(shell, 'dist/bin', name), ...['release', 'debug'].map(dir => path.join(target, dir, name)),
  ];
  const bin = candidates.find(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
  assert.ok(bin, 'Set FLINT_DAEMON_BIN to a built flint-daemon executable');
  return fs.realpathSync(bin);
}

// Start the real host and sidecar without inheriting credentials, dev-server URLs,
// config overrides, or an existing product home. All mutable storage is disposable.
export function sandboxEnv(root, daemon) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(path|pathext|systemroot|windir|comspec|systemdrive|programfiles(?:\(x86\))?|programw6432|display|wayland_display|xdg_runtime_dir|xauthority|lang|lc_all)$/i.test(key)) env[key] = value;
  }
  const dir = name => {
    const folder = path.join(root, name);
    fs.mkdirSync(folder, { recursive: true });
    return folder;
  };
  const home = dir('home'), data = dir('data'), product = dir('product'), temp = dir('tmp');
  const offline = 'http://127.0.0.1:9';
  return {
    ...env, HOME: home, USERPROFILE: home,
    ...(process.platform === 'win32' ? {
      HOMEDRIVE: path.parse(home).root.slice(0, -1), HOMEPATH: home.slice(path.parse(home).root.length - 1),
    } : {}),
    APPDATA: dir('roaming'), LOCALAPPDATA: dir('local'), TEMP: temp, TMP: temp, TMPDIR: temp,
    XDG_CONFIG_HOME: dir('xdg/config'), XDG_DATA_HOME: dir('xdg/data'), XDG_CACHE_HOME: dir('xdg/cache'),
    XDG_STATE_HOME: dir('xdg/state'), FLINT_DATA_DIR: data, FLINT_HOME_DIR: product,
    OPENBITFUN_USER_ROOT: data, OPENBITFUN_HOME: product, OPENBITFUN_E2E_STORAGE_GUARD: '1',
    FLINT_CONFIG_PATH: path.join(dir('data/config'), 'app.json'), FLINT_SESSION_LOG_DIR: dir('logs'),
    FLINT_DAEMON_BIN: daemon, FLINT_GATE_ROOT: root, FLINT_ELECTRON_USER_DATA_DIR: dir('chromium'),
    FLINT_ELECTRON_QA_HEADLESS: '1', GIT_CONFIG_NOSYSTEM: '1',
    FLINT_UPDATE_API_BASE: offline, FLINT_UPDATE_REPO: 'fixture/flint',
    HTTP_PROXY: offline, HTTPS_PROXY: offline, ALL_PROXY: offline, NO_PROXY: 'localhost,127.0.0.1,::1',
  };
}

export function seed(root, env) {
  fs.mkdirSync(path.join(root, 'workspace'));
  fs.mkdirSync(path.join(root, 'other'));
  const spark = path.join(env.FLINT_DATA_DIR, 'data', 'sparks', 'qa-clock');
  fs.mkdirSync(spark, { recursive: true });
  fs.writeFileSync(path.join(spark, 'meta.json'), JSON.stringify({ id: 'qa-clock', name: 'QA Clock', version: 1 }));
  fs.writeFileSync(env.FLINT_CONFIG_PATH, JSON.stringify({
    product_id: 'flint', schema_version: 1, version: '0.1.0', last_modified: Date.now(),
    app: { language: 'zh-CN', close_button_behavior: 'quit' },
    appearance: { selection: 'system' }, ai: { models: [], default_models: {} },
    editor: {}, terminal: {}, workspace: {},
  }));
}
