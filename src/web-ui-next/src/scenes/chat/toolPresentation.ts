import type { NormalizedChatItem } from '@/domains/contracts/chat';

type RecordValue = Record<string, unknown>;
export const record = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;

function jsonObject(value: unknown) {
  if (typeof value !== 'string') return record(value);
  if (!value.trimStart().startsWith('{')) return undefined;
  try { return record(JSON.parse(value)); } catch { return undefined; }
}

export function firstString(obj: RecordValue | undefined, ...keys: string[]) {
  for (const key of keys) if (typeof obj?.[key] === 'string') return obj[key] as string;
  return undefined;
}

export function effectiveTool(item: NormalizedChatItem) {
  const input = item.toolInput ?? {};
  const wrapper = /^(?:functions\.)?CallDeferredTool$/i.test(item.toolName ?? '');
  const wrapped = jsonObject(input.arguments);
  const name = (wrapper ? firstString(input, 'name', 'tool_name', 'toolName') : undefined) || item.toolName || 'Tool';
  return { name, key: name.replace(/^functions\./i, '').toLowerCase(), input: (wrapper || name === input.name) && wrapped ? wrapped : input };
}

export const explorationTools = new Set(['read', 'grep', 'glob', 'ls', 'gettoolspec']);

function stringList(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value]).filter((v): v is string => typeof v === 'string' && !!v.trim());
}

export function toolReceipt(raw: unknown) {
  const outer = jsonObject(raw);
  // Native tools can return structured JSON directly, or JSON text inside output.
  return jsonObject(outer?.output) ?? outer;
}

export function specDetails(input: RecordValue, result: RecordValue | undefined) {
  const tools = (Array.isArray(result?.tools) ? result.tools : result?.toolName || result?.tool_name || result?.name ? [result] : [])
    .flatMap(value => {
      const spec = record(value);
      const name = firstString(spec, 'name', 'toolName', 'tool_name');
      if (!name) return [];
      const params = record(spec?.parameters ?? spec?.inputSchema ?? spec?.input_schema);
      return [{ name, description: firstString(spec, 'description'), parameters: Object.keys(record(params?.properties) ?? {}) }];
    });
  const missing = stringList(result?.missing);
  const names = [...new Set([...['names', 'name', 'tool_names', 'toolNames', 'tool_name', 'toolName'].flatMap(k => stringList(input[k])),
    ...tools.map(t => t.name), ...missing])];
  return { names, tools, missing };
}

export function filePathOf(input: RecordValue) {
  return firstString(input, 'filePath', 'file_path', 'path', 'targetFile', 'TargetFile', 'Path');
}

export function toolDiff(raw: unknown, result: RecordValue | undefined) {
  const diff = firstString(result, 'diff', 'patch', 'unifiedDiff', 'unified_diff');
  if (diff) return diff;
  const text = firstString(result, 'output') ?? raw;
  return typeof text === 'string' && /^(?:diff --git |@@ -\d)/m.test(text) ? text : undefined;
}

// Relative line numbers describe the requested snippet, not verified file offsets.
export function requestedDiff(key: string, input: RecordValue, result?: RecordValue) {
  const before = key === 'edit' ? firstString(input, 'old_string', 'oldString') :
    firstString(result, 'oldContent', 'old_content') ?? (result?.created === true ? '' : undefined);
  const after = key === 'edit' ? firstString(input, 'new_string', 'newString') : firstString(input, 'content');
  if (before === undefined || after === undefined) return undefined;
  const lines = (s: string) => s === '' ? [] : s.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const left = lines(before), right = lines(after);
  return [`@@ -${left.length ? 1 : 0},${left.length} +${right.length ? 1 : 0},${right.length} @@`,
    ...left.map(l => '-' + l), ...right.map(l => '+' + l)].join('\n');
}

export function terminalReceipt(raw: unknown, result: RecordValue | undefined) {
  const code = result?.exit_code ?? result?.exitCode;
  const text = firstString(result, 'output', 'combined_output', 'combinedOutput') ??
    [firstString(result, 'stdout'), firstString(result, 'stderr')].filter(Boolean).join('\n');
  const output = text || (typeof raw === 'string' ? raw : '');
  const footer = /\[exit (-?\d+)(?:,\s*[^\]\n]+)?\]\s*$/.exec(output);
  return { output, exitCode: typeof code === 'number' ? code : footer ? Number(footer[1]) : undefined };
}

export function todoDetails(input: RecordValue, result?: RecordValue) {
  const rows = result?.todos ?? input.todos;
  return Array.isArray(rows) ? rows.flatMap(v => {
    const todo = record(v);
    const content = firstString(todo, 'content', 'title', 'text');
    return content ? [{ content, status: firstString(todo, 'status') ?? '' }] : [];
  }) : [];
}
