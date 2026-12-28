'use strict';

const { invoke } = require('./script-call');
const { pageLease } = require('./page-lease');

const SESSION = 'reader';
const ENOUGH_CHARS = 600;
const WAIT_MS = 30000;

/**
 * Reads the text of a web address two ways at once: a plain request, and a
 * render in a background browser tab. Sites differ in which one they answer:
 * script-built pages are empty to a plain request, and some sites turn a
 * background browser away. The first full answer wins; when it is thin, the
 * longer of the two is returned.
 */
async function readPage(binary, address, call = invoke) {
  let url;
  try { url = new URL(address); } catch { /* reported below */ }
  if (!url || !['http:', 'https:'].includes(url.protocol)) throw Object.assign(new Error('read takes an http or https address.'), { code: 'INVALID_ARGS' });
  const settle = (via, work) => work.then(
    text => ({ via, text: String(text ?? '').trim() }),
    error => ({ via, text: '', error: error.message }));
  const stop = new AbortController();
  const options = { timeout: WAIT_MS, browser: true, signal: stop.signal };
  // The URL form of `read` is HTTP only; never attach it to a running page.
  const plain = settle('request', call(binary, ['--json', 'read', url.href, '--timeout', '15000'], { timeout: WAIT_MS, signal: stop.signal })
    .then(data => data.content));
  const lease = pageLease(['--session', SESSION], { own: true, close: name => call(binary, ['--session', name, '--json', 'close'], { timeout: 3000, browser: true }) });
  const rendered = settle('browser', (async () => {
    try {
      const flags = [...await lease.flags(), '--json'];
      stop.signal.throwIfAborted();
      await call(binary, [...flags, 'open', url.href], options);
      return (await call(binary, [...flags, 'read'], options)).content;
    } finally {
      await lease.release();
    }
  })());
  const first = await Promise.race([plain, rendered]);
  if (first.text.length >= ENOUGH_CHARS) {
    stop.abort();
    await Promise.all([plain, rendered]); // release the reader lease before workflow exits
    return { url: url.href, via: first.via, text: first.text };
  }
  const [a, b] = await Promise.all([plain, rendered]);
  const best = a.text.length >= b.text.length ? a : b;
  if (!best.text) throw new Error('Neither a plain request nor a browser could read ' + url.href + ' (' + (a.error ?? 'empty') + '; ' + (b.error ?? 'empty') + ').');
  return { url: url.href, via: best.via, text: best.text, ...(best.text.length < ENOUGH_CHARS ? { thin: true } : {}) };
}

module.exports = { readPage };
