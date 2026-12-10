// Offline, portable HTML. No remote assets, fetch(), scripts or JSON viewer required.
const esc = v => String(v ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const n = (v, places = 1) => Number.isFinite(v) ? v.toFixed(places) : '—';
const pct = v => Number.isFinite(v) ? n(v * 100, 2) + '%' : '—';
const labels = { PASS: '达标', FAIL: '有效样本超线', MISSING: '指标缺样', ERROR: '采集错误' };
const badge = s => `<strong class="badge ${esc(s)}">${esc(s)} · ${esc(labels[s])}</strong>`;
const list = rows => rows.length ? '<ul>' + rows.map(r => '<li>' + esc(r) + '</li>').join('') + '</ul>' : '';

function card(s, i) {
  const m = s.metrics, d = s.diagnostics;
  const issues = [...s.errors, ...(s.status === 'ERROR' ? [] : m?.failures ?? [])];
  return `<article id="${esc(s.id)}">
  <div class="top"><span class="kicker">${String(i + 1).padStart(2, '0')} / ${s.group === 'shell' ? '真实壳层 · 合成数据' : '独立配方样机'}</span>${badge(s.status)}</div>
  <h3>${esc(s.title)}</h3><p>${esc(s.steps)}</p>
  <div class="visuals">
    <figure>${s.screenshot ? `<a href="${esc(s.screenshot)}"><img loading="lazy" alt="${esc(s.title)}，采集终态" width="${s.viewport.width}" height="${s.viewport.height}" src="${esc(s.screenshot)}"></a>` : '无截图'}<figcaption>终态截图 · ${s.viewport.width} × ${s.viewport.height}</figcaption></figure>
    <figure>${s.video ? `<video controls preload="none" aria-label="${esc(s.title)}，交互录像" ${s.screenshot ? 'poster="' + esc(s.screenshot) + '"' : ''} src="${esc(s.video)}"></video>` : '无录像'}<figcaption>完整交互 · ${s.video ? `<a href="${esc(s.video)}">WebM 原件</a>` : '—'}</figcaption></figure>
  </div>
  <dl>
   <div><dt>慢帧 / rAF 间隔</dt><dd>${pct(m?.slowFrameRatio)} <small>${m ? m.slowFrames + ' / ' + m.frames : ''}</small></dd></div>
   <div><dt>窗口 CLS</dt><dd>${n(m?.cls, 4)}</dd></div>
   <div><dt>INP 候选 (ms)</dt><dd>${n(m?.inpMs, 0)} <small>${m ? m.interactions + ' 个交互 ID' : ''}</small></dd></div>
   <div><dt>长任务 / 最长 / 合计</dt><dd>${m?.longTasks ? `${m.longTasks.count} <small>/ ${n(m.longTasks.longestMs)} / ${n(m.longTasks.totalMs)} ms</small>` : '—'}</dd></div>
  </dl>${list(issues)}
  <details><summary>采样窗口与诊断</summary><p><code>${esc(s.id)}</code> · ${esc(s.url)} · 数据：${esc(s.dataset)} · 首次可信输入至终态：${s.raw?.start != null ? n(s.raw.end - s.raw.start) + ' ms' : '—'} · 捕获 ${s.raw?.inputs.length ?? '—'} 次 pointerdown / keydown。</p>
  <p>已拦截外部请求 ${d.blockedRequests.length}、WebSocket ${d.blockedSockets.length}；未处理 mock 调用 ${d.unhandledRpc.length}。</p>
  ${list(d.consoleErrors)}</details>
  </article>`;
}

export function gallery(r) {
  const l = r.limits;
  return `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Arc 交互基线 · ${esc(r.status)}</title>
<style>
:root{color-scheme:light dark;font:16px/1.6 system-ui,sans-serif;background:Canvas;color:CanvasText}
*{box-sizing:border-box}body{max-width:1160px;margin:0 auto;padding:clamp(16px,4vw,48px)}
header,article{border-bottom:1px solid GrayText;padding-bottom:1.6rem;margin-bottom:2rem}
.kicker,dt,figcaption,small{font-size:.83rem}h1{font-size:clamp(2rem,5vw,3.7rem);line-height:1.1;margin:.4em 0}
h2,h3{line-height:1.3}h3{font-size:1.55rem;margin:.6em 0}.top,.links{display:flex;align-items:center;flex-wrap:wrap;gap:.65rem;justify-content:space-between}
.badge{border:1px solid currentColor;border-radius:.35rem;padding:.16em .55em;font-size:.86rem}.PASS{color:light-dark(#176137,#9bddb0)}.FAIL,.ERROR,.MISSING{color:light-dark(#942f12,#ffb29a)}
nav ul{display:flex;flex-wrap:wrap;gap:.4em 1.6em;padding-left:1.2em}a{color:LinkText;text-underline-offset:.18em}
.visuals{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1rem}figure{margin:0}img,video{display:block;width:100%;height:auto;max-height:22rem;object-fit:contain;background:ButtonFace;border-radius:.35rem}figcaption{padding-top:.3rem}
dl{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:1rem}dd{margin:0;font-weight:600;font-variant-numeric:tabular-nums}small{font-weight:400}summary{cursor:pointer}p,li{overflow-wrap:anywhere}article{scroll-margin-top:1rem}
@media(max-width:680px){.visuals{grid-template-columns:1fr}dl{grid-template-columns:1fr 1fr}}
</style>
<header><div class="top"><span class="kicker">FLINT / ARC · 第 0 棒</span>${badge(r.status)}</div><h1>交互采集基线</h1>
<p>${esc(r.scope)} · ${r.scenes.length} 场 · ${Object.keys(labels).map(k => k + ' ' + r.scenes.filter(s => s.status === k).length).join(' / ')}</p>
<p>采于 ${esc(r.startedAt)} · Chromium ${esc(r.environment.chromium ?? '—')} · ${esc(r.environment.platform)} / ${esc(r.environment.arch)} · Playwright ${esc(r.environment.playwright)} · Vite ${esc(r.environment.vite)} · DPR 1</p>
<a href="metrics.json">原始采样、阈值与诊断（JSON）</a>${list(r.errors)}</header>
<main><section><h2>怎样读这份报告</h2>
<p>每场独立上下文，先预热开发服务器的模块，再在新上下文用 Playwright 的真实鼠标、键盘操作。窗口从首个可信 pointerdown / keydown 起，到脚本确认目标状态并等待正在运行的有限 CSS / WAAPI 动画后的绘制帧止。初始化、等待 Observer 投递、终态截图及视频编码收尾不计时；录屏开启，结果是本机实验值，不是线上分位数。</p>
<p>rAF 间隔 &gt; ${l.frameBudgetMs} ms 为慢帧，占比须 &lt; ${pct(l.slowFrameRatio)}；CLS（排除近期输入位移，取最差会话窗）须 &lt; ${l.cls}；Event Timing 按 interactionId 合并的 INP 候选须 &lt; ${l.inpMs} ms。Long Tasks ≥ 50 ms 仅记录。门禁逐场检查：缺样不填 0；采集错误不判产品性能。</p>
<nav aria-label="场景索引"><ul>${r.scenes.map(s => `<li><a href="#${esc(s.id)}">${esc(s.title)}</a></li>`).join('')}</ul></nav></section>
<h2>逐场证据</h2>${r.scenes.map(card).join('\n')}</main>
<footer>合成工作区 · 离线报告 · 不连接真实 daemon</footer></html>\n`;
}
