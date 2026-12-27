// Auto-generated from src/worker/*.cjs by build.mjs — do not edit directly.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

/**
 * 音频扩展名、MIME 映射与 LRC 歌词解析辅助模块。
 */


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

/**
 * 纯 Node 零依赖音频元数据与内嵌封面解析模块。
 * 支持 ID3v2 (MP3，支持 >512KB 高清封面探测)、FLAC (按块遍历零大内存)、
 * MP4/M4A (支持文件头与文件尾 moov) 与 WAV。
 */


function readSlice(fd, offset, length) {
  const buf = Buffer.allocUnsafe(length);
  const bytesRead = fs.readSync(fd, buf, 0, length, offset);
  return buf.subarray(0, bytesRead);
}

function readSynchsafe(buf, offset) {
  return (
    ((buf[offset] & 0x7f) << 21)
    | ((buf[offset + 1] & 0x7f) << 14)
    | ((buf[offset + 2] & 0x7f) << 7)
    | (buf[offset + 3] & 0x7f)
  );
}

function decodeId3Text(encoding, payload) {
  if (!payload || payload.length === 0) return '';
  let text = '';
  if (encoding === 0) {
    text = payload.toString('latin1');
  } else if (encoding === 1) {
    if (payload.length >= 2 && payload[0] === 0xfe && payload[1] === 0xff) {
      const swapped = Buffer.allocUnsafe(payload.length - 2);
      for (let i = 2; i + 1 < payload.length; i += 2) {
        swapped[i - 2] = payload[i + 1];
        swapped[i - 1] = payload[i];
      }
      text = swapped.toString('utf16le');
    } else {
      const start = payload.length >= 2 && payload[0] === 0xff && payload[1] === 0xfe ? 2 : 0;
      text = payload.subarray(start).toString('utf16le');
    }
  } else if (encoding === 2) {
    const swapped = Buffer.allocUnsafe(payload.length);
    for (let i = 0; i + 1 < payload.length; i += 2) {
      swapped[i] = payload[i + 1];
      swapped[i + 1] = payload[i];
    }
    text = swapped.toString('utf16le');
  } else {
    text = payload.toString('utf8');
  }
  return text.replace(/\u0000+$/g, '').trim();
}

function parseApicPayload(data) {
  if (!data || data.length <= 8) return null;
  const enc = data[0];
  const mimeEnd = data.indexOf(0, 1);
  if (mimeEnd <= 1) return null;
  const mime = data.toString('ascii', 1, mimeEnd) || 'image/jpeg';
  let descEnd = mimeEnd + 2;
  if (enc === 1 || enc === 2) {
    while (descEnd + 1 < data.length && !(data[descEnd] === 0 && data[descEnd + 1] === 0)) {
      descEnd += 2;
    }
    descEnd += 2;
  } else {
    const z = data.indexOf(0, descEnd);
    descEnd = z >= 0 ? z + 1 : descEnd;
  }
  return descEnd < data.length ? { mime, data: Buffer.from(data.subarray(descEnd)) } : null;
}

function parseId3v2(buf, { includeCover = true } = {}) {
  const out = { title: '', artist: '', album: '', hasCover: false, cover: null };
  if (buf.length < 10 || buf.toString('ascii', 0, 3) !== 'ID3') return out;
  const version = buf[3];
  const flags = buf[5];
  const tagSize = readSynchsafe(buf, 6);
  const tagLimit = 10 + tagSize;
  let pos = 10;
  if (flags & 0x40 && pos + 4 <= buf.length) {
    const extSize = version === 4 ? readSynchsafe(buf, pos) : buf.readUInt32BE(pos);
    pos += version === 4 ? extSize : extSize + 4;
  }

  while (pos + 10 <= buf.length && pos + 10 <= tagLimit) {
    const frameId = buf.toString('ascii', pos, pos + 4);
    if (!/^[A-Z0-9]{4}$/.test(frameId)) break;
    const frameSize = version === 4 ? readSynchsafe(buf, pos + 4) : buf.readUInt32BE(pos + 4);
    if (frameSize <= 0) break;
    // 即使帧体超过当前缓冲（如 2MB 高清封面），只要帧头命中 APIC 即准确标记 hasCover
    if (frameId === 'APIC') {
      out.hasCover = true;
      if (includeCover && pos + 10 + frameSize <= buf.length && !out.cover) {
        out.cover = parseApicPayload(buf.subarray(pos + 10, pos + 10 + frameSize));
      }
      pos += 10 + frameSize;
      continue;
    }
    if (pos + 10 + frameSize > buf.length) break;
    const data = buf.subarray(pos + 10, pos + 10 + frameSize);
    pos += 10 + frameSize;
    if (frameId === 'TIT2' && !out.title) out.title = decodeId3Text(data[0], data.subarray(1));
    else if (frameId === 'TPE1' && !out.artist) out.artist = decodeId3Text(data[0], data.subarray(1));
    else if (frameId === 'TALB' && !out.album) out.album = decodeId3Text(data[0], data.subarray(1));
  }
  return out;
}

