import type { SparkCustomizationMetadata } from '@/infrastructure/api/service-api/SparkAPI';

export interface MiniAppBuiltinUpdateNotice {
  builtinVersion: number;
  sourceHash: string;
}

export function getMiniAppBuiltinUpdateNotice(
  metadata: SparkCustomizationMetadata | null | undefined,
): MiniAppBuiltinUpdateNotice | null {
  if (!metadata?.local_override) {
    return null;
  }
  if (metadata.origin.kind !== 'builtin') {
    return null;
  }
  const builtinVersion = metadata.available_builtin_update?.builtin_version;
  if (typeof builtinVersion !== 'number') {
    return null;
  }
  return {
    builtinVersion,
    sourceHash: metadata.available_builtin_update?.source_hash ?? '',
  };
}
