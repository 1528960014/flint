#!/usr/bin/env node
/**
 * MiniApp JS Worker host — runs in Bun or Node.js.
 * stdin: JSON-RPC requests (one per line)
 * stderr: JSON-RPC responses (one per line)
 * stdout: user console.log (forwarded to host)
 *
 * Usage: node worker_host.js '<policy_json>'
 * Cwd: MiniApp app directory (contains source/worker.js, package.json, storage.json)
 */

const fs = require('fs');
const path = require('path');
const net = require('net');
const dns = require('dns').promises;
const { execFile: execFileCallback } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFileCallback);

const policy = JSON.parse(process.argv[2] || '{}');
const appDir = process.cwd();
const storageRequests = new Map();
let storageRequestId = 0;

const MAX_FETCH_REDIRECTS = 5;
const MAX_FETCH_RESPONSE_BYTES = 16 * 1024 * 1024;
const SHELL_METACHAR_RE = /[|&;<>`\r\n\0]/;
const SHELL_SUBSTITUTION_RE = /\$\(|\$\{/;
const SAFE_BARE_PROGRAM_RE = /^[A-Za-z0-9._-]+$/;
const BLOCKED_SCRIPT_EXT_RE = /\.(?:bat|cmd|ps1|vbs|vbe|js|jse|wsf|wsh|msc|com|scr|hta|sh|bash|zsh|ksh|csh|py|rb|pl)$/i;
const SENSITIVE_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie']);
const FORBIDDEN_REQUEST_HEADERS = new Set(['host', 'content-length', 'transfer-encoding']);
const DEFAULT_SHELL_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C',
};

function rpcSend(obj) {
  process.stderr.write(JSON.stringify(obj) + '\n');
}

/**
 * Emit a push event to the MiniApp iframe (no request id, no reply expected).
 * The host process will forward this to the iframe via "miniapp://worker-event:{appId}".
 *
 * @param {string} event - Event name (e.g. 'progress', 'status')
 * @param {any} data - Event payload
 */
function rpcEmit(event, data) {
  process.stderr.write(JSON.stringify({ event, data }) + '\n');
}

// Make rpcEmit available globally so source/worker.js can use it.
global.rpcEmit = rpcEmit;

function normalizePathForCompare(p) {
  let resolved = path.resolve(p);
  // Strip Windows extended-length prefix if returned by realpathSync
  if (process.platform === 'win32' && resolved.startsWith('\\\\?\\')) {
    resolved = resolved.slice(4);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
function resolveRealPathOrNearestAncestor(targetPath) {
  const resolved = path.resolve(targetPath);
  // Walk upward inspecting each segment with lstatSync BEFORE calling realpathSync:
  // if the target itself or any existing ancestor is a dangling symlink / Windows Junction,
  // realpathSync will throw ENOENT and we MUST fail closed instead of continuing to walk upward
  // to a parent directory inside scope.
  const trailing = [];
  let current = resolved;
  while (true) {
    let st = null;
    try {
      st = fs.lstatSync(current);
    } catch (err) {
      if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) {
        throw err;
      }
    }
    if (st) {
      if (st.isSymbolicLink()) {
        // Existing symlink or junction: resolve strictly; if dangling, throw immediately (fail closed).
        const realLink = fs.realpathSync(current);
        return trailing.length > 0 ? path.join(realLink, ...trailing) : realLink;
      }
      const realAncestor = fs.realpathSync(current);
      return trailing.length > 0 ? path.join(realAncestor, ...trailing) : realAncestor;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return resolved;
    }
    trailing.unshift(path.basename(current));
    current = parent;
  }
}

function isWithinScope(resolvedTarget, resolvedScope) {
  const target = normalizePathForCompare(resolvedTarget);
  const scope = normalizePathForCompare(resolvedScope);
  const trimmedScope = scope.length > 1 && scope.endsWith(path.sep) ? scope.slice(0, -1) : scope;
  if (target === trimmedScope) return true;
  const prefix = trimmedScope.endsWith(path.sep) ? trimmedScope : trimmedScope + path.sep;
  return target.startsWith(prefix);
}

function resolveAllowedPath(targetPath, mode, activePolicy = policy) {
  if (!activePolicy || !activePolicy.fs) return null;
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
    return null;
  }
  const scopes = mode === 'write'
    ? (Array.isArray(activePolicy.fs.write) ? activePolicy.fs.write : [])
    : (Array.isArray(activePolicy.fs.read) ? activePolicy.fs.read : []);
  if (scopes.length === 0) return null;

  let realTarget;
  try {
    realTarget = resolveRealPathOrNearestAncestor(targetPath);
  } catch {
    return null;
  }
  const matched = scopes.some((scope) => {
    if (typeof scope !== 'string' || !scope.trim()) return false;
    try {
      const realScope = resolveRealPathOrNearestAncestor(scope);
      return isWithinScope(realTarget, realScope);
    } catch {
      return false;
    }
  });
  return matched ? realTarget : null;
}

function isPathAllowed(targetPath, mode, activePolicy = policy) {
  return resolveAllowedPath(targetPath, mode, activePolicy) !== null;
}

function assertPathAllowed(targetPath, mode, label = 'Path', activePolicy = policy) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error(`Missing ${label}`);
  }
  const canonical = resolveAllowedPath(targetPath, mode, activePolicy);
  if (!canonical) {
    throw new Error(`${label} not allowed`);
  }
  return canonical;
}

function parseCommandArgv(command, explicitArgs) {
  if (Array.isArray(explicitArgs)) {
    const prog = typeof command === 'string' ? command.trim() : '';
    let argv;
    if (prog) {
      argv = [prog];
      for (const arg of explicitArgs) {
        if (typeof arg !== 'string' || arg.includes('\0')) {
          throw new Error('Invalid command argument');
        }
        argv.push(arg);
      }
    } else {
      // Pure argv contract used by isolated Sparks (bridge_builder.rs / spark_runtime_bridge.rs):
      // `{ args: ['git', 'status'] }` with no `command` field.
      if (explicitArgs.length === 0) {
        throw new Error('Missing command');
      }
      argv = [];
      for (const arg of explicitArgs) {
        if (typeof arg !== 'string' || arg.includes('\0')) {
          throw new Error('Invalid command argument');
        }
        argv.push(arg);
      }
      argv[0] = argv[0].trim();
    }
    if (!argv[0]) {
      throw new Error('Missing command');
    }
    if (SHELL_METACHAR_RE.test(argv[0]) || SHELL_SUBSTITUTION_RE.test(argv[0]) || /\s/.test(argv[0])) {
      throw new Error('Invalid command program');
    }
    return argv;
  }

  if (typeof command !== 'string' || !command.trim()) {
    throw new Error('Missing command');
  }
  if (SHELL_METACHAR_RE.test(command) || SHELL_SUBSTITUTION_RE.test(command)) {
    throw new Error('Shell metacharacters are forbidden');
  }

  const tokens = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let hasToken = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (escaped) {
      current += ch;
      escaped = false;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      // On Windows, only treat backslash as escape when preceding a quote or backslash
      const next = command[i + 1];
      if (process.platform === 'win32' && next !== '"' && next !== "'" && next !== '\\') {
        current += ch;
        hasToken = true;
      } else {
        escaped = true;
      }
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      hasToken = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      hasToken = true;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (inSingle || inDouble || escaped) {
    throw new Error('Unterminated quote or escape in command');
  }
  if (hasToken) {
    tokens.push(current);
  }
  if (tokens.length === 0) {
    throw new Error('Missing command');
  }
  return tokens;
}

function validateShellProgram(program, activePolicy = policy) {
  const allow = (activePolicy && activePolicy.shell && Array.isArray(activePolicy.shell.allow))
    ? activePolicy.shell.allow
    : [];
  if (allow.length === 0) {
    throw new Error('Command not in allowlist');
  }
  if (typeof program !== 'string') {
    throw new Error('Invalid command program');
  }
  const trimmed = program.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes(':')) {
    throw new Error('Command path separators are forbidden');
  }
  if (trimmed === '.' || trimmed === '..' || trimmed.includes('..') || trimmed.startsWith('.') || trimmed.endsWith('.')) {
    throw new Error('Invalid command program');
  }
  if (!SAFE_BARE_PROGRAM_RE.test(trimmed)) {
    throw new Error('Invalid command program');
  }
  if (BLOCKED_SCRIPT_EXT_RE.test(trimmed)) {
    throw new Error('Script extensions are forbidden in shell.exec');
  }
  const ext = path.extname(trimmed);
  let base = trimmed;
  if (ext) {
    // Only allow `.exe` suffix on Windows (or bare program name without extension).
    if (process.platform === 'win32' && ext.toLowerCase() === '.exe') {
      base = trimmed.slice(0, -ext.length);
    } else if (ext.toLowerCase() !== '.exe') {
      throw new Error('Only bare program names or .exe are allowed');
    } else {
      throw new Error('Only bare program names are allowed on this platform');
    }
  }
  if (!base || !allow.some((a) => typeof a === 'string' && a.trim().toLowerCase() === base.toLowerCase())) {
    throw new Error('Command not in allowlist');
  }
  return trimmed;
}

function resolveAllowedShellCwd(requestedCwd, activePolicy = policy, defaultAppDir = appDir) {
  const raw = (typeof requestedCwd === 'string' && requestedCwd.trim())
    ? requestedCwd.trim()
    : defaultAppDir;
  if (raw.includes('\0')) {
    throw new Error('shell.exec cwd is invalid');
  }
  const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(defaultAppDir, raw);
  let realCwd;
  try {
    realCwd = fs.realpathSync(candidate);
  } catch {
    throw new Error('shell.exec cwd does not exist');
  }
  if (!fs.statSync(realCwd).isDirectory()) {
    throw new Error('shell.exec cwd must be a directory');
  }

  const roots = [defaultAppDir];
  if (activePolicy && activePolicy.fs) {
    if (Array.isArray(activePolicy.fs.read)) roots.push(...activePolicy.fs.read);
    if (Array.isArray(activePolicy.fs.write)) roots.push(...activePolicy.fs.write);
  }
  const allowed = roots.some((root) => {
    if (typeof root !== 'string' || !root.trim()) return false;
    try {
      const realRoot = resolveRealPathOrNearestAncestor(root);
      return isWithinScope(realCwd, realRoot);
    } catch {
      return false;
    }
  });
  if (!allowed) {
    throw new Error('shell.exec cwd is outside permitted directories');
  }
  return realCwd;
}

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 & 192.0.2.0/24
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a >= 224) return true; // multicast / reserved / broadcast
  return false;
}

function expandIpv6ToWords(raw) {
  const lower = raw.toLowerCase();
  // Handle embedded IPv4 tail (e.g., `::ffff:127.0.0.1` or `64:ff9b::127.0.0.1`)
  let normalized = lower;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon >= 0 && normalized.slice(lastColon + 1).includes('.')) {
    const ipv4Part = normalized.slice(lastColon + 1);
    if (net.isIP(ipv4Part) !== 4) return null;
    const octets = ipv4Part.split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = normalized.slice(0, lastColon + 1) + hi + ':' + lo;
  }

  const doubleColonParts = normalized.split('::');
  if (doubleColonParts.length > 2) return null;

  let groups;
  if (doubleColonParts.length === 2) {
    const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
    const right = doubleColonParts[1] ? doubleColonParts[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    groups = normalized.split(':');
  }

  if (groups.length !== 8) return null;
  const words = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    words.push(parseInt(g, 16));
  }
  return words;
}

function wordsToIpv4(hi, lo) {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isPrivateIpv6Words(words) {
  const [w0, w1, w2, w3, w4, w5, w6, w7] = words;
  // Unspecified `::` (all zeros)
  if (words.every((w) => w === 0)) return true;
  // Loopback `::1` (including full form `0:0:0:0:0:0:0:1`)
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0 && w6 === 0 && w7 === 1) {
    return true;
  }
  // Deprecated IPv4-compatible `::/96` (e.g., `::7f00:1`, `::127.0.0.1`)
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
    return isPrivateIpv4(wordsToIpv4(w6, w7));
  }
  // IPv4-mapped `::ffff:0:0/96`
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0xffff) {
    return isPrivateIpv4(wordsToIpv4(w6, w7));
  }
  // IPv4-translated `::ffff:0:0:0/96` (RFC 2765)
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0xffff && w5 === 0) {
    return isPrivateIpv4(wordsToIpv4(w6, w7));
  }
  // NAT64 Well-Known Prefix `64:ff9b::/96` (RFC 6052) and Local-Use `64:ff9b:1::/48` (RFC 8215)
  if (w0 === 0x0064 && w1 === 0xff9b) {
    if (w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
      return isPrivateIpv4(wordsToIpv4(w6, w7));
    }
    if (w2 === 1) return true;
  }
  // Discard-Only `100::/64` (RFC 6666)
  if (w0 === 0x0100 && w1 === 0 && w2 === 0 && w3 === 0) return true;
  // 6to4 `2002::/16` embedding private IPv4 in w1..w2
  if (w0 === 0x2002) {
    return isPrivateIpv4(wordsToIpv4(w1, w2));
  }
  // Teredo `2001:0000::/32`
  if (w0 === 0x2001 && w1 === 0x0000) return true;
  // Benchmarking `2001:0002::/48` and Documentation `2001:0db8::/32`
  if (w0 === 0x2001 && (w1 === 0x0db8 || (w1 === 0x0002 && w2 === 0))) return true;
  // ULA `fc00::/7`
  if ((w0 & 0xfe00) === 0xfc00) return true;
  // Link-local `fe80::/10` and deprecated site-local `fec0::/10`
  if ((w0 & 0xffc0) === 0xfe80 || (w0 & 0xffc0) === 0xfec0) return true;
  // Multicast `ff00::/8`
  if ((w0 & 0xff00) === 0xff00) return true;
  return false;
}

function isPrivateIpAddress(ip) {
  if (typeof ip !== 'string' || !ip) return true;
  const trimmed = ip.trim().replace(/^\[|\]$/g, '');
  const zoneIdx = trimmed.indexOf('%');
  const clean = zoneIdx >= 0 ? trimmed.slice(0, zoneIdx) : trimmed;
  const ipVersion = net.isIP(clean);
  if (ipVersion === 4) {
    return isPrivateIpv4(clean);
  }
  if (ipVersion === 6) {
    const words = expandIpv6ToWords(clean);
    if (!words) return true;
    return isPrivateIpv6Words(words);
  }
  return true;
}

function isHostAllowedByPolicy(hostname, allow) {
  const normalizedHost = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!normalizedHost || !Array.isArray(allow) || allow.length === 0) {
    return false;
  }
  if (allow.includes('*')) return true;
  return allow.some((entry) => {
    if (typeof entry !== 'string') return false;
    const d = entry.trim().toLowerCase().replace(/^\*\./, '').replace(/\.+$/, '');
    if (!d) return false;
    return normalizedHost === d || normalizedHost.endsWith('.' + d);
  });
}

async function validateFetchTargetUrl(url, allow, lookupFn = dns.lookup) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Only http(s) URLs are allowed');
  }
  if (url.username || url.password) {
    throw new Error('Credentials in network URLs are forbidden');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) {
    throw new Error('URL has no host');
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error('Private or loopback network target is forbidden');
  }
  if (!isHostAllowedByPolicy(host, allow)) {
    throw new Error('Domain not in allowlist');
  }
  if (net.isIP(host)) {
    if (isPrivateIpAddress(host)) {
      throw new Error('Private or loopback network target is forbidden');
    }
    return;
  }
  let records;
  try {
    records = await lookupFn(host, { all: true, verbatim: true });
  } catch (err) {
    throw new Error('DNS lookup failed: ' + (err && err.message ? err.message : String(err)));
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('DNS lookup returned no addresses');
  }
  for (const rec of records) {
    if (isPrivateIpAddress(rec.address)) {
      throw new Error('Network target resolves to a private or local address');
    }
  }
}

function sanitizeRequestHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders || typeof rawHeaders !== 'object') return out;
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (typeof v !== 'string') continue;
    const lower = k.toLowerCase();
    if (FORBIDDEN_REQUEST_HEADERS.has(lower)) {
      throw new Error(`Header is controlled by the host: ${k}`);
    }
    out[k] = v;
  }
  return out;
}

function stripSensitiveHeadersOnCrossOrigin(headers) {
  const next = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (!SENSITIVE_HEADERS.has(k.toLowerCase())) {
      next[k] = v;
    }
  }
  return next;
}

async function readResponseTextWithLimit(res, maxBytes = MAX_FETCH_RESPONSE_BYTES) {
  const contentLengthHeader = res.headers && typeof res.headers.get === 'function'
    ? res.headers.get('content-length')
    : null;
  if (contentLengthHeader !== null && contentLengthHeader !== '') {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      if (res.body && typeof res.body.cancel === 'function') {
        try { await res.body.cancel(); } catch {}
      }
      throw new Error('net.fetch response exceeds 16 MiB');
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const buf = Buffer.isBuffer(value)
          ? value
          : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw new Error('net.fetch response exceeds 16 MiB');
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  }

  const fallbackText = await res.text();
  if (Buffer.byteLength(fallbackText, 'utf8') > maxBytes) {
    throw new Error('net.fetch response exceeds 16 MiB');
  }
  return fallbackText;
}

async function safeFetch(params, activePolicy = policy, deps = {}) {
  const allow = (activePolicy && activePolicy.net && Array.isArray(activePolicy.net.allow))
    ? activePolicy.net.allow
    : [];
  const fetchImpl = deps.fetch || globalThis.fetch;
  const lookupImpl = deps.lookup || dns.lookup;

  let currentUrl;
  try {
    currentUrl = new URL(params.url);
  } catch {
    throw new Error('Invalid URL');
  }

  let method = String(params.method || 'GET').toUpperCase();
  let headers = sanitizeRequestHeaders(params.headers);
  let body = params.body;

  for (let redirects = 0; redirects <= MAX_FETCH_REDIRECTS; redirects += 1) {
    await validateFetchTargetUrl(currentUrl, allow, lookupImpl);
    const res = await fetchImpl(currentUrl.toString(), {
      method,
      headers,
      body,
      redirect: 'manual',
    });

    if (res.status >= 300 && res.status < 400) {
      if (redirects === MAX_FETCH_REDIRECTS) {
        throw new Error('net.fetch exceeded redirect limit');
      }
      const location = res.headers && typeof res.headers.get === 'function'
        ? res.headers.get('location')
        : null;
      if (!location) {
        throw new Error('Redirect response is missing a valid Location header');
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new Error('Invalid redirect URL');
      }
      if (currentUrl.protocol === 'https:' && nextUrl.protocol !== 'https:') {
        throw new Error('HTTPS redirect downgrade is forbidden');
      }
      if (currentUrl.origin !== nextUrl.origin) {
        headers = stripSensitiveHeadersOnCrossOrigin(headers);
        body = undefined;
      }
      if (
        (res.status === 303 && method !== 'HEAD') ||
        ((res.status === 301 || res.status === 302) && method === 'POST')
      ) {
        method = 'GET';
        body = undefined;
        for (const k of Object.keys(headers)) {
          const lower = k.toLowerCase();
          if (lower === 'content-type' || lower === 'content-encoding') {
            delete headers[k];
          }
        }
      }
      currentUrl = nextUrl;
      continue;
    }

    const responseBody = await readResponseTextWithLimit(
      res,
      deps.maxResponseBytes || MAX_FETCH_RESPONSE_BYTES,
    );
    const responseHeaders = {};
    if (res.headers && typeof res.headers.entries === 'function') {
      for (const [k, v] of res.headers.entries()) {
        responseHeaders[k] = v;
      }
    }
    return { status: res.status, headers: responseHeaders, body: responseBody };
  }
  throw new Error('net.fetch redirect handling failed');
}

function storageCall(method, params) {
  return new Promise((resolve, reject) => {
    const id = 'storage-' + (++storageRequestId);
    storageRequests.set(id, { resolve, reject });
    rpcSend({ hostRequest: 'storage', id, method, params });
  });
}

let userHandlers = {};
let userHandlerLoadError = null;
try {
  const workerPath = path.join(appDir, 'source', 'worker.js');
  if (fs.existsSync(workerPath)) {
    userHandlers = require(workerPath) || {};
  }
} catch (e) {
  userHandlerLoadError = e;
  console.error('Failed to load source/worker.js:', e.message);
}

async function dispatch(method, params, activePolicy = policy, deps = {}) {
  if (userHandlerLoadError) {
    throw new Error('Failed to load source/worker.js: ' + (userHandlerLoadError.message || String(userHandlerLoadError)));
  }
  if (userHandlers[method] && typeof userHandlers[method] === 'function') {
    return await userHandlers[method](params || {});
  }

  const [ns, name] = method.split('.');
  if (ns === 'fs') {
    const p = params.path !== undefined ? params.path : params.p;
    switch (name) {
      case 'readFile': {
        const safePath = assertPathAllowed(p, 'read', 'Path', activePolicy);
        const enc = params.encoding || 'utf8';
        const data = fs.readFileSync(safePath, enc === 'base64' ? undefined : enc);
        return enc === 'base64' ? data.toString('base64') : data;
      }
      case 'writeFile': {
        const safePath = assertPathAllowed(p, 'write', 'Path', activePolicy);
        fs.writeFileSync(safePath, params.data, params.encoding || 'utf8');
        return null;
      }
      case 'readdir': {
        const safePath = assertPathAllowed(p, 'read', 'Path', activePolicy);
        const entries = fs.readdirSync(safePath, { withFileTypes: true });
        return entries.map((e) => ({ name: e.name, path: path.join(safePath, e.name), isDirectory: e.isDirectory() }));
      }
      case 'stat': {
        const safePath = assertPathAllowed(p, 'read', 'Path', activePolicy);
        const s = fs.statSync(safePath);
        return { size: s.size, isDirectory: s.isDirectory(), isFile: s.isFile() };
      }
      case 'mkdir': {
        const safePath = assertPathAllowed(p, 'write', 'Path', activePolicy);
        fs.mkdirSync(safePath, { recursive: !!params.recursive });
        return null;
      }
      case 'rm': {
        const safePath = assertPathAllowed(p, 'write', 'Path', activePolicy);
        fs.rmSync(safePath, { recursive: !!params.recursive, force: !!params.force });
        return null;
      }
      case 'copyFile': {
        const safeSrc = assertPathAllowed(params.src, 'read', 'src', activePolicy);
        const safeDst = assertPathAllowed(params.dst, 'write', 'dst', activePolicy);
        fs.copyFileSync(safeSrc, safeDst);
        return null;
      }
      case 'rename': {
        const safeOld = assertPathAllowed(params.oldPath, 'write', 'oldPath', activePolicy);
        const safeNew = assertPathAllowed(params.newPath, 'write', 'newPath', activePolicy);
        fs.renameSync(safeOld, safeNew);
        return null;
      }
      case 'appendFile': {
        const safePath = assertPathAllowed(p, 'write', 'Path', activePolicy);
        fs.appendFileSync(safePath, params.data);
        return null;
      }
      case 'access': {
        const safePath = assertPathAllowed(p, 'read', 'Path', activePolicy);
        fs.accessSync(safePath);
        return null;
      }
      default:
        throw new Error('Unknown fs method: ' + method);
    }
  }

  if (ns === 'shell') {
    if (name === 'exec') {
      const argv = parseCommandArgv(params.command, params.args);
      const program = validateShellProgram(argv[0], activePolicy);
      const safeCwd = resolveAllowedShellCwd(params.cwd, activePolicy, deps.appDir || appDir);
      const opts = {
        cwd: safeCwd,
        timeout: params.timeout || 30000,
        windowsHide: process.platform === 'win32',
        shell: false,
        env: { ...process.env, ...DEFAULT_SHELL_ENV },
      };
      const execFileImpl = deps.execFile || execFileAsync;
      const { stdout, stderr } = await execFileImpl(program, argv.slice(1), opts);
      return { stdout, stderr, exit_code: 0 };
    }
  }

  if (ns === 'net' && name === 'fetch') {
    return await safeFetch(params, activePolicy, deps);
  }

  if (ns === 'os' && name === 'info') {
    const os = require('os');
    return { platform: process.platform, homedir: os.homedir(), tmpdir: os.tmpdir(), cpus: os.cpus().length, totalmem: os.totalmem(), freemem: os.freemem() };
  }

  if (ns === 'storage') {
    if (name === 'get' || name === 'set') return storageCall(method, params);
  }

  throw new Error('Unknown method: ' + method);
}

if (require.main === module) {
  rpcSend({ id: '__ready', result: { pid: process.pid, version: process.version } });

  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('close', () => process.exit(0));
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof msg.hostResponse === 'string') {
      const pending = storageRequests.get(msg.hostResponse);
      if (!pending) return;
      storageRequests.delete(msg.hostResponse);
      if (msg.error) pending.reject(new Error(msg.error));
      else pending.resolve(msg.result);
      return;
    }
    const { id, method, params } = msg;
    if (!id || !method) return;
    try {
      const result = await dispatch(method, params || {});
      rpcSend({ id, result });
    } catch (err) {
      rpcSend({ id, error: { code: -32603, message: err.message || String(err) } });
    }
  });
} else {
  module.exports = {
    isPathAllowed,
    assertPathAllowed,
    resolveAllowedPath,
    resolveRealPathOrNearestAncestor,
    parseCommandArgv,
    validateShellProgram,
    resolveAllowedShellCwd,
    isPrivateIpv4,
    expandIpv6ToWords,
    isPrivateIpAddress,
    isHostAllowedByPolicy,
    validateFetchTargetUrl,
    readResponseTextWithLimit,
    stripSensitiveHeadersOnCrossOrigin,
    safeFetch,
    dispatch,
  };
}
