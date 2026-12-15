import { gcm } from '@noble/ciphers/aes.js';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToUtf8,
  utf8ToBytes,
} from './base64url.js';
import type { EncryptedEnvelope, RelayRole } from './types.js';

export const SESSION_KEY_INFO = 'flint-mobile-v1/session-key';
export const ED25519_SEED_LENGTH = 32;
export const ED25519_PUBLIC_KEY_LENGTH = 32;
export const ED25519_SIGNATURE_LENGTH = 64;
export const X25519_KEY_LENGTH = 32;
export const AES_KEY_LENGTH = 32;
export const AES_GCM_NONCE_LENGTH = 12;
export const AES_GCM_TAG_LENGTH = 16;
export const SESSION_SALT_LENGTH = 32;
export const CLIENT_NONCE_LENGTH = 32;

const SESSION_KEY_INFO_BYTES = utf8ToBytes(SESSION_KEY_INFO);

export type RandomBytesFn = (length: number) => Uint8Array;

interface GlobalWithCrypto {
  crypto?: {
    getRandomValues?: <T extends ArrayBufferView>(array: T) => T;
  };
}

/**
 * Cryptographically secure random bytes using standard `globalThis.crypto.getRandomValues`.
 * Compatible with browsers, Node 20+, and React Native Hermes (with `react-native-get-random-values`).
 */
export function defaultRandomBytes(length: number): Uint8Array {
  if (!Number.isInteger(length) || length < 0) {
    throw new RangeError(`Invalid random byte length: ${length}`);
  }
  const out = new Uint8Array(length);
  if (length === 0) return out;

  const cryptoObj = (globalThis as GlobalWithCrypto).crypto;
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== 'function') {
    throw new Error(
      'globalThis.crypto.getRandomValues is unavailable; in React Native Hermes import react-native-get-random-values or pass a custom randomBytes provider.',
    );
  }
  return cryptoObj.getRandomValues(out);
}

export interface DeviceIdentity {
  /** Base64url-encoded 32-byte Ed25519 public key (43 chars) */
  deviceId: string;
  ed25519SecretKey: Uint8Array;
  ed25519PublicKey: Uint8Array;
  x25519SecretKey: Uint8Array;
  x25519PublicKey: Uint8Array;
}

export interface SerializedDeviceIdentity {
  v: 1;
  deviceId: string;
  ed25519Seed: string;
  x25519Seed: string;
}

export interface X25519KeyPair {
  secretKey: Uint8Array;
  publicKey: Uint8Array;
}

function assertLength(bytes: Uint8Array, expected: number, label: string): void {
  if (!(bytes instanceof Uint8Array) || bytes.length !== expected) {
    throw new RangeError(
      `${label} must be ${expected} bytes (got ${bytes instanceof Uint8Array ? bytes.length : typeof bytes})`,
    );
  }
}

export function deriveDeviceId(ed25519PublicKey: Uint8Array): string {
  assertLength(ed25519PublicKey, ED25519_PUBLIC_KEY_LENGTH, 'Ed25519 public key');
  return bytesToBase64Url(ed25519PublicKey);
}

export function ed25519PublicKeyFromSeed(seed: Uint8Array): Uint8Array {
  assertLength(seed, ED25519_SEED_LENGTH, 'Ed25519 secret seed');
  return ed25519.getPublicKey(seed);
}

export function x25519PublicKeyFromSeed(seed: Uint8Array): Uint8Array {
  assertLength(seed, X25519_KEY_LENGTH, 'X25519 secret key');
  return x25519.getPublicKey(seed);
}

export function generateX25519KeyPair(
  randomBytes: RandomBytesFn = defaultRandomBytes,
): X25519KeyPair {
  const secretKey = randomBytes(X25519_KEY_LENGTH);
  assertLength(secretKey, X25519_KEY_LENGTH, 'X25519 secret key');
  const publicKey = x25519.getPublicKey(secretKey);
  return { secretKey, publicKey };
}

