const B64U_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

const B64U_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < B64U_ALPHABET.length; i++) {
  B64U_LOOKUP[B64U_ALPHABET.charCodeAt(i)] = i;
}

const HEX_CHARS = '0123456789abcdef';

/**
 * Encode bytes to RFC 4648 base64url without `=` padding.
 * Pure Uint8Array implementation for React Native Hermes compatibility.
 */
export function bytesToBase64Url(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) return '';

  let out = '';
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const b0 = bytes[i]!;
    const b1 = bytes[i + 1]!;
    const b2 = bytes[i + 2]!;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out +=
      B64U_ALPHABET[(n >>> 18) & 0x3f]! +
      B64U_ALPHABET[(n >>> 12) & 0x3f]! +
      B64U_ALPHABET[(n >>> 6) & 0x3f]! +
      B64U_ALPHABET[n & 0x3f]!;
  }

  const rem = len - i;
  if (rem === 1) {
    const b0 = bytes[i]!;
    out += B64U_ALPHABET[(b0 >>> 2) & 0x3f]! + B64U_ALPHABET[(b0 << 4) & 0x3f]!;
  } else if (rem === 2) {
    const b0 = bytes[i]!;
    const b1 = bytes[i + 1]!;
    const n = (b0 << 8) | b1;
    out +=
      B64U_ALPHABET[(n >>> 10) & 0x3f]! +
      B64U_ALPHABET[(n >>> 4) & 0x3f]! +
      B64U_ALPHABET[(n << 2) & 0x3f]!;
  }

  return out;
}

/**
 * Decode RFC 4648 base64url (no `=` padding) to Uint8Array.
 * Rejects padding characters, invalid characters, invalid lengths, and non-canonical trailing bits.
 */
export function base64UrlToBytes(input: string): Uint8Array {
  const len = input.length;
  if (len === 0) return new Uint8Array(0);

  const rem = len & 3;
  if (rem === 1) {
    throw new RangeError('Invalid base64url length');
  }

  const fullGroups = len >>> 2;
  const outLen = fullGroups * 3 + (rem === 2 ? 1 : rem === 3 ? 2 : 0);
  const out = new Uint8Array(outLen);

  let inIdx = 0;
  let outIdx = 0;

  for (let g = 0; g < fullGroups; g++) {
    const c0 = decodeB64UChar(input, inIdx++);
    const c1 = decodeB64UChar(input, inIdx++);
    const c2 = decodeB64UChar(input, inIdx++);
    const c3 = decodeB64UChar(input, inIdx++);
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out[outIdx++] = (n >>> 16) & 0xff;
    out[outIdx++] = (n >>> 8) & 0xff;
    out[outIdx++] = n & 0xff;
  }

  if (rem === 2) {
    const c0 = decodeB64UChar(input, inIdx++);
    const c1 = decodeB64UChar(input, inIdx++);
    if ((c1 & 0x0f) !== 0) {
      throw new RangeError('Non-canonical base64url trailing bits');
    }
    out[outIdx++] = ((c0 << 2) | (c1 >>> 4)) & 0xff;
  } else if (rem === 3) {
    const c0 = decodeB64UChar(input, inIdx++);
    const c1 = decodeB64UChar(input, inIdx++);
    const c2 = decodeB64UChar(input, inIdx++);
    if ((c2 & 0x03) !== 0) {
      throw new RangeError('Non-canonical base64url trailing bits');
    }
    const n = (c0 << 10) | (c1 << 4) | (c2 >>> 2);
    out[outIdx++] = (n >>> 8) & 0xff;
    out[outIdx++] = n & 0xff;
  }

  return out;
}

function decodeB64UChar(input: string, index: number): number {
  const code = input.charCodeAt(index);
  if (code >= 128) {
    throw new RangeError(`Invalid base64url character at index ${index}`);
  }
  const val = B64U_LOOKUP[code]!;
  if (val < 0) {
    throw new RangeError(`Invalid base64url character at index ${index}`);
  }
  return val;
}

