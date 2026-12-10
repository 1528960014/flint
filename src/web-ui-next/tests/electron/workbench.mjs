// Run after building web-ui-next, with an already built Electron shell + daemon.
// No packaging, user profile, dev-server or external model account is involved.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { resolveDaemon, sandboxEnv, seed, shell } from './sandbox.mjs';

const here = fileURLToPath(import.meta.url);
const suite = path.dirname(here);
const fixture = 'draft-check.txt';
const edit = 'new unsaved text';
const marker = 'renderer-passed';
const packageDir = path.resolve(suite, '../..');

async function launch() {
  const electron = createRequire(path.join(shell, 'package.json'))('electron');
  const daemon = resolveDaemon();
  const root = fs.mkdtempSync(path.join(packageDir, '.electron-qa-'));
  let child;
  try {
    const env = sandboxEnv(root, daemon);
    seed(root, env);
    // Give git its own empty repo; never discover or stage in the developer's parent worktree.
    const init = spawnSync('git', ['init', '--quiet'], { cwd: path.join(root, 'workspace'), env, windowsHide: true });
    assert.equal(init.status, 0, 'Fixture needs git on PATH');
    fs.writeFileSync(path.join(root, 'workspace', fixture), 'original');
    child = spawn(electron, [here, '--ui-next', '--user-data-dir=' + env.FLINT_ELECTRON_USER_DATA_DIR,
      '--no-first-run', '--disable-component-update', '--disable-background-networking'],
    { env, cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-24000); });
    }
    const [code] = await once(child, 'close', { signal: AbortSignal.timeout(100_000) });
    assert.equal(code, 0, output);
    assert.ok(fs.existsSync(path.join(root, marker)), 'Host exited before the renderer assertions: ' + output);
    const saved = fs.readFileSync(path.join(root, 'workspace', fixture), 'utf8');
    assert.ok(saved.includes(edit), 'Save & close must persist the edited bytes before the process exits');
    assert.equal(saved.replace(edit, ''), 'original', 'Saving must retain the rest of the file');
    console.log('PASS: workbench entries, native window controls, tab/workspace/window veto, failed save and save-before-exit');
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      else child.kill('SIGKILL');
      if (child.exitCode === null && child.signalCode === null) await once(child, 'close');
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}

async function startHost() {
  const { app, session } = await import('electron');
  const env = process.env;
  const root = env.FLINT_GATE_ROOT;
  assert.ok(root && path.dirname(root) === packageDir && path.basename(root).startsWith('.electron-qa-'));
  for (const key of ['HOME', 'FLINT_CONFIG_PATH', 'FLINT_HOME_DIR', 'FLINT_DATA_DIR', 'FLINT_ELECTRON_USER_DATA_DIR']) {
    assert.ok(env[key]?.startsWith(root + path.sep));
  }
  for (const [key, value] of Object.entries({
    home: env.HOME, appData: env.APPDATA, userData: env.FLINT_ELECTRON_USER_DATA_DIR,
    sessionData: env.FLINT_ELECTRON_USER_DATA_DIR, crashDumps: env.TEMP,
  })) app.setPath(key, value);
  app.once('ready', () => session.defaultSession.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_, respond) => respond({ cancel: true }),
  ));
  const windowCreated = once(app, 'browser-window-created');
  // Register app.ready handlers synchronously; do not await ready before importing production main.
  await import('../../../apps/electron/dist/main.js');
  return { windowCreated, root };
}

