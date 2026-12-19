import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const metadata = require(path.join(ROOT, 'src', 'worker', 'metadata.cjs'));
const { createStreamServer } = require(path.join(ROOT, 'src', 'worker', 'stream-server.cjs'));
const { createLibraryStore } = require(path.join(ROOT, 'src', 'worker', 'library.cjs'));
const { buildLogBandTable, computeAppleSpectrum, downsampleBars } = await import(
  new URL('../src/ui/spectrum-math.js', import.meta.url)
);
const { findActiveLyricIndex } = await import(new URL('../src/ui/lyrics.js', import.meta.url));

test('parseLrcText parses multi-timestamp rows and sorts ascending', () => {
  const lrc = [
    '[ti:夜曲]',
    '[00:12.50][01:02.25]为你弹奏萧邦的夜曲',
    '[00:05.00]一群嗜血的蚂蚁',
    '[00:20.123]纪念我死去的爱情',
  ].join('\n');
  const lines = metadata.parseLrcText(lrc);
  assert.equal(lines.length, 4);
  assert.equal(lines[0].text, '一群嗜血的蚂蚁');
  assert.equal(lines[1].time, 12.5);
  assert.equal(lines[2].time, 20.123);
  assert.equal(lines[3].time, 62.25);

  assert.equal(findActiveLyricIndex(lines, 3), -1);
  assert.equal(findActiveLyricIndex(lines, 5.1), 0);
  assert.equal(findActiveLyricIndex(lines, 13.0), 1);
  assert.equal(findActiveLyricIndex(lines, 70.0), 3);
});

test('parseId3v2 extracts UTF-8 title, artist, album and embedded APIC cover', () => {
  const makeFrame = (id, payload) => {
    const header = Buffer.alloc(10);
    header.write(id, 0, 4, 'ascii');
    header.writeUInt32BE(payload.length, 4);
    return Buffer.concat([header, payload]);
  };
  const tit2 = makeFrame('TIT2', Buffer.concat([Buffer.from([3]), Buffer.from('晴天', 'utf8')]));
  const tpe1 = makeFrame('TPE1', Buffer.concat([Buffer.from([3]), Buffer.from('周杰伦', 'utf8')]));
  const talb = makeFrame('TALB', Buffer.concat([Buffer.from([3]), Buffer.from('叶惠美', 'utf8')]));
  const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
  const apic = makeFrame(
    'APIC',
    Buffer.concat([Buffer.from([0]), Buffer.from('image/png\0', 'ascii'), Buffer.from([3, 0]), imgBytes]),
  );
  const body = Buffer.concat([tit2, tpe1, talb, apic]);
  const tagSize = body.length;
  const header = Buffer.from([
    0x49, 0x44, 0x33, 3, 0, 0,
    (tagSize >> 21) & 0x7f, (tagSize >> 14) & 0x7f, (tagSize >> 7) & 0x7f, tagSize & 0x7f,
  ]);
  const parsed = metadata.parseId3v2(Buffer.concat([header, body]));
  assert.equal(parsed.title, '晴天');
  assert.equal(parsed.artist, '周杰伦');
  assert.equal(parsed.album, '叶惠美');
  assert.ok(parsed.cover);
  assert.equal(parsed.cover.mime, 'image/png');
  assert.deepEqual(parsed.cover.data, imgBytes);
});