/** 通过文件描述符按元数据块遍历 FLAC，不读大封面即可精准识别 hasCover 并跳过任意大小 PICTURE 块 */
function parseFlacFromFd(fd, fileSize, includeCover) {
  const out = { title: '', artist: '', album: '', duration: 0, hasCover: false, cover: null };
  if (fileSize < 8) return out;
  const sig = readSlice(fd, 0, 4);
  if (sig.toString('ascii') !== 'fLaC') return out;
  let pos = 4;
  while (pos + 4 <= fileSize) {
    const hdr = readSlice(fd, pos, 4);
    if (hdr.length < 4) break;
    const isLast = (hdr[0] & 0x80) !== 0;
    const blockType = hdr[0] & 0x7f;
    const len = (hdr[1] << 16) | (hdr[2] << 8) | hdr[3];
    pos += 4;
    if (pos + len > fileSize) break;

    if (blockType === 0 && len >= 18) {
      const block = readSlice(fd, pos, 18);
      const sr = (block[10] << 12) | (block[11] << 4) | (block[12] >> 4);
      const totalSamples = (block[13] & 0x0f) * 4294967296 + block.readUInt32BE(14);
      if (sr > 0 && totalSamples > 0) out.duration = Math.round(totalSamples / sr);
    } else if (blockType === 4 && len >= 8 && len <= 256 * 1024) {
      const block = readSlice(fd, pos, len);
      let vp = 4 + block.readUInt32LE(0);
      if (vp + 4 <= block.length) {
        const count = block.readUInt32LE(vp);
        vp += 4;
        for (let i = 0; i < count && vp + 4 <= block.length; i++) {
          const itemLen = block.readUInt32LE(vp);
          vp += 4;
          if (vp + itemLen > block.length) break;
          const kv = block.toString('utf8', vp, vp + itemLen);
          vp += itemLen;
          const eq = kv.indexOf('=');
          if (eq <= 0) continue;
          const k = kv.slice(0, eq).toUpperCase();
          const v = kv.slice(eq + 1).trim();
          if (k === 'TITLE' && !out.title) out.title = v;
          else if (k === 'ARTIST' && !out.artist) out.artist = v;
          else if (k === 'ALBUM' && !out.album) out.album = v;
        }
      }
    } else if (blockType === 6 && len > 32) {
      out.hasCover = true;
      if (includeCover && !out.cover && len <= 8 * 1024 * 1024) {
        const block = readSlice(fd, pos, len);
        let pp = 4;
        const mimeLen = block.readUInt32BE(pp);
        pp += 4;
        const mime = block.toString('ascii', pp, pp + mimeLen) || 'image/jpeg';
        pp += mimeLen;
        const descLen = block.readUInt32BE(pp);
        pp += 4 + descLen + 16;
        if (pp + 4 <= block.length) {
          const picLen = block.readUInt32BE(pp);
          pp += 4;
          if (picLen > 0 && pp + picLen <= block.length) {
            out.cover = { mime, data: Buffer.from(block.subarray(pp, pp + picLen)) };
          }
        }
      }
    }
    pos += len;
    if (isLast) break;
  }
  return out;
}

function parseWavDuration(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') return 0;
  let pos = 12;
  let byteRate = 0;
  let dataSize = 0;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    if (id === 'fmt ' && pos + 20 <= buf.length) byteRate = buf.readUInt32LE(pos + 16);
    else if (id === 'data') { dataSize = size; break; }
    pos += 8 + size + (size % 2);
  }
  return byteRate > 0 && dataSize > 0 ? Math.round(dataSize / byteRate) : 0;
}

