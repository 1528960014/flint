import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { getConfigHealthWithFallback } from '@/infrastructure/config/services/configV2Client';
import { api } from '@/infrastructure/api/service-api/ApiClient';

interface Issue {
  severity: 'error' | 'warning';
  path?: string;
  message: string;
}

interface Check {
  ok: boolean | null;
  issues: Issue[];
  legacyBool?: boolean;
}

export interface ConfigHealth {
  runtime: Check;
  file: Check;
  revision?: number;
}

const unavailable: Check = { ok: null, issues: [] };

// Prefer daemon Wave 3 `get_config_health` (strictly read-only, split disk/runtime).
// Fall back cleanly to legacy validate_config + get_global_config_health on older hosts.
export async function inspectConfigHealth(): Promise<ConfigHealth> {
  const v2 = await getConfigHealthWithFallback().catch(() => null);
  if (v2 && v2.disk_file && v2.runtime_schema) {
    const fileMissing = v2.disk_file.exists === false;
    const fileIssues: Issue[] = fileMissing
      ? [{
          severity: 'warning',
          path: v2.disk_file.path,
          message: 'Config file does not exist yet; running with defaults',
        }]
      : v2.disk_file.readable && v2.disk_file.parse_ok
        ? []
        : [{
            severity: 'error',
            path: v2.disk_file.path,
            message: v2.disk_file.line
              ? `${v2.disk_file.error ?? 'JSON parse error'} (line ${v2.disk_file.line}, col ${v2.disk_file.column ?? 1})`
              : (v2.disk_file.error ?? 'Disk config file is unreadable'),
          }];
    return {
      revision: v2.revision,
      file: {
        ok: fileMissing ? null : (v2.disk_file.readable && v2.disk_file.parse_ok),
        issues: fileIssues,
      },
      runtime: {
        ok: v2.runtime_schema.ok,
        issues: [
          ...v2.runtime_schema.errors.map(e => ({ severity: 'error' as const, path: e.path, message: e.message })),
          ...v2.runtime_schema.warnings.map(w => ({ severity: 'warning' as const, path: w.path, message: w.message })),
        ],
      },
    };
  }

  const [runtime, file] = await Promise.allSettled([
    configManager.validateConfig(),
    api.invoke<boolean | { healthy: boolean; diagnostics: Issue[] }>(
      'get_global_config_health', { request: { includeDiagnostics: true } },
    ),
  ]);
  const report: ConfigHealth = { runtime: unavailable, file: unavailable };
  if (runtime.status === 'fulfilled') {
    const result = runtime.value;
    if (typeof result?.valid === 'boolean' && Array.isArray(result.errors) && Array.isArray(result.warnings)) {
      report.runtime = {
        ok: result.errors.some(e => e.code === 'VALIDATION_ERROR') ? null : result.valid && !result.errors.length,
        issues: [
          ...result.errors.map(e => ({ ...e, severity: 'error' as const })),
          ...result.warnings.map(e => ({ ...e, severity: 'warning' as const })),
        ],
      };
    }
  }
  if (file.status === 'fulfilled') {
    const result = file.value;
    if (typeof result === 'boolean') {
      report.file = { ok: result, issues: [], legacyBool: true };
    } else if (typeof result?.healthy === 'boolean' && Array.isArray(result.diagnostics)) {
      report.file = { ok: result.healthy, issues: result.diagnostics };
    }
  }
  return report;
}
