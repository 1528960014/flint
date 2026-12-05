/**
 * Helpers for recognizing Flint orchestration worker dispatch tools across
 * native MCP (`mcp__flint-orchestration__...`), ACP harness formats
 * (`mcp_flint-orchestration_...`, `flint-orchestration:...`), and bare tool
 * names (`super_agent_dispatch`, `super_agent_reinforce`, `worker_start`).
 */

import { parseMcpToolName } from '@/infrastructure/mcp/toolName';

export type OrchestrationWorkerToolKind =
  | 'super_agent_dispatch'
  | 'super_agent_reinforce'
  | 'worker_start';

const ORCHESTRATION_WORKER_TOOLS: readonly OrchestrationWorkerToolKind[] = [
  'super_agent_dispatch',
  'super_agent_reinforce',
  'worker_start',
];

export function matchOrchestrationWorkerTool(
  toolName: string | null | undefined,
): OrchestrationWorkerToolKind | null {
  if (!toolName) {
    return null;
  }
  const trimmed = toolName.trim();
  if (!trimmed) {
    return null;
  }

  const parsedMcp = parseMcpToolName(trimmed);
  if (parsedMcp) {
    const inner = parsedMcp.toolName.trim().toLowerCase();
    for (const kind of ORCHESTRATION_WORKER_TOOLS) {
      if (inner === kind) {
        return kind;
      }
    }
  }

  const lower = trimmed.toLowerCase();
  for (const kind of ORCHESTRATION_WORKER_TOOLS) {
    if (
      lower === kind
      || lower.endsWith(`__${kind}`)
      || lower.endsWith(`_${kind}`)
      || lower.endsWith(`:${kind}`)
      || lower.endsWith(`/${kind}`)
      || lower.endsWith(`.${kind}`)
    ) {
      return kind;
    }
  }

  return null;
}

export function isOrchestrationWorkerToolName(
  toolName: string | null | undefined,
): boolean {
  return matchOrchestrationWorkerTool(toolName) !== null;
}

/**
 * Extracts a structured JSON object from either a direct tool payload or an
 * MCP `CallToolResult` envelope (`{ content: [{ type: 'text', text: '{...}' }] }`).
 */
export function unwrapOrchestrationToolPayload(raw: unknown): Record<string, unknown> | null {
  if (!raw) {
    return null;
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return null;
    }
    try {
      return unwrapOrchestrationToolPayload(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }

  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const record = raw as Record<string, unknown>;

  // Already a direct domain payload (DispatchMissionResult, WorkerRunRecord, WorkerView).
  if (
    'mission' in record
    || 'workers' in record
    || 'delegation' in record
    || 'workerId' in record
    || 'worker_id' in record
    || ('id' in record && ('status' in record || 'templateId' in record || 'title' in record))
  ) {
    return record;
  }

  // Unwrap ACP/MCP envelopes (`rawOutput`, `output`, `data`, `result`).
  for (const key of ['rawOutput', 'output', 'data', 'result']) {
    if (key in record && record[key] !== undefined && record[key] !== raw) {
      const unwrapped = unwrapOrchestrationToolPayload(record[key]);
      if (unwrapped) {
        return unwrapped;
      }
    }
  }

  // Unwrap MCP content block array: `{ content: [{ type: 'text', text: '{"mission":...}' }] }`.
  const content = record.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && typeof block === 'object' && !Array.isArray(block)) {
        const text = (block as Record<string, unknown>).text;
        if (typeof text === 'string' && text.trim()) {
          const parsed = unwrapOrchestrationToolPayload(text);
          if (parsed) {
            return parsed;
          }
        }
      }
    }
  }

  return record;
}

export function extractOrchestrationToolErrorText(
  rawResult: unknown,
  toolError?: string | null,
): string {
  if (typeof toolError === 'string' && toolError.trim()) {
    return toolError.trim();
  }
  if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)) {
    return '';
  }
  const record = rawResult as Record<string, unknown>;
  const isError = record.isError === true || record.is_error === true;
  if (typeof record.error === 'string' && record.error.trim()) {
    return record.error.trim();
  }
  if (isError && Array.isArray(record.content)) {
    const texts = record.content
      .map((block) => (block && typeof block === 'object' ? (block as Record<string, unknown>).text : ''))
      .filter((text): text is string => typeof text === 'string' && text.trim().length > 0);
    if (texts.length > 0) {
      return texts.join('\n');
    }
  }
  return '';
}
