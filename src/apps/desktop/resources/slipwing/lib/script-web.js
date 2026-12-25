'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { pick } = require('./script-match');
const { markedPicture } = require('./final-picture');
const { waitArgs } = require('./script-wait');
const { lineAround } = require('./page-line');
const { forUrl: wispForUrl, idleTimeoutMs, resolveWispUrl } = require('./wisp-bidi');
const wispHttp = require('./wisp-http');

const LINE = /^(\s*)- (\S+?)(?: "((?:[^"\\]|\\.)*)")?(?: \[(.*)\])?(?:: (.*))?$/;
const WRITABLE = ['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider'];
const CHOICES = ['combobox', 'listbox'];
const TICKS = ['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'];
const STALE = /unknown ref|stale|not found in the ref map/i;
const TAB_GONE = /^tab_gone\b/;
const MISS = /not found|no element|no match|did not match|could not find|unable to find|found 0|none match/i;
const HIDDEN = /cannot take focus|does not move focus/i;
const NOT_READY = /would not reach it|is covered by|cannot take focus|does not move focus|No option matched/i;
const PATIENCE_MS = 4000;
const TEXT_WAIT_MS = 10000;
const BLANK_PAGE = '(a blank page, about:blank: no page is open in this browser yet; web.open(URL) opens one)';
const SETTLE_MS = 2000;
const CHECK_WAIT_MS = 15000;
const CHECK_POLL_MS = 1000;
const VIEW_LIMIT = 6000;
const QUIET_MS = 400;
const LIVE_ATTACH_TIMEOUT_MS = 120000;
const APPROVAL_PENDING = /waiting for remote-debugging approval/i;
const EFFECTS = [
  ['url_changed', 'the page went to another address'],
  ['new_tab', 'a new tab opened'],
  ['dialog_opened', 'a dialog opened'],
  ['target_removed', 'the control is gone from the page'],
];

function hostOf(url) {
  try { return new URL(String(url)).host || undefined; } catch { return undefined; }
}

function unquote(text) {
  return text === undefined ? '' : text.replace(/\\(.)/g, '$1');
}

/** Turns the lines of a page read into controls with a role, a name and a ref. */
function parseControls(snapshot) {
  const controls = [];
  for (const line of String(snapshot ?? '').split('\n')) {
    const match = LINE.exec(line);
    if (!match) continue;
    const [, indent, role, name, attributes = '', value] = match;
    const ref = /(?:^|, )ref=(e\d+)/.exec(attributes)?.[1];
    const near = /near="((?:[^"\\]|\\.)*)"/.exec(attributes)?.[1];
    const disabled = /(?:^|, )disabled(?:,|$)/.test(attributes);
    controls.push({ role, name: unquote(name), near: unquote(near), ref: ref && '@' + ref, value, depth: indent.length, ...(disabled ? { disabled } : {}) });
  }
  return controls;
}

/**
 * Finds text in a full page read, also when it sits in a frame or spans several
 * text nodes. Returns the whole line or sentence that holds it, or the text
 * itself. Plain text wins over a control's name, so a wait for "Save" after
 * saving returns the status line "Saved at 10:42" and not the Save button.
 */
function shows(snapshot, text) {
  const line = lineAround(snapshot, text);
  if (line) return line;
  const named = parseControls(snapshot).find(control => control.name.includes(text));
  if (named) return named.name.trim();
  const quoted = Array.from(snapshot.matchAll(/"((?:[^"\\]|\\.)*)"/g), m => unquote(m[1]));
  const squeeze = value => value.replace(/\s+/g, '');
  return squeeze(quoted.join('')).includes(squeeze(text)) || snapshot.includes(text) ? text : undefined;
}

/** The text selected on the page: in the focused field, or in the document, looking into open shadow roots and same-origin frames. */
function selectedText() {
  const inField = element => {
    if (!element || typeof element.selectionStart !== 'number' || element.selectionStart === element.selectionEnd) return '';
    return String(element.value ?? '').slice(element.selectionStart, element.selectionEnd);
  };
  const read = doc => {
    let active = doc.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
    if (active && active.tagName === 'IFRAME') {
      try { if (active.contentDocument) return read(active.contentDocument); } catch { return ''; }
    }
    const field = inField(active);
    if (field) return field;
    const selection = (active && active.getRootNode && active.getRootNode().getSelection) ? active.getRootNode().getSelection() : doc.getSelection();
    return selection ? String(selection) : '';
  };
  return read(document) || null;
}

function modalTexts() {
  const shown = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
  return [...document.querySelectorAll('dialog[open], [aria-modal="true"], [role=dialog], [role=alertdialog]')].filter(shown)
    .map(el => (el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 120));
}

/**
 * After a fill or type whose field the page replaced with a new one on the first input: the field that took its
 * place, marked with `key`. That is the focused field when it can be written, else the only visible one. Returns
 * whether one field was marked.
 */
function markReplacedField(key) {
  const fields = 'textarea, input:not([type]), input[type=text], input[type=search], input[type=email], input[type=url], ' +
    'input[type=tel], [contenteditable=""], [contenteditable=true], [contenteditable=plaintext-only], [role=textbox]';
  const shown = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
  const writable = el => Boolean(el && el.matches && el.matches(fields) && shown(el) && !el.disabled && !el.readOnly);
  const active = document.activeElement;
  const found = writable(active) ? [active] : [...document.querySelectorAll(fields)].filter(writable);
  if (found.length !== 1) return false;
  found[0].setAttribute('data-slipwing-again', key);
  return true;
}

