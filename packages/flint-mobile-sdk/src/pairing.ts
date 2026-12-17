import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToUtf8,
  equalBytes,
  hexToBytes,
  utf8ToBytes,
} from './base64url.js';
import {
  CLIENT_NONCE_LENGTH,
  ED25519_PUBLIC_KEY_LENGTH,
  SESSION_SALT_LENGTH,
  X25519_KEY_LENGTH,
  computeSharedSecret,
  defaultRandomBytes,
  deriveSessionKey,
  generateX25519KeyPair,
  signAuthHello,
  signAuthOk,
  signPairInit,
  signPairOk,
  verifyAuthHello,
  verifyAuthOk,
  verifyPairInit,
  verifyPairOk,
  type DeviceIdentity,
  type RandomBytesFn,
} from './crypto.js';
import { FlintMobileError, MobileAuthError } from './errors.js';
import type {
  AuthHelloFrame,
  AuthOkFrame,
  MobileEndpoints,
  PairInitFrame,
  PairOkFrame,
  PairedHostRecord,
  PairingQrPayload,
} from './types.js';

export const PAIRING_URI_PREFIX = 'flint://pair/v1';
export const DEFAULT_CLOCK_SKEW_SECS = 300;

export function nowUnixSecs(): number {
  return Math.floor(Date.now() / 1000);
}

export function isTimestampWithinWindow(
  tsUnixSecs: number,
  currentUnixSecs: number = nowUnixSecs(),
  maxSkewSecs: number = DEFAULT_CLOCK_SKEW_SECS,
): boolean {
  if (!Number.isFinite(tsUnixSecs) || !Number.isFinite(currentUnixSecs)) {
    return false;
  }
  return Math.abs(currentUnixSecs - tsUnixSecs) <= maxSkewSecs;
}

export function assertTimestampWithinWindow(
  tsUnixSecs: number,
  currentUnixSecs: number = nowUnixSecs(),
  maxSkewSecs: number = DEFAULT_CLOCK_SKEW_SECS,
): void {
  if (!isTimestampWithinWindow(tsUnixSecs, currentUnixSecs, maxSkewSecs)) {
    throw new MobileAuthError(
      'clock_skew',
      `Handshake timestamp ${tsUnixSecs} is outside ±${maxSkewSecs}s window (now=${currentUnixSecs})`,
    );
  }
}

export function isPairingExpired(
  payload: Pick<PairingQrPayload, 'exp'>,
  currentUnixSecs: number = nowUnixSecs(),
): boolean {
  return !Number.isFinite(payload.exp) || currentUnixSecs > payload.exp;
}

export function assertPairingNotExpired(
  payload: Pick<PairingQrPayload, 'exp'>,
  currentUnixSecs: number = nowUnixSecs(),
): void {
  if (isPairingExpired(payload, currentUnixSecs)) {
    throw new MobileAuthError(
      'expired_token',
      `Pairing QR token expired at ${payload.exp} (now=${currentUnixSecs})`,
    );
  }
}

function validateBase64UrlLength(value: unknown, expectedBytes: number, fieldName: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new FlintMobileError('invalid_qr', `Missing or invalid ${fieldName}`);
  }
  let bytes: Uint8Array;
  try {
    bytes = base64UrlToBytes(value);
  } catch {
    throw new FlintMobileError('invalid_qr', `Invalid base64url encoding for ${fieldName}`);
  }
  if (bytes.length !== expectedBytes) {
    throw new FlintMobileError(
      'invalid_qr',
      `${fieldName} must decode to ${expectedBytes} bytes (got ${bytes.length})`,
    );
  }
  return value;
}

function isValidWebSocketUrl(url: string): boolean {
  const lower = url.toLowerCase();
  if (!lower.startsWith('ws://') && !lower.startsWith('wss://')) {
    return false;
  }
  if (/[\s\u0000-\u001f\u007f]/.test(url)) {
    return false;
  }
  const schemeEnd = url.indexOf('://');
  const afterScheme = url.slice(schemeEnd + 3);
  if (afterScheme.length === 0 || afterScheme.startsWith('/') || afterScheme.startsWith('?')) {
    return false;
  }
  return true;
}

