import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  aesGcmOpen,
  aesGcmSeal,
  base64UrlToBytes,
  buildAuthHelloMessage,
  buildAuthOkMessage,
  buildPairInitMessage,
  buildPairOkMessage,
  buildPairingUri,
  buildRelayAuthMessage,
  bytesToBase64Url,
  bytesToHex,
  bytesToUtf8,
  computeSharedSecret,
  createDeviceIdentityFromSeeds,
  deriveSessionKey,
  exportDeviceIdentity,
  generateDeviceIdentity,
  hexToBytes,
  importDeviceIdentity,
  isPairingExpired,
  isTimestampWithinWindow,
  openEnvelope,
  parsePairingUri,
  sealEnvelope,
  signAuthHello,
  signAuthOk,
  signPairInit,
  signPairOk,
  signRelayAuth,
  utf8ToBytes,
  verifyAuthHello,
  verifyAuthOk,
  verifyPairInit,
  verifyPairOk,
  verifyRelayAuth,
  type PairingQrPayload,
} from '../src/index.js';

interface CryptoV1Vectors {
  version: number;
  info: string;
  host: {
    ed25519SeedHex: string;
    ed25519PubB64u: string;
    x25519SeedHex: string;
    x25519PubB64u: string;
  };
  client: {
    ed25519SeedHex: string;
    ed25519PubB64u: string;
    x25519SeedHex: string;
    x25519PubB64u: string;
  };
  ecdh: {
    sharedSecretB64u: string;
    saltB64u: string;
    sessionKeyB64u: string;
  };
  aead: {
    nonceB64u: string;
    plaintext: string;
    ciphertextB64u: string;
  };
  signatures: {
    relayAuth: {
      role: 'host' | 'client';
      deviceId: string;
      challengeB64u: string;
      message: string;
      signatureB64u: string;
    };
    pairInit: {
      hostId: string;
      clientId: string;
      clientX25519B64u: string;
      pairToken: string;
      ts: number;
      message: string;
      signatureB64u: string;
    };
  };
  qr: {
    payload: PairingQrPayload;
    uri: string;
  };
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const vectorsPath = resolve(__dirname, '../../../docs/mobile/crypto-v1-vectors.json');
const vectors: CryptoV1Vectors = JSON.parse(readFileSync(vectorsPath, 'utf8'));

describe('Flint Mobile v1 Golden Test Vectors', () => {
  const hostIdentity = createDeviceIdentityFromSeeds(
    hexToBytes(vectors.host.ed25519SeedHex),
    hexToBytes(vectors.host.x25519SeedHex),
  );
  const clientIdentity = createDeviceIdentityFromSeeds(
    hexToBytes(vectors.client.ed25519SeedHex),
    hexToBytes(vectors.client.x25519SeedHex),
  );

  it('derives exact host and client Ed25519 & X25519 public keys and deviceIds', () => {
    expect(hostIdentity.deviceId).toBe(vectors.host.ed25519PubB64u);
    expect(bytesToBase64Url(hostIdentity.ed25519PublicKey)).toBe(vectors.host.ed25519PubB64u);
    expect(bytesToBase64Url(hostIdentity.x25519PublicKey)).toBe(vectors.host.x25519PubB64u);

    expect(clientIdentity.deviceId).toBe(vectors.client.ed25519PubB64u);
    expect(bytesToBase64Url(clientIdentity.ed25519PublicKey)).toBe(vectors.client.ed25519PubB64u);
    expect(bytesToBase64Url(clientIdentity.x25519PublicKey)).toBe(vectors.client.x25519PubB64u);
  });

  it('computes identical X25519 ECDH shared secret and HKDF-SHA256 session key', () => {
    const sharedHostSide = computeSharedSecret(
      hostIdentity.x25519SecretKey,
      clientIdentity.x25519PublicKey,
    );
    const sharedClientSide = computeSharedSecret(
      clientIdentity.x25519SecretKey,
      hostIdentity.x25519PublicKey,
    );

    expect(bytesToBase64Url(sharedHostSide)).toBe(vectors.ecdh.sharedSecretB64u);
    expect(bytesToBase64Url(sharedClientSide)).toBe(vectors.ecdh.sharedSecretB64u);

    const salt = base64UrlToBytes(vectors.ecdh.saltB64u);
    const sessionKey = deriveSessionKey(sharedClientSide, salt);
    expect(bytesToBase64Url(sessionKey)).toBe(vectors.ecdh.sessionKeyB64u);
  });

  it('seals and opens AES-256-GCM ciphertext matching golden vector byte-for-byte', () => {
    const sessionKey = base64UrlToBytes(vectors.ecdh.sessionKeyB64u);
    const nonce = base64UrlToBytes(vectors.aead.nonceB64u);
    const plaintextBytes = utf8ToBytes(vectors.aead.plaintext);

    const rawCiphertext = aesGcmSeal(sessionKey, nonce, plaintextBytes);
    expect(bytesToBase64Url(rawCiphertext)).toBe(vectors.aead.ciphertextB64u);

    const envelope = sealEnvelope(sessionKey, vectors.aead.plaintext, { nonce });
    expect(envelope).toEqual({
      t: 'enc',
      n: vectors.aead.nonceB64u,
      c: vectors.aead.ciphertextB64u,
    });

    const decryptedRaw = aesGcmOpen(sessionKey, nonce, rawCiphertext);
    expect(bytesToUtf8(decryptedRaw)).toBe(vectors.aead.plaintext);
    expect(openEnvelope(sessionKey, envelope)).toBe(vectors.aead.plaintext);

    // Tampering with ciphertext or tag must fail authentication
    const tampered = new Uint8Array(rawCiphertext);
    tampered[0] = tampered[0]! ^ 0x01;
    expect(() => aesGcmOpen(sessionKey, nonce, tampered)).toThrow();
  });

  it('matches relayAuth canonical message and Ed25519 signature byte-for-byte', () => {
    const v = vectors.signatures.relayAuth;
    const params = {
      role: v.role,
      deviceId: v.deviceId,
      challenge: v.challengeB64u,
    };

    expect(buildRelayAuthMessage(params)).toBe(v.message);

    const sig = signRelayAuth(params, hostIdentity.ed25519SecretKey);
    expect(sig).toBe(v.signatureB64u);
    expect(verifyRelayAuth(params, sig)).toBe(true);
    expect(verifyRelayAuth({ ...params, role: 'client' }, sig)).toBe(false);
    expect(verifyRelayAuth(params, sig, clientIdentity.ed25519PublicKey)).toBe(false);
  });

  it('matches pairInit canonical message and Ed25519 signature byte-for-byte', () => {
    const v = vectors.signatures.pairInit;
    const params = {
      hostId: v.hostId,
      clientId: v.clientId,
      clientX25519: v.clientX25519B64u,
      pairToken: v.pairToken,
      ts: v.ts,
    };

    expect(buildPairInitMessage(params)).toBe(v.message);

    const sig = signPairInit(params, clientIdentity.ed25519SecretKey);
    expect(sig).toBe(v.signatureB64u);
    expect(verifyPairInit(params, sig)).toBe(true);
    expect(verifyPairInit({ ...params, ts: v.ts + 1 }, sig)).toBe(false);
    expect(verifyPairInit(params, sig, hostIdentity.ed25519PublicKey)).toBe(false);
  });

  it('signs and verifies pair_ok, auth_hello, and auth_ok canonical payloads', () => {
    const pairOkParams = {
      hostId: hostIdentity.deviceId,
      clientId: clientIdentity.deviceId,
      hostX25519: vectors.host.x25519PubB64u,
      sessionSalt: vectors.ecdh.saltB64u,
      ts: 1797253801,
    };
    expect(buildPairOkMessage(pairOkParams)).toBe(
      `flint-pair-ok-v1\n${pairOkParams.hostId}\n${pairOkParams.clientId}\n${pairOkParams.hostX25519}\n${pairOkParams.sessionSalt}\n${pairOkParams.ts}`,
    );
    const pairOkSig = signPairOk(pairOkParams, hostIdentity.ed25519SecretKey);
    expect(verifyPairOk(pairOkParams, pairOkSig)).toBe(true);
    expect(verifyPairOk({ ...pairOkParams, ts: 1797253802 }, pairOkSig)).toBe(false);

    const authHelloParams = {
      hostId: hostIdentity.deviceId,
      clientId: clientIdentity.deviceId,
      clientEphemeralX25519: vectors.client.x25519PubB64u,
      clientNonce: vectors.ecdh.saltB64u,
      ts: 1797253800,
    };
    expect(buildAuthHelloMessage(authHelloParams)).toBe(
      `flint-auth-hello-v1\n${authHelloParams.hostId}\n${authHelloParams.clientId}\n${authHelloParams.clientEphemeralX25519}\n${authHelloParams.clientNonce}\n${authHelloParams.ts}`,
    );
    const authHelloSig = signAuthHello(authHelloParams, clientIdentity.ed25519SecretKey);
    expect(verifyAuthHello(authHelloParams, authHelloSig)).toBe(true);
    expect(verifyAuthHello({ ...authHelloParams, clientNonce: 'AAAA' }, authHelloSig)).toBe(false);

    const authOkParams = {
      hostId: hostIdentity.deviceId,
      clientId: clientIdentity.deviceId,
      hostEphemeralX25519: vectors.host.x25519PubB64u,
      clientNonce: vectors.ecdh.saltB64u,
      sessionSalt: vectors.ecdh.saltB64u,
      ts: 1797253801,
    };
    expect(buildAuthOkMessage(authOkParams)).toBe(
      `flint-auth-ok-v1\n${authOkParams.hostId}\n${authOkParams.clientId}\n${authOkParams.hostEphemeralX25519}\n${authOkParams.clientNonce}\n${authOkParams.sessionSalt}\n${authOkParams.ts}`,
    );
    const authOkSig = signAuthOk(authOkParams, hostIdentity.ed25519SecretKey);
    expect(verifyAuthOk(authOkParams, authOkSig)).toBe(true);
    expect(verifyAuthOk({ ...authOkParams, hostId: clientIdentity.deviceId }, authOkSig)).toBe(
      false,
    );
  });

  it('parses and regenerates golden QR pairing URI byte-for-byte', () => {
    const parsed = parsePairingUri(vectors.qr.uri);
    expect(parsed).toEqual(vectors.qr.payload);

    const rebuilt = buildPairingUri(vectors.qr.payload);
    expect(rebuilt).toBe(vectors.qr.uri);

    expect(isPairingExpired(parsed, parsed.exp)).toBe(false);
    expect(isPairingExpired(parsed, parsed.exp + 1)).toBe(true);
    expect(() =>
      parsePairingUri(vectors.qr.uri, { checkExpiry: true, nowSecs: parsed.exp + 1 }),
    ).toThrow(/expired/i);
  });
});

describe('Encoding, Identity Serialization, Clock Window & Hermes Compliance', () => {
  it('handles base64url, hex, and UTF-8 edge cases cleanly', () => {
    expect(bytesToBase64Url(new Uint8Array(0))).toBe('');
    expect(base64UrlToBytes('')).toEqual(new Uint8Array(0));

    for (const sample of [
      new Uint8Array([0]),
      new Uint8Array([0, 255]),
      new Uint8Array([0xfb, 0xff, 0xfe]),
      utf8ToBytes('Flint 手机端 🐾 emoji & ASCII'),
    ]) {
      const b64 = bytesToBase64Url(sample);
      expect(b64.includes('=')).toBe(false);
      expect(b64.includes('+')).toBe(false);
      expect(b64.includes('/')).toBe(false);
      expect(base64UrlToBytes(b64)).toEqual(sample);
      expect(hexToBytes(bytesToHex(sample))).toEqual(sample);
    }

    expect(bytesToUtf8(utf8ToBytes('Hello 世界 🚀✨'))).toBe('Hello 世界 🚀✨');
    expect(() => base64UrlToBytes('abc=')).toThrow();
    expect(() => base64UrlToBytes('a')).toThrow();
    expect(() => base64UrlToBytes('ab+c')).toThrow();
  });

  it('exports and imports generated device identities losslessly', () => {
    const generated = generateDeviceIdentity();
    const serialized = exportDeviceIdentity(generated);
    const restored = importDeviceIdentity(serialized);

    expect(restored.deviceId).toBe(generated.deviceId);
    expect(restored.ed25519PublicKey).toEqual(generated.ed25519PublicKey);
    expect(restored.x25519PublicKey).toEqual(generated.x25519PublicKey);
    expect(restored.ed25519SecretKey).toEqual(generated.ed25519SecretKey);
    expect(restored.x25519SecretKey).toEqual(generated.x25519SecretKey);
  });

  it('enforces ±300s timestamp replay window', () => {
    expect(isTimestampWithinWindow(1000, 1000)).toBe(true);
    expect(isTimestampWithinWindow(1000, 1300)).toBe(true);
    expect(isTimestampWithinWindow(1000, 700)).toBe(true);
    expect(isTimestampWithinWindow(1000, 1301)).toBe(false);
    expect(isTimestampWithinWindow(1000, 699)).toBe(false);
  });

  it('contains zero node:crypto, Buffer, or crypto.subtle references in runtime src/', () => {
    const srcDir = resolve(__dirname, '../src');
    const files = readdirSync(srcDir).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const content = readFileSync(join(srcDir, file), 'utf8');
      expect(content).not.toMatch(/['"]node:/);
      expect(content).not.toMatch(/\bBuffer\b/);
      expect(content).not.toMatch(/crypto\.subtle/);
    }
  });
});
