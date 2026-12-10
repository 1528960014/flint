/* global window, document, requestAnimationFrame, getComputedStyle, DOMMatrix, performance, MutationObserver */
import assert from 'node:assert/strict';

const a = '预览与思考 · 样例', b = '代码与差异 · 样例';
const choose = (p, name) => p.getByRole('button', { name, exact: true }).click();
const frames = p => p.evaluate(() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(ok))));
function anchor(view) {
  const y = view.getBoundingClientRect().top;
  for (const row of view.querySelectorAll('[data-transcript-key]:not([inert])')) {
    const rect = row.getBoundingClientRect();
    if (rect.top <= y + 1 && rect.bottom > y + 1) return { id: row.dataset.transcriptKey, offset: y - rect.top };
  }
  return null;
}

async function diffPalettes(p) {
  return p.evaluate(async () => {
    const { BUILTIN_SKINS } = await import('/src/tokens/skin/builtinSkins.ts');
    const { projectSkinToDocument } = await import('/src/tokens/skin/skinProjector.ts');
    const diff = document.querySelector('[data-slot=unified-diff]');
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    function luminance() {
      const [r,g,b] = [...ctx.getImageData(0,0,1,1).data].slice(0,3).map(x => {
        const v=x/255; return v<=.04045 ? v/12.92 : ((v+.055)/1.055)**2.4;
      });
      return .2126*r+.7152*g+.0722*b;
    }
    function contrast(node) {
      const layers = [];
      for (let n=node;n;n=n.parentElement) layers.unshift(getComputedStyle(n).backgroundColor);
      ctx.clearRect(0,0,1,1);
      for (const css of layers) { ctx.fillStyle=css; ctx.fillRect(0,0,1,1); }
      const ground=luminance();
      ctx.fillStyle=getComputedStyle(node).color; ctx.fillRect(0,0,1,1);
      const ink=luminance(); return (Math.max(ground,ink)+.05)/(Math.min(ground,ink)+.05);
    }
    const results = [];
    for (const id of Object.keys(BUILTIN_SKINS).filter(id => /paper|obsidian|prism/.test(id))) {
      for (const mode of ['light','dark']) {
        projectSkinToDocument(BUILTIN_SKINS[id], mode);
        await new Promise(requestAnimationFrame);
        await Promise.all(document.getAnimations().filter(a => a.playState === 'running' && Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a=>a.finished.catch(()=>{})));
        const ratios = ['add','del'].map(kind => {
          const nodes = [...diff.querySelectorAll('[data-diff-kind='+kind+'] :is(td,td span)')].filter(n=>n.textContent.trim());
          return Math.min(...nodes.map(contrast));
        });
        results.push({ id, mode, add:ratios[0], del:ratios[1] });
      }
    }
    return results;
  });
}

