import { useEffect, useRef, useState } from 'react';
import { Card, NativeSelect, Button, Input, Switch, Skeleton } from '@/ui';
import { useSectionDirty } from './useSectionDirty';
import { yesNo, type Preference } from './preferences';

type Values = Record<string, string>;
export function PreferenceForm({ title, section, fields }: {
  title: string; section: string; fields: readonly Preference[];
}) {
  const [base, setBase] = useState<Values>({});
  const [changes, setChanges] = useState<Values>({});
  const [faults, setFaults] = useState<Values>({});
  const [revision, retry] = useState(0);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [saveError, setSaveError] = useState('');
  const lock = useRef(false);
  const dirty = Object.keys(changes).length > 0;
  useSectionDirty(section, dirty);
  useSectionDirty(section + ':saving', saving);
  useEffect(() => {
    const ctrl = new AbortController();
    setBase({}); setFaults({});
    for (const field of fields) {
      void field.read(ctrl.signal).then(v => {
        if (!ctrl.signal.aborted) setBase(old => ({ ...old, [field.id]: v }));
      }).catch(err => {
        if (!ctrl.signal.aborted) setFaults(old => ({ ...old, [field.id]: String(err) }));
      });
    }
    return () => ctrl.abort();
  }, [fields, revision]);

  const change = (id: string, value: string) => {
    setChanges(old => {
      const next = { ...old, [id]: value };
      if (value === base[id]) delete next[id];
      return next;
    });
    setNotice(''); setSaveError('');
  };
  const save = async () => {
    if (lock.current) return;
    lock.current = true;
    setSaving(true); setSaveError(''); setNotice('');
    try {
      const changed = fields.flatMap(field => {
        const value = changes[field.id];
        return value === undefined ? [] : [{ field, value }];
      });
      for (const {field, value} of changed) field.validate?.(value);
      for (const { field: f, value: next } of changed) {
        await f.save(next);
        if (await f.read() !== next) throw new Error(f.label + '：未收到一致的配置回读');
        // Keep unconfirmed edits dirty even if an earlier field was committed.
        setBase(old => ({ ...old, [f.id]: next }));
        setChanges(old => { const copy = { ...old }; delete copy[f.id]; return copy; });
      }
      setNotice('已保存到flint-daemon');
    } catch (err) { setSaveError(String(err)); }
    finally { lock.current = false; setSaving(false); }
  };
  return <Card render={<section />} variant="outlined" className="space-y-3 p-4">
    <h3 className="text-sm font-semibold">{title}</h3>
    {fields.map(f => {
      const value = changes[f.id] ?? base[f.id];
      return <label key={f.id} className="flex flex-col gap-2 border-t-[length:var(--flint-hairline)] border-border pt-3 text-sm sm:flex-row sm:items-center sm:justify-between">
        <span className="min-w-0 flex-1">{f.label}{f.help && <small className="mt-0.5 block max-w-md text-xs text-text-muted">{f.help}</small>}</span>
        {faults[f.id] ? <span role="alert" className="text-xs text-danger">{faults[f.id]}</span> :
          value === undefined ? <span role="status" className="flex items-center gap-2 text-label text-text-muted">读取中<Skeleton className="h-6 w-12" /></span> :
          f.options === yesNo && (value === 'true' || value === 'false') ? <Switch ariaLabel={f.label}
            disabled={saving} checked={value === 'true'} onCheckedChange={next => change(f.id, String(next))} /> :
          f.options ? <NativeSelect aria-label={f.label} className="w-full text-xs sm:w-48 sm:shrink-0"
            disabled={saving} value={value} onChange={e => change(f.id, e.target.value)}>
            {!f.options.some(([id]) => id === value) && <option value={value}>当前：{value || '未设置'}</option>}
            {f.options.map(([id,label]) => <option key={id} value={id}>{label}</option>)}
          </NativeSelect> : <Input aria-label={f.label} className="w-full sm:w-48 sm:shrink-0" value={value} disabled={saving}
            onChange={e => change(f.id, e.target.value)} />}
      </label>;
    })}
    {saveError && <p role="alert" className="text-xs text-danger">{saveError}</p>}
    {notice && <p role="status" className="text-xs text-success">{notice}</p>}
    <div className="flex flex-wrap items-center justify-end gap-2">
      {Object.keys(faults).length > 0 && <Button size="sm" variant="ghost" disabled={saving} onClick={() => retry(n => n+1)}>重新读取</Button>}
      {dirty && <><span className="mr-auto text-xs text-warning">有未保存更改</span>
        <Button size="sm" variant="ghost" disabled={saving} onClick={() => { setChanges({}); setSaveError(''); }}>放弃更改</Button></>}
      <Button size="sm" disabled={!dirty || saving} onClick={() => void save()}>{saving ? '正在保存…' : '保存'}</Button>
    </div>
  </Card>;
}