function validateEndpoints(value: unknown): MobileEndpoints {
  if (!value || typeof value !== 'object') {
    throw new FlintMobileError('invalid_qr', 'Missing endpoints object in pairing payload');
  }
  const raw = value as Record<string, unknown>;
  const lanRaw = raw['lan'];
  if (
    !Array.isArray(lanRaw) ||
    !lanRaw.every((item) => typeof item === 'string' && item.length > 0 && isValidWebSocketUrl(item))
  ) {
    throw new FlintMobileError('invalid_qr', 'endpoints.lan must be an array of valid ws:// or wss:// URLs');
  }

  const relayRaw = raw['relay'];
  let relay: string | null | undefined;
  if (relayRaw === undefined || relayRaw === null) {
    relay = relayRaw;
  } else if (typeof relayRaw === 'string' && relayRaw.length > 0 && isValidWebSocketUrl(relayRaw)) {
    relay = relayRaw;
  } else {
    throw new FlintMobileError(
      'invalid_qr',
      'endpoints.relay must be a valid ws:// or wss:// URL, null, or omitted',
    );
  }

  if (lanRaw.length === 0 && !relay) {
    throw new FlintMobileError('invalid_qr', 'Pairing payload must provide at least one LAN or relay endpoint');
  }

  const endpoints: MobileEndpoints = { lan: [...lanRaw] };
  if (relay !== undefined) {
    endpoints.relay = relay;
  }
  return endpoints;
}

export interface ParsePairingUriOptions {
  /** If true, throws MobileAuthError('expired_token') when current time > payload.exp */
  checkExpiry?: boolean;
  /** Override current UNIX timestamp in seconds (for deterministic tests) */
  nowSecs?: number;
}

/**
 * Parse and validate a `flint://pair/v1?d=<b64u(utf8(JSON))>` URI.
 * Avoids `new URL()` quirks in React Native Hermes for custom schemes.
 */
