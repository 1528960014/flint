import { KiB } from '../scope';

export type Row = Record<string, unknown>;
export interface VisualHistoryItem {
  type: string;
  id: string;
  subagentSessionId?: string;
  isSubagentItem?: boolean;
  importedSource?: unknown;
  toolName?: string;
  status?: string;
  content?:unknown;
  isStreaming?:boolean;
  toolCall?: {id?: string; input?: Row};
  toolResult?: {success?: boolean; result?: unknown};
}

export const asRecord = (value: unknown): Row | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;

export function recorded(value: unknown, count: unknown, limit = 1024 * KiB) {
  if (typeof value !== 'string' || value.length > limit || typeof count !== 'number' || count > limit) return;
  return new TextEncoder().encode(value).length === count ? value : undefined;
}

/** Only committed, native calls from the reply's actual producer. A child
 * flag without an identity is NOT a parent record. Flatten one gateway only. */
export function producerTool(item: VisualHistoryItem, reply: VisualHistoryItem): VisualHistoryItem | undefined {
  if (item.type !== 'tool' || !item.id || item.importedSource || item.status !== 'completed' ||
      item.toolResult?.success !== true || item.subagentSessionId !== reply.subagentSessionId ||
      (item.isSubagentItem && !item.subagentSessionId?.trim())) return;
  if (item.toolName !== 'CallDeferredTool') return item;
  const envelope = item.toolCall?.input;
  if (!envelope || typeof envelope.tool_name !== 'string' || !envelope.tool_name.trim() ||
      (Object.hasOwn(envelope, 'args') && !asRecord(envelope.args))) return;
  const {tool_name, args, ...overflow} = envelope;
  return {...item, toolName: tool_name, toolCall: {...item.toolCall, input: {...overflow, ...asRecord(args)}}};
}

/** The path in the input and the actual write receipt must agree. A sidecar
 * never inherits the folder of a local OS path and never calls read_file. */
export function recordedWrite(item: VisualHistoryItem, path: string, limit = 1024 * KiB) {
  const input = item.toolCall?.input, result = asRecord(item.toolResult?.result);
  if (item.toolName !== 'Write' || !input || result?.file_path !== path || result.visualization_checked === false) return;
  const size = result.content_bytes ?? result.bytes_written;
  if (typeof input.payload === 'string') {
    const end = input.payload.indexOf('\n');
    if (end < 0 || input.payload.slice(0, end).replace(/\r$/, '') !== '+++ ' + path) return;
    return recorded(input.payload.slice(end + 1), size, limit);
  }
  if (input.file_path === path) return recorded(input.content, size, limit);
}
