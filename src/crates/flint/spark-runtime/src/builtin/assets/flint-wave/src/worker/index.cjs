'use strict';

/**
 * Flint Wave Worker 入口：托管本地曲库索引与 127.0.0.1 HTTP Range 流媒体服务。
 */
const path = require('node:path');
const { createStreamServer } = require('./stream-server.cjs');
const { createLibraryStore } = require('./library.cjs');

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
