/**
 * LRC 歌词同步与点击跳转渲染模块。
 */
import { tr } from './presets.js';

export function findActiveLyricIndex(lines, currentSec) {
  if (!Array.isArray(lines) || lines.length === 0) return -1;
  let lo = 0;
  let hi = lines.length - 1;
  let ans = -1;
  const target = (Number(currentSec) || 0) + 0.12;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].time <= target) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

export function renderLyricsPanel(container, { lines, activeIdx, onSeek }) {
  if (!container) return;
  if (!Array.isArray(lines) || lines.length === 0) {
    if (container.dataset.trackSig !== '__empty__') {
      container.dataset.trackSig = '__empty__';
      container.dataset.activeIdx = '-2';
      container.innerHTML = `
        <div class="wave-lyrics-empty">
          <div class="wave-lyrics-empty-icon" aria-hidden="true">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>
          </div>
          <p>${escapeHtml(tr('noLyrics'))}</p>
        </div>
      `;
    }
    return;
  }

  const sig = `${lines.length}:${lines[0]?.text || ''}`;
  if (container.dataset.trackSig !== sig) {
    container.dataset.trackSig = sig;
    container.dataset.activeIdx = '-2';
    container.innerHTML = lines
      .map(
        (line, idx) =>
          `<button type="button" class="wave-lyric-line" data-lyric-idx="${idx}" data-time="${line.time}">${escapeHtml(line.text)}</button>`,
      )
      .join('');
    container.onclick = (ev) => {
      const btn = ev.target.closest('[data-time]');
      if (!btn || typeof onSeek !== 'function') return;
      const t = Number(btn.getAttribute('data-time'));
      if (Number.isFinite(t)) onSeek(t);
    };
  }

  const prevActive = Number(container.dataset.activeIdx ?? -2);
  if (prevActive !== activeIdx) {
    container.dataset.activeIdx = String(activeIdx);
    const items = container.querySelectorAll('.wave-lyric-line');
    items.forEach((node, idx) => {
      const dist = activeIdx >= 0 ? Math.abs(idx - activeIdx) : 99;
      node.classList.toggle('is-active', idx === activeIdx);
      node.classList.toggle('is-near', dist === 1);
      node.classList.toggle('is-past', activeIdx >= 0 && idx < activeIdx);
    });
    if (activeIdx >= 0 && items[activeIdx]) {
      items[activeIdx].scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
