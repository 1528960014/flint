// A persisted fixture, not an AI/model simulation: search, history, renderer,
// inspector and image export all go through the production application.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

export async function exerciseChat({ wc, root, ev, invoke, wait, click, fill, log }) {
  wc.debugger.attach('1.3');
  await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled:true });
  const ws = await invoke('open_workspace', { path: path.join(root, 'workspace') });
  await invoke('set_active_workspace', { workspaceId: ws.id });
  const scope = { workspaceId: ws.id, workspacePath: ws.rootPath };
  const { sessionId } = await invoke('create_session', { request: { ...scope, sessionName: 'Parity history' } });
  const anchor = 5;
  for (let i = 0; i < 20; ++i) {
    const turnId = 'qa-turn-' + i, timestamp = 1700000000000 + i * 1000;
    const content = i === anchor ? 'Unique search anchor' : 'Question ' + i;
    const reply = i === anchor ? 'Flow\n\n```mermaid\nflowchart TD\n  A[Read] --> B[Review]\n```' : 'Answer ' + i;
    await invoke('save_session_turn', { request: { ...scope, turnData: {
      sessionId, turnId, turnIndex: i, timestamp, kind: 'user_dialog', agentType: 'Standard',
      userMessage: { id: 'msg-' + i, timestamp, content }, startTime: timestamp, endTime: timestamp+600,
      durationMs: 600, status: 'completed', modelRounds: [{ id: 'round-' + i, turnId, roundIndex: 0, timestamp,
        startTime: timestamp, endTime: timestamp+600, durationMs: 600, status: 'completed',
        effectiveModelName: 'fixture', toolItems: [], thinkingItems: [],
        textItems: [{ id: 'text-' + i, content: reply, isStreaming: false, timestamp }] }],
    } } });
  }
  const loaded = new Promise(r => wc.once('did-finish-load', r)); wc.reload(); await loaded;
  await click('', '[aria-label="打开全局搜索"]');
  const search = '[aria-label="搜索会话、工作区或命令"]';
  await wait('palette input', () => ev(s => !!document.querySelector(s), search));
  await fill(search, 'Unique search anchor');
  await click('', '[role=group][aria-label=会话内容命中] [role=option]');
  const selected = '[data-search-hit=true]';
  await wait('matching row scrolled into viewport', () => ev(s => {
    const row = document.querySelector(s), viewport = row?.closest('.overflow-y-auto');
    if (!row?.textContent.includes('Unique search anchor') || !viewport) return false;
    const r = row.getBoundingClientRect(), v = viewport.getBoundingClientRect();
    return r.bottom > v.top && r.top < v.bottom && viewport.scrollTop > 0;
  }, selected)).catch(async error => {
    log('search diagnostics ' + JSON.stringify(await ev(s => {
      const row = document.querySelector(s), v = row?.closest('.overflow-y-auto');
      return { rows:document.querySelectorAll('[data-index]').length, hit:!!row, textMatches:row?.textContent.includes('Unique search anchor'),
        rowY:row?.getBoundingClientRect().y, viewY:v?.getBoundingClientRect().y, viewHeight:v?.clientHeight, scroll:v?.scrollTop,
        chat:!!document.querySelector('[data-scene=chat]'), palette:!!document.querySelector('[role=option]'),
        notice:[...document.querySelectorAll('[role=status],[role=alert]')].map(el=>el.textContent.slice(0,150)).slice(-6) };
    },selected)));throw error;
  });
  await wait('Mermaid block', () => ev(() => !!document.querySelector('[data-slot=mermaid-block]')));
  if (await ev(()=>!!document.querySelector('[data-slot=mermaid-bento]'))) await click('Diagram','[data-slot=mermaid-toolbar] button');
  await wait('Mermaid image decoded', () => ev(() => {
    const img = document.querySelector('[data-slot=mermaid-image]');
    return img?.complete && img.naturalWidth > 0 && img.naturalHeight > 0;
  }));
  log('content hit selected the persisted turn and scrolled there; Mermaid image decoded');
  await click('回合详情', selected + ' button');
  await wait('target turn inspector', () => ev(() => {
    const d = document.querySelector('[role=dialog]');
    return d?.textContent.includes('qa-turn-5') && d.textContent.includes('Unique search anchor');
  }));
  await click('轨迹', '[role=tab]');
  await wait('persisted trajectory node', () => ev(() => document.querySelector('[role=tabpanel] li')?.textContent.includes('Unique search anchor')));
  log('message inspector and scoped trajectory loaded for selected turn');
  await click('关闭', '[role=dialog] button');
  await wait('inspector focus restored', () => ev(s => document.activeElement?.textContent.trim() === '回合详情' &&
    !!document.activeElement.closest(s), selected));
  log('closing the inspector restored focus to the invoking message');
  await click('回合详情', selected + ' button');
  const view = await invoke('restore_session_view', { request:{ ...scope, sessionId } });
  log('export snapshot ' + JSON.stringify({ sessionMatches:view.session?.sessionId===sessionId, idMatches:view.session?.workspaceId===ws.id,
    pathMatches:view.session?.workspacePath===ws.rootPath, isPartial:view.isPartial??null, loaded:view.turns?.length,
    total:view.totalTurnCount??null, catalogId:view.turnCatalog?.sessionId===sessionId, catalogComplete:view.turnCatalog?.complete??null,
    catalogTotal:view.turnCatalog?.totalTurnCount??null, entries:view.turnCatalog?.entries?.length??null, active:!!view.runtimeEventSnapshot?.activeTurnId }));
  await click('导出长图', '[role=tab]'); await click('生成 PNG 并另存为…');
  const png = path.join(root, 'conversation.png');
  await wait('transcript PNG on disk', async () => {
    const fault = await ev(() => document.querySelector('[role=tabpanel] [role=alert]')?.textContent);
    if (fault) throw Error(fault.slice(0,200));
    return fs.existsSync(png) && fs.statSync(png).size > 32;
  });
  const bytes = fs.readFileSync(png);
  assert.equal(bytes.subarray(0,8).toString('hex'), '89504e470d0a1a0a');
  const { nativeImage } = await import('electron');
  const size = nativeImage.createFromBuffer(bytes).getSize();
  assert.ok(size.width > 0 && size.height > size.width);
  log('20-turn PNG reopened, ' + size.width + 'x' + size.height);
}
