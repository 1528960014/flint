import { readBindings } from '../figure/bindings';
import { KiB, withinBytes } from '../scope';
import { asRecord, recordedWrite, type Row, type VisualHistoryItem } from './historyRecords';

const fileTypes: Readonly<Record<string, string>> = {
  json: 'application/json', csv: 'text/csv', tsv: 'text/tab-separated-values', md: 'text/markdown', txt: 'text/plain',
};

function sameArgs(left: unknown, right: unknown, depth = 0): boolean {
  if (left === right) return true;
  if (depth > 64 || !left || !right || typeof left !== 'object' || typeof right !== 'object' ||
      Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) &&
    sameArgs((left as Row)[key], (right as Row)[key], depth + 1));
}

/** The caller supplies only native, successful records BEFORE the producing
 * call (or producing final reply), already partitioned by host and subagent.
 * An unusable newer match is a tombstone, not permission to try an older value. */
export function recoverRecordedBindings(source: string, uri: string, earlier: readonly VisualHistoryItem[], checked?: Row): Row {
  const declarations = readBindings(source);
  if (!declarations) throw Error('无效的资源声明');
  const values: Row = Object.create(null);
  for (const [name, binding] of Object.entries(declarations)) {
    if (checked && Object.hasOwn(checked, name)) { values[name] = checked[name]; continue; }
    if (binding.type === 'json' || binding.type === 'image') continue;
    for (let i = earlier.length - 1; i >= 0; i--) {
      const item = earlier[i]!;
      if (binding.type === 'tool') {
        if (item.toolName !== binding.tool || !sameArgs(binding.arguments, item.toolCall?.input)) continue;
        const raw = JSON.stringify(item.toolResult?.result);
        if (typeof raw === 'string' && withinBytes(raw, 32 * KiB)) values[name] = {kind: 'json', value: JSON.parse(raw)};
      } else {
        const path = binding.type === 'library' ? 'openbitfun://current-session/artifacts/library/' + binding.libraryFileId :
          uri.slice(0, uri.lastIndexOf('/') + 1) + binding.path.slice(2);
        if (item.toolName !== 'Write' || asRecord(item.toolResult?.result)?.file_path !== path) continue;
        const text = recordedWrite(item, path, 256 * KiB);
        if (text !== undefined) {
          const file = path.slice(path.lastIndexOf('/') + 1), ext = file.split('.').pop()!;
          values[name] = {kind: 'file', value: {name: file, text, mimeType: Object.hasOwn(fileTypes, ext) ? fileTypes[ext] : 'application/octet-stream'}};
        }
      }
      break;
    }
  }
  return values;
}
