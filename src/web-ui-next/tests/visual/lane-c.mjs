/* global window, setInterval, clearInterval */
import assert from 'node:assert/strict';

// Installed after the standard memory host, before the real shell boots. The fixture
// delivers transport events; it never mutates a chat store or substitutes a renderer.
export function installLaneCStream(scenario) {
  const transport = globalThis.__FLINT_DESKTOP_HOST__.transport;
  const listeners = new Map();
  transport.listen = (name, fn) => {
    const topic = listeners.get(name) ?? new Set();
    listeners.set(name, topic); topic.add(fn);
    return () => topic.delete(fn);
  };
  const invoke = transport.invoke.bind(transport);
  const sentence = '穿过老街的拱廊，雨刚停，沿路的书店都打开了门。';
  const history = Array.from({ length: 260 }, (_, i) => ({
    turnId: 'walk-' + i, userMessage: { content: '路线手记 ' + i + '：还有哪些地方值得慢慢走？' },
    modelRounds: [{ id: 'page-' + i, items: [{ id: 'answer-' + i, type: 'text',
      content: sentence.repeat(20) + '（第 ' + i + ' 站）' }] }],
  }));
  const run = { tick: 0, sends: 0, tokens: 0, rows: history.length * 2,
    characters: history.reduce((n, t) => n + t.userMessage.content.length + t.modelRounds[0].items[0].content.length, 0) };
  globalThis.__laneC = run;
  transport.invoke = async (name, args) => {
    if (scenario === 'c-probes') {
      const neighbor = { sessionId: 'code-session', workspaceId:'visual-workspace', workspacePath:'/visual-fixture',
        title:'代码与差异 · 样例', turnCount:1 };
      if (name === 'list_sessions') return [...await invoke(name,args), neighbor];
      if (name === 'list_persisted_sessions_page') {
        const list = await invoke(name,args); return { ...list, sessions:[...list.sessions,neighbor] };
      }
      if (name === 'search_session_content') return { hits: [{sessionId:'visual-session',turnId:'walk-120',
        title:'路线手记 120', snippet:history[120].userMessage.content}] };
      if (name === 'restore_session_view' && args.request.sessionId === neighbor.sessionId) return {
        session:neighbor, turns:[{turnId:'code-turn',userMessage:{content:'检查路线脚本'},modelRounds:[{id:'code-round',items:[
          {id:'code-tool',type:'tool_call',toolName:'Edit',toolInput:{path:'route.ts'},toolOutput:{diff:'@@ -1 +1 @@\n-const before = 1;\n+const after = 2;'}}
        ]}]}],
      };
    }
    if (name === 'restore_session_view') {
      const view = await invoke(name, args);
      return { ...view, turns: history };
    }
    if (name !== 'start_dialog_turn') return invoke(name, args);
    run.sends++;
    const { sessionId, turnId } = args.request;
    const send = (event, fields = {}) => {
      for (const fn of listeners.get('agentic://' + event) ?? []) fn({ sessionId, turnId, roundId: 'live-round', ...fields });
    };
    // Four small tokens per transport burst; 144 active bursts, no trailing idle
    // to dilute the frame denominator. IDs, not individual tokens, are messages.
    const timer = setInterval(() => {
      const i = run.tick++;
      if (i < 140) {
        const itemId = i < 54 ? 'live-intro' : 'live-route';
        for (const delta of [i % 8 === 0 ? '\n\n' : '', i === 0 ? '行程开始。' : '沿着河岸，', '看一眼檐下的招牌，', '再去下一站。']) {
          if (delta) { run.tokens++; send('text-chunk', { itemId, delta }); }
        }
      } else if (i === 140) send('text-chunk', { itemId: 'live-thought', contentType: 'thinking', delta: '核对了步行距离，也为午后的小雨预留了余地。' });
      else if (i === 141) send('text-chunk', { itemId: 'live-thought', isThinkingEnd: true });
      else if (i === 142) send('text-chunk', { itemId: 'live-end', delta: '路线已整理好。从东门出发，傍晚回到河边。' });
      else { clearInterval(timer); send('dialog-turn-completed'); }
    }, 24);
    return { success: true };
  };
}

const viewport = p => p.locator('[data-scene="chat"] div.overflow-y-auto').filter({ has: p.locator('[data-index]') }).last();
const gap = e => e.scrollHeight - e.clientHeight - e.scrollTop;

export const laneCScene = {
  id: 'c-live-transcript', group: 'shell', dataset: 'transcript', title: '长对话 · 流式阅读与跟随',
  steps: '520 条历史消息 → 发送路线提问 → 真实协调器合帧 → 滚轮上读 → 新消息 → 回到底部 → 展开思考。',
  async setup(p) {
    await p.getByRole('button', { name: '预览与思考 · 样例', exact: true }).click();
    await p.locator('[data-index]').first().waitFor();
    // Both versions start this task reading the last page.
    const v = viewport(p);
    await v.evaluate(e => { e.scrollTop = e.scrollHeight; });
    await p.getByRole('textbox', { name: '消息草稿' }).fill('请把河岸的步行路线整理成笔记。');
  },
  async drive(p) {
    const v = viewport(p);
    await p.getByRole('button', { name: '发送消息', exact: true }).click();
    await p.waitForFunction(() => window.__laneC.tick >= 6);
    await v.hover();
    await p.mouse.wheel(0, -680);
    const bottom = p.getByRole('button', { name: /回到底部/ });
    await bottom.waitFor();
    await p.waitForFunction(() => window.__laneC.tick >= 65);
    const whileReading = await v.evaluate(gap);
    const badge = await bottom.innerText();
    await bottom.click();
    await p.waitForFunction(() => window.__laneC.tick === 144);
    const last = p.getByText('路线已整理好。从东门出发，傍晚回到河边。', { exact: true });
    await last.waitFor();
    const atEnd = await v.evaluate(gap);
    const x = (await last.boundingBox()).x;
    await p.getByRole('button', { name: '展开思考过程', exact: true }).last().click();
    await p.getByText('核对了步行距离，也为午后的小雨预留了余地。', { exact: true }).waitFor();
    const drift = Math.abs((await last.boundingBox()).x - x);
    return { ...await p.evaluate(() => window.__laneC), whileReading, atEnd, badge, drift, mounted: await v.locator('[data-index]').count() };
  },
  check(result) {
    assert.equal(result.sends, 1);
    assert.ok(result.rows >= 500 && result.characters >= 100000 && result.mounted < 50);
    assert.ok(result.whileReading > 200, '流式追加抢走了阅读位置');
    assert.ok(result.atEnd < 3, '回底后没有跟随到真实尾端：' + result.atEnd);
    assert.match(result.badge, /[1-9]/, '缺少新消息计数');
    assert.ok(result.drift <= 1, '展开改变了正文 X');
  },
};
