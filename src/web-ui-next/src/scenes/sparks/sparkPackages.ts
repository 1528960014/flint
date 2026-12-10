import { daemonSdk } from '@/daemon-sdk';

export interface PackageReview {
  reviewId: string;
  review: {
    archivePath: string; archiveSha256: string;
    manifest: { id: string; name: string; version: string; permissions: string[] };
    permissions: Array<{ permission: string; description: string }>;
    files: Array<{ path: string; bytes: number }>; totalBytes: number; warnings: string[];
  };
}

export async function inspectPackage(archivePath: string): Promise<PackageReview> {
  // Inspection allocates an immutable one-shot review on the daemon.
  const r = await daemonSdk.rpc.invoke<PackageReview>('flint_spark_bundle_inspect',
    { request: { archivePath } }, { timeoutTier: 'heavy' });
  const review = r?.review;
  if (!r?.reviewId || !review?.manifest?.id || review.archivePath !== archivePath || !review.archiveSha256 ||
      !Array.isArray(review.permissions) || !review.permissions.every(p => typeof p?.permission === 'string' && !!p.permission && typeof p.description === 'string') ||
      !Array.isArray(review.manifest.permissions) || review.manifest.permissions.length !== review.permissions.length ||
      new Set(review.permissions.map(p => p.permission)).size !== review.permissions.length ||
      !review.permissions.every(p => review.manifest.permissions.includes(p.permission)) ||
      !Array.isArray(review.files) || !review.files.every(f => typeof f?.path === 'string' && typeof f.bytes === 'number') ||
      !Array.isArray(review.warnings) || !review.warnings.every(w => typeof w === 'string')) {
    throw new Error('权限审阅不完整，不能导入');
  }
  return r;
}

export async function installReviewed({ reviewId, review }: PackageReview) {
  const receipt = await daemonSdk.rpc.invoke<{ sparkId: string; archiveSha256: string }>('flint_spark_bundle_import',
    { request: { reviewId, approved: review.permissions.map(p => p.permission) } }, { timeoutTier: 'heavy' });
  if (receipt?.sparkId !== review.manifest.id || receipt.archiveSha256 !== review.archiveSha256) {
    throw new Error('导入回执与审阅不符，请刷新目录核实');
  }
}
