'use strict';

/**
 * Lightweight HTTP that rides the Wisp engine's sign-in: JSON pulls and streamed
 * downloads on Node 22's own fetch, using the cookies, user agent and referer the
 * browser reports. Bounded by size, time and concurrency, and it never writes
 * outside the folder it was given.
 */

const { createWriteStream } = require('node:fs');
const { mkdir, unlink } = require('node:fs/promises');
const { once } = require('node:events');
const { basename, isAbsolute, join, resolve, sep } = require('node:path');

const DEFAULT_TIMEOUT_MS = 30000;
const DOWNLOAD_TIMEOUT_MS = 120000;
const FETCH_MAX_BYTES = 2 * 1024 * 1024;
const DOWNLOAD_MAX_BYTES = 512 * 1024 * 1024;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function assertHttpUrl(url) {
  let parsed;
  try { parsed = new URL(String(url)); } catch { throw new Error('"' + url + '" is not a valid address.'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('Only http and https addresses are fetched, not "' + parsed.protocol + '".');
  return parsed;
}

function cookieValueString(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof value.value === 'string') {
    if (value.type === 'base64') return Buffer.from(value.value, 'base64').toString('utf8');
    if (value.type === 'string' || value.type === undefined) return value.value;
  }
  return undefined;
}

/** The cookie array the Wisp engine reports, as one Cookie header. */
function cookieHeader(cookies) {
  return (Array.isArray(cookies) ? cookies : [])
    .map(cookie => {
      if (!cookie || typeof cookie.name !== 'string') return undefined;
      const value = cookieValueString(cookie.value);
      return value === undefined ? undefined : cookie.name + '=' + value;
    })
    .filter(Boolean)
    .join('; ');
}

function baseHeaders({ cookie, cookies, userAgent, referer, headers = {} } = {}) {
  const jar = cookie ?? cookieHeader(cookies);
  return {
    'user-agent': userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Wisp/1.0',
    ...(referer ? { referer } : {}),
    ...(jar ? { cookie: jar } : {}),
    ...Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)])),
  };
}

/** A small JSON or text pull that reads as the browser: same cookies, user agent, referer. */
async function fetchJson({ url, cookie, cookies, userAgent, referer, headers, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = FETCH_MAX_BYTES } = {}) {
  const target = assertHttpUrl(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('The request to ' + target.host + ' did not finish within ' + timeoutMs + ' ms.')), timeoutMs);
  try {
    const response = await fetch(target.href, { headers: baseHeaders({ cookie, cookies, userAgent, referer, headers }), signal: controller.signal, redirect: 'follow' });
    const chunks = [];
    let bytes = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buf.length;
        if (bytes > maxBytes) {
          controller.abort();
          throw Object.assign(new Error('The response from ' + target.host + ' is larger than ' + Math.round(maxBytes / 1024) + ' KiB.'), { code: 'TOO_LARGE' });
        }
        chunks.push(buf);
      }
    }
    const text = Buffer.concat(chunks, bytes).toString('utf8');
    const contentType = String(response.headers.get('content-type') ?? '');
    let json;
    const looksJson = contentType.includes('json') || /^[\s\r\n]*[[{]/.test(text);
    if (looksJson) { try { json = JSON.parse(text); } catch { json = undefined; } }
    return {
      url: response.url || target.href,
      status: response.status,
      ok: response.ok,
      contentType: contentType || undefined,
      ...(json !== undefined ? { json } : { text }),
    };
  } catch (error) {
    if (controller.signal.aborted && error?.code !== 'TOO_LARGE') throw new Error(controller.signal.reason?.message ?? 'The request was aborted.');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** A file name that cannot escape the download folder or upset Windows. */
function safeName(name) {
  const raw = String(name ?? '').trim();
  const cleaned = raw.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (!cleaned || cleaned === '.' || cleaned === '..' || WINDOWS_RESERVED.test(cleaned)) throw new Error('"' + raw + '" is not a usable file name.');
  if (cleaned.length > 180) throw new Error('The file name "' + raw + '" is too long.');
  return cleaned;
}

/**
 * Streams a file from the signed-in browser's session into `dir`. The name stays
 * inside `dir` (no traversal), the file never grows past `maxBytes`, and a failed
 * download leaves no partial file behind.
 */
async function download({ url, dir, filename, cookie, cookies, userAgent, referer, headers, maxBytes = DOWNLOAD_MAX_BYTES, timeoutMs = DOWNLOAD_TIMEOUT_MS } = {}) {
  const target = assertHttpUrl(url);
  if (!dir) throw new Error('A download needs a folder to write into.');
  const folder = resolve(String(dir));
  const name = safeName(filename ?? (basename(decodeURIComponent(target.pathname)) || 'download'));
  const file = join(folder, name);
  if (!file.startsWith(folder + sep) && file !== folder) throw new Error('"' + name + '" does not stay inside ' + folder + '.');
  await mkdir(folder, { recursive: true });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('The download from ' + target.host + ' did not finish within ' + timeoutMs + ' ms.')), timeoutMs);
  let bytes = 0;
  let stream;
  try {
    const response = await fetch(target.href, { headers: baseHeaders({ cookie, cookies, userAgent, referer, headers }), signal: controller.signal, redirect: 'follow' });
    if (!response.ok) throw new Error('The server answered ' + response.status + ' ' + response.statusText + ' for ' + target.pathname + '.');
    if (!response.body) throw new Error('The server sent no body for ' + target.pathname + '.');
    stream = createWriteStream(file);
    let streamError = null;
    stream.on('error', err => { streamError = err; });
    for await (const chunk of response.body) {
      if (streamError) throw streamError;
      bytes += chunk.length ?? Buffer.byteLength(chunk);
      if (bytes > maxBytes) {
        controller.abort();
        throw Object.assign(new Error('The download from ' + target.host + ' passed its ' + Math.round(maxBytes / (1024 * 1024)) + ' MiB limit and was stopped.'), { code: 'TOO_LARGE' });
      }
      if (!stream.write(chunk)) await once(stream, 'drain');
    }
    if (streamError) throw streamError;
    stream.end();
    await once(stream, 'finish');
    if (bytes === 0) await unlink(file).catch(() => {});
    return { file, bytes, url: response.url || target.href, status: response.status };
  } catch (error) {
    // No partial file is ever left behind: close the handle first, or Windows refuses the unlink.
    if (stream) {
      const closedPromise = stream.closed ? Promise.resolve() : once(stream, 'close').catch(() => {});
      stream.destroy();
      await closedPromise;
    }
    await unlink(file).catch(() => {});
    if (controller.signal.aborted && error.code !== 'TOO_LARGE') throw new Error(controller.signal.reason?.message ?? 'The download was aborted.');
    throw error;
  } finally {
    clearTimeout(timer);
    stream?.destroy();
  }
}

/** Runs one async job per item, at most `limit` at a time; results keep the items' order. */
async function mapLimit(items, limit, run) {
  const list = [...items];
  const size = Math.max(1, Math.min(Number(limit) || 1, list.length || 1));
  const results = new Array(list.length);
  let at = 0;
  const worker = async () => {
    while (at < list.length) {
      const index = at++;
      results[index] = await run(list[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, list.length) }, worker));
  return results;
}

module.exports = { cookieHeader, download, fetchJson, mapLimit, safeName };