export function createDeviceIdentityFromSeeds(
  ed25519Seed: Uint8Array,
  x25519Seed: Uint8Array,
): DeviceIdentity {
  assertLength(ed25519Seed, ED25519_SEED_LENGTH, 'Ed25519 secret seed');
  assertLength(x25519Seed, X25519_KEY_LENGTH, 'X25519 secret key');

  const edSecretCopy = new Uint8Array(ed25519Seed);
  const xSecretCopy = new Uint8Array(x25519Seed);
  const ed25519PublicKey = ed25519.getPublicKey(edSecretCopy);
  const x25519PublicKey = x25519.getPublicKey(xSecretCopy);

  return {
    deviceId: bytesToBase64Url(ed25519PublicKey),
    ed25519SecretKey: edSecretCopy,
    ed25519PublicKey,
    x25519SecretKey: xSecretCopy,
    x25519PublicKey,
  };
}

export function generateDeviceIdentity(
  randomBytes: RandomBytesFn = defaultRandomBytes,
): DeviceIdentity {
  const ed25519Seed = randomBytes(ED25519_SEED_LENGTH);
  const x25519Seed = randomBytes(X25519_KEY_LENGTH);
  return createDeviceIdentityFromSeeds(ed25519Seed, x25519Seed);
}

export function exportDeviceIdentity(identity: DeviceIdentity): SerializedDeviceIdentity {
  return {
    v: 1,
    deviceId: identity.deviceId,
    ed25519Seed: bytesToBase64Url(identity.ed25519SecretKey),
    x25519Seed: bytesToBase64Url(identity.x25519SecretKey),
  };
}

export function importDeviceIdentity(serialized: SerializedDeviceIdentity): DeviceIdentity {
  if (!serialized || serialized.v !== 1) {
    throw new Error('Unsupported serialized device identity version');
  }
  const edSeed = base64UrlToBytes(serialized.ed25519Seed);
  const xSeed = base64UrlToBytes(serialized.x25519Seed);
  const identity = createDeviceIdentityFromSeeds(edSeed, xSeed);
  if (serialized.deviceId && serialized.deviceId !== identity.deviceId) {
    throw new Error('Serialized deviceId does not match derived Ed25519 public key');
  }
  return identity;
}

// ============================================================================
// Ed25519 Signing & Verification + 5 Canonical Signature Payloads
// ============================================================================

export function signEd25519(
  message: Uint8Array | string,
  ed25519SecretKey: Uint8Array,
): Uint8Array {
  assertLength(ed25519SecretKey, ED25519_SEED_LENGTH, 'Ed25519 secret key');
  const msgBytes = typeof message === 'string' ? utf8ToBytes(message) : message;
  return ed25519.sign(msgBytes, ed25519SecretKey);
}

export function verifyEd25519(
  signature: Uint8Array,
  message: Uint8Array | string,
  ed25519PublicKey: Uint8Array,
): boolean {
  if (
    !(signature instanceof Uint8Array) ||
    signature.length !== ED25519_SIGNATURE_LENGTH ||
    !(ed25519PublicKey instanceof Uint8Array) ||
    ed25519PublicKey.length !== ED25519_PUBLIC_KEY_LENGTH
  ) {
    return false;
  }
  try {
    const msgBytes = typeof message === 'string' ? utf8ToBytes(message) : message;
    return ed25519.verify(signature, msgBytes, ed25519PublicKey);
  } catch {
    return false;
  }
}

function verifyCanonicalSignature(
  message: string,
  signatureB64u: string,
  publicKeyOrDeviceId: Uint8Array | string,
): boolean {
  try {
    const sig = base64UrlToBytes(signatureB64u);
    const pubKey =
      typeof publicKeyOrDeviceId === 'string'
        ? base64UrlToBytes(publicKeyOrDeviceId)
        : publicKeyOrDeviceId;
    return verifyEd25519(sig, message, pubKey);
  } catch {
    return false;
  }
}

// 1. relay_auth
export interface RelayAuthSigParams {
  role: RelayRole;
  deviceId: string;
  challenge: string;
}

export function buildRelayAuthMessage(params: RelayAuthSigParams): string {
  return `flint-relay-v1\n${params.role}\n${params.deviceId}\n${params.challenge}`;
}

export function signRelayAuth(
  params: RelayAuthSigParams,
  ed25519SecretKey: Uint8Array,
): string {
  return bytesToBase64Url(signEd25519(buildRelayAuthMessage(params), ed25519SecretKey));
}

export function verifyRelayAuth(
  params: RelayAuthSigParams,
  signatureB64u: string,
  publicKey?: Uint8Array,
): boolean {
  return verifyCanonicalSignature(
    buildRelayAuthMessage(params),
    signatureB64u,
    publicKey ?? params.deviceId,
  );
}

