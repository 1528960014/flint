'use strict';

/**
 * 音频扩展名、MIME 映射与 LRC 歌词解析辅助模块。
 */
const fs = require('node:fs');
const path = require('node:path');

const AUDIO_EXTENSIONS = new Set([
  '.mp3', '.flac', '.m4a', '.mp4', '.wav', '.ogg', '.opus', '.aac', '.webm',
]);

const MIME_MAP = {
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.aac': 'audio/aac',
  '.webm': 'audio/webm',
};

function isSupportedAudioFile(filePath) {
  return AUDIO_EXTENSIONS.has(path.extname(String(filePath || '')).toLowerCase());
}

function getAudioMime(filePath) {
  return MIME_MAP[path.extname(String(filePath || '')).toLowerCase()] || 'application/octet-stream';
}

/** 解析 LRC 文本为按时间升序排列的歌词数组 [{ time, text }] */
function parseLrcText(raw) {
  const lines = [];
  const timeRe = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  for (const row of String(raw || '').split(/\r?\n/)) {
    const stamps = [];
    let match;
    timeRe.lastIndex = 0;
    while ((match = timeRe.exec(row)) !== null) {
      const min = Number(match[1]) || 0;
      const sec = Number(match[2]) || 0;
      const fracStr = match[3] || '0';
      const frac = fracStr.length === 3 ? Number(fracStr) / 1000 : Number(fracStr) / 100;
      stamps.push(min * 60 + sec + frac);
    }
    const text = row.replace(timeRe, '').trim();
    if (!text || stamps.length === 0) continue;
    for (const time of stamps) {
      lines.push({ time: Number(time.toFixed(3)), text });
    }
  }
  lines.sort((a, b) => a.time - b.time);
  return lines;
}

function readAdjacentLyrics(audioFilePath) {
  try {
    const parsed = path.parse(audioFilePath);
    const lrcPath = path.join(parsed.dir, `${parsed.name}.lrc`);
    if (!fs.existsSync(lrcPath)) return null;
    const raw = fs.readFileSync(lrcPath, 'utf8');
    const lines = parseLrcText(raw);
    return lines.length > 0 ? { path: lrcPath, lines } : null;
  } catch (_) {
    return null;
  }
}

function inferFromFilename(filePath) {
  const base = path.basename(filePath, path.extname(filePath)).trim();
  const dash = base.indexOf(' - ');
  if (dash > 0 && dash < base.length - 3) {
    return {
      artist: base.slice(0, dash).trim(),
      title: base.slice(dash + 3).trim(),
    };
  }
  return { artist: '', title: base || 'Untitled' };
}

module.exports = {
  AUDIO_EXTENSIONS,
  isSupportedAudioFile,
  getAudioMime,
  parseLrcText,
  readAdjacentLyrics,
  inferFromFilename,
};
