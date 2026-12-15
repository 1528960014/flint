import type { AuthErrorCode, RelayErrorCode } from './types.js';

export class FlintMobileError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'FlintMobileError';
    this.code = code;
  }
}

export class MobileAuthError extends FlintMobileError {
  override readonly code: AuthErrorCode;

  constructor(code: AuthErrorCode, message: string) {
    super(code, message);
    this.name = 'MobileAuthError';
    this.code = code;
  }
}

export class MobileRelayError extends FlintMobileError {
  override readonly code: RelayErrorCode;

  constructor(code: RelayErrorCode, message: string) {
    super(code, message);
    this.name = 'MobileRelayError';
    this.code = code;
  }
}

export class MobileRpcError extends FlintMobileError {
  readonly rpcCode: number;
  readonly data?: unknown;

  constructor(rpcCode: number, message: string, data?: unknown) {
    super(`rpc_${rpcCode}`, message);
    this.name = 'MobileRpcError';
    this.rpcCode = rpcCode;
    this.data = data;
  }
}
