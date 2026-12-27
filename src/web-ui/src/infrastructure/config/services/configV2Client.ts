import {
  describeConfigV2,
  getConfigHealthV2,
  isUnsupportedRpcError,
  patchConfigV2,
  secretClearV2,
  secretSetV2,
  secretStatusV2,
  type ConfigDescriptorV2,
  type ConfigHealthReportV2,
  type ConfigPatchOp,
  type ConfigPatchResponse,
  type SecretStatusV2,
} from '@/infrastructure/api/service-api/ConfigV2API';
import { configManager } from './ConfigManager';

/**
 * Atomic multi-key patch preferring daemon `patch_config` (optimistic revision lock).
 * Gracefully falls back to sequential legacy `setConfig` / `resetConfig` on older hosts.
 */
export async function patchConfigWithFallback(
  ops: ConfigPatchOp[],
  expectedRevision?: number,
): Promise<ConfigPatchResponse | null> {
  if (!ops.length) return null;
  try {
    const response = await patchConfigV2({ expected_revision: expectedRevision, ops });
    configManager.notifyExternalPathsChanged(
      ops.map(op => op.path),
      response.effective_values,
    );
    return response;
  } catch (error) {
    if (!isUnsupportedRpcError(error)) throw error;
    for (const op of ops) {
      if (op.op === 'unset') await configManager.resetConfig(op.path);
      else await configManager.setConfig(op.path, op.value);
    }
    return null;
  }
}

export async function describeConfigWithFallback(): Promise<{
  revision: number;
  descriptors: ConfigDescriptorV2[];
} | null> {
  try {
    return await describeConfigV2();
  } catch (error) {
    if (isUnsupportedRpcError(error)) return null;
    throw error;
  }
}

export async function getConfigHealthWithFallback(): Promise<ConfigHealthReportV2 | null> {
  try {
    return await getConfigHealthV2();
  } catch (error) {
    if (isUnsupportedRpcError(error)) return null;
    throw error;
  }
}

export async function secretStatusWithFallback(key: string): Promise<SecretStatusV2> {
  try {
    return await secretStatusV2(key);
  } catch (error) {
    if (isUnsupportedRpcError(error)) {
      return { key, state: 'unavailable', storage: 'protected_file' };
    }
    throw error;
  }
}

export async function secretSetWithFallback(key: string, value: string): Promise<SecretStatusV2> {
  return await secretSetV2(key, value);
}

export async function secretClearWithFallback(key: string): Promise<SecretStatusV2> {
  return await secretClearV2(key);
}
