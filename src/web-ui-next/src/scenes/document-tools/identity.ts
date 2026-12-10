// Key document-bound effects by ownership, not just a spelling shared by two hosts.
let sequence = 0;
const keys = new WeakMap<object, number>();
export function objectKey(obj: object) {
  let n = keys.get(obj);
  if (!n) keys.set(obj, n = ++sequence);
  return n;
}
