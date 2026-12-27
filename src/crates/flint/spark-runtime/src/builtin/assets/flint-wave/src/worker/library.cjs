'use strict';

/**
 * 本地曲库持久化与扫描管理：
 * - 递归扫描绑定文件夹内的音频文件（上限保护与增量复用）
 * - 支持自定义歌单、红心收藏、外部音频流/电台 URL 与偏好持久化
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isSupportedAudioFile, extractAudioMetadata, readAdjacentLyrics } = require('./metadata.cjs');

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

module.exports = { createLibraryStore };
