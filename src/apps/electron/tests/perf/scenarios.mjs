import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { modelId } from '../regression/sandbox.mjs';

const test = id => '[data-testid="' + id + '"]';
const short = 'perf-short', long = 'perf-long';
const turnCount = { [short]: 3, [long]: 96 };
const composer = test('chat-input-textarea') + '[contenteditable=true]';
const scroller = test('flowchat-scroller') + ':has([data-turn-id^="perf-long-"])';
const preview = test('sa-preview-stage-body');

export async function createConversations(root, rpc) {
  const workspacePath = path.join(root, 'workspace');
  const project = await rpc('open_workspace', { path: workspacePath });
  assert.equal(path.resolve(project.rootPath), workspacePath);
  const scope = { workspacePath, workspaceId: project.id };
  for (const [sessionId, count] of Object.entries(turnCount)) {
    const created = await rpc('create_session', { ...scope, sessionId, sessionName: sessionId,
      agentType: 'agentic', config: { modelName: modelId } });
    assert.equal(created.sessionId, sessionId);
    for (let i = 0; i < count; i++) {
      const id = sessionId + '-' + i;
      const ts = 1700000000000 + i * 10000;
      await rpc('save_session_turn', { ...scope, turnData: { sessionId, turnId: id, turnIndex: i,
        kind: 'user_dialog', agentType: 'agentic', status: 'completed', timestamp: ts, endTime: ts + 1,
        userMessage: { id: id + '-u', content: 'Local question ' + id, timestamp: ts },
        modelRounds: [{ id: id + '-r', index: 0, status: 'completed', startTime: ts, endTime: ts + 1,
          thinkingItems: [], toolItems: [], textItems: [{ id: id + '-a', timestamp: ts + 1, isStreaming: false,
            content: ('Local answer for ' + id + '. A reproducible paragraph for the viewport.\n\n').repeat(sessionId === long ? 18 : 2) }] }] } });
    }
    const stamp = Date.now();
    await rpc('save_session_metadata', { ...scope, metadata: { ...scope, sessionId, sessionName: sessionId,
      agentType: 'agentic', modelName: modelId, status: 'active', turnCount: count, messageCount: count * 2,
      toolCallCount: 0, createdAt: 1700000000000, lastActiveAt: stamp, lastFinishedAt: stamp } });
    const archive = await rpc('restore_session_with_turns', { ...scope, sessionId });
    const restored = new Set(archive.turns.map(t => t.turnId));
    for (let i = 0; i < count; i++) assert.ok(restored.has(sessionId + '-' + i), 'Missing persisted turn ' + i);
    console.log('[perf] Verified ' + restored.size + ' archived turns in ' + sessionId);
  }
  return scope;
}

const active = id => '[data-session-id="' + id + '"][data-session-active=true]';
async function selectSession(page, scope, id) {
  const row = test('nav-session-item') + '[data-session-id="' + id + '"]';
  await page.wait('sidebar row ' + id, async () => {
    if (await page.element(row, 'click')) return true;
    const group = test('nav-workspace-item') + '[data-workspace-id="' + scope.workspaceId + '"]';
    await page.element(group + ' [data-testid="nav-workspace-sessions-toggle"][aria-expanded=false], ' +
      group + ' [data-session-nav-toggle-action="show-more"]', 'click');
    return false;
  });
  await page.shown(active(id));
  // A selected row alone does not prove that the new conversation hydrated.
  await page.shown(test('flowchat-message-item') + '[data-turn-id^="' + id + '-"]');
  await page.shown(composer);
}

async function quickScroll(page) {
  const position = await page.evaluate(sel => {
    const hits = [...document.querySelectorAll(sel)].map(el => {
      const r = el.getBoundingClientRect(), x = Math.round(r.left + r.width * .45), y = Math.round(r.top + r.height * .4);
      return { el, x, y, hit: el.clientHeight > 0 && el.contains(document.elementFromPoint(x, y)) };
    });
    const selected = hits.find(h => h.hit && h.el.scrollHeight > h.el.clientHeight);
    if (!selected) throw new Error('No hit-tested long-history scroll target: ' + JSON.stringify(hits.map(h =>
      ({ hit: h.hit, height: h.el.clientHeight, extent: h.el.scrollHeight, visibleTurn: h.el.querySelector('[data-turn-id]')?.dataset.turnId }))));
    const { el, x, y } = selected;
    const stats = { min: el.scrollTop, max: el.scrollTop, count: 0, viewport: el.clientHeight };
    const record = () => {
      stats.min = Math.min(stats.min, el.scrollTop);
      stats.max = Math.max(stats.max, el.scrollTop);
      stats.count++;
    };
    el.addEventListener('scroll', record, { passive: true });
    window.__finishPerfScroll = () => { el.removeEventListener('scroll', record); return stats; };
    return { x, y };
  }, scroller);
  for (let i = 0; i < 48; i++) {
    await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...position, deltaX: 0,
      deltaY: (Math.floor(i / 12) % 2 === 0 ? -1 : 1) * 520 });
    await sleep(15);
  }
  await sleep(250);
  const result = await page.evaluate(() => window.__finishPerfScroll());
  assert.ok(result.count > 1 && result.max - result.min > result.viewport, 'Wheel input did not move the real conversation');
  return { wheelEvents: 48, persistedTurns: turnCount[long], ...result };
}

