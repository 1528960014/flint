import type { SparkPermissionDiff } from '@/infrastructure/api/service-api/SparkAPI';

export function requiresPermissionConfirmation(
  diff: SparkPermissionDiff | null | undefined,
): boolean {
  return diff?.high_risk === true;
}