// Uses the actual shell, palette, composer, theme projector and transcript.
// This separate non-recorded context is never part of the main INP window.
export async function probeChat(p) {
  const view = p.locator('[data-slot=chat-transcript]');
  await choose(p,a);
  await p.locator('[data-transcript-key="answer-259"]').waitFor();
  await p.keyboard.press('Control+k');
  await p.locator('[data-slot=command-input]').fill('路线手记 120');
  await p.locator('[data-command-id^="content:"]').first().click();
  await p.getByText('已定位命中回合', { exact:true }).waitFor();
  const hit = await p.locator('[data-search-hit=true]').getAttribute('data-transcript-key');
  assert.equal(hit,'walk-120:user');
  await frames(p); await view.hover(); await p.mouse.wheel(0,252); await frames(p);
  const left = await view.evaluate(anchor);
  assert.ok(left && left.offset > 0);
  await choose(p,b); await p.locator('[data-tool=Edit]').waitFor();
  await choose(p,a);
  try { await p.locator('[data-transcript-key="'+left.id+'"]').waitFor(); }
  catch (e) {
    throw Error('恢复行未挂载: '+JSON.stringify({left,actual:await view.evaluate(anchor),
      range:await view.locator('[data-transcript-key]').evaluateAll(ns=>ns.map(n=>n.dataset.transcriptKey))}), {cause:e});
  }
  await frames(p);
  const returned = await view.evaluate(anchor);
  assert.equal(returned?.id,left.id,'切会话后丢失锚点');
  assert.ok(Math.abs(returned.offset-left.offset)<=1,'行内恢复误差 '+JSON.stringify({left,returned}));
  const mounted = await view.locator('[data-index]').count();
  assert.ok(mounted < 50);

  await choose(p,b);
  const toggle = p.locator('[data-tool=Edit] [aria-expanded]').first();
  await toggle.click();
  await p.locator('[data-diff-kind=add] td:last-child span').first().waitFor();
  const palettes = await diffPalettes(p);
  assert.ok(palettes.length>=6 && palettes.every(s => Number.isFinite(s.add) && Number.isFinite(s.del) && Math.min(s.add,s.del)>=4.5), JSON.stringify(palettes));
  const input = p.getByRole('textbox',{name:'消息草稿'});
  const small = await input.evaluate(e=>e.clientHeight);
  await input.fill('第一行\n第二行\n第三行\n第四行\n第五行\n第六行');
  const tall = await input.evaluate(e=>e.clientHeight);
  assert.ok(tall>small);
  await input.fill(''); await input.focus();
  const cdp = await p.context().newCDPSession(p);
  let entry;
  try {
    await cdp.send('Input.imeSetComposition',{text:'中文',selectionStart:2,selectionEnd:2});
    await p.keyboard.press('Enter');
    assert.equal(await p.evaluate(()=>window.__laneC.sends),0);
    await cdp.send('Input.insertText',{text:'中文'});
    // Sample the actual destination transform, not a flag saying "animated".
    // Observe text commits in a bounded active generation, separate from INP.
    await p.evaluate(() => {
      window.__entryProbe = new Promise(resolve => {
        const samples = [], opacities = [], segment = '[data-transcript-key="live-intro"] [data-reply-body]';
        let changes = 0, old = '', start = performance.now();
        const obs = new MutationObserver(() => {
          const text = document.querySelector(segment)?.textContent ?? '';
          if (text && text !== old) { changes++; old = text; }
        });
        obs.observe(document.querySelector('[data-slot=chat-transcript]'), {subtree:true,characterData:true,childList:true});
        function sample() {
          const el = document.querySelector('[data-transcript-key^="opt-"] [data-slot=chat-user-bubble]');
          if (el) {
            const style = getComputedStyle(el);
            samples.push(Math.round(new DOMMatrix(style.transform === 'none' ? undefined : style.transform).m42));
            opacities.push(Number(style.opacity));
          }
          if (window.__laneC.tick < 30 && performance.now()-start < 4000) requestAnimationFrame(sample);
          else { obs.disconnect(); resolve({ samples, opacities, changes, tokens:window.__laneC.tokens }); }
        }
        requestAnimationFrame(sample);
      });
    });
    await p.keyboard.press('Enter');
    await p.waitForFunction(()=>window.__laneC.sends===1);
    entry = await p.evaluate(()=>window.__entryProbe);
    assert.ok(new Set(entry.samples.filter(y=>Math.abs(y)>4)).size>=2,'未观察到从编辑器飞入的位移：'+JSON.stringify(entry));
    assert.ok(entry.samples[0]!==0 || entry.opacities[0]<.05,'首帧在终点闪现后才起飞');
    assert.ok(entry.changes>1 && entry.changes<entry.tokens,'正文未合帧：'+JSON.stringify(entry));
  } finally { await cdp.detach(); }
  // A reduced return is an immediate real scroll, not a zero-opacity flight.
  await choose(p,a); await p.locator('[data-transcript-key="'+left.id+'"]').waitFor();
  const reduced = {};
  for (const mode of ['app','system']) {
    await p.emulateMedia({ reducedMotion:mode === 'system' ? 'reduce':'no-preference' });
    await p.evaluate(mode => {
      if (mode==='app') document.documentElement.dataset.flintReducedMotion='reduce';
      else delete document.documentElement.dataset.flintReducedMotion;
    }, mode);
    await frames(p);
    const back=p.getByRole('button',{name:/回到底部/});
    if (!await back.isVisible()) { await view.hover(); await p.mouse.wheel(0,-480); }
    await back.waitFor();
    reduced[mode]=await back.evaluate(button=>{
      button.click();
      const v=document.querySelector('[data-slot=chat-transcript]');
      return v.scrollHeight-v.clientHeight-v.scrollTop;
    });
    assert.ok(Math.abs(reduced[mode])<=2, mode+' 仍在滚动');
    await frames(p);
  }
  return { searchHit:hit, left, returned, mounted, palettes, reduced, entry, composer:{small,tall,composingSends:0,nextEnterSends:1} };
}
