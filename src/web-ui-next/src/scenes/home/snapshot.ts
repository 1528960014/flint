import { exact, hourLabel, money, percent, rangeLabel } from './format';
import type { Ledger, RangeDays } from './ledger';
import { cacheSummary, priceSummary } from './pricing';

export interface PosterData {
  stats: Ledger;
  days: RangeDays;
  timeZone: string;
  asOf: string;
  selection: string;
  streak?: number;
}

const NS = 'http://www.w3.org/2000/svg';

/** Self-contained image; no external fonts, avatars, remote fetch, or HTML.
 * User-controlled catalog names go through textContent, never SVG markup. */
export function makePoster(data: PosterData, theme: CSSStyleDeclaration) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 800 452');
  svg.setAttribute('width', '800');
  svg.setAttribute('height', '452');
  svg.setAttribute('font-family', 'system-ui, sans-serif');
  const color = (key: string, fallback: string) => theme.getPropertyValue('--flint-' + key).trim() || fallback;
  const bg = color('canvas', 'Canvas'), fg = color('text', 'CanvasText');
  const muted = color('text-muted', 'GrayText'), accent = color('accent', 'Highlight');
  const rule = color('border', 'GrayText');
  function rect(x: number, y: number, width: number, height: number, fill: string, rx = 0) {
    const el = document.createElementNS(NS, 'rect');
    for (const [k, v] of Object.entries({ x, y, width, height, fill, rx })) el.setAttribute(k, String(v));
    svg.append(el);
  }
  function text(x: number, y: number, value: string, size: number, fill: string, weight = 400) {
    const el = document.createElementNS(NS, 'text');
    for (const [k, v] of Object.entries({ x, y, fill, 'font-size': size, 'font-weight': weight })) el.setAttribute(k, String(v));
    el.textContent = value;
    svg.append(el);
  }
  const { stats } = data;
  rect(0, 0, 800, 452, bg); rect(32, 32, 5, 19, accent, 2);
  text(48, 47, 'FLINT    /    PERSONAL OVERVIEW', 14, accent, 650);
  text(32, 96, '个人算力概览', 36, fg, 700);
  const scope = Array.from(data.selection);
  text(32, 127, rangeLabel(data.days) + '   /   ' + (scope.length > 45 ? scope.slice(0, 44).join('') + '…' : data.selection), 16, muted);
  rect(32, 150, 736, 1, rule);
  text(32, 179, '账本总量  ·  TOKENS', 14, muted);
  text(32, 225, exact(stats.totalTokens), 40, fg, 650);
  const metrics = [
    ['连续活跃', exact(data.streak) + ' 天'], ['缓存命中率', percent(cacheSummary(stats).hit)],
    ['计价部分估算', money(priceSummary(stats).usd)], ['请求数', exact(stats.totalRequests)],
  ];
  metrics.forEach(([label, value], i) => {
    text(32 + i * 187, 263, label!, 13, muted); text(32 + i * 187, 290, value!, 21, fg, 600);
  });
  const hours = stats.hourOfDay;
  if (hours) {
    const peak = Math.max(...hours);
    hours.forEach((n, i) => { if (n > 0) { const h = Math.max(1, n / peak * 44); rect(33 + i * 30.6, 365 - h, 21, h, accent, 2); } });
    text(32, 387, peak ? '24小时脉冲   /   峰值 ' + hourLabel(hours.indexOf(peak)) : '24小时脉冲   /   暂无用量', 12, muted);
  } else text(32, 367, '主机未提供完整的小时分布', 13, muted);
  rect(32, 403, 736, 1, rule);
  text(32, 429, '参考价不等于账单；订阅与未知费率不计价。', 12, muted);
  text(431, 429, data.asOf + '   /   ' + data.timeZone, 12, muted);
  return new XMLSerializer().serializeToString(svg);
}

export function downloadPoster(data: PosterData, owner: HTMLElement) {
  const svg = makePoster(data, getComputedStyle(owner));
  const link = document.createElement('a');
  link.download = 'flint-overview-' + data.asOf.slice(0, 10) + '-' + data.days + 'd.svg';
  // The compact SVG is a few KB; a data URL needs no asynchronous blob-URL cleanup.
  link.href = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  link.click();
}