/** True on the security check page Cloudflare shows instead of the site ("Just a moment…"); normal pages lack its settings. */
function securityCheck() {
  return typeof window._cf_chl_opt === 'object';
}

function extractTable(selector) {
  const tables = document.querySelectorAll(selector || 'table');
  if (tables.length !== 1) throw new Error('Expected one table, found ' + tables.length);
  return Array.from(tables[0].rows, row => Array.from(row.cells, cell => cell.innerText.trim()));
}

/** A readable outline the Wisp engine answers `snapshot` with: controls by role, name, and `@eN` ref, then the page's own lines. */
function domOutline() {
  const cut = (value, at = 120) => { const text = String(value ?? '').replace(/\s+/g, ' ').trim(); return text.length > at ? text.slice(0, at) + '…' : text; };
  const shown = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
  const quote = text => String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const roleOf = el => {
    const role = el.getAttribute('role');
    if (role) return role;
    const tag = el.tagName.toLowerCase();
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'a') return 'link';
    if (tag === 'button' || (tag === 'input' && ['button', 'submit', 'reset'].includes(el.type))) return 'button';
    if (tag === 'input' || tag === 'textarea') return ['checkbox', 'radio'].includes(el.type) ? el.type : 'textbox';
    if (tag === 'select') return 'combobox';
    if (tag === 'label') return 'label';
    return 'control';
  };
  for (const stale of document.querySelectorAll('[data-wisp-ref]')) stale.removeAttribute('data-wisp-ref');
  const lines = [];
  let seq = 0;
  for (const el of document.querySelectorAll('h1,h2,h3,h4,h5,h6,a[href],button,input,textarea,select,[role],[aria-label],label,summary,[contenteditable=""],[contenteditable="true"]')) {
    if (lines.length >= 350) break;
    if (!shown(el)) continue;
    const tag = el.tagName.toLowerCase();
    const raw = el.getAttribute('aria-label') || ((tag === 'input' || tag === 'textarea') ? el.getAttribute('placeholder') : '') || el.innerText || el.value || el.textContent || tag;
    const name = cut(raw, 90);
    if (!name) continue;
    const ref = 'e' + (++seq);
    el.setAttribute('data-wisp-ref', ref);
    const attrs = ['ref=' + ref];
    const href = el.getAttribute('href');
    if (tag === 'a' && href && href !== '#') attrs.push('href=' + quote(href));
    if (el.disabled) attrs.push('disabled');
    if (el.checked === true) attrs.push('checked');
    const value = /^(input|textarea|select)$/i.test(tag) && el.value ? ': ' + cut(el.value, 60) : '';
    lines.push('- ' + roleOf(el) + ' "' + name + '"' + ' [' + attrs.join(', ') + ']' + value);
  }
  const spoken = cut(document.body ? document.body.innerText : '', 2400).split('\n').map(line => line.trim()).filter(Boolean);
  for (const line of spoken.slice(0, 60)) lines.push('- text: ' + line);
  return lines.join('\n');
}

