import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { VoiceDomain, VoiceVocabularyInput, VoiceVocabularySnapshot } from '@/domains/desktop-surfaces/voice/settings';
import { EmptyState } from '@/ui/feedback';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogTitle, AlertDialogTrigger, Button, Checkbox, Input,
} from '@/ui/primitives';

export interface SettingsVocabularyProps { sdk: VoiceDomain; workspacePath?: string | null }
type Operation = 'list' | 'add' | 'remove' | 'scan';
const errors = { list: '无法读取个人词库，请重试。', add: '未能确认添加，请检查词库后重试。',
  remove: '未能确认删除，请重试。', scan: '未能扫描当前工作区，请检查工作区是否可用。' };

export function SettingsVocabulary({ sdk, workspacePath }: SettingsVocabularyProps) {
  // A → B → A must retire both earlier previews, even if the SDK ignores abort.
  return <VocabularyEditor key={workspacePath ?? ''} sdk={sdk} workspacePath={workspacePath} />;
}

function VocabularyEditor({ sdk, workspacePath }: SettingsVocabularyProps) {
  const [vocabulary, setVocabulary] = useState<VoiceVocabularySnapshot | null>(null);
  const [term, setTerm] = useState('');
  const [aliases, setAliases] = useState('');
  const [candidates, setCandidates] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [removing, setRemoving] = useState('');
  const [busy, setBusy] = useState<Operation | null>('list');
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const flight = useRef<AbortController | null>(null);
  const termInput = useRef<HTMLInputElement>(null);
  const removeTrigger = useRef<HTMLButtonElement | null>(null);

  // Serialize receipts so an older list cannot overwrite an add/remove. Never
  // send a mutation from an async scan continuation: only a click can import.
  const run = useCallback(async <T,>(op: Operation, request: (signal: AbortSignal) => Promise<T>,
    accept: (result: T) => void) => {
    if (flight.current) return;
    const controller = new AbortController();
    flight.current = controller;
    setBusy(op);
    setNotice(null);
    try {
      const result = await request(controller.signal);
      if (!controller.signal.aborted) accept(result);
    } catch {
      if (!controller.signal.aborted) {
        if (op === 'remove') throw new Error(errors.remove); // handled inside the confirmation
        setNotice({ text: errors[op], error: true });
      }
    } finally {
      if (flight.current === controller) { flight.current = null; setBusy(null); }
    }
  }, []);
  const load = useCallback(() => run('list', signal => sdk.listVocabulary(signal), setVocabulary), [run, sdk]);
  useLayoutEffect(() => {
    setVocabulary(null);
    setTerm(''); setAliases(''); setCandidates([]); setSelected([]); setRemoving('');
    void load();
    return () => { flight.current?.abort(); flight.current = null; };
  }, [load]);

  const known = new Set(vocabulary?.terms.map(e => e.term.toLowerCase()));
  const preview = candidates.filter(t => !known.has(t.toLowerCase()));
  const toImport = preview.filter(t => selected.includes(t));
  const disabled = !!busy || !vocabulary;

  function add(entries: VoiceVocabularyInput[], manual: boolean) {
    if (disabled || !entries.length) return;
    void run('add', signal => sdk.addVocabulary(entries, signal), ({ vocabulary: actual, added, merged }) => {
      setVocabulary(actual);
      if (!added && !merged) {
        setNotice({ error: true, text: '未添加或合并任何术语，请检查词条和词库容量。' });
        return;
      }
      setNotice({ text: '已新增 ' + added + ' 个术语，合并 ' + merged + ' 个。' });
      if (manual) { setTerm(''); setAliases(''); }
      const saved = new Set(actual.terms.map(e => e.term.toLowerCase()));
      setCandidates(prev => prev.filter(t => !saved.has(t.toLowerCase())));
      setSelected(prev => prev.filter(t => !saved.has(t.toLowerCase())));
    });
  }
  function scan() {
    if (!workspacePath?.trim() || disabled) return;
    setCandidates([]); setSelected([]);
    void run('scan', signal => sdk.scanWorkspace(workspacePath, undefined, signal), result => {
      const seen = new Set(known);
      const next = result.map(t => t.trim()).filter(t => {
        const key = t.toLowerCase();
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      setCandidates(next);
      setNotice({ text: next.length ? '找到 ' + next.length + ' 个候选，尚未添加。' : '未找到新的候选术语。' });
    });
  }
  function remove() {
    return run('remove', signal => sdk.removeVocabulary(removing, signal), actual => {
      setVocabulary(actual);
      if (actual.terms.some(e => e.term === removing)) throw new Error(errors.remove);
      setNotice({ text: '已删除术语及其别名。' });
    });
  }

  return <section data-slot="voice-settings-vocabulary" aria-label="个人术语词库" className="grid min-w-0 gap-3">
    <h3 className="text-base font-semibold">个人术语词库{vocabulary && '（' + vocabulary.terms.length + ' / ' + vocabulary.maxTerms + '）'}</h3>
    {busy === 'list' && <p role="status" className="text-xs text-text-muted">正在读取词库…</p>}
    {!vocabulary && !busy && <Button size="sm" onClick={() => void load()}>重试读取词库</Button>}
    {vocabulary && <AlertDialog formatError={() => errors.remove}>
      {vocabulary.terms.length === 0 ? <EmptyState title="词库暂无术语" description="手动添加常用词及其别名，或从当前工作区挑选候选词。" /> :
        <ul aria-label="已保存的术语" className="grid gap-2">
          {vocabulary.terms.map(entry => <li key={entry.term} className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 break-words">
              <span className="text-sm font-medium">{entry.term}</span>
              {entry.aliases.length > 0 && <p className="text-xs text-text-muted">别名：{entry.aliases.join('、')}</p>}
            </div>
            <AlertDialogTrigger disabled={disabled} render={<Button size="sm" variant="ghost" />}
              aria-label={'删除 ' + entry.term} onClick={e => { removeTrigger.current = e.currentTarget; setRemoving(entry.term); }}>删除</AlertDialogTrigger>
          </li>)}
        </ul>}
      <AlertDialogContent className="grid gap-3 p-4"
        finalFocus={() => removeTrigger.current?.isConnected ? removeTrigger.current : termInput.current}>
        <AlertDialogTitle>删除术语？</AlertDialogTitle>
        <AlertDialogDescription>「{removing}」及其所有别名将从个人词库移除。</AlertDialogDescription>
        <div className="flex flex-wrap justify-end gap-2">
          <AlertDialogCancel>取消</AlertDialogCancel><AlertDialogAction onConfirm={remove}>确认删除</AlertDialogAction>
        </div>
      </AlertDialogContent>
    </AlertDialog>}
    <div className="grid gap-2">
      <label className="grid gap-1 text-sm">术语
        <Input ref={termInput} value={term} disabled={disabled} onChange={e => { setTerm(e.currentTarget.value); setNotice(null); }} />
      </label>
      <label className="grid gap-1 text-sm">别名（可选，以逗号或顿号分隔）
        <Input value={aliases} disabled={disabled} onChange={e => { setAliases(e.currentTarget.value); setNotice(null); }} />
      </label>
      <Button size="sm" className="justify-self-start" disabled={disabled || !term.trim()} onClick={() =>
        add([{ term: term.trim(), aliases: [...new Set(aliases.split(/[,，、/]/u).map(a => a.trim()).filter(Boolean))], source: 'manual' }], true)}>
        添加术语
      </Button>
    </div>
    <div className="grid gap-2">
      <p className="break-all text-xs text-text-muted">{workspacePath?.trim()
        ? '扫描工作区：' + workspacePath : '未选择可扫描的工作区；仍可手动添加术语。'}</p>
      <Button size="sm" className="justify-self-start" disabled={disabled || !workspacePath?.trim()} onClick={scan}>
        {busy === 'scan' ? '正在扫描…' : '扫描工作区候选'}
      </Button>
      {preview.length > 0 && <fieldset className="grid min-w-0 gap-2">
        <legend className="text-sm font-medium">选择要添加的工作区候选</legend>
        {preview.map(t => <label key={t} className="flex min-h-7 items-center gap-2 break-all text-sm">
          <Checkbox aria-label={t} checked={selected.includes(t)} disabled={disabled}
            onCheckedChange={checked => setSelected(prev => checked ? [...prev, t] : prev.filter(v => v !== t))} />{t}
        </label>)}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="primary" disabled={disabled || !toImport.length}
            onClick={() => add(toImport.map(term => ({ term, source: 'workspace' })), false)}>确认添加所选候选（{toImport.length}）</Button>
          <Button size="sm" variant="ghost" disabled={disabled} onClick={() => { setCandidates([]); setSelected([]); setNotice(null); }}>
            放弃候选
          </Button>
        </div>
      </fieldset>}
    </div>
    {notice && <p role={notice.error ? 'alert' : 'status'} className={notice.error ? 'text-xs text-danger' : 'text-xs text-text-muted'}>{notice.text}</p>}
  </section>;
}