function parseMp4(buf, { includeCover = true } = {}) {
  const out = { title: '', artist: '', album: '', duration: 0, hasCover: false, cover: null };
  function walk(start, end) {
    let pos = start;
    while (pos + 8 <= end) {
      let size = buf.readUInt32BE(pos);
      const type = buf.toString('ascii', pos + 4, pos + 8);
      if (size === 0) size = end - pos;
      if (size < 8 || pos + size > end) break;
      const bodyStart = pos + 8;
      const bodyEnd = pos + size;
      if (type === 'moov' || type === 'udta' || type === 'ilst') walk(bodyStart, bodyEnd);
      else if (type === 'meta' && bodyStart + 4 < bodyEnd) walk(bodyStart + 4, bodyEnd);
      else if (type === 'mvhd' && bodyStart + 20 <= bodyEnd) {
        const ver = buf[bodyStart];
        if (ver === 0) {
          const ts = buf.readUInt32BE(bodyStart + 12);
          if (ts > 0) out.duration = Math.round(buf.readUInt32BE(bodyStart + 16) / ts);
        } else if (ver === 1 && bodyStart + 32 <= bodyEnd) {
          const ts = buf.readUInt32BE(bodyStart + 20);
          if (ts > 0) out.duration = Math.round(Number(buf.readBigUInt64BE(bodyStart + 24)) / ts);
        }
      } else if (type === '\xa9nam' || type === '\xa9ART' || type === '\xa9alb' || type === 'covr') {
        const dataPos = buf.indexOf(Buffer.from('data'), bodyStart);
        if (dataPos > bodyStart && dataPos + 12 <= bodyEnd) {
          const atomSize = buf.readUInt32BE(dataPos - 4);
          const valueStart = dataPos + 12;
          const valueEnd = Math.min(bodyEnd, dataPos - 4 + atomSize);
          if (valueEnd > valueStart) {
            if (type === 'covr') {
              out.hasCover = true;
              if (includeCover && !out.cover) {
                const mime = buf.readUInt32BE(dataPos + 4) === 14 ? 'image/png' : 'image/jpeg';
                out.cover = { mime, data: Buffer.from(buf.subarray(valueStart, valueEnd)) };
              }
            } else {
              const text = buf.toString('utf8', valueStart, valueEnd).trim();
              if (type === '\xa9nam' && !out.title) out.title = text;
              if (type === '\xa9ART' && !out.artist) out.artist = text;
              if (type === '\xa9alb' && !out.album) out.album = text;
            }
          }
        }
      }
      pos += size;
    }
  }
  walk(0, buf.length);
  return out;
}

function parseMp4FromFd(fd, fileSize, includeCover) {
  const headLimit = Math.min(fileSize, includeCover ? 4 * 1024 * 1024 : 512 * 1024);
  const head = readSlice(fd, 0, headLimit);
  const first = parseMp4(head, { includeCover });
  if (first.title || first.duration > 0 || first.hasCover || fileSize <= headLimit) {
    return first;
  }
  // 兼容将 moov 置于文件尾部的 M4A/MP4
  const tailLen = Math.min(fileSize, includeCover ? 4 * 1024 * 1024 : 1024 * 1024);
  const tail = readSlice(fd, fileSize - tailLen, tailLen);
  const moovIdx = tail.indexOf(Buffer.from('moov'));
  if (moovIdx >= 4) {
    return parseMp4(tail.subarray(moovIdx - 4), { includeCover });
  }
  return first;
}

function extractAudioMetadata(filePath, { includeCover = false } = {}) {
  const ext = path.extname(filePath).toLowerCase();
  const fallback = inferFromFilename(filePath);
  const result = {
    title: fallback.title,
    artist: fallback.artist || '未知艺术家',
    album: '',
    duration: 0,
    hasCover: false,
    cover: null,
    hasLyrics: false,
    format: ext.replace('.', '').toUpperCase(),
  };

  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    result.fileSize = stat.size;
    let parsed = null;
    if (ext === '.mp3') {
      const hdr = readSlice(fd, 0, Math.min(stat.size, 10));
      let readLen = Math.min(stat.size, 512 * 1024);
      if (hdr.length >= 10 && hdr.toString('ascii', 0, 3) === 'ID3') {
        const tagTotal = 10 + readSynchsafe(hdr, 6);
        readLen = Math.min(stat.size, Math.min(tagTotal, includeCover ? 8 * 1024 * 1024 : 4 * 1024 * 1024));
      }
      parsed = parseId3v2(readSlice(fd, 0, readLen), { includeCover });
    } else if (ext === '.flac') {
      parsed = parseFlacFromFd(fd, stat.size, includeCover);
    } else if (ext === '.m4a' || ext === '.mp4') {
      parsed = parseMp4FromFd(fd, stat.size, includeCover);
    } else if (ext === '.wav') {
      result.duration = parseWavDuration(readSlice(fd, 0, Math.min(stat.size, 65536)));
    }
    if (parsed) {
      if (parsed.title) result.title = parsed.title;
      if (parsed.artist) result.artist = parsed.artist;
      if (parsed.album) result.album = parsed.album;
      if (parsed.duration > 0) result.duration = parsed.duration;
      if (parsed.hasCover || parsed.cover) result.hasCover = true;
      if (includeCover && parsed.cover) result.cover = parsed.cover;
    }
    const lrcPath = path.join(path.dirname(filePath), `${path.basename(filePath, ext)}.lrc`);
    result.hasLyrics = fs.existsSync(lrcPath);
  } catch (_) {} finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
  }
  return result;
}

