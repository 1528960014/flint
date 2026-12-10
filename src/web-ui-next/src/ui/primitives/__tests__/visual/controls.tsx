import '@/tokens/tailwind.css';
import { BUILTIN_SKINS } from '@/tokens/skin/builtinSkins';
import { projectSkinToDocument } from '@/tokens/skin/skinProjector';
import { RotateCw } from 'lucide-react';
import { useState, type AriaAttributes, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import * as U from '@/ui';

// The baseline runs against a byte copy of the incoming worktree. Only use
// APIs which existed there; do not draw replacement effects in this fixture.
const before = new URLSearchParams(location.search).has('before');
const long = '研究资料 / field-notes/archive/2026/observatory-without-spaces/report-v12.md';
const failure = '无法保存。请检查路径后重试。';
const noop = () => {};
const parts = ['hover', 'press', 'focus', 'disabled', 'loading', 'empty', 'error', 'long'];
type Attrs = Pick<AriaAttributes, 'aria-invalid' | 'aria-busy' | 'aria-describedby'>;

export function Sample({ name, column }: { name: string; column: string }) {
  const off = column === 'disabled', busy = column === 'loading', empty = column === 'empty';
  const err = column === 'error', wide = column === 'long';
  const text = wide ? long : '观测笔记';
  const pending = before ? { disabled: busy || off } : { loading: busy, disabled: off };
  const action = <U.Button size="sm" {...pending}>{err ? '重试' : '打开'}</U.Button>;
  const error = <U.ErrorCard title="笔记未载入" detail={failure} action={action} />;
  const none = <U.EmptyState title="没有匹配的笔记" description="更换关键词，或清除筛选条件。" action={action} />;
  const field = (child: (attrs: Attrs) => ReactNode, indicator = true) => !before
    ? <U.FieldFeedback loading={indicator ? busy : undefined} loadingLabel="正在写入" error={err ? failure : undefined}>{child}</U.FieldFeedback>
    : <div>{child({ 'aria-invalid': err || undefined, 'aria-describedby': err ? 'err' : undefined, 'aria-busy': busy || undefined })}
      {err && <p id="err" className="text-xs text-danger">{failure}</p>}</div>;
  const label = (node: ReactNode) => <label className="flex min-w-0 items-start gap-2 text-sm">{node}<span>{text}</span></label>;
  const region = err ? error : empty ? none : busy ? <U.Skeleton className="h-10 w-full" /> : action;
  switch (name) {
    case 'Button': return err ? error : empty ? <U.Button size="icon" aria-label="刷新"><RotateCw size={16} /></U.Button> :
      <U.Button variant="primary" {...pending} className="max-w-full">{text}</U.Button>;
    case 'Input': case 'Textarea': {
      const Field = name === 'Input' ? U.Input : U.Textarea;
      return field(attrs => <Field {...attrs} disabled={off} defaultValue={empty ? '' : text} placeholder="输入笔记名称" aria-label="名称" />);
    }
    case 'Checkbox': return field(attrs => label(<U.Checkbox {...attrs} defaultChecked={!empty} disabled={off || busy} />));
    case 'Switch': return field(attrs => label(<U.Switch {...attrs} defaultChecked={!empty} disabled={off || busy} />));
    case 'Slider': return field(attrs => <div className="w-full min-w-0">
      <p className="mb-1 text-xs text-text-muted [overflow-wrap:anywhere]">{wide ? long : '缓存时长 · 秒'}</p>
      <U.Slider {...attrs} disabled={off || busy} defaultValue={35} ariaLabel="缓存时长" aria-valuetext="35 秒" /></div>);
    case 'Select': return field(attrs => <U.Select {...attrs} ariaLabel="笔记" options={empty ? [] : [{ label: text, value: 'note' }]}
      {...pending} defaultValue={empty ? undefined : 'note'} className="w-full" />, false);
    case 'NativeSelect': return field(attrs => <U.NativeSelect {...attrs} aria-label="笔记" disabled={off || busy} defaultValue="note">
      {empty ? null : <optgroup label="项目"><option value="note">{text}</option></optgroup>}</U.NativeSelect>);
    case 'Command': {
      const entries = empty || err ? [] : [{ id: 'note', label: text, disabled: off || busy }];
      return <U.Command items={entries} defaultQuery={empty ? '无匹配' : ''} onExecute={noop}><U.CommandInput aria-label="查找" placeholder="查找命令" />
        <U.CommandEmpty>{err ? failure : '未找到命令，试试其他关键词。'}</U.CommandEmpty>
        {busy && <p role="status" className="text-xs text-text-muted">正在搜索…</p>}
        <U.CommandList>{item => <U.CommandItem entry={item} key={item.id} />}</U.CommandList></U.Command>;
    }
    case 'Badge': return <U.Badge tone={err ? 'danger' : 'neutral'}>{empty ? '' : err ? '未同步' : busy ? '同步中' : text}</U.Badge>;
    case 'Kbd': return <U.Kbd>{empty ? '' : wide ? 'Ctrl + Shift + Alt + Enter' : '⌘ K'}</U.Kbd>;
    case 'Avatar': return <U.Avatar label={text} size="lg">{(busy || err) && <U.AvatarImage src={busy ? '/fixture-pending-image' : 'data:image/png;base64,AA=='} />}
      <U.AvatarFallback>{wide ? text : '研'}</U.AvatarFallback></U.Avatar>;
    case 'Progress': return err ? error : empty ? null : <U.Progress value={busy ? null : 35}>
      <U.ProgressLabel>{wide ? long : '索引进度'}</U.ProgressLabel><U.ProgressTrack><U.ProgressIndicator /></U.ProgressTrack></U.Progress>;
    case 'Separator': return <><p>资料</p><U.Separator className="my-2" decorative={false} /><p>记录</p></>;
    case 'Card': return <U.Card variant="outlined"><U.CardHeader><U.CardTitle>{text}</U.CardTitle></U.CardHeader>
      <U.CardContent>{region}</U.CardContent></U.Card>;
    case 'Table': return <U.Table viewportProps={{ 'aria-label': '索引列表', tabIndex: wide ? 0 : undefined }}>
      <U.TableCaption>工作区笔记</U.TableCaption><U.TableHeader><U.TableRow><U.TableHead scope="col">名称</U.TableHead>
        <U.TableHead scope="col">操作</U.TableHead></U.TableRow></U.TableHeader>
      <U.TableBody><U.TableRow>{err || empty || busy ? <U.TableCell colSpan={2}>{err ? failure : busy ? '正在读取…' : '没有匹配行'}</U.TableCell> :
        <><U.TableCell>{text}</U.TableCell><U.TableCell>{action}</U.TableCell></>}</U.TableRow></U.TableBody></U.Table>;
    case 'ScrollArea': return <U.ScrollArea className="h-24" viewportProps={{ 'aria-label': '记录' }}>
      {empty || err || busy ? region : Array.from({ length: 12 }, (_, i) => <p key={i}>{i + 1} · {text}</p>)}</U.ScrollArea>;
    case 'Skeleton': return before ? busy ? <U.Skeleton className="h-10" /> : <p>{text}</p> :
      <U.Skeleton loading={busy}><p className="min-h-10 [overflow-wrap:anywhere]">{text}</p></U.Skeleton>;
    case 'EmptyState': return <U.EmptyState title={wide ? long : empty ? '工作区暂无笔记' : '没有匹配项'}
      description={empty ? '新建笔记以开始记录。' : '试试更短的关键词。'} action={action} />;
    case 'ErrorCard': return <U.ErrorCard title="无法读取笔记" detail={wide ? long : failure} action={action} />;
    case 'ConnectionBanner': return <U.ConnectionBanner state={busy || off ? 'recovering' : 'disconnected'} detail={wide ? long : '请检查本地服务。'} onRetry={noop} />;
    case 'SidebarFrame': return <div className="h-36"><U.SidebarFrame header={<strong>笔记</strong>} footer={action}>
      {wide ? text : region}</U.SidebarFrame></div>;
    case 'SplitPane': return <div className="h-36"><U.SplitPane primary={<div className="p-1">{action}</div>} secondaryVisible secondaryWidth={140}
      secondary={<div className="overflow-auto p-1">{wide ? text : region}</div>} /></div>;
    case 'ModalShell': return <U.ModalShell open onOpenChange={noop} sidebar={<span>偏好设置</span>}>
      <U.DialogTitle>{wide ? text : '笔记设置'}</U.DialogTitle>{region}</U.ModalShell>;
    default: throw Error(name);
  }
}

export function Bench() {
  const [busy, setBusy] = useState(false), [commits, commit] = useState(0);
  const [writes, write] = useState(0), [shortcut, invoke] = useState(0), [submit, submitted] = useState(0);
  const body = <p className="flex h-10 items-center px-2">观测站 · 记录已就绪</p>;
  return <main className="mx-auto grid max-w-xl gap-4 rounded-xl border border-border bg-surface p-6 text-sm text-text">
    <h1 className="text-base font-semibold">笔记设置</h1>
    <form className="grid gap-2" onSubmit={e => { e.preventDefault(); submitted(n => n + 1); }}
      onKeyDown={e => { if (e.ctrlKey && e.key === 'k') invoke(n => n + 1); }}>
      <U.Input aria-label="项目名" placeholder="项目名" defaultValue="记录" />
      <U.Textarea aria-label="草稿" rows={2} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submitted(n => n + 1); } }} />
      <button hidden type="submit">提交</button>
    </form>
    <div className="flex items-center gap-4"><U.Checkbox aria-label="记录时间" /><U.Switch ariaLabel="自动同步" /></div>
    <U.Slider ariaLabel="缓存上限" defaultValue={30} onValueCommitted={() => commit(n => n + 1)} />
    <div className="flex gap-2"><U.Button data-testid="save" variant="primary" disabled={busy} {...(!before && { loading: busy })}
      onClick={() => { write(n => n + 1); setBusy(true); }}>保存设置</U.Button>
      <U.Button data-testid="resolve" onClick={() => setBusy(false)}>完成读取</U.Button></div>
    <div data-testid="reserved">{before ? busy ? <U.Skeleton className="h-10" /> : body : <U.Skeleton loading={busy}>{body}</U.Skeleton>}</div>
    <output data-testid="out" data-commits={commits} data-writes={writes} data-shortcuts={shortcut} data-submits={submit}>
      {busy ? '正在保存' : '可以编辑'}
    </output>
  </main>;
}

const root = createRoot(document.getElementById('fixture')!);
function show(name: string, column = 'hover') {
  flushSync(() => root.render(name === 'bench' ? <Bench key="bench" /> :
    <main key={name + column} data-sample={name} data-column={column}
      className="mx-auto grid h-screen max-w-sm content-center bg-canvas px-4 text-sm text-text">
      <div className="min-w-0">{parts.includes(column) && <Sample name={name} column={column} />}</div>
    </main>));
}

Object.assign(window, { laneShow: show, laneSkin: (id: string, mode: 'light' | 'dark') => projectSkinToDocument(BUILTIN_SKINS[id]!, mode) });
projectSkinToDocument(BUILTIN_SKINS['flint-paper']!, 'light');
show('bench');
