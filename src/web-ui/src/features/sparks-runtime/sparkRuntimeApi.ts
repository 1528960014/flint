import { api } from '@/infrastructure/api/service-api/ApiClient';
import { createTauriCommandError } from '@/infrastructure/api/errors/TauriCommandError';
import type { SparkMeta } from '@/infrastructure/api/service-api/SparkAPI';

/** Canonical Spark permission set, in manifest order. */
export const SPARK_PERMISSIONS = [
  'fs',
  'shell',
  'net',
  'flint.items',
  'flint.workspace',
  'db',
  'schedule',
] as const;

export type SparkPermission = (typeof SPARK_PERMISSIONS)[number];

export type FlintBusCapability =
  | 'items.read'
  | 'items.write'
  | 'workspace.read'
  | 'workspace.subscribe'
  | 'schedule.run';

export type SparkSqlValue =
  | { type: 'null' }
  | { type: 'integer'; value: number }
  | { type: 'real'; value: number }
  | { type: 'text'; value: string }
  | { type: 'blob'; value: string };

export type SparkMetadataValue = string | number | boolean;

export interface SparkManifest {
  formatVersion: number;
  kind: string;
  id: string;
  name: string;
  version: string;
  description?: string;
  icon?: string;
  entry: string;
  permissions: SparkPermission[];
  metadata?: Record<string, SparkMetadataValue>;
  sourceRevision?: string;
}

export interface SparkSnapshotSummary {
  versionId: string;
  sparkId: string;
  revision: number;
  reason: string;
  contentHash: string;
  createdAtMs: number;
  fileCount: number;
  totalBytes: number;
}

export interface SparkSnapshotFile {
  path: string;
  sha256: string;
  bytes: number;
  mode: number;
}

export interface SparkSnapshotVersion {
  versionId: string;
  sparkId: string;
  revision: number;
  reason: string;
  contentHash: string;
  createdAtMs: number;
  files: SparkSnapshotFile[];
  omitted: string[];
  totalBytes: number;
}

export interface SparkRollbackResult {
  sparkId: string;
  targetVersionId: string;
  safetyVersionId: string;
  restoredFiles: string[];
  removedFiles: string[];
}

export interface SparkQueryResult {
  columns: string[];
  rows: SparkSqlValue[][];
  truncated: boolean;
}

export interface SparkBundleExportResult {
  archivePath: string;
  archiveSha256: string;
  manifest: SparkManifest;
  fileCount: number;
  totalBytes: number;
  strippedPaths: string[];
  warnings: string[];
}

export interface SparkImportFile {
  path: string;
  bytes: number;
  mode: number;
}

export interface SparkPermissionReview {
  permission: SparkPermission;
  description: string;
}

export interface SparkImportReview {
  archivePath: string;
  archiveSha256: string;
  manifest: SparkManifest;
  files: SparkImportFile[];
  totalBytes: number;
  permissions: SparkPermissionReview[];
  warnings: string[];
  requiresPermissionApproval: boolean;
}

export interface SparkImportResult {
  sparkId: string;
  installPath: string;
  archiveSha256: string;
  files: string[];
  permissions: SparkPermission[];
}

export interface SparkBundleInspectResponse {
  reviewId: string;
  review: SparkImportReview;
}

export interface FlintBusGrant {
  capability: FlintBusCapability;
  permission: SparkPermission;
}

export interface SparkSnapshotCaptureRequest {
  sparkId: string;
  reason: string;
}

export interface SparkBundleExportRequest {
  sparkId: string;
  archivePath: string;
  name: string;
  version: string;
  description?: string;
  icon?: string;
  entry: string;
  permissions?: SparkPermission[];
  metadata?: Record<string, SparkMetadataValue>;
  sourceRevision?: string;
}