// 2. pair_init
export interface PairInitSigParams {
  hostId: string;
  clientId: string;
  clientX25519: string;
  pairToken: string;
  ts: number;
}

export function buildPairInitMessage(params: PairInitSigParams): string {
  return `flint-pair-v1\n${params.hostId}\n${params.clientId}\n${params.clientX25519}\n${params.pairToken}\n${params.ts}`;
}

export function signPairInit(
  params: PairInitSigParams,
  clientEd25519SecretKey: Uint8Array,
): string {
  return bytesToBase64Url(signEd25519(buildPairInitMessage(params), clientEd25519SecretKey));
}

export function verifyPairInit(
  params: PairInitSigParams,
  signatureB64u: string,
  clientPublicKey?: Uint8Array,
): boolean {
  return verifyCanonicalSignature(
    buildPairInitMessage(params),
    signatureB64u,
    clientPublicKey ?? params.clientId,
  );
}

// 3. pair_ok
export interface PairOkSigParams {
  hostId: string;
  clientId: string;
  hostX25519: string;
  sessionSalt: string;
  ts: number;
}

export function buildPairOkMessage(params: PairOkSigParams): string {
  return `flint-pair-ok-v1\n${params.hostId}\n${params.clientId}\n${params.hostX25519}\n${params.sessionSalt}\n${params.ts}`;
}

export function signPairOk(
  params: PairOkSigParams,
  hostEd25519SecretKey: Uint8Array,
): string {
  return bytesToBase64Url(signEd25519(buildPairOkMessage(params), hostEd25519SecretKey));
}

export function verifyPairOk(
  params: PairOkSigParams,
  signatureB64u: string,
  hostPublicKey?: Uint8Array,
): boolean {
  return verifyCanonicalSignature(
    buildPairOkMessage(params),
    signatureB64u,
    hostPublicKey ?? params.hostId,
  );
}

// 4. auth_hello
export interface AuthHelloSigParams {
  hostId: string;
  clientId: string;
  clientEphemeralX25519: string;
  clientNonce: string;
  ts: number;
}

export function buildAuthHelloMessage(params: AuthHelloSigParams): string {
  return `flint-auth-hello-v1\n${params.hostId}\n${params.clientId}\n${params.clientEphemeralX25519}\n${params.clientNonce}\n${params.ts}`;
}

export function signAuthHello(
  params: AuthHelloSigParams,
  clientEd25519SecretKey: Uint8Array,
): string {
  return bytesToBase64Url(
    signEd25519(buildAuthHelloMessage(params), clientEd25519SecretKey),
  );
}

export function verifyAuthHello(
  params: AuthHelloSigParams,
  signatureB64u: string,
  clientPublicKey?: Uint8Array,
): boolean {
  return verifyCanonicalSignature(
    buildAuthHelloMessage(params),
    signatureB64u,
    clientPublicKey ?? params.clientId,
  );
}

// 5. auth_ok
export interface AuthOkSigParams {
  hostId: string;
  clientId: string;
  hostEphemeralX25519: string;
  clientNonce: string;
  sessionSalt: string;
  ts: number;
}

export function buildAuthOkMessage(params: AuthOkSigParams): string {
  return `flint-auth-ok-v1\n${params.hostId}\n${params.clientId}\n${params.hostEphemeralX25519}\n${params.clientNonce}\n${params.sessionSalt}\n${params.ts}`;
}

export function signAuthOk(
  params: AuthOkSigParams,
  hostEd25519SecretKey: Uint8Array,
): string {
  return bytesToBase64Url(signEd25519(buildAuthOkMessage(params), hostEd25519SecretKey));
}

export function verifyAuthOk(
  params: AuthOkSigParams,
  signatureB64u: string,
  hostPublicKey?: Uint8Array,
): boolean {
  return verifyCanonicalSignature(
    buildAuthOkMessage(params),
    signatureB64u,
    hostPublicKey ?? params.hostId,
  );
}

// ============================================================================
// X25519 ECDH + HKDF-SHA256 Session Key Derivation
// ============================================================================