export function parsePairingUri(
  uri: string,
  options: ParsePairingUriOptions = {},
): PairingQrPayload {
  const trimmed = uri.trim();
  const qIndex = trimmed.indexOf('?');
  if (qIndex === -1 || trimmed.slice(0, qIndex) !== PAIRING_URI_PREFIX) {
    throw new FlintMobileError(
      'invalid_qr',
      `Invalid pairing URI prefix; expected "${PAIRING_URI_PREFIX}?d=..."`,
    );
  }

  const hashIndex = trimmed.indexOf('#', qIndex + 1);
  const queryString =
    hashIndex === -1 ? trimmed.slice(qIndex + 1) : trimmed.slice(qIndex + 1, hashIndex);
  let encodedData: string | undefined;
  for (const part of queryString.split('&')) {
    if (!part) continue;
    const eqIndex = part.indexOf('=');
    const key = eqIndex === -1 ? part : part.slice(0, eqIndex);
    const val = eqIndex === -1 ? '' : part.slice(eqIndex + 1);
    if (key === 'd') {
      try {
        encodedData = decodeURIComponent(val);
      } catch {
        throw new FlintMobileError('invalid_qr', 'Malformed percent-encoding in pairing URI');
      }
      break;
    }
  }

  if (!encodedData) {
    throw new FlintMobileError('invalid_qr', 'Missing "d" query parameter in pairing URI');
  }

  let parsed: unknown;
  try {
    const jsonBytes = base64UrlToBytes(encodedData);
    const jsonText = bytesToUtf8(jsonBytes);
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new FlintMobileError(
      'invalid_qr',
      `Failed to decode pairing payload: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new FlintMobileError('invalid_qr', 'Pairing payload must be a JSON object');
  }

  const obj = parsed as Record<string, unknown>;
  if (obj['v'] !== 1) {
    throw new FlintMobileError('invalid_qr', `Unsupported pairing payload version: ${String(obj['v'])}`);
  }

  const hostId = validateBase64UrlLength(obj['hostId'], ED25519_PUBLIC_KEY_LENGTH, 'hostId');
  const hostX25519 = validateBase64UrlLength(obj['hostX25519'], X25519_KEY_LENGTH, 'hostX25519');

  const hostName = obj['hostName'];
  if (typeof hostName !== 'string' || hostName.trim().length === 0) {
    throw new FlintMobileError('invalid_qr', 'Missing or empty hostName in pairing payload');
  }

  const pairToken = obj['pairToken'];
  if (typeof pairToken !== 'string' || pairToken.length === 0) {
    throw new FlintMobileError('invalid_qr', 'Missing or empty pairToken in pairing payload');
  }
  try {
    const tokenBytes = hexToBytes(pairToken);
    if (tokenBytes.length === 0) {
      throw new Error('empty');
    }
  } catch {
    throw new FlintMobileError('invalid_qr', 'pairToken must be valid hexadecimal');
  }

  const exp = obj['exp'];
  if (typeof exp !== 'number' || !Number.isInteger(exp) || exp <= 0) {
    throw new FlintMobileError('invalid_qr', 'exp must be a positive integer UNIX timestamp');
  }

  const endpoints = validateEndpoints(obj['endpoints']);

  const payload: PairingQrPayload = {
    v: 1,
    hostId,
    hostName,
    hostX25519,
    pairToken,
    exp,
    endpoints,
  };

  if (options.checkExpiry) {
    assertPairingNotExpired(payload, options.nowSecs);
  }

  return payload;
}

/**
 * Format a `PairingQrPayload` into the canonical `flint://pair/v1?d=...` URI.
 */
export function buildPairingUri(payload: PairingQrPayload): string {
  const endpoints: MobileEndpoints = {
    lan: [...payload.endpoints.lan],
  };
  if (payload.endpoints.relay !== undefined) {
    endpoints.relay = payload.endpoints.relay;
  }

  const canonical: PairingQrPayload = {
    v: 1,
    hostId: validateBase64UrlLength(payload.hostId, ED25519_PUBLIC_KEY_LENGTH, 'hostId'),
    hostName: payload.hostName,
    hostX25519: validateBase64UrlLength(payload.hostX25519, X25519_KEY_LENGTH, 'hostX25519'),
    pairToken: payload.pairToken,
    exp: payload.exp,
    endpoints,
  };

  const encoded = bytesToBase64Url(utf8ToBytes(JSON.stringify(canonical)));
  return `${PAIRING_URI_PREFIX}?d=${encoded}`;
}

// ============================================================================
// Handshake Frame Builders & Verifiers
// ============================================================================

export interface CreatePairInitOptions {
  identity: DeviceIdentity;
  qr: PairingQrPayload;
  clientName: string;
  ts?: number;
}

export function createPairInitFrame(options: CreatePairInitOptions): PairInitFrame {
  const ts = options.ts ?? nowUnixSecs();
  const clientX25519 = bytesToBase64Url(options.identity.x25519PublicKey);
  const sig = signPairInit(
    {
      hostId: options.qr.hostId,
      clientId: options.identity.deviceId,
      clientX25519,
      pairToken: options.qr.pairToken,
      ts,
    },
    options.identity.ed25519SecretKey,
  );

  return {
    t: 'pair_init',
    hostId: options.qr.hostId,
    clientId: options.identity.deviceId,
    clientName: options.clientName,
    clientX25519,
    pairToken: options.qr.pairToken,
    ts,
    sig,
  };
}

export interface VerifyPairInitOptions {
  expectedHostId: string;
  expectedPairToken?: string;
  tokenExpiresAt?: number;
  nowSecs?: number;
  maxSkewSecs?: number;
}

export function verifyPairInitFrame(
  frame: PairInitFrame,
  options: VerifyPairInitOptions,
): { clientX25519: Uint8Array } {
  if (!frame || typeof frame !== 'object') {
    throw new MobileAuthError('invalid_signature', 'Malformed pair_init frame');
  }
  const now = options.nowSecs ?? nowUnixSecs();
  assertTimestampWithinWindow(frame.ts, now, options.maxSkewSecs);

  if (typeof frame.hostId !== 'string' || frame.hostId !== options.expectedHostId) {
    throw new MobileAuthError('invalid_signature', 'pair_init hostId does not match this host');
  }
  if (
    typeof frame.clientId !== 'string' ||
    typeof frame.clientX25519 !== 'string' ||
    typeof frame.sig !== 'string'
  ) {
    throw new MobileAuthError('invalid_signature', 'Missing required fields in pair_init');
  }
  if (options.tokenExpiresAt !== undefined && now > options.tokenExpiresAt) {
    throw new MobileAuthError('expired_token', 'Pairing token has expired');
  }
  if (options.expectedPairToken !== undefined) {
    let expectedBytes: Uint8Array;
    let actualBytes: Uint8Array;
    try {
      expectedBytes = hexToBytes(options.expectedPairToken);
      actualBytes = hexToBytes(frame.pairToken);
    } catch {
      throw new MobileAuthError('invalid_token', 'Invalid pairing token format');
    }
    if (!equalBytes(expectedBytes, actualBytes)) {
      throw new MobileAuthError('invalid_token', 'Pairing token mismatch');
    }
  }

  let clientX25519: Uint8Array;
  try {
    clientX25519 = base64UrlToBytes(frame.clientX25519);
  } catch {
    throw new MobileAuthError('invalid_signature', 'Malformed clientX25519 key');
  }
  if (clientX25519.length !== X25519_KEY_LENGTH) {
    throw new MobileAuthError('invalid_signature', 'Invalid clientX25519 key length');
  }

  const valid = verifyPairInit(
    {
      hostId: frame.hostId,
      clientId: frame.clientId,
      clientX25519: frame.clientX25519,
      pairToken: frame.pairToken,
      ts: frame.ts,
    },
    frame.sig,
  );
  if (!valid) {
    throw new MobileAuthError('invalid_signature', 'Invalid pair_init Ed25519 signature');
  }

  return { clientX25519 };
}

export interface CreatePairOkOptions {
  hostIdentity: DeviceIdentity;
  hostName: string;
  clientId: string;
  sessionSalt?: Uint8Array;
  ts?: number;
  randomBytes?: RandomBytesFn;
}

export function createPairOkFrame(options: CreatePairOkOptions): {
  frame: PairOkFrame;
  sessionSalt: Uint8Array;
} {
  const ts = options.ts ?? nowUnixSecs();
  const sessionSalt =
    options.sessionSalt ??
    (options.randomBytes ?? defaultRandomBytes)(SESSION_SALT_LENGTH);
  const sessionSaltB64u = bytesToBase64Url(sessionSalt);
  const hostX25519 = bytesToBase64Url(options.hostIdentity.x25519PublicKey);
  const sig = signPairOk(
    {
      hostId: options.hostIdentity.deviceId,
      clientId: options.clientId,
      hostX25519,
      sessionSalt: sessionSaltB64u,
      ts,
    },
    options.hostIdentity.ed25519SecretKey,
  );

  return {
    sessionSalt,
    frame: {
      t: 'pair_ok',
      hostId: options.hostIdentity.deviceId,
      hostName: options.hostName,
      hostX25519,
      sessionSalt: sessionSaltB64u,
      ts,
      sig,
    },
  };
}

export interface VerifyPairOkOptions {
  expectedHostId: string;
  expectedHostX25519?: string;
  clientId: string;
  nowSecs?: number;
  maxSkewSecs?: number;
}

export function verifyPairOkFrame(
  frame: PairOkFrame,
  options: VerifyPairOkOptions,
): { hostX25519: Uint8Array; sessionSalt: Uint8Array } {
  if (!frame || typeof frame !== 'object') {
    throw new MobileAuthError('invalid_signature', 'Malformed pair_ok frame');
  }
  const now = options.nowSecs ?? nowUnixSecs();
  assertTimestampWithinWindow(frame.ts, now, options.maxSkewSecs);

  if (typeof frame.hostId !== 'string' || frame.hostId !== options.expectedHostId) {
    throw new MobileAuthError('invalid_signature', 'pair_ok hostId does not match QR payload');
  }
  if (
    typeof frame.hostX25519 !== 'string' ||
    typeof frame.sessionSalt !== 'string' ||
    typeof frame.sig !== 'string'
  ) {
    throw new MobileAuthError('invalid_signature', 'Missing required fields in pair_ok');
  }
  if (options.expectedHostX25519 && frame.hostX25519 !== options.expectedHostX25519) {
    throw new MobileAuthError('invalid_signature', 'pair_ok hostX25519 does not match QR payload');
  }

  let hostX25519: Uint8Array;
  let sessionSalt: Uint8Array;
  try {
    hostX25519 = base64UrlToBytes(frame.hostX25519);
    sessionSalt = base64UrlToBytes(frame.sessionSalt);
  } catch {
    throw new MobileAuthError('invalid_signature', 'Malformed base64url fields in pair_ok');
  }

  if (hostX25519.length !== X25519_KEY_LENGTH || sessionSalt.length !== SESSION_SALT_LENGTH) {
    throw new MobileAuthError('invalid_signature', 'Invalid key or salt length in pair_ok');
  }

  const valid = verifyPairOk(
    {
      hostId: frame.hostId,
      clientId: options.clientId,
      hostX25519: frame.hostX25519,
      sessionSalt: frame.sessionSalt,
      ts: frame.ts,
    },
    frame.sig,
  );
  if (!valid) {
    throw new MobileAuthError('invalid_signature', 'Invalid pair_ok Ed25519 signature');
  }

  return { hostX25519, sessionSalt };
}

export function deriveInitialPairSessionKey(
  localX25519SecretKey: Uint8Array,
  peerX25519PublicKey: Uint8Array,
  sessionSalt: Uint8Array,
): Uint8Array {
  const sharedSecret = computeSharedSecret(localX25519SecretKey, peerX25519PublicKey);
  return deriveSessionKey(sharedSecret, sessionSalt);
}

// --- Session Resume (`auth_hello` / `auth_ok`) ---

export interface CreateAuthHelloOptions {
  identity: DeviceIdentity;
  hostId: string;
  ts?: number;
  randomBytes?: RandomBytesFn;
}

export interface CreatedAuthHello {
  frame: AuthHelloFrame;
  ephemeralSecretKey: Uint8Array;
  ephemeralPublicKey: Uint8Array;
  clientNonce: Uint8Array;
}

export function createAuthHelloFrame(options: CreateAuthHelloOptions): CreatedAuthHello {
  const rand = options.randomBytes ?? defaultRandomBytes;
  const ts = options.ts ?? nowUnixSecs();
  const ephemeral = generateX25519KeyPair(rand);
  const clientNonce = rand(CLIENT_NONCE_LENGTH);

  const clientEphemeralX25519 = bytesToBase64Url(ephemeral.publicKey);
  const clientNonceB64u = bytesToBase64Url(clientNonce);

  const sig = signAuthHello(
    {
      hostId: options.hostId,
      clientId: options.identity.deviceId,
      clientEphemeralX25519,
      clientNonce: clientNonceB64u,
      ts,
    },
    options.identity.ed25519SecretKey,
  );

  return {
    ephemeralSecretKey: ephemeral.secretKey,
    ephemeralPublicKey: ephemeral.publicKey,
    clientNonce,
    frame: {
      t: 'auth_hello',
      hostId: options.hostId,
      clientId: options.identity.deviceId,
      clientEphemeralX25519,
      clientNonce: clientNonceB64u,
      ts,
      sig,
    },
  };
}

export interface VerifyAuthHelloOptions {
  expectedHostId: string;
  trustedClientIds?: ReadonlySet<string>;
  nowSecs?: number;
  maxSkewSecs?: number;
}

export function verifyAuthHelloFrame(
  frame: AuthHelloFrame,
  options: VerifyAuthHelloOptions,
): { clientEphemeralX25519: Uint8Array; clientNonce: Uint8Array } {
  if (!frame || typeof frame !== 'object') {
    throw new MobileAuthError('invalid_signature', 'Malformed auth_hello frame');
  }
  const now = options.nowSecs ?? nowUnixSecs();
  assertTimestampWithinWindow(frame.ts, now, options.maxSkewSecs);

  if (typeof frame.hostId !== 'string' || frame.hostId !== options.expectedHostId) {
    throw new MobileAuthError('invalid_signature', 'auth_hello hostId mismatch');
  }
  if (
    typeof frame.clientId !== 'string' ||
    typeof frame.clientEphemeralX25519 !== 'string' ||
    typeof frame.clientNonce !== 'string' ||
    typeof frame.sig !== 'string'
  ) {
    throw new MobileAuthError('invalid_signature', 'Missing required fields in auth_hello');
  }
  if (options.trustedClientIds && !options.trustedClientIds.has(frame.clientId)) {
    throw new MobileAuthError('untrusted_device', `Client device ${frame.clientId} is not paired`);
  }

  let clientEphemeralX25519: Uint8Array;
  let clientNonce: Uint8Array;
  try {
    clientEphemeralX25519 = base64UrlToBytes(frame.clientEphemeralX25519);
    clientNonce = base64UrlToBytes(frame.clientNonce);
  } catch {
    throw new MobileAuthError('invalid_signature', 'Malformed base64url fields in auth_hello');
  }

  if (
    clientEphemeralX25519.length !== X25519_KEY_LENGTH ||
    clientNonce.length !== CLIENT_NONCE_LENGTH
  ) {
    throw new MobileAuthError('invalid_signature', 'Invalid ephemeral key or nonce length in auth_hello');
  }

  const valid = verifyAuthHello(
    {
      hostId: frame.hostId,
      clientId: frame.clientId,
      clientEphemeralX25519: frame.clientEphemeralX25519,
      clientNonce: frame.clientNonce,
      ts: frame.ts,
    },
    frame.sig,
  );
  if (!valid) {
    throw new MobileAuthError('invalid_signature', 'Invalid auth_hello Ed25519 signature');
  }

  return { clientEphemeralX25519, clientNonce };
}

export interface CreateAuthOkOptions {
  hostIdentity: DeviceIdentity;
  hostName: string;
  clientId: string;
  clientNonce: string;
  sessionSalt?: Uint8Array;
  ts?: number;
  randomBytes?: RandomBytesFn;
}

export interface CreatedAuthOk {
  frame: AuthOkFrame;
  ephemeralSecretKey: Uint8Array;
  ephemeralPublicKey: Uint8Array;
  sessionSalt: Uint8Array;
}

export function createAuthOkFrame(options: CreateAuthOkOptions): CreatedAuthOk {
  const rand = options.randomBytes ?? defaultRandomBytes;
  const ts = options.ts ?? nowUnixSecs();
  const ephemeral = generateX25519KeyPair(rand);
  const sessionSalt = options.sessionSalt ?? rand(SESSION_SALT_LENGTH);

  const hostEphemeralX25519 = bytesToBase64Url(ephemeral.publicKey);
  const sessionSaltB64u = bytesToBase64Url(sessionSalt);

  const sig = signAuthOk(
    {
      hostId: options.hostIdentity.deviceId,
      clientId: options.clientId,
      hostEphemeralX25519,
      clientNonce: options.clientNonce,
      sessionSalt: sessionSaltB64u,
      ts,
    },
    options.hostIdentity.ed25519SecretKey,
  );

  return {
    ephemeralSecretKey: ephemeral.secretKey,
    ephemeralPublicKey: ephemeral.publicKey,
    sessionSalt,
    frame: {
      t: 'auth_ok',
      hostId: options.hostIdentity.deviceId,
      hostName: options.hostName,
      hostEphemeralX25519,
      clientNonce: options.clientNonce,
      sessionSalt: sessionSaltB64u,
      ts,
      sig,
    },
  };
}

export interface VerifyAuthOkOptions {
  expectedHostId: string;
  clientId: string;
  expectedClientNonce: string;
  nowSecs?: number;
  maxSkewSecs?: number;
}

export function verifyAuthOkFrame(
  frame: AuthOkFrame,
  options: VerifyAuthOkOptions,
): { hostEphemeralX25519: Uint8Array; sessionSalt: Uint8Array } {
  if (!frame || typeof frame !== 'object') {
    throw new MobileAuthError('invalid_signature', 'Malformed auth_ok frame');
  }
  const now = options.nowSecs ?? nowUnixSecs();
  assertTimestampWithinWindow(frame.ts, now, options.maxSkewSecs);

  if (typeof frame.hostId !== 'string' || frame.hostId !== options.expectedHostId) {
    throw new MobileAuthError('invalid_signature', 'auth_ok hostId mismatch');
  }
  if (
    typeof frame.hostEphemeralX25519 !== 'string' ||
    typeof frame.clientNonce !== 'string' ||
    typeof frame.sessionSalt !== 'string' ||
    typeof frame.sig !== 'string'
  ) {
    throw new MobileAuthError('invalid_signature', 'Missing required fields in auth_ok');
  }
  if (frame.clientNonce !== options.expectedClientNonce) {
    throw new MobileAuthError('invalid_signature', 'auth_ok clientNonce mismatch');
  }

  let hostEphemeralX25519: Uint8Array;
  let sessionSalt: Uint8Array;
  try {
    hostEphemeralX25519 = base64UrlToBytes(frame.hostEphemeralX25519);
    sessionSalt = base64UrlToBytes(frame.sessionSalt);
  } catch {
    throw new MobileAuthError('invalid_signature', 'Malformed base64url fields in auth_ok');
  }

  if (
    hostEphemeralX25519.length !== X25519_KEY_LENGTH ||
    sessionSalt.length !== SESSION_SALT_LENGTH
  ) {
    throw new MobileAuthError('invalid_signature', 'Invalid ephemeral key or salt length in auth_ok');
  }

  const valid = verifyAuthOk(
    {
      hostId: frame.hostId,
      clientId: options.clientId,
      hostEphemeralX25519: frame.hostEphemeralX25519,
      clientNonce: frame.clientNonce,
      sessionSalt: frame.sessionSalt,
      ts: frame.ts,
    },
    frame.sig,
  );
  if (!valid) {
    throw new MobileAuthError('invalid_signature', 'Invalid auth_ok Ed25519 signature');
  }

  return { hostEphemeralX25519, sessionSalt };
}

export function deriveResumeSessionKey(
  localEphemeralSecretKey: Uint8Array,
  peerEphemeralPublicKey: Uint8Array,
  sessionSalt: Uint8Array,
): Uint8Array {
  const sharedSecret = computeSharedSecret(localEphemeralSecretKey, peerEphemeralPublicKey);
  return deriveSessionKey(sharedSecret, sessionSalt);
}

export function buildPairedHostRecord(
  qr: PairingQrPayload,
  pairOk: PairOkFrame,
  pairedAt: number = nowUnixSecs(),
): PairedHostRecord {
  const endpoints: MobileEndpoints = { lan: [...qr.endpoints.lan] };
  if (qr.endpoints.relay !== undefined) {
    endpoints.relay = qr.endpoints.relay;
  }
  return {
    hostId: pairOk.hostId,
    hostName: pairOk.hostName || qr.hostName,
    hostX25519: pairOk.hostX25519,
    endpoints,
    pairedAt,
  };
}
