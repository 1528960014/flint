'use strict';

/**
 * 本地 127.0.0.1 安全流媒体服务：
 * - 随机本地端口 + 复用 startPromise 防并发双绑 + 恒定时间 token 鉴权
 * - 严格白名单 trackMap(trackId -> filePath) 隔离，杜绝路径穿越
 * - RFC 9110 HTTP 206 Range 流（含后缀范围与断连流销毁）、封面缓存与概览峰值采样
 */
const http = require('node:http');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { getAudioMime, extractAudioMetadata } = require('./metadata.cjs');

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

module.exports = { createStreamServer, parseByteRange };