export async function exercise({ page, win, root, measure }) {
  const idle = async (name, selector) => {
    await page.shown(selector);
    await sleep(2000); // Navigation/hydration and first paint are not idle time.
    await measure(name, 'idle', async () => {
      await sleep(16000);
      assert.ok(await page.element(selector), 'Lost idle scene: ' + name);
      return { selector };
    });
  };

  await idle('welcome', test('welcome-scene'));
  await page.click(test('nav-personal-overview'));
  await idle('personal-overview', test('flint-home-root'));

  const scope = await createConversations(root, page.rpc);
  const loaded = once(win.webContents, 'did-finish-load');
  win.webContents.reload(); // Load persisted sidebar rows; outside measurement.
  await loaded;
  await page.verifyProbe();
  await selectSession(page, scope, short);
  await idle('conversation', active(short));

  await page.focus(composer);
  const input = 'BaselineTyping0123456789'.repeat(4);
  await measure('typing', 'interaction', async () => {
    for (const text of input) { await page.send('Input.insertText', { text }); await sleep(25); }
    assert.equal(await page.evaluate(() => document.activeElement.textContent), input, 'Composer did not receive the draft');
    return { characters: input.length, submitted: false };
  });

  await selectSession(page, scope, long);
  await page.shown('[data-open-viewport-settled=true] ' + scroller);
  await sleep(750);
  await measure('fast-scroll', 'interaction', () => quickScroll(page));
  await measure('session-switch', 'interaction', async () => {
    const order = [short, long, short, long, short, long, short, long];
    for (const id of order) { await selectSession(page, scope, id); await sleep(100); }
    return { verifiedSelections: order };
  });

  await measure('super-agent-entry', 'interaction', async () => {
    await page.click(test('nav-chief-pinned'));
    await page.shown(test('super-agent-scene'));
    await page.shown(test('sa-tab-preview'));
    await sleep(650);
    return { ready: 'sa-tab-preview' };
  });

  // Pin a local read-only document. Refresh the *child preview*, not the Electron
  // window. A newly mounted child and the updated file marker prove real work.
  const file = path.join(scope.workspacePath, 'baseline-preview.md');
  const marker = 'BaselinePreviewRevision';
  fs.writeFileSync(file, '# ' + marker + 'One\n', { flag: 'wx' });
  await page.click(test('sa-tab-preview'));
  await page.focus(test('sa-preview-pin-input'));
  await page.send('Input.insertText', { text: file });
  await page.click(test('sa-preview-pin-submit'));
  const revision = rev => page.evaluate(([sel, text]) => {
    const el = document.querySelector(sel);
    return !!el?.checkVisibility() && (el.textContent.includes(text) ||
      [...el.querySelectorAll('textarea,input')].some(e => e.value.includes(text)));
  }, [preview, marker + rev]);
  await page.wait('sandbox document in preview', () => revision('One'));
  fs.writeFileSync(file, '# ' + marker + 'Two\n');
  await measure('super-agent-refresh', 'interaction', async () => {
    for (let i = 0; i < 3; i++) {
      await page.evaluate(sel => { window.__previousPreview = document.querySelector(sel).firstElementChild; }, preview);
      await page.click(test('sa-preview-pane') + ' button[aria-label="刷新预览"]');
      await page.wait('preview subtree replaced', () => page.evaluate(() => window.__previousPreview?.isConnected === false));
      await page.wait('refreshed sandbox document', () => revision('Two'));
      await sleep(150);
    }
    return { remounts: 3, revisionRead: marker + 'Two' };
  });
}
