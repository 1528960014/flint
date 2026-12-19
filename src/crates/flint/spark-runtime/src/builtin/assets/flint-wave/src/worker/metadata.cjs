'use strict';

/**
 * 纯 Node 零依赖音频元数据与内嵌封面解析模块。
 * 支持 ID3v2 (MP3，支持 >512KB 高清封面探测)、FLAC (按块遍历零大内存)、
 * MP4/M4A (支持文件头与文件尾 moov) 与 WAV。
 */
const fs = require('node:fs');
const path = require('node:path');
const {
  AUDIO_EXTENSIONS,
  isSupportedAudioFile,
  getAudioMime,
  parseLrcText,
  readAdjacentLyrics,
  inferFromFilename,
} = require('./lrc-format.cjs');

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

module.exports = {
  AUDIO_EXTENSIONS,
  isSupportedAudioFile,
  getAudioMime,
  parseId3v2,
  parseMp4,
  parseLrcText,
  readAdjacentLyrics,
  extractAudioMetadata,
};