export const SPARK_RUNTIME_COMMANDS = {
  execute: 'flint_spark_db_execute',
  query: 'flint_spark_db_query',
  listSnapshots: 'flint_spark_snapshot_list',
  captureSnapshot: 'flint_spark_snapshot_capture',
  rollbackSnapshot: 'flint_spark_snapshot_rollback',
  exportBundle: 'flint_spark_bundle_export',
  inspectBundle: 'flint_spark_bundle_inspect',
  importBundle: 'flint_spark_bundle_import',
  authorizeFlintBus: 'flint_spark_bus_authorize',
} as const;

async function invokeSpark<T>(command: string, request: unknown): Promise<T> {
  try {
    return await api.invoke<T>(command, { request });
  } catch (error) {
    throw createTauriCommandError(command, error, request);
  }
}

export const sparkRuntimeApi = {
  execute(sparkId: string, sql: string, params: SparkSqlValue[] = []): Promise<number> {
    return invokeSpark(SPARK_RUNTIME_COMMANDS.execute, { sparkId, sql, params });
  },

  query(
    sparkId: string,
    sql: string,
    params: SparkSqlValue[] = [],
  ): Promise<SparkQueryResult> {
    return invokeSpark(SPARK_RUNTIME_COMMANDS.query, { sparkId, sql, params });
  },

  listSnapshots(sparkId: string): Promise<SparkSnapshotSummary[]> {
    return invokeSpark(SPARK_RUNTIME_COMMANDS.listSnapshots, { sparkId });
  },

  captureSnapshot(
    sparkId: string,
    reason: string,
  ): Promise<SparkSnapshotVersion> {
    return invokeSpark(SPARK_RUNTIME_COMMANDS.captureSnapshot, { sparkId, reason });
  },

  rollbackSnapshot(
    sparkId: string,
    versionId: string,
  ): Promise<SparkRollbackResult> {
    return invokeSpark(SPARK_RUNTIME_COMMANDS.rollbackSnapshot, { sparkId, versionId });
  },

  exportBundle(request: SparkBundleExportRequest): Promise<SparkBundleExportResult> {
    return invokeSpark(SPARK_RUNTIME_COMMANDS.exportBundle, request);
  },

  inspectBundle(archivePath: string): Promise<SparkBundleInspectResponse> {
    return invokeSpark(SPARK_RUNTIME_COMMANDS.inspectBundle, { archivePath });
  },

  importBundle(
    reviewId: string,
    approved: SparkPermission[],
  ): Promise<SparkImportResult> {
    return invokeSpark(SPARK_RUNTIME_COMMANDS.importBundle, { reviewId, approved });
  },

  authorizeFlintBus(
    sparkId: string,
    capability: FlintBusCapability,
  ): Promise<FlintBusGrant> {
    return invokeSpark(SPARK_RUNTIME_COMMANDS.authorizeFlintBus, { sparkId, capability });
  },
};

/** Builds the export request from the only Spark metadata this surface owns. */
export function buildSparkBundleExportRequest(
  app: SparkMeta,
  archivePath: string,
): SparkBundleExportRequest {
  const permissions = app.permissions;
  const declared = new Set<SparkPermission>();
  if ((permissions?.fs?.read?.length ?? 0) > 0 || (permissions?.fs?.write?.length ?? 0) > 0) {
    declared.add('fs');
  }
  if ((permissions?.shell?.allow?.length ?? 0) > 0) declared.add('shell');
  if ((permissions?.net?.allow?.length ?? 0) > 0) declared.add('net');

  return {
    sparkId: app.id,
    archivePath,
    name: app.name,
    version: `${app.version}.0.0`,
    description: app.description.trim() || undefined,
    // Seeded built-ins keep compiled files at the app root; created and
    // imported apps use `source/`.
    entry: app.id.startsWith('builtin-') ? 'index.html' : 'source/index.html',
    permissions: SPARK_PERMISSIONS.filter(permission => declared.has(permission)),
    sourceRevision: app.runtime?.source_revision || undefined,
  };
}