/** Interactive DOM action runner executed inside the page over Wisp BiDi. */
function wispDomAction(action, target, arg) {
  const resolveEl = raw => {
    if (!raw) return null;
    const s = String(raw);
    if (/^@e\d+$/.test(s)) return document.querySelector('[data-wisp-ref="' + s.slice(1) + '"]');
    if (/^@m\d+$/.test(s)) return document.querySelector('[data-wisp-mark="' + s.slice(2) + '"]');
    try { return document.querySelector(s); } catch { return null; }
  };
  const setNativeValue = (el, val) => {
    const proto = el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && typeof desc.set === 'function') desc.set.call(el, val);
    else el.value = val;
  };
  const fireInput = el => {
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  };
  if (action === 'scroll') {
    if (target && !['up', 'down', 'top', 'bottom'].includes(String(target))) {
      const el = resolveEl(target);
      if (!el) return { ok: false, error: 'Element not found for scroll: ' + target };
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      return { ok: true, y: window.scrollY };
    }
    const dir = String(target || 'down').toLowerCase();
    const amount = Number(arg) || Math.round(window.innerHeight * 0.75);
    if (dir === 'top') window.scrollTo(0, 0);
    else if (dir === 'bottom') window.scrollTo(0, document.documentElement.scrollHeight);
    else if (dir === 'up') window.scrollBy(0, -amount);
    else window.scrollBy(0, amount);
    return { ok: true, y: window.scrollY };
  }
  if (action === 'press') {
    const key = String(target || '');
    const active = document.activeElement || document.body;
    const opts = { key, code: key.length === 1 ? 'Key' + key.toUpperCase() : key, bubbles: true, cancelable: true, composed: true };
    active.dispatchEvent(new KeyboardEvent('keydown', opts));
    active.dispatchEvent(new KeyboardEvent('keypress', opts));
    active.dispatchEvent(new KeyboardEvent('keyup', opts));
    if (key === 'Enter') {
      if (active && active.form && typeof active.form.requestSubmit === 'function') {
        try { active.form.requestSubmit(); } catch { /* ignore */ }
      } else if (active && /^(BUTTON|A)$/i.test(active.tagName)) {
        active.click();
      }
    }
    return { ok: true, key };
  }
  const el = resolveEl(target);
  if (!el) return { ok: false, error: 'Element not found: ' + target };
  if (action === 'get_text') return { ok: true, text: String(el.innerText ?? el.textContent ?? '').trim() };
  if (action === 'get_value') return { ok: true, value: el.isContentEditable ? String(el.innerText ?? '') : String(el.value ?? '') };
  if (action === 'get_box') {
    const r = el.getBoundingClientRect();
    return { ok: true, x: r.x, y: r.y, width: r.width, height: r.height };
  }
  if (el.disabled) return { ok: false, error: 'Element is disabled: ' + target };
  try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch { /* ignore */ }
  const beforeUrl = location.href;
  if (action === 'focus') {
    el.focus();
    return { ok: true };
  }
  if (action === 'hover') {
    const r = el.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    el.dispatchEvent(new MouseEvent('mouseover', opts));
    el.dispatchEvent(new MouseEvent('mouseenter', opts));
    el.dispatchEvent(new MouseEvent('mousemove', opts));
    return { ok: true };
  }
  if (action === 'click' || action === 'dblclick') {
    el.focus?.();
    const r = el.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    el.dispatchEvent(new MouseEvent('pointerdown', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new MouseEvent('pointerup', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    el.click();
    if (action === 'dblclick') el.dispatchEvent(new MouseEvent('dblclick', opts));
    return { ok: true, receipt: { effects: { url_changed: location.href !== beforeUrl, target_removed: !el.isConnected } } };
  }
  if (action === 'fill' || action === 'type') {
    const text = String(arg ?? '');
    el.focus();
    if (el.isContentEditable) {
      el.textContent = action === 'type' ? String(el.textContent ?? '') + text : text;
      fireInput(el);
    } else {
      const next = action === 'type' ? String(el.value ?? '') + text : text;
      setNativeValue(el, next);
      fireInput(el);
    }
    return { ok: true, value: el.isContentEditable ? el.textContent : el.value, receipt: { effects: { target_removed: !el.isConnected } } };
  }
  if (action === 'select') {
    const want = String(arg ?? '').trim();
    if (el.tagName.toLowerCase() !== 'select') return { ok: false, error: 'Element is not a <select>: ' + target };
    const opt = Array.from(el.options).find(o => o.value === want || o.text.trim() === want || o.text.trim().toLowerCase() === want.toLowerCase());
    if (!opt) return { ok: false, error: 'No option matched "' + want + '"' };
    el.focus();
    setNativeValue(el, opt.value);
    fireInput(el);
    return { ok: true, value: opt.value, label: opt.text.trim() };
  }
  if (action === 'check' || action === 'uncheck') {
    const want = action === 'check';
    const isAria = el.hasAttribute('aria-checked');
    const current = isAria ? el.getAttribute('aria-checked') === 'true' : Boolean(el.checked);
    if (current !== want) {
      el.click();
      if (!isAria && Boolean(el.checked) !== want) {
        el.checked = want;
        fireInput(el);
      }
    }
    return { ok: true, checked: isAria ? el.getAttribute('aria-checked') === 'true' : Boolean(el.checked) };
  }
  return { ok: false, error: 'Unknown Wisp DOM action: ' + action };
}

/** Draws Set-of-Mark numbered overlay badges on visible interactive elements (including canvases/custom widgets). */
function wispApplyMarks(limit = 80) {
  const existing = document.getElementById('__wisp_som_layer');
  if (existing) existing.remove();
  for (const el of document.querySelectorAll('[data-wisp-mark]')) el.removeAttribute('data-wisp-mark');

  const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
  const vh = window.innerHeight || document.documentElement.clientHeight || 800;
  const shown = el => {
    const r = el.getBoundingClientRect();
    if (r.width < 6 || r.height < 6) return false;
    if (r.bottom <= 0 || r.right <= 0 || r.top >= vh || r.left >= vw) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0;
  };
  const candidates = document.querySelectorAll(
    'a[href],button,input:not([type="hidden"]),textarea,select,summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="textbox"],[role="checkbox"],[role="switch"],[contenteditable="true"],[onclick],canvas'
  );
  const layer = document.createElement('div');
  layer.id = '__wisp_som_layer';
  layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
  const marks = [];
  for (const el of candidates) {
    if (marks.length >= limit) break;
    if (!shown(el)) continue;
    const id = marks.length + 1;
    el.setAttribute('data-wisp-mark', String(id));
    const r = el.getBoundingClientRect();
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || tag;
    const name = String(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const box = document.createElement('div');
    box.style.cssText = `position:fixed;left:${Math.round(r.left)}px;top:${Math.round(r.top)}px;width:${Math.round(r.width)}px;height:${Math.round(r.height)}px;border:2px solid #f59e0b;box-sizing:border-box;`;
    const badge = document.createElement('span');
    badge.textContent = String(id);
    badge.style.cssText = 'position:absolute;left:-2px;top:-16px;background:#f59e0b;color:#111;font:700 11px/14px monospace;padding:1px 4px;border-radius:3px;';
    box.appendChild(badge);
    layer.appendChild(box);
    marks.push({ id, ref: '@m' + id, tag, role, name, rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) } });
  }
  document.documentElement.appendChild(layer);
  return { count: marks.length, marks };
}

function wispClearMarks() {
  document.getElementById('__wisp_som_layer')?.remove();
  for (const el of document.querySelectorAll('[data-wisp-mark]')) el.removeAttribute('data-wisp-mark');
  return { cleared: true };
}

/** The plain text of the page, as web.text() reads it through the Wisp engine. */
function pageText() {
  const text = String(document.body?.innerText ?? '').replace(/\n{3,}/g, '\n\n').trim();
  return text.length > 200000 ? text.slice(0, 200000) + '…(cut)' : text;
}

/**
 * The engine helpers a page step needs, answered natively by the Wisp BiDi engine.
 */
async function wispCommand(wisp, args, options) {
  const [command, ...rest] = args.map(String);
  const dom = async (action, target, arg) => {
    const res = await wisp.callFunction(wispDomAction, [action, target ?? null, arg ?? null]);
    if (!res || res.ok === false) {
      throw new Error(res?.error ?? ('Wisp "' + action + '" failed.'));
    }
    return res;
  };
  const unsupported = () => {
    throw new Error('The Wisp engine has no "' + command + '" command.');
  };
  switch (command) {
    case 'open': {
      const { url, retries } = await wisp.navigate(rest[0]);
      return { url, title: await wisp.evaluate('document.title') ?? '', ...(retries ? { retries } : {}) };
    }
    case 'get':
      if (rest[0] === 'url') return { url: await wisp.evaluate('location.href') };
      if (rest[0] === 'title') return { title: await wisp.evaluate('document.title') };
      if (rest[0] === 'text') return dom('get_text', rest[1]);
      if (rest[0] === 'value') return dom('get_value', rest[1]);
      if (rest[0] === 'box') return dom('get_box', rest[1]);
      return unsupported();
    case 'eval':
      return { result: await wisp.evaluate(rest[0] === '--stdin' ? String(options?.input ?? '') : rest.join(' ')) };
    case 'snapshot':
      return { origin: await wisp.evaluate('location.href'), snapshot: await wisp.evaluate('(' + domOutline + ')()') };
    case 'read':
      return { content: await wisp.evaluate('(' + pageText + ')()') };
    case 'click': return dom('click', rest[0]);
    case 'dblclick': return dom('dblclick', rest[0]);
    case 'hover': return dom('hover', rest[0]);
    case 'focus': return dom('focus', rest[0]);
    case 'fill': return dom('fill', rest[0], rest[1] ?? '');
    case 'type': return dom('type', rest[0], rest[1] ?? '');
    case 'select': return dom('select', rest[0], rest[1] ?? '');
    case 'check': return dom('check', rest[0]);
    case 'uncheck': return dom('uncheck', rest[0]);
    case 'press': return dom('press', rest[0]);
    case 'scroll': return dom('scroll', rest[0], rest[1]);
    case 'mark': return wisp.callFunction(wispApplyMarks, [Number(rest[0]) || 80]);
    case 'unmark': return wisp.callFunction(wispClearMarks, []);
    case 'screenshot': {
      const { writeFileSync } = require('node:fs');
      const png = await wisp.screenshot();
      writeFileSync(rest[0], png);
      return { path: rest[0], bytes: png.length };
    }
    case 'tab':
      if (rest[0] === 'keep' && rest[1] === 'live') return {};
      if (rest[0] === 'keep' && rest[1] === 'throttled') return {};
      if (rest[0] === 'list') return { tabs: await wisp.tabList() };
      if (rest[0] === 'new') { await wisp.newTab(rest[1] ? rest[1] : 'about:blank'); return {}; }
      return unsupported();
    default:
      return unsupported();
  }
}

/** Page helpers for a script: every target is a visible name, a ref or `css:SELECTOR`. */
function createWeb({ call, step, warn, note = () => {}, flags = [], fetchPage, touch = () => {}, watching = () => false, liveTab = false,
  check = { waitMs: CHECK_WAIT_MS, pollMs: CHECK_POLL_MS } }) {
  let known, host, modalsSeen, liveAttached = false;
  const liveTabs = new Set();
  const openedWisps = new Set();
  const wispEngine = () => {
    const url = resolveWispUrl();
    if (!url) return undefined;
    const wisp = wispForUrl(url, { idleTimeoutMs: idleTimeoutMs() });
    openedWisps.add(wisp);
    return wisp;
  };
  /** New Wisp actions fail by name when no engine is selected, so the script knows what to connect. */
  const requireWisp = async action => {
    const wisp = wispEngine();
    if (!wisp) throw new Error(action + ' needs the Wisp engine. Connect to it first: connect --cdp ws://127.0.0.1:PORT/session (or set FLINT_WISP_BIDI_URL).');
    await wisp.ensure();
    return wisp;
  };
  const ab = async (args, options) => {
    const wisp = wispEngine();
    if (wisp) return wispCommand(wisp, args, options);
    // Give the first Chrome/Edge command the full approval window (120s) instead of killing the
    // handshake at 30s and leaving an orphaned approval dialog in Chrome.
    const effectiveOptions = liveTab && !liveAttached
      ? { ...options, timeout: Math.max(options?.timeout ?? 0, LIVE_ATTACH_TIMEOUT_MS) }
      : options;
    try {
      const reply = await call([...(typeof flags === 'function' ? await flags() : flags), '--json', ...args], effectiveOptions);
      if (liveTab) liveAttached = true;
      return reply;
    } catch (err) {
      if (liveTab && err && typeof err === 'object' && APPROVAL_PENDING.test(String(err.message ?? ''))) {
        err.suggestion ??= 'Approve the remote-debugging prompt in Chrome first, then retry once without calling workflow_connect repeatedly.';
      }
      throw err;
    }
  };
  const controls = async fresh => {
    if (!known || fresh) known = parseControls((await ab(['snapshot', '-i'])).snapshot);
    return known;
  };
  const changed = () => { known = undefined; };
  /** The text of each modal dialog open on the page now: <dialog open> and shown elements marked aria-modal or role dialog. */
  const openModals = async () => {
    try {
      return (await ab(['eval', '--stdin'], { input: '(' + modalTexts + ')()' })).result ?? [];
    } catch { return []; }
  };

  async function locate(target, options) {
    if (typeof target !== 'string' || !target) throw Object.assign(new Error('Name the control: its visible name, a ref such as @e5 or @m3, or css:SELECTOR.'), { code: 'INVALID_ARGS' });
    if (/^@[em]\d+$/.test(target)) return target;
    if (target.startsWith('css:')) return target.slice(4);
    if (options?.near !== undefined) return pick(parseControls((await ab(['snapshot', '-c'])).snapshot), target, options)?.ref;
    const cached = Boolean(known);
    return (pick(await controls(), target, options) ?? (cached ? pick(await controls(true), target, options) : undefined))?.ref;
  }

  /**
   * In the user's own Chrome the run's tab sits behind the tab they look at, and Chrome stops animation frames and
   * reports such a tab as hidden; some pages then never act on a click or Enter. While the run lasts, its tab runs as
   * if it were in front. Nothing comes to the front.
   */
  async function keepLive() {
    if (!liveTab) return;
    try {
      const kept = await ab(['tab', 'keep', 'live']);
      if (kept?.tabId) liveTabs.add(kept.tabId);
    } catch (err) {
      warn('The page could not be kept running in the background (' + err.message + '); some pages then ignore clicks.');
    }
  }

  /**
   * A site behind a security check shows a check page first. A browser the site accepts goes on to the site within a
   * few seconds; one it refuses stays on the check page however long it waits. Reading that page as the site would
   * mislead the script, so the run stops there and says which way is left. Returns the page once it is the site.
   */
  async function pastCheck(opened) {
    const onCheck = async () => {
      try { return (await ab(['eval', '--stdin'], { input: '(' + securityCheck + ')()' })).result === true; } catch { return false; }
    };
    if (!await onCheck()) return opened;
    const until = Date.now() + check.waitMs;
    while (Date.now() < until) {
      await delay(check.pollMs);
      if (!await onCheck()) return { url: (await ab(['get', 'url'])).url, title: (await ab(['get', 'title'])).title };
    }
    const site = host ?? 'The site';
    throw Object.assign(liveTab
      ? new Error(site + ' shows a security check in the user\'s Chrome and has not let the page through.')
      : new Error(site + ' shows a security check to the browser the agent runs and does not let it through.'), {
      code: 'BROWSER_REFUSED',
      suggestion: liveTab
        ? 'Ask the user to pass the check in that tab, then run the script again.'
        : 'The site refuses browsers an agent runs, signed in or not. Tell the user, and do this site in their own Chrome (run --chrome).',
    });
  }

  /** Puts every tab this run kept running back to Chrome's normal background behaviour and releases Wisp BiDi sessions. */
  async function release() {
    for (const tab of liveTabs) {
      try { await ab(['tab', 'keep', 'throttled', tab]); } catch { /* The tab may be closed. */ }
    }
    liveTabs.clear();
    // 归还本次脚本打开的 Wisp BiDi 会话，防止子进程强退后占死浏览器的单一 BiDi session 槽位
    for (const wisp of openedWisps) {
      try { await wisp.close(); } catch { /* Already closed. */ }
    }
    openedWisps.clear();
  }

  /**
   * Some pages swap a field for a new one on the first input, which takes away what was written. Writes the text
   * again into the field that took its place.
   */
  async function writeAgain(kind, value, reply) {
    if (!reply?.receipt?.effects?.target_removed) return reply;
    const key = Date.now().toString(36) + Math.random().toString(36).slice(2);
    const marked = (await ab(['eval', '--stdin'], { input: '(' + markReplacedField + ')(' + JSON.stringify(key) + ')' })).result;
    if (marked !== true) {
      warn('The page replaced the field after the first input; read the page and write into the new field.');
      return reply;
    }
    const selector = '[data-slipwing-again="' + key + '"]';
    let again;
    try {
      if (kind === 'type') {
        await ab(['fill', selector, '']);
        again = await ab(['type', selector, String(value)], { timeout: 120000 });
      } else {
        again = await ab(['fill', selector, String(value)]);
      }
    } finally {
      try { await ab(['eval', '--stdin'], { input: 'document.querySelector(' + JSON.stringify(selector) + ')?.removeAttribute("data-slipwing-again")' }); } catch { /* The field may be gone. */ }
    }
    changed();
    note('the page replaced the field after the first input, so the text was written into the new one');
    return again;
  }

  async function firstHit(attempts) {
    let last;
    for (const attempt of attempts) {
      try { return await attempt(); } catch (err) {
        if (!MISS.test(err.message)) throw err;
        last = err;
      }
    }
    throw last;
  }

  /**
   * A page that is still loading shows a control late, disabled or covered.
   * Keep trying for a few seconds, as a person would, before reporting it.
   */
  async function act(target, options, run, fallback) {
    const until = Date.now() + waitArgs(options?.timeout, {}, PATIENCE_MS).timeout;
    for (;;) {
      try { return await attempt(target, options, run, fallback); } catch (err) {
        if (!(err.code === 'ELEMENT_NOT_FOUND' || NOT_READY.test(err.message)) || Date.now() >= until) throw err;
        known = undefined;
        await delay(150);
      }
    }
  }

  async function attempt(target, options, run, fallback) {
    let at = await locate(target, options);
    if (!at) {
      const beside = options?.near === undefined ? '' : ' beside "' + options.near + '"';
      const missing = Object.assign(new Error('No visible control is named "' + target + '"' + beside + ' on this page.'), { code: 'ELEMENT_NOT_FOUND' });
      if (!fallback || options?.near !== undefined || options?.nth !== undefined) throw missing;
      try { return await fallback(); } catch (err) { throw MISS.test(err.message) || HIDDEN.test(err.message) ? missing : err; }
    }
    try { return await run(at); } catch (err) {
      if (!STALE.test(err.message) || !/^@e\d+$/.test(at) || at === target) throw err;
      known = undefined;
      at = await locate(target, options);
      if (!at) throw err;
      return run(at);
    }
  }

  function confirmed(label, target, reply) {
    const effects = reply?.receipt?.effects ?? {};
    if (host) touch({ host });
    for (const [key, text] of EFFECTS) if (effects[key]) note(text, { kind: key, app: 'web', ...(host ? { host } : {}) });
    if (reply?.receipt?.verified === false) warn(label + ' "' + target + '" was sent, but the page did not confirm it.');
    return reply?.receipt?.verified !== false;
  }

  const byName = (kinds, target, ...action) => () => firstHit(kinds.map(kind => () => ab(kind === 'button' || kind === 'link'
    ? ['find', 'role', kind, ...action, '--name', target, '--exact']
    : ['find', kind, target, ...action, '--exact'])));

  const web = {
    open: url => step('web.open', url, async () => {
      changed();
      // A session stays bound to the tab it opened; once the user closes that tab, open in a new one and bind it instead.
      const { url: at, title } = await ab(['open', String(url)], { timeout: 60000 }).catch(err => {
        if (!TAB_GONE.test(err.message)) throw err;
        return ab(['tab', 'new', String(url)], { timeout: 60000 });
      });
      host = hostOf(at ?? url);
      modalsSeen = undefined;
      if (host) touch({ host });
      // Kept running first: in the user's Chrome a check page in a tab behind theirs would not run at all.
      await keepLive();
      return pastCheck({ url: at, title });
    }),
    read: ({ all = false } = {}) => step('web.read', all ? 'all' : '', async () => {
      const data = await ab(['snapshot', all ? '-c' : '-i']);
      if (!all) known = parseControls(data.snapshot);
      return data.origin === 'about:blank' ? BLANK_PAGE : data.snapshot;
    }),
    fill: (target, value, options) => step('web.fill', target, async () => {
      const reply = await act(target, { roles: WRITABLE, ...options }, async at => {
        if (known?.find(c => c.ref === at)?.role === 'combobox') {
          try {
            const picked = await ab(['select', at, String(value)]);
            if (picked?.receipt?.verified !== false) return picked;
          } catch (err) {
            if (/No option matched/i.test(err.message)) throw err;
          }
        }
        return ab(['fill', at, String(value)]);
      }, byName(['label', 'placeholder', 'near'], target, 'fill', String(value)));
      return confirmed('web.fill', target, await writeAgain('fill', value, reply));
    }),
    type: (target, text, options) => step('web.type', target, async () => {
      const reply = await act(target, { roles: WRITABLE, ...options }, at => ab(['type', at, String(text)], { timeout: 120000 }),
        byName(['label', 'placeholder', 'near'], target, 'type', String(text)));
      return confirmed('web.type', target, await writeAgain('type', text, reply));
    }),
    click: (target, options) => step('web.click', target, async () => {
      const modals = watching() ? modalsSeen ?? await openModals() : [];
      const reply = await act(target, options, at => ab(['click', at]),
        options?.role ? undefined : byName(['text', 'button', 'link'], target, 'click'));
      changed();
      if (watching() && (modalsSeen = await openModals()).some(text => !modals.includes(text))) note('a dialog opened on the page', { kind: 'dialog_opened', app: 'web', ...(host ? { host } : {}) });
      return confirmed('web.click', target, reply);
    }),
    select: (target, ...choices) => step('web.select', target, async () => {
      const reply = await act(target, { roles: CHOICES }, at => ab(['select', at, ...choices.map(String)]),
        byName(['label'], target, 'select', ...choices.map(String)));
      changed();
      return confirmed('web.select', target, reply);
    }),
    check: (target, options) => step('web.check', target, async () => {
      const reply = await act(target, { roles: TICKS, ...options }, at => ab(['check', at]), byName(['label'], target, 'check'));
      changed();
      return confirmed('web.check', target, reply);
    }),
    uncheck: (target, options) => step('web.uncheck', target, async () => {
      const reply = await act(target, { roles: TICKS, ...options }, at => ab(['uncheck', at]), byName(['label'], target, 'uncheck'));
      changed();
      return confirmed('web.uncheck', target, reply);
    }),
    press: key => step('web.press', key, async () => {
      await ab(['press', String(key)]);
      changed();
    }),
    waitText: (text, limit) => step('web.waitText', text, async () => {
      const { timeout } = waitArgs(limit, {}, TEXT_WAIT_MS);
      const until = Date.now() + timeout;
      const texts = (Array.isArray(text) ? text : [text]).map(String);
      for (;;) {
        const { snapshot } = await ab(['snapshot', '-c']);
        const found = texts.map(one => shows(snapshot, one)).find(Boolean);
        if (found) { changed(); return found; }
        if (Date.now() >= until) throw Object.assign(new Error('The text ' + texts.map(one => '"' + one + '"').join(' or ') + ' did not appear within ' + timeout + ' ms.'), { code: 'TIMEOUT' });
        await delay(120);
      }
    }),
    waitIdle: ({ timeout: limit, quiet = QUIET_MS } = {}) => step('web.waitIdle', '', async () => {
      const { timeout } = waitArgs(limit, {}, TEXT_WAIT_MS);
      const until = Date.now() + timeout;
      let last, since = Date.now();
      for (;;) {
        const { snapshot } = await ab(['snapshot', '-c']);
        if (snapshot !== last) { last = snapshot; since = Date.now(); } else if (Date.now() - since >= quiet) { changed(); return snapshot; }
        if (Date.now() >= until) {
          changed();
          warn('web.waitIdle: the page was still changing after ' + timeout + ' ms; this is its latest read.');
          return snapshot;
        }
        await delay(120);
      }
    }),
    waitFor: (target, { timeout: limit, ...options } = {}) => step('web.waitFor', target, async () => {
      const { timeout } = waitArgs(limit, {}, TEXT_WAIT_MS);
      const until = Date.now() + timeout;
      for (;;) {
        const hit = pick(await controls(true), target, options);
        if (hit) return hit.ref;
        if (Date.now() >= until) throw Object.assign(new Error('No control named "' + target + '" appeared within ' + timeout + ' ms.'), { code: 'TIMEOUT' });
        await delay(150);
      }
    }),
    has: (target, options) => step('web.has', target, async () => {
      const until = Date.now() + SETTLE_MS;
      for (;;) {
        const hit = pick(await controls(true), target, options);
        const busy = hit?.disabled && hit.role !== 'option';
        if (!busy || Date.now() >= until) return Boolean(hit) && !busy;
        await delay(150);
      }
    }),
    text: target => step('web.text', target ?? '', async () => target === undefined
      ? (await ab(['read'])).content
      : act(target, undefined, async at => (await ab(['get', 'text', at])).text)),
    value: target => step('web.value', target, () => act(target, undefined, async at => (await ab(['get', 'value', at])).value)),
    table: selector => step('web.table', selector ?? '', async () =>
      (await ab(['eval', '--stdin'], { input: '(' + extractTable + ')(' + JSON.stringify(selector ?? null) + ')' })).result),
    eval: source => step('web.eval', '', async () => {
      changed();
      return (await ab(['eval', '--stdin'], { input: String(source) })).result;
    }),
    fetch: url => step('web.fetch', url, () => fetchPage(String(url))),
    /** Wisp-only helpers: load less, watch JSON answers, and fetch with the engine's own sign-in. */
    setResourcePolicy: policy => step('web.set_resource_policy', policy ?? '', async () => (await requireWisp('web.setResourcePolicy')).setResourcePolicy(String(policy))),
    networkTapStart: options => step('web.network_tap_start', '', async () => (await requireWisp('web.networkTapStart')).tapStart(options ?? {})),
    networkTapRead: options => step('web.network_tap_read', '', async () => (await requireWisp('web.networkTapRead')).tapRead(options ?? {})),
    networkTapStop: () => step('web.network_tap_stop', '', async () => (await requireWisp('web.networkTapStop')).tapStop()),
    fetchWithCookies: (url, options = {}) => step('web.fetch_with_cookies', url ?? '', async () => {
      const wisp = await requireWisp('web.fetchWithCookies');
      const { cookies, userAgent, referer } = await wisp.identity();
      return wispHttp.fetchJson({ url: String(url), cookies, userAgent, referer, ...options });
    }),
    /** Set-of-Mark visual overlay fallback: tags interactive elements with `@m1..@mN` badges and optionally captures a marked screenshot. */
    mark: ({ limit = 80, screenshotPath } = {}) => step('web.mark', '', async () => {
      await requireWisp('web.mark');
      const marked = await ab(['mark', String(limit)]);
      let screenshot;
      if (screenshotPath) screenshot = await ab(['screenshot', String(screenshotPath)]);
      return screenshot ? { ...marked, screenshot } : marked;
    }),
    unmark: () => step('web.unmark', '', async () => {
      await requireWisp('web.unmark');
      return ab(['unmark']);
    }),
    scroll: (target = 'down', amount) => step('web.scroll', String(target ?? 'down'), async () => {
      await requireWisp('web.scroll');
      const args = ['scroll', String(target ?? 'down')];
      if (amount !== undefined) args.push(String(amount));
      return ab(args);
    }),
    /** Executes a sequence of safe page actions in one round-trip, returning structured self-heal context if any step fails. */
    batch: actions => step('web.batch', '', async () => {
      if (!Array.isArray(actions) || !actions.length) {
        throw Object.assign(new Error('web.batch requires a non-empty array of actions.'), { code: 'INVALID_ARGS' });
      }
      const results = [];
      for (let i = 0; i < actions.length; i++) {
        const entry = actions[i] ?? {};
        const op = String(entry.op ?? entry.action ?? '').trim();
        try {
          let value;
          switch (op) {
            case 'open': value = await web.open(entry.url); break;
            case 'click': value = await web.click(entry.target, entry.options); break;
            case 'fill': value = await web.fill(entry.target, entry.value ?? '', entry.options); break;
            case 'select': value = await web.select(entry.target, entry.value ?? '', entry.options); break;
            case 'check': value = await web.check(entry.target, entry.options); break;
            case 'uncheck': value = await web.uncheck(entry.target, entry.options); break;
            case 'press': value = await web.press(entry.key); break;
            case 'scroll': value = await web.scroll(entry.target ?? entry.direction, entry.amount); break;
            case 'waitText': value = await web.waitText(entry.text, entry.timeout); break;
            case 'read': value = await web.read(); break;
            case 'text': value = await web.text(entry.target); break;
            case 'url': value = await web.url(); break;
            case 'title': value = await web.title(); break;
            default:
              throw Object.assign(new Error('Unsupported web.batch op "' + op + '".'), { code: 'INVALID_ARGS' });
          }
          results.push({ index: i, op, ok: true, value });
        } catch (err) {
          let snapshot;
          try { snapshot = (await ab(['snapshot', '-c'])).snapshot?.slice(0, 2000); } catch { /* best-effort */ }
          return {
            ok: false,
            completed: i,
            failedIndex: i,
            action: entry,
            error: err?.message ?? String(err),
            code: err?.code ?? 'ACTION_FAILED',
            results,
            selfHeal: {
              failedIndex: i,
              op,
              target: entry.target ?? entry.url ?? entry.text ?? null,
              hint: 'Inspect fresh snapshot or call web.mark() for Set-of-Mark @mN fallback, then patch and save with --replace.',
              ...(snapshot ? { snapshot } : {}),
            },
          };
        }
      }
      return { ok: true, completed: results.length, results };
    }),
    selection: () => step('web.selection', '', async () =>
      (await ab(['eval', '--stdin'], { input: '(' + selectedText + ')()' })).result ?? null),
    sleep: ms => delay(ms),
    url: () => step('web.url', '', async () => (await ab(['get', 'url'])).url),
    title: () => step('web.title', '', async () => (await ab(['get', 'title'])).title),
    cmd: (...args) => step('web.cmd', args[0], async () => {
      changed();
      const data = await ab(args.map(String), { timeout: 120000 });
      if (data && typeof data === 'object') delete data.lifecycle;
      if (String(args[0]) === 'tab' && ['claim', 'new'].includes(String(args[1]))) await keepLive();
      return data;
    }),
  };

  /** The Wisp actions also answer to the snake_case spellings. */
  for (const [snake, camel] of [
    ['set_resource_policy', 'setResourcePolicy'],
    ['network_tap_start', 'networkTapStart'],
    ['network_tap_read', 'networkTapRead'],
    ['network_tap_stop', 'networkTapStop'],
    ['fetch_with_cookies', 'fetchWithCookies'],
    ['set_of_mark', 'mark'],
    ['clear_marks', 'unmark'],
    ['batch_actions', 'batch'],
  ]) web[snake] = web[camel];

  /** A picture of the page with the target framed in red, for a step that was refused before it was sent. */
  async function markTarget(target) {
    const ref = await locate(target, {});
    if (!ref) return undefined;
    const box = await ab(['get', 'box', ref]);
    const width = (await ab(['eval', 'window.innerWidth'])).result;
    return markedPicture(async path => { await ab(['screenshot', path]); }, png => {
      const scale = width > 0 ? png.width / width : 1;
      return { x: box.x * scale, y: box.y * scale, width: box.width * scale, height: box.height * scale };
    });
  }

  async function scene() {
    const data = await ab(['snapshot', '-c']);
    const view = data.snapshot.length > VIEW_LIMIT ? data.snapshot.slice(0, VIEW_LIMIT) + '\n… (cut)' : data.snapshot;
    return { surface: 'web', url: data.origin, view };
  }

  return { web, markTarget, scene, release };
}

module.exports = { createWeb, parseControls, shows };
