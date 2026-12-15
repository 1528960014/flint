import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';

// Verify the actual mounted engine changes its rendering metrics. A config
// event or a matching get_config alone is deliberately not the assertion.
export async function exerciseEngines({ wc, root, ev, invoke, wait, click, fill, log }) {
  const folder = path.join(root, 'workspace');
  fs.writeFileSync(path.join(folder, 'font-check.ts'), 'const answer = 42;\n');
  const ws = await invoke('open_workspace', { path: folder });
  await invoke('set_active_workspace', {workspaceId:ws.id});
  const loaded = new Promise(r => wc.once('did-finish-load', r)); wc.reload(); await loaded;
  for (const [scene, tab, field, key, size, viewport, metrics] of [
    ['editor','编辑器','编辑器字号','editor.font_size',21,'.monaco-editor','.monaco-editor .view-lines'],
    ['terminal','终端','终端字号','terminal.font_size',19,'.xterm','.xterm .xterm-screen'],
  ]) {
    await click('', '[data-scene-nav='+scene+']');
    if (scene === 'editor') await click('', '[data-tree-entry$="font-check.ts"]');
    else await click('', '[data-terminal-tabbar] button[title^="新建终端"]');
    await wait(scene + ' real render surface', () => ev(s => !!document.querySelector(s), metrics));
    const dimensions = async () => {
      const id = await ev(() => document.querySelector('[data-terminal-tab]')?.getAttribute('data-terminal-tab'));
      const sessions = await invoke('terminal_list', { workspaceId:ws.id });
      const session = sessions.find(t => t.id === id);
      return session && { id, cols:session.cols, rows:session.rows };
    };
    const before = await ev(([p,m]) => {
      window.__qaEngineNode = document.querySelector(p);
      const el = document.querySelector(m);
      return { font:getComputedStyle(el).fontSize, width:window.__qaEngineNode.clientWidth,
        height:window.__qaEngineNode.clientHeight };
    }, [viewport,metrics]);
    let grid;
    if (scene === 'terminal') {
      // Recent xterm uses canvas TextMetrics, so there may be NO hidden
      // font-measure span. Observe the actual PTY fit at a fixed viewport.
      await wait('initial PTY grid', async () => {
        grid = await dimensions();
        return Number.isSafeInteger(grid?.cols) && grid.cols > 0 && Number.isSafeInteger(grid.rows) && grid.rows > 0;
      });
    } else assert.notEqual(before.font, size+'px');
    await click('', '[aria-label="打开设置"]'); await click(tab, '[role=tab]');
    const input = 'input[aria-label="'+field+'"]';
    await wait(field, () => ev(s => !!document.querySelector(s), input)); await fill(input, String(size));
    await click('保存','[role=tabpanel]:not([hidden]) section button:enabled');
    await wait('confirmed '+key, async () =>
      await invoke('get_config',{request:{path:key}}) === size &&
      await ev(() => [...document.querySelectorAll('[role=status]')].some(s=>s.checkVisibility() && /已保存到\s*flint-daemon/.test(s.textContent ?? ''))));
    await click('', '[aria-label="关闭设置"]');
    if (!grid) {
      await wait(scene + ' live font applied', () => ev(([p,m,s]) => document.querySelector(p) === window.__qaEngineNode &&
        getComputedStyle(document.querySelector(m)).fontSize === s+'px', [viewport,metrics,size]));
      log(scene + ' font changed from '+before.font+' to '+size+'px on the same mounted engine');
    } else {
      let resized;
      await wait('same xterm resized its real PTY grid', async () => {
        resized = await dimensions();
        return resized?.id === grid.id && resized.cols < grid.cols && resized.rows > 0 &&
          await ev(([p,w,oldCell,rows]) => { const el = document.querySelector(p);
            // A transient status banner can change the available height. Compare
            // columns at identical width and effective cell height at both fits.
            return el === window.__qaEngineNode && el.clientWidth === w && el.clientHeight / rows > oldCell;
          }, [viewport,before.width,before.height/grid.rows,resized.rows]);
      }).catch(async error => {
        log('grid diagnostics ' + JSON.stringify({before:{width:before.width,height:before.height,cols:grid.cols,rows:grid.rows},
          after:{cols:resized?.cols,rows:resized?.rows}, viewport:await ev(p=>{const e=document.querySelector(p), t=e?.querySelector('textarea');
            return [e===window.__qaEngineNode,e?.clientWidth,e?.clientHeight,t?.style.width,t?.style.height];},viewport)}));
        throw error;
      });
      log('terminal font read back as '+size+'px; same viewport width, same PTY '+grid.cols+'x'+grid.rows+' -> '+resized.cols+'x'+resized.rows);
    }
    if(scene==='terminal') await click('', '[data-terminal-tab] button[aria-label^="关闭终端"]');
  }
}