/**
 * Encode bytes to lowercase ASCII hexadecimal.
 */
export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    out += HEX_CHARS[b >>> 4]! + HEX_CHARS[b & 0x0f]!;
  }
  return out;
}

/**
 * Decode hexadecimal string (case-insensitive) to Uint8Array.
 */
export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) {
    throw new RangeError('Invalid hex string length');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    const hi = parseHexNibble(hex.charCodeAt(i * 2), i * 2);
    const lo = parseHexNibble(hex.charCodeAt(i * 2 + 1), i * 2 + 1);
    out[i] = (hi << 4) | lo;
  }
  return out;
}

function parseHexNibble(code: number, index: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  throw new RangeError(`Invalid hex character at index ${index}`);
}

/**
 * Encode a JavaScript UTF-16 string to UTF-8 bytes without relying on TextEncoder.
 */
export function utf8ToBytes(str: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < str.length; i++) {
    let codePoint = str.charCodeAt(i);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff) {
      if (i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          codePoint = ((codePoint - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
          i++;
        } else {
          codePoint = 0xfffd;
        }
      } else {
        codePoint = 0xfffd;
      }
    } else if (codePoint >= 0xdc00 && codePoint <= 0xdfff) {
      codePoint = 0xfffd;
    }

    if (codePoint <= 0x7f) {
      out.push(codePoint);
    } else if (codePoint <= 0x7ff) {
      out.push(0xc0 | (codePoint >>> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint <= 0xffff) {
      out.push(
        0xe0 | (codePoint >>> 12),
        0x80 | ((codePoint >>> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    } else {
      out.push(
        0xf0 | (codePoint >>> 18),
        0x80 | ((codePoint >>> 12) & 0x3f),
        0x80 | ((codePoint >>> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  return Uint8Array.from(out);
}

/**
 * Decode UTF-8 bytes to a JavaScript string without relying on TextDecoder.
 * Validates RFC 3629 UTF-8 strictly.
 */
export function bytesToUtf8(bytes: Uint8Array): string {
  const chunks: string[] = [];
  let codeUnits: number[] = [];
  const flush = () => {
    if (codeUnits.length > 0) {
      chunks.push(String.fromCharCode(...codeUnits));
      codeUnits = [];
    }
  };

  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++]!;
    if (b0 <= 0x7f) {
      codeUnits.push(b0);
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i >= bytes.length) throw new RangeError('Truncated 2-byte UTF-8 sequence');
      const b1 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80) throw new RangeError('Invalid UTF-8 continuation byte');
      codeUnits.push(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 1 >= bytes.length) throw new RangeError('Truncated 3-byte UTF-8 sequence');
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) {
        throw new RangeError('Invalid UTF-8 continuation byte');
      }
      const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) {
        throw new RangeError('Overlong or surrogate UTF-8 code point');
      }
      codeUnits.push(cp);
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 2 >= bytes.length) throw new RangeError('Truncated 4-byte UTF-8 sequence');
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      const b3 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        throw new RangeError('Invalid UTF-8 continuation byte');
      }
      const cp =
        ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      if (cp < 0x10000 || cp > 0x10ffff) {
        throw new RangeError('Out-of-range UTF-8 code point');
      }
      const offset = cp - 0x10000;
      codeUnits.push(0xd800 + (offset >>> 10), 0xdc00 + (offset & 0x3ff));
    } else {
      throw new RangeError(`Invalid UTF-8 lead byte: 0x${b0.toString(16)}`);
    }

    if (codeUnits.length >= 4096) {
      flush();
    }
  }

  flush();
  return chunks.join('');
}

/**
 * Concatenate multiple Uint8Arrays into one.
 */
export function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const arr of arrays) total += arr.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

/**
 * Constant-time byte array equality check.
 */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}