async function exercise({ windowCreated, root }) {
  const [, win] = await windowCreated;
  const wc = win.webContents;
  const evaluate = (fn, arg = null) => wc.executeJavaScript('(' + fn + ')(' + JSON.stringify(arg) + ')', true);
  const wait = async (label, predicate) => {
    const end = Date.now() + 12_000;
    while (Date.now() < end) {
      if (await predicate()) return;
      await sleep(60);
    }
    throw new Error(label + ': ' + await evaluate(() => document.body?.innerText.slice(-1600)));
  };
  const has = selector => evaluate(s => !!document.querySelector(s), selector);
  const click = selector => wait(selector, () => evaluate(s => {
    const target = document.querySelector(s);
    if (!target || target.matches(':disabled, [aria-disabled="true"]')) return false;
    target.click();
    return true;
  }, selector));
  const selectScene = async id => {
    await click('[data-scene-nav="' + id + '"]');
    await wait(id, () => has('[data-scene="' + id + '"]'));
  };
  const dialogButton = label => evaluate(text => {
    const dialog = [...document.querySelectorAll('[role="alertdialog"], [role="dialog"]')].reverse()
      .find(el => el.checkVisibility() && !el.closest('[hidden],[inert]') && el.textContent.includes('有未保存的编辑'));
    const action = [...dialog?.querySelectorAll('button:enabled') ?? []].find(b => b.textContent.trim() === text);
    if (!action || !action.checkVisibility()) return false;
    action.click();
    return true;
  }, label);
  await wait('production renderer', () => has('[data-flint-shell="ready"]'));
  const ownerId = await evaluate(async ([folder, other]) => {
    const api = window.__FLINT_DESKTOP_HOST__.transport;
    await api.invoke('open_workspace', { path: other });
    const ws = await api.invoke('open_workspace', { path: folder });
    await api.invoke('set_active_workspace', { workspaceId: ws.id });
    await api.invoke('create_session', { request: {
      sessionName: 'QA searchable title', workspacePath: ws.rootPath, workspaceId: ws.id,
    } });
    return ws.id;
  }, [path.join(root, 'workspace'), path.join(root, 'other')]);
  const loaded = once(wc, 'did-finish-load');
  wc.reload();
  await loaded;
  await click('[aria-label="折叠侧栏"]');
  if (process.platform === 'win32') {
    const { screen } = await import('electron');
    const { assertCaptionHitTests } = await import('./windowsHitTest.mjs');
    const points = await evaluate(() => {
      const header = document.querySelector('header');
      const rect = header.getBoundingClientRect();
      const y = rect.top + rect.height / 2;
      const center = selector => {
        const r = document.querySelector(selector).getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, hit: 1 };
      };
      let x = NaN;
      for (let i = rect.left + 20; i < rect.right - 20; i += 8) {
        if (document.elementFromPoint(i, y) === header) { x = i; break; }
      }
      return [center('[aria-label="展开侧栏"]'), center('[aria-label="关闭窗口"]'), { x, y, hit: 2 }];
    });
    assert.ok(points.every(p => Number.isFinite(p.x)), 'No blank drag target in title bar');
    await assertCaptionHitTests(win, screen, points);
  }
  await click('[aria-label="展开侧栏"]');
  if (process.platform !== 'darwin') {
    if (win.isMaximized()) await click('[aria-label="还原窗口"]');
    await click('[aria-label="最大化窗口"]');
    await wait('native maximize', () => win.isMaximized());
    await click('[aria-label="还原窗口"]');
    await wait('native restore', () => !win.isMaximized());
    await click('[aria-label="最小化窗口"]');
    await wait('native minimize', () => win.isMinimized());
    win.restore();
  }
  const clickText = (selector, content) => wait(content, () => evaluate(([s, value]) => {
    const el = [...document.querySelectorAll(s)].find(item => item.textContent.trim() === value);
    if (!el || el.disabled) return false;
    el.click();
    return true;
  }, [selector, content]));

  await selectScene('git');
  await wait('untracked file in isolated repo', () => has('[data-git-change-row="' + fixture + '"]'));
  await selectScene('terminal');
  await click('[data-terminal-tabbar] button[title^="新建终端"]');
  await wait('real terminal with xterm attached', () => has('[data-terminal-viewport] .xterm'));
  await click('[data-terminal-tab] button[aria-label^="关闭终端"]');
  await wait('terminal closed', async () => !(await has('[data-terminal-tab]')));
  await selectScene('super-agent');
  const chief = await evaluate(async () => (await window.__FLINT_DESKTOP_HOST__.transport.invoke('flint_super_agent_overview')).chiefConfig.displayName);
  await wait('native chief overview', () => evaluate(name => document.querySelector('[data-scene="super-agent"] h1')?.textContent === name, chief));
  await selectScene('sparks');
  await wait('Spark in isolated catalog', () => has('[data-spark-card="qa-clock"]'));
  await selectScene('chat');
  await clickText('button', '新建会话');
  await wait('composer for active session', () => has('[data-scene="chat"] textarea'));
  await click('[aria-label="打开设置"]');
  await clickText('[role="tab"]', '常规与行为');
  const sendPref = 'select[aria-label="Enter 直接发送消息"]';
  await wait('Enter preference loaded', () => has(sendPref));
  await evaluate(s => {
    const el = document.querySelector(s);
    el.value = 'false';
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, sendPref);
  await clickText('section button:enabled', '保存');
  await wait('setting persisted by daemon', () => evaluate(async () => {
    try { return (await window.__FLINT_DESKTOP_HOST__.transport.invoke('get_config', { request: { path: 'chat.sendOnEnter' } })) === false; }
    catch { return false; }
  }));
  await wait('confirmed form save', () => evaluate(() => [...document.querySelectorAll('[role=status]')].some(n => n.textContent.includes('已保存到 flint-daemon'))));
  wc.debugger.attach('1.3');
  await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  await evaluate(s => document.querySelector(s).focus(), sendPref);
  for (const type of ['keyDown','keyUp']) await wc.debugger.sendCommand('Input.dispatchKeyEvent',
    { type, key:'Escape', code:'Escape', windowsVirtualKeyCode:27 });
  await wait('settings dismissed', async () => !(await has('[role="dialog"]')));
  await click('[aria-label="打开全局搜索"]');
  const search = '[aria-label="搜索会话、工作区或命令"]';
  await wait('search box', () => has(search));
  await evaluate(sel => {
    const input = document.querySelector(sel);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'QA searchable');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, search);
  await click('[role="group"][aria-label="会话内容命中"] [role="option"]');
  await wait('scoped hit selected', async () => !(await has(search)) && await has('[data-scene="chat"] textarea'));
  await selectScene('editor');
  await click('[data-tree-entry$="' + fixture + '"]');
  await wait('Monaco input', () => has('.monaco-editor textarea, .monaco-editor .native-edit-context'));
  await wait('Monaco initialized', async () => !(await has('[data-monaco-loading]')) && await has('.monaco-editor .view-line'));
  const pos = await evaluate(() => {
    const r = document.querySelector('.monaco-editor .view-lines').getBoundingClientRect();
    return { x: r.left + 8, y: r.top + 8 };
  });
  for (const type of ['mousePressed', 'mouseReleased']) {
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...pos, button: 'left', clickCount: 1 });
  }
  await wait('Monaco focused', () => evaluate(() => !!document.activeElement?.closest('.monaco-editor')));
  await wc.debugger.sendCommand('Input.insertText', { text: edit });
  await wait('unsaved editor', () => has('[data-dirty-indicator]'));
  await click('[aria-label="关闭 ' + fixture + '"]');
  await wait('cancel tab close', () => dialogButton('继续编辑'));
  for (const choice of ['other', '关闭当前工作区']) {
    await click('[aria-label="切换工作区"]');
    await clickText('[role="menuitem"]', choice);
    await wait('cancel workspace action: ' + choice, () => dialogButton('继续编辑'));
    assert.equal(await evaluate(async () => (await window.__FLINT_DESKTOP_HOST__.transport.invoke('get_current_workspace')).id), ownerId);
    assert.ok(await has('[data-dirty-indicator]'));
  }
  win.close();
  await wait('Cancel system close', () => dialogButton('继续编辑'));
  assert.ok(!win.isDestroyed() && await has('[data-dirty-indicator]'));
  assert.equal(fs.readFileSync(path.join(root, 'workspace', fixture), 'utf8'), 'original');
  const file = path.join(root, 'workspace', fixture);
  fs.renameSync(file, file + '.bak');
  fs.mkdirSync(file); // Real, portable write failure, even with an elevated test account.
  win.close();
  await wait('save that cannot overwrite a directory', () => dialogButton('保存并继续'));
  await wait('failed write retains edited tab', () => evaluate(() => document.body.innerText.includes('文件异常:') && !!document.querySelector('[data-dirty-indicator]')));
  assert.ok(!win.isDestroyed());
  fs.rmdirSync(file);
  fs.renameSync(file + '.bak', file);
  if (process.platform === 'darwin') win.close();
  else await click('[aria-label="关闭窗口"]');
  await wait('Save system close', () => dialogButton('保存并继续'));
  fs.writeFileSync(path.join(root, marker), 'ok');
  if (process.platform === 'darwin') {
    // macOS close hides rather than quitting. Verify the saved file before exiting the fixture.
    await wait('macOS save before hide', () => fs.readFileSync(path.join(root, 'workspace', fixture), 'utf8').includes(edit));
    (await import('electron')).app.quit();
  }
  // Electron itself must quit from the confirmed close. The launcher checks the file on disk.
}

if (process.versions.electron) {
  exercise(await startHost()).catch(async error => {
    console.error(error.stack ?? error);
    (await import('electron')).app.exit(1);
  });
} else await launch();
