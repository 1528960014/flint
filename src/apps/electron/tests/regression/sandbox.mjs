import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const shell = fileURLToPath(new URL('../../', import.meta.url));
export const modelId = 'gate-model';
export const switchedModelId = 'gate-second-model';
export const modelKey = 'local-fixture-only';

export function resolveDaemon(required = true) {
  const exe = process.platform === 'win32' ? 'flint-daemon.exe' : 'flint-daemon';
  const target = process.env.CARGO_TARGET_DIR || path.resolve(shell, '../../../target');
  const candidates = process.env.FLINT_DAEMON_BIN ? [path.resolve(process.env.FLINT_DAEMON_BIN)] : [
    path.join(shell, 'dist/bin', exe), ...['release', 'debug'].map(dir => path.join(target, dir, exe)),
  ];
  const bin = candidates.find(p => fs.statSync(p, { throwIfNoEntry: false })?.isFile());
  if (!bin && !required && !process.env.FLINT_DAEMON_BIN) return undefined;
  assert.ok(bin, 'Set FLINT_DAEMON_BIN to a built flint-daemon executable: ' + candidates.join(', '));
  return fs.realpathSync(bin);
}

// Allowlist OS/runtime essentials rather than inheriting provider credentials, dev-server
// URLs, NODE_OPTIONS, external agent homes, debug endpoints or path overrides from pnpm.
export function sandboxEnv(root, daemon, port) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(path|pathext|systemroot|windir|comspec|systemdrive|programfiles(?:\(x86\))?|programw6432|display|wayland_display|xdg_runtime_dir|xauthority|lang|lc_all)$/i.test(key)) env[key] = value;
  }
  const dir = name => {
    const p = path.join(root, name);
    fs.mkdirSync(p, { recursive: true });
    return p;
  };
  const home = dir('home'), roaming = dir('roaming'), data = dir('flint-data');
  const productHome = dir('product-home'), temp = dir('tmp');
  const config = path.join(dir('flint-data/config'), 'app.json');
  const denyProxy = 'http://127.0.0.1:' + port;
  return {
    ...env, HOME: home, USERPROFILE: home,
    ...(process.platform === 'win32' ? {
      HOMEDRIVE: path.parse(home).root.slice(0, -1), HOMEPATH: home.slice(path.parse(home).root.length - 1),
    } : {}),
    APPDATA: roaming, LOCALAPPDATA: dir('local'), TMP: temp, TEMP: temp, TMPDIR: temp,
    XDG_CONFIG_HOME: dir('xdg/config'), XDG_DATA_HOME: dir('xdg/data'),
    XDG_STATE_HOME: dir('xdg/state'), XDG_CACHE_HOME: dir('xdg/cache'),
    ...(daemon ? { FLINT_DAEMON_BIN: daemon } : {}), FLINT_DATA_DIR: data, FLINT_CONFIG_PATH: config,
    FLINT_HOME_DIR: productHome, OPENBITFUN_HOME: productHome, OPENBITFUN_USER_ROOT: data,
    OPENBITFUN_E2E_STORAGE_GUARD: '1', FLINT_ELECTRON_USER_DATA_DIR: dir('chromium'),
    FLINT_SESSION_LOG_DIR: dir('logs'), FLINT_ELECTRON_QA_HEADLESS: '1',
    FLINT_GATE_ROOT: root, FLINT_GATE_PORT: String(port),
    FLINT_UPDATE_API_BASE: denyProxy, FLINT_UPDATE_REPO: 'fixture/flint',
    HTTP_PROXY: denyProxy, HTTPS_PROXY: denyProxy, ALL_PROXY: denyProxy,
    NO_PROXY: 'localhost,127.0.0.1,::1', GIT_CONFIG_NOSYSTEM: '1',
  };
}

export function createRoot() {
  const tmp = fs.realpathSync(os.tmpdir());
  // Refuse even a new subdirectory if an invoking host pointed TEMP at its Flint profile.
  for (const dir of [process.env.FLINT_DATA_DIR, process.env.FLINT_HOME_DIR,
    process.env.OPENBITFUN_USER_ROOT, process.env.OPENBITFUN_HOME].filter(Boolean)) {
    const rel = path.relative(path.resolve(dir), tmp);
    assert.ok(path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep), 'TEMP is inside Flint storage');
  }
  assert.ok(!tmp.split(path.sep).some(part => ['flint', '.flint'].includes(part.toLowerCase())), 'Use TEMP outside Flint storage');
  return fs.mkdtempSync(path.join(tmp, 'flint-electron-gate-'));
}

export function seed(root, env) {
  const file = (name, content) => {
    const p = path.join(root, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  };
  const model = { id: modelId, name: modelId, model_name: modelId, enabled: true,
    provider: 'openai', base_url: 'http://127.0.0.1:' + env.FLINT_GATE_PORT + '/v1',
    api_key: modelKey, context_window: 64000, supported_reasoning_efforts: ['low', 'max'],
    capabilities: ['text_chat'] };
  fs.writeFileSync(env.FLINT_CONFIG_PATH, JSON.stringify({
    // Populate optional cold-start preferences explicitly: a missing get_config path is
    // a rejected RPC, even when its renderer caller silently falls back.
    app: { language: 'en-US', close_button_behavior: 'quit', auto_update: false, external_session_discovery: {}, assistant_default_sessions: {},
      flow_chat: { show_permission_mode_control: true, auto_show_selection_toolbar: false, send_during_turn: 'immediate' },
      keybindings: {}, ai_experience: {}, project_defaults: {}, logging: { level: 'warn',
        include_sensitive_diagnostics: false, flow_chat_diagnostics: false },
      notifications: { dialog_completion_notify: false, permission_request_notify: false } },
    acp_clients: { acpClients: { gate: { name: 'Gate ACP', command: process.execPath, enabled: true,
      args: [path.join(shell, 'tests/regression/acp-fixture.mjs'), path.join(root, 'acp-pids')] } } },
    tool_permissions: { policy: { preset: 'ask', rules: [] }, interaction: { auto_approve_ask: false } },
    product_id: 'openbitfun', schema_version: 1, version: '0.1.0', last_modified: Date.now(),
    appearance: { selection: 'system' }, font: { uiSize: { level: 'normal' } }, editor: {}, terminal: {}, workspace: {},
    ai: { agent_model_selections: { mode: { kind: 'model', model_ref: modelId },
      subagents: { default: { kind: 'inherit' }, fork: { kind: 'inherit' }, builtin: {} } }, computer_use_enabled: false,
      models: [model, { ...model, id: switchedModelId, name: switchedModelId, model_name: switchedModelId }],
      default_models: { primary: modelId, fast: modelId },
      compaction: { keep_recent_tokens: 1 } },
  }));
  file('workspace/.flint/skills/gate-skill/SKILL.md',
    '---\nname: gate-skill\ndescription: Offline regression fixture\n---\nLocal only.\n');
  file('flint-data/data/sparks/gate-spark/meta.json', JSON.stringify({
    id: 'gate-spark', name: 'Gate Spark', version: '1.0.0', description: 'Regression fixture',
  }));
}