test('stream server enforces token auth, serves HTTP 206 range, and computes overview peaks', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-wave-test-'));
  const wavPath = path.join(tmpDir, 'Demo Artist - Demo Track.wav');
  // 构造最小合法 WAV 文件（44 字节头 + 2048 字节音频数据）
  const dataLen = 2048;
  const wav = Buffer.alloc(44 + dataLen);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + dataLen, 4);
  wav.write('WAVEfmt ', 8, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(dataLen, 40);
  for (let i = 0; i < dataLen; i++) wav[44 + i] = Math.round(128 + 80 * Math.sin(i * 0.2));
  fs.writeFileSync(wavPath, wav);
  fs.writeFileSync(path.join(tmpDir, 'Demo Artist - Demo Track.lrc'), '[00:00.50]测试歌词行\n', 'utf8');

  const store = createLibraryStore(tmpDir);
  const scanRes = store.scanFolders([tmpDir]);
  assert.equal(scanRes.total, 1);

  const server = createStreamServer();
  try {
    await server.ensureStarted();
    server.syncTracks(store.getRawTracks());
    const snap = store.getSnapshot((id, hasCover) => server.makeUrls(id, hasCover));
    assert.equal(snap.tracks.length, 1);
    const track = snap.tracks[0];
    assert.equal(track.artist, 'Demo Artist');
    assert.equal(track.title, 'Demo Track');
    assert.equal(track.hasLyrics, true);

    // 无效 token 必须 403
    const badRes = await fetch(track.streamUrl.replace(/token=[^&]+/, 'token=invalid'));
    assert.equal(badRes.status, 403);

    // HTTP 206 Range 片段流式响应 + CORS 头
    const rangeRes = await fetch(track.streamUrl, { headers: { Range: 'bytes=0-127' } });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('access-control-allow-origin'), '*');
    assert.equal(rangeRes.headers.get('content-range'), `bytes 0-127/${wav.length}`);
    const slice = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(slice.length, 128);

    // 后缀范围 bytes=-64 + 空范围 bytes=- 返 416 + 畸形 URI 编码返 400
    const suffixRes = await fetch(track.streamUrl, { headers: { Range: 'bytes=-64' } });
    assert.equal(suffixRes.status, 206);
    assert.equal(suffixRes.headers.get('content-range'), `bytes ${wav.length - 64}-${wav.length - 1}/${wav.length}`);
    const emptyRangeRes = await fetch(track.streamUrl, { headers: { Range: 'bytes=-' } });
    assert.equal(emptyRangeRes.status, 416);
    const malformedUrl = track.streamUrl.replace(/\/stream\/[^?]+/, '/stream/%E0%A4%A');
    const malformedRes = await fetch(malformedUrl);
    assert.equal(malformedRes.status, 400);

    // 并发 ensureStarted 必须复用同一端口不泄漏
    const [s1, s2] = await Promise.all([server.ensureStarted(), server.ensureStarted()]);
    assert.equal(s1.port, s2.port);

    // 概览峰值数组长度与范围检查
    const peaksRes = await fetch(track.peaksUrl);
    assert.equal(peaksRes.status, 200);
    const peaksJson = await peaksRes.json();
    assert.equal(peaksJson.peaks.length, 96);
    assert.ok(peaksJson.peaks.every((v) => v >= 0.14 && v <= 1));

    // LRC 读取 + 歌单持久化
    const lyr = store.getLyrics(track.id);
    assert.equal(lyr.lines[0].text, '测试歌词行');
    const pl = store.savePlaylist({ name: '深夜测试', trackIds: [track.id] });
    assert.equal(pl.playlists.length, 1);
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Apple log-band spectrum & AGC produce bounded smooth bars and downsampled island/sidebar arrays', () => {
  const bands = buildLogBandTable(2048, 48000, 48);
  assert.equal(bands.length, 48);
  assert.ok(bands[0].b0 < bands[47].b1);

  const freq = new Uint8Array(1024);
  for (let i = 0; i < freq.length; i++) freq[i] = i < 60 ? 210 : i < 300 ? 130 : 45;
  const smooth = { bars: new Float32Array(48).fill(0.08), peaks: new Float32Array(48).fill(0.08) };
  const agc = { value: 0.45 };

  const out = computeAppleSpectrum(freq, bands, smooth, agc);
  assert.equal(out.length, 48);
  assert.ok(Array.from(out).every((v) => v >= 0.05 && v <= 1));
  const island = downsampleBars(out, 8);
  const sidebar = downsampleBars(out, 4);
  assert.equal(island.length, 8);
  assert.equal(sidebar.length, 4);
  assert.ok(island.every((v) => v >= 0.12 && v <= 1));
});

test('built worker.js and ui.js exist and have valid JavaScript syntax', async () => {
  const workerPath = path.join(ROOT, 'worker.js');
  const uiPath = path.join(ROOT, 'ui.js');
  assert.ok(fs.existsSync(workerPath));
  assert.ok(fs.existsSync(uiPath));
  // 模拟 Spark 安装目录（CommonJS package.json，不继承主仓库的 type:module）加载 worker.js
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-wave-cjs-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"flint-wave","private":true}', 'utf8');
    const srcDir = path.join(tmpDir, 'source');
    fs.mkdirSync(srcDir, { recursive: true });
    const copiedWorker = path.join(srcDir, 'worker.js');
    fs.copyFileSync(workerPath, copiedWorker);
    const workerExports = require(copiedWorker);
    assert.equal(typeof workerExports['wave.init'], 'function');
    assert.equal(typeof workerExports['wave.scanFolders'], 'function');
    assert.equal(typeof workerExports['wave.getLyrics'], 'function');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
