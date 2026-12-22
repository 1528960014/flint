import { configManager } from '@/infrastructure/config/services/ConfigManager';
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
}

const unavailable: Check = { ok: null, issues: [] };

// Keep the two verdicts independent. In particular a defaulted in-memory
// configuration can be structurally valid even when the file is unreadable.
export async function inspectConfigHealth(): Promise<ConfigHealth> {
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