/**
 * 本地 127.0.0.1 安全流媒体服务：
 * - 随机本地端口 + 复用 startPromise 防并发双绑 + 恒定时间 token 鉴权
 * - 严格白名单 trackMap(trackId -> filePath) 隔离，杜绝路径穿越
 * - RFC 9110 HTTP 206 Range 流（含后缀范围与断连流销毁）、封面缓存与概览峰值采样
 */



const COVER_CACHE_LIMIT = 48;

function parseByteRange(rangeHeader, total) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader || '').trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return null; // 拒绝空范围 bytes=-
  let start;
  let end;
  if (!rawStart && rawEnd) {
    // 后缀范围 bytes=-N（末尾 N 字节）
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Math.min(total - 1, Number(rawEnd)) : total - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= total) {
    return null;
  }
  return { start, end };
}

function createStreamServer() {
  let server = null;
  let port = 0;
  let startPromise = null;
  const token = crypto.randomBytes(16).toString('hex');
  const tokenBuf = Buffer.from(token, 'utf8');
  const trackMap = new Map();
  const coverCache = new Map();
  const peaksCache = new Map();

  function isValidToken(candidate) {
    if (typeof candidate !== 'string') return false;
    const candBuf = Buffer.from(candidate, 'utf8');
    if (candBuf.length !== tokenBuf.length) return false;
    return crypto.timingSafeEqual(candBuf, tokenBuf);
  }

  function registerTrack(trackId, filePath) {
    if (trackId && filePath) trackMap.set(trackId, filePath);
  }

  function unregisterTrack(trackId) {
    trackMap.delete(trackId);
    coverCache.delete(trackId);
    peaksCache.delete(trackId);
  }

  function syncTracks(tracks) {
    trackMap.clear();
    for (const t of tracks || []) {
      if (t && t.id && t.filePath) trackMap.set(t.id, t.filePath);
    }
  }

  function getCachedCover(trackId, filePath) {
    if (coverCache.has(trackId)) return coverCache.get(trackId);
    const meta = extractAudioMetadata(filePath, { includeCover: true });
    const cover = meta.cover || null;
    if (coverCache.size >= COVER_CACHE_LIMIT) {
      const oldest = coverCache.keys().next().value;
      if (oldest !== undefined) coverCache.delete(oldest);
    }
    coverCache.set(trackId, cover);
    return cover;
  }

  function computeOverviewPeaks(trackId, filePath, barCount = 96) {
    if (peaksCache.has(trackId)) return peaksCache.get(trackId);
    const peaks = new Array(barCount).fill(0.28);
    let fd = null;
    try {
      fd = fs.openSync(filePath, 'r');
      const stat = fs.fstatSync(fd);
      const start = Math.min(Math.floor(stat.size * 0.03), 65536);
      const span = Math.max(1, stat.size - start);
      const sampleLen = 512;
      const chunk = Buffer.allocUnsafe(sampleLen);
      const raw = new Array(barCount);
      let maxVal = 0.001;
      for (let i = 0; i < barCount; i++) {
        const offset = start + Math.floor((span * i) / barCount);
        const read = fs.readSync(fd, chunk, 0, Math.min(sampleLen, Math.max(0, stat.size - offset)), offset);
        if (read <= 2) { raw[i] = 0.2; continue; }
        let sumSq = 0;
        for (let j = 1; j < read; j++) {
          const diff = (chunk[j] - chunk[j - 1]) / 255;
          sumSq += diff * diff;
        }
        const energy = Math.sqrt(sumSq / read);
        raw[i] = energy;
        if (energy > maxVal) maxVal = energy;
      }
      for (let i = 0; i < barCount; i++) {
        const prev = raw[Math.max(0, i - 1)];
        const next = raw[Math.min(barCount - 1, i + 1)];
        const smooth = (prev * 0.22 + raw[i] * 0.56 + next * 0.22) / maxVal;
        peaks[i] = Number(Math.max(0.14, Math.min(1, 0.16 + smooth * 0.84)).toFixed(3));
      }
    } catch (_) {
      for (let i = 0; i < barCount; i++) {
        peaks[i] = Number((0.28 + 0.35 * Math.abs(Math.sin(i * 0.27))).toFixed(3));
      }
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
    }
    if (peaksCache.size > 120) {
      const oldest = peaksCache.keys().next().value;
      if (oldest !== undefined) peaksCache.delete(oldest);
    }
    peaksCache.set(trackId, peaks);
    return peaks;
  }

  function corsHeaders(extra = {}) {
    return {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Range',
      'Cache-Control': 'private, max-age=300',
      ...extra,
    };
  }

  function pipeFileSafely(req, res, filePath, opts) {
    const stream = fs.createReadStream(filePath, opts);
    const cleanup = () => {
      if (!stream.destroyed) stream.destroy();
    };
    req.on('aborted', cleanup);
    res.on('close', cleanup);
    stream.on('error', () => {
      cleanup();
      try { if (!res.writableEnded) res.end(); } catch (_) {}
    });
    stream.pipe(res);
  }

  function handleRequest(req, res) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders());
      res.end();
      return;
    }
    let parsed;
    try {
      parsed = new URL(req.url || '/', 'http://127.0.0.1');
    } catch (_) {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }
    if (!isValidToken(parsed.searchParams.get('token'))) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length !== 2) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    let trackId;
    try {
      trackId = decodeURIComponent(parts[1]);
    } catch (_) {
      res.writeHead(400);
      res.end('Invalid Track ID');
      return;
    }
    const kind = parts[0];
    const filePath = trackMap.get(trackId);
    if (!filePath || !fs.existsSync(filePath)) {
      res.writeHead(404);
      res.end('Track Not Found');
      return;
    }

    if (kind === 'cover') {
      const cover = getCachedCover(trackId, filePath);
      if (!cover) {
        res.writeHead(404, corsHeaders());
        res.end();
        return;
      }
      res.writeHead(200, corsHeaders({
        'Content-Type': cover.mime || 'image/jpeg',
        'Content-Length': cover.data.length,
      }));
      res.end(cover.data);
      return;
    }

    if (kind === 'peaks') {
      const peaks = computeOverviewPeaks(trackId, filePath);
      const body = Buffer.from(JSON.stringify({ trackId, peaks }), 'utf8');
      res.writeHead(200, corsHeaders({
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
      }));
      res.end(body);
      return;
    }

    if (kind === 'stream') {
      let stat;
      try { stat = fs.statSync(filePath); } catch (_) {
        res.writeHead(404);
        res.end('Missing');
        return;
      }
      const total = stat.size;
      const mime = getAudioMime(filePath);
      const rangeHeader = req.headers.range;

      if (rangeHeader) {
        const range = parseByteRange(rangeHeader, total);
        if (!range) {
          res.writeHead(416, corsHeaders({ 'Content-Range': `bytes */${total}` }));
          res.end();
          return;
        }
        res.writeHead(206, corsHeaders({
          'Content-Type': mime,
          'Content-Length': range.end - range.start + 1,
          'Content-Range': `bytes ${range.start}-${range.end}/${total}`,
          'Accept-Ranges': 'bytes',
        }));
        if (req.method === 'HEAD') { res.end(); return; }
        pipeFileSafely(req, res, filePath, { start: range.start, end: range.end });
        return;
      }

      res.writeHead(200, corsHeaders({
        'Content-Type': mime,
        'Content-Length': total,
        'Accept-Ranges': 'bytes',
      }));
      if (req.method === 'HEAD') { res.end(); return; }
      pipeFileSafely(req, res, filePath);
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  }

  function ensureStarted() {
    if (server && port > 0) return Promise.resolve({ port, token });
    if (startPromise) return startPromise;
    startPromise = new Promise((resolve, reject) => {
      const srv = http.createServer(handleRequest);
      srv.on('error', (err) => {
        startPromise = null;
        reject(err);
      });
      srv.listen(0, '127.0.0.1', () => {
        server = srv;
        const addr = srv.address();
        port = addr && typeof addr === 'object' ? addr.port : 0;
        resolve({ port, token });
      });
    });
    return startPromise;
  }

  function makeUrls(trackId, hasCover) {
    if (!port) return { streamUrl: '', coverUrl: '', peaksUrl: '' };
    const id = encodeURIComponent(trackId);
    const q = `?token=${encodeURIComponent(token)}`;
    return {
      streamUrl: `http://127.0.0.1:${port}/stream/${id}${q}`,
      coverUrl: hasCover ? `http://127.0.0.1:${port}/cover/${id}${q}` : '',
      peaksUrl: `http://127.0.0.1:${port}/peaks/${id}${q}`,
    };
  }

  function close() {
    startPromise = null;
    if (!server) return Promise.resolve();
    const closing = server;
    server = null;
    port = 0;
    return new Promise((resolve) => closing.close(() => resolve()));
  }

  return { ensureStarted, registerTrack, unregisterTrack, syncTracks, makeUrls, close };
}