export function computeSharedSecret(
  localX25519SecretKey: Uint8Array,
  remoteX25519PublicKey: Uint8Array,
): Uint8Array {
  assertLength(localX25519SecretKey, X25519_KEY_LENGTH, 'Local X25519 secret key');
  assertLength(remoteX25519PublicKey, X25519_KEY_LENGTH, 'Remote X25519 public key');
  return x25519.getSharedSecret(localX25519SecretKey, remoteX25519PublicKey);
}

export function deriveSessionKey(
  sharedSecret: Uint8Array,
  salt: Uint8Array,
  info: string | Uint8Array = SESSION_KEY_INFO_BYTES,
): Uint8Array {
  assertLength(sharedSecret, X25519_KEY_LENGTH, 'ECDH shared secret');
  assertLength(salt, SESSION_SALT_LENGTH, 'Session salt');
  const infoBytes = typeof info === 'string' ? utf8ToBytes(info) : info;
  return hkdf(sha256, sharedSecret, salt, infoBytes, AES_KEY_LENGTH);
}

// ============================================================================
// AES-256-GCM Seal / Open & Encrypted Wire Envelope
// ============================================================================

export function aesGcmSeal(
  key: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad?: Uint8Array,
): Uint8Array {
  assertLength(key, AES_KEY_LENGTH, 'AES-256-GCM key');
  assertLength(nonce, AES_GCM_NONCE_LENGTH, 'AES-256-GCM nonce');
  const cipher = aad && aad.length > 0 ? gcm(key, nonce, aad) : gcm(key, nonce);
  return cipher.encrypt(plaintext);
}

export function aesGcmOpen(
  key: Uint8Array,
  nonce: Uint8Array,
  ciphertextWithTag: Uint8Array,
  aad?: Uint8Array,
): Uint8Array {
  assertLength(key, AES_KEY_LENGTH, 'AES-256-GCM key');
  assertLength(nonce, AES_GCM_NONCE_LENGTH, 'AES-256-GCM nonce');
  if (ciphertextWithTag.length < AES_GCM_TAG_LENGTH) {
    throw new Error('Ciphertext shorter than AES-GCM authentication tag');
  }
  const cipher = aad && aad.length > 0 ? gcm(key, nonce, aad) : gcm(key, nonce);
  return cipher.decrypt(ciphertextWithTag);
}

export interface SealEnvelopeOptions {
  nonce?: Uint8Array;
  randomBytes?: RandomBytesFn;
}

export function sealEnvelope(
  sessionKey: Uint8Array,
  plaintext: string | Uint8Array,
  options: SealEnvelopeOptions = {},
): EncryptedEnvelope {
  const nonce = options.nonce ?? (options.randomBytes ?? defaultRandomBytes)(AES_GCM_NONCE_LENGTH);
  assertLength(nonce, AES_GCM_NONCE_LENGTH, 'AES-256-GCM nonce');
  const plainBytes = typeof plaintext === 'string' ? utf8ToBytes(plaintext) : plaintext;
  const sealed = aesGcmSeal(sessionKey, nonce, plainBytes);
  return {
    t: 'enc',
    n: bytesToBase64Url(nonce),
    c: bytesToBase64Url(sealed),
  };
}

export function sealJsonEnvelope(
  sessionKey: Uint8Array,
  value: unknown,
  options: SealEnvelopeOptions = {},
): EncryptedEnvelope {
  return sealEnvelope(sessionKey, JSON.stringify(value), options);
}

export function openEnvelopeBytes(
  sessionKey: Uint8Array,
  envelope: EncryptedEnvelope,
): Uint8Array {
  if (!envelope || envelope.t !== 'enc' || typeof envelope.n !== 'string' || typeof envelope.c !== 'string') {
    throw new Error('Invalid encrypted envelope shape');
  }
  const nonce = base64UrlToBytes(envelope.n);
  const ciphertext = base64UrlToBytes(envelope.c);
  return aesGcmOpen(sessionKey, nonce, ciphertext);
}

export function openEnvelope(
  sessionKey: Uint8Array,
  envelope: EncryptedEnvelope,
): string {
  return bytesToUtf8(openEnvelopeBytes(sessionKey, envelope));
}

export function openJsonEnvelope<T = unknown>(
  sessionKey: Uint8Array,
  envelope: EncryptedEnvelope,
): T {
  return JSON.parse(openEnvelope(sessionKey, envelope)) as T;
}