/**
 * 本地曲库持久化与扫描管理：
 * - 递归扫描绑定文件夹内的音频文件（上限保护与增量复用）
 * - 支持自定义歌单、红心收藏、外部音频流/电台 URL 与偏好持久化
 */



const MAX_SCAN_DEPTH = 8;
const MAX_SCAN_TRACKS = 3000;

function hashId(prefix, key) {
  return `${prefix}-${crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 12)}`;
}

function createLibraryStore(dataDir) {
  const dbPath = path.resolve(dataDir, 'wave-library.json');
  let db = loadDb();

  function emptyDb() {
    return {
      version: 2,
      folders: [],
      tracks: [],
      favorites: [],
      playlists: [],
      streams: [],
      prefs: {
        volume: 0.78,
        playMode: 'sequence',
        islandOn: true,
        sidebarOn: true,
        visualMode: 'bars',
        ambience: { rain: 0, vinyl: 0, warm: 0, pad: 0 },
        lastTrackId: null,
      },
    };
  }

  function loadDb() {
    try {
      if (fs.existsSync(dbPath)) {
        const parsed = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          const base = emptyDb();
          return {
            ...base,
            ...parsed,
            folders: Array.isArray(parsed.folders) ? parsed.folders : [],
            tracks: Array.isArray(parsed.tracks) ? parsed.tracks : [],
            favorites: Array.isArray(parsed.favorites) ? parsed.favorites : [],
            playlists: Array.isArray(parsed.playlists) ? parsed.playlists : [],
            streams: Array.isArray(parsed.streams) ? parsed.streams : [],
            prefs: { ...base.prefs, ...(parsed.prefs || {}) },
          };
        }
      }
    } catch (_) {}
    return emptyDb();
  }

  function saveDb() {
    try {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const tmp = `${dbPath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
      fs.renameSync(tmp, dbPath);
    } catch (_) {}
  }

  function collectAudioFiles(dirPath, depth, acc) {
    if (depth > MAX_SCAN_DEPTH || acc.length >= MAX_SCAN_TRACKS) return;
    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      if (acc.length >= MAX_SCAN_TRACKS) break;
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        collectAudioFiles(full, depth + 1, acc);
      } else if (entry.isFile() && isSupportedAudioFile(full)) {
        acc.push(full);
      }
    }
  }

  function upsertFileList(filePaths, folderOrigin) {
    const byPath = new Map(db.tracks.map((t) => [t.filePath, t]));
    let added = 0;
    for (const rawPath of filePaths) {
      const normalized = path.resolve(String(rawPath || ''));
      if (!isSupportedAudioFile(normalized)) continue;
      let stat;
      try {
        stat = fs.statSync(normalized);
        if (!stat.isFile()) continue;
      } catch (_) {
        continue;
      }
      const existing = byPath.get(normalized);
      if (existing && existing.mtimeMs === stat.mtimeMs && existing.fileSize === stat.size) {
        if (folderOrigin && !existing.folder) existing.folder = folderOrigin;
        continue;
      }
      const meta = extractAudioMetadata(normalized, { includeCover: false });
      const id = existing ? existing.id : hashId('loc', normalized.toLowerCase());
      const nextTrack = {
        id,
        kind: 'local',
        filePath: normalized,
        folder: folderOrigin || (existing && existing.folder) || path.dirname(normalized),
        title: meta.title,
        artist: meta.artist,
        album: meta.album,
        duration: meta.duration,
        format: meta.format,
        hasCover: meta.hasCover,
        hasLyrics: meta.hasLyrics,
        fileSize: stat.size,
        mtimeMs: stat.mtimeMs,
        addedAt: existing ? existing.addedAt : Date.now(),
      };
      byPath.set(normalized, nextTrack);
      added += 1;
    }
    // 自动清理磁盘已删除的失效曲目
    db.tracks = Array.from(byPath.values())
      .filter((t) => t.filePath && fs.existsSync(t.filePath))
      .sort((a, b) => (a.title || '').localeCompare(b.title || '', 'zh-CN'));
    saveDb();
    return { added, total: db.tracks.length };
  }

  function scanFolders(folderPaths) {
    const incoming = Array.isArray(folderPaths) ? folderPaths : [];
    for (const raw of incoming) {
      const norm = path.resolve(String(raw || ''));
      if (!norm) continue;
      try {
        if (!fs.statSync(norm).isDirectory()) continue;
      } catch (_) {
        continue;
      }
      if (!db.folders.includes(norm)) db.folders.push(norm);
    }
    const allFiles = [];
    for (const folder of db.folders) {
      collectAudioFiles(folder, 0, allFiles);
    }
    const stats = upsertFileList(allFiles, null);
    return { folders: db.folders.slice(), ...stats };
  }

  function removeFolder(folderPath) {
    const norm = path.resolve(String(folderPath || ''));
    db.folders = db.folders.filter((f) => path.resolve(f) !== norm);
    const prefix = norm.toLowerCase() + path.sep;
    db.tracks = db.tracks.filter((t) => {
      const fp = String(t.filePath || '').toLowerCase();
      return fp !== norm.toLowerCase() && !fp.startsWith(prefix);
    });
    saveDb();
    return { folders: db.folders.slice(), total: db.tracks.length };
  }

  function addFiles(filePaths) {
    const list = Array.isArray(filePaths) ? filePaths : [];
    return upsertFileList(list, null);
  }

  function removeTrack(trackId) {
    db.tracks = db.tracks.filter((t) => t.id !== trackId);
    db.streams = db.streams.filter((s) => s.id !== trackId);
    db.favorites = db.favorites.filter((id) => id !== trackId);
    db.playlists = db.playlists.map((pl) => ({
      ...pl,
      trackIds: pl.trackIds.filter((id) => id !== trackId),
    }));
    saveDb();
    return { ok: true };
  }

  function toggleFavorite(trackId) {
    if (!trackId) return { favorites: db.favorites.slice() };
    const idx = db.favorites.indexOf(trackId);
    if (idx >= 0) db.favorites.splice(idx, 1);
    else db.favorites.unshift(trackId);
    saveDb();
    return { favorite: idx < 0, favorites: db.favorites.slice() };
  }

  function savePlaylist({ id, name, trackIds }) {
    const title = String(name || '').trim().slice(0, 48);
    if (!title) throw new Error('Playlist name is required');
    const cleanIds = Array.isArray(trackIds)
      ? Array.from(new Set(trackIds.map((x) => String(x)).filter(Boolean)))
      : [];
    const targetId = id ? String(id) : hashId('pl', `${title}-${Date.now()}`);
    const existingIdx = db.playlists.findIndex((p) => p.id === targetId || p.name === title);
    const entry = {
      id: existingIdx >= 0 ? db.playlists[existingIdx].id : targetId,
      name: title,
      trackIds: cleanIds,
      updatedAt: Date.now(),
    };
    if (existingIdx >= 0) db.playlists[existingIdx] = entry;
    else db.playlists.unshift(entry);
    saveDb();
    return { playlist: entry, playlists: db.playlists.slice() };
  }

  function deletePlaylist(id) {
    db.playlists = db.playlists.filter((p) => p.id !== id);
    saveDb();
    return { playlists: db.playlists.slice() };
  }

  function addStream({ title, url, artist }) {
    const rawUrl = String(url || '').trim();
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (_) {
      throw new Error('请输入有效的 http(s):// 音频流或电台链接');
    }
    if (
      parsed.protocol !== 'https:'
      && !(parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'))
    ) {
      throw new Error('在线流仅支持 https:// 或本机回环音频地址');
    }
    const id = hashId('net', parsed.toString());
    const entry = {
      id,
      kind: 'stream',
      title: String(title || parsed.hostname).trim().slice(0, 80),
      artist: String(artist || '在线电台 / 音频流').trim().slice(0, 60),
      album: parsed.hostname,
      url: parsed.toString(),
      duration: 0,
      format: 'STREAM',
      addedAt: Date.now(),
    };
    const idx = db.streams.findIndex((s) => s.id === id);
    if (idx >= 0) db.streams[idx] = entry;
    else db.streams.unshift(entry);
    saveDb();
    return { track: entry, streams: db.streams.slice() };
  }

  function getLyrics(trackId) {
    const track = db.tracks.find((t) => t.id === trackId);
    if (!track || !track.filePath) return { lines: [] };
    const found = readAdjacentLyrics(track.filePath);
    return { lines: found ? found.lines : [] };
  }

  function updateTrackDuration(trackId, duration) {
    const sec = Number(duration);
    if (!trackId || !Number.isFinite(sec) || sec <= 0) return { ok: false };
    const track = db.tracks.find((t) => t.id === trackId);
    if (!track) return { ok: false };
    const rounded = Math.round(sec);
    if (track.duration === rounded) return { ok: true, duration: rounded };
    track.duration = rounded;
    saveDb();
    return { ok: true, duration: rounded };
  }

  function savePrefs(patch) {
    if (patch && typeof patch === 'object') {
      db.prefs = {
        ...db.prefs,
        ...patch,
        ambience: patch.ambience
          ? { ...db.prefs.ambience, ...patch.ambience }
          : db.prefs.ambience,
      };
      saveDb();
    }
    return { prefs: db.prefs };
  }

  function getSnapshot(urlBuilder) {
    const tracks = db.tracks.map((t) => {
      const urls = urlBuilder ? urlBuilder(t.id, t.hasCover) : {};
      return {
        id: t.id,
        kind: 'local',
        title: t.title,
        artist: t.artist,
        album: t.album,
        duration: t.duration,
        format: t.format,
        hasCover: t.hasCover,
        hasLyrics: t.hasLyrics,
        folder: t.folder,
        streamUrl: urls.streamUrl || '',
        coverUrl: urls.coverUrl || '',
        peaksUrl: urls.peaksUrl || '',
      };
    });
    const streams = db.streams.map((s) => ({
      ...s,
      streamUrl: s.url,
      coverUrl: '',
      peaksUrl: '',
    }));
    return {
      folders: db.folders.slice(),
      tracks,
      streams,
      favorites: db.favorites.slice(),
      playlists: db.playlists.slice(),
      prefs: db.prefs,
    };
  }

  return {
    getRawTracks: () => db.tracks,
    scanFolders,
    removeFolder,
    addFiles,
    removeTrack,
    toggleFavorite,
    savePlaylist,
    deletePlaylist,
    addStream,
    getLyrics,
    updateTrackDuration,
    savePrefs,
    getSnapshot,
  };
}

/**
 * Flint Wave Worker 入口：托管本地曲库索引与 127.0.0.1 HTTP Range 流媒体服务。
 */

const dataDir = path.resolve(__dirname, '..');
const streamServer = createStreamServer();
const library = createLibraryStore(dataDir);

async function ensureReady() {
  const info = await streamServer.ensureStarted();
  streamServer.syncTracks(library.getRawTracks());
  return info;
}

async function getSnapshot() {
  const info = await ensureReady();
  return {
    proxyPort: info.port,
    ...library.getSnapshot((id, hasCover) => streamServer.makeUrls(id, hasCover)),
  };
}

module.exports = {
  'wave.init': async () => getSnapshot(),
  'wave.getLibrary': async () => getSnapshot(),
  'wave.scanFolders': async (params = {}) => {
    const folders = Array.isArray(params.folders)
      ? params.folders
      : params.folder ? [params.folder] : [];
    const stats = library.scanFolders(folders);
    return { stats, ...(await getSnapshot()) };
  },
  'wave.addFiles': async (params = {}) => {
    const files = Array.isArray(params.files) ? params.files : [];
    const stats = library.addFiles(files);
    return { stats, ...(await getSnapshot()) };
  },
  'wave.removeFolder': async (params = {}) => {
    library.removeFolder(params.folder);
    return getSnapshot();
  },
  'wave.removeTrack': async (params = {}) => {
    library.removeTrack(params.trackId);
    streamServer.unregisterTrack(params.trackId);
    return getSnapshot();
  },
  'wave.toggleFavorite': async (params = {}) => library.toggleFavorite(params.trackId),
  'wave.savePlaylist': async (params = {}) => library.savePlaylist(params),
  'wave.deletePlaylist': async (params = {}) => library.deletePlaylist(params.id),
  'wave.addStream': async (params = {}) => {
    const res = library.addStream(params);
    return { ...res, ...(await getSnapshot()) };
  },
  'wave.getLyrics': async (params = {}) => library.getLyrics(params.trackId),
  'wave.updateDuration': async (params = {}) => library.updateTrackDuration(params.trackId, params.duration),
  'wave.savePrefs': async (params = {}) => library.savePrefs(params.prefs || params),
};
