import { Card, Progress } from '@/ui';
import { Check, Circle, Minus, Timer } from 'lucide-react';
import type { NormalizedChatItem } from '@/domains/contracts/chat';
import { CodeBlock, UnifiedDiffViewer } from '@/ui/markdown';
import {
  effectiveTool, filePathOf, firstString, record, requestedDiff, specDetails, terminalReceipt, todoDetails,
} from './toolPresentation';

function Output({ value }: { value: unknown }) {
  if (value === undefined || value === null || value === '') return null;
  return <pre className="m-0 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-code-bg p-2 font-mono text-xs text-text">
    {typeof value === 'string' ? value : JSON.stringify(value, null, 2)}
  </pre>;
}

export function ToolDetails({ item, tool, result, diff }: {
  item: NormalizedChatItem; tool: ReturnType<typeof effectiveTool>;
  result?: Record<string, unknown>; diff?: string;
}) {
  const { key, input } = tool;
  const output = result?.output ?? item.toolOutput;
  if (key === 'execcommand' || key === 'exec_command' || key === 'bash') {
    const terminal = terminalReceipt(item.toolOutput, result);
    return <>
      <div className="flex items-center justify-between gap-2 text-text-muted">
        <span>Terminal · {firstString(input, 'workdir', 'cwd') ?? firstString(result, 'workdir') ?? '工作区'}</span>
        {terminal.exitCode !== undefined && <span className={terminal.exitCode === 0 ? 'text-success' : 'text-danger'}>exit {terminal.exitCode}</span>}
      </div>
      <Output value={firstString(input, 'command', 'cmd')} />
      <Output value={terminal.output || output} />
    </>;
  }
  if (key === 'runcode') return <>
    <CodeBlock language="ts" code={firstString(input, 'code') ?? ''} />
    <Output value={output} />
  </>;
  if (key === 'gettoolspec') {
    const specs = specDetails(input, result);
    return <>
      {specs.names.length > 0 && <p className="break-words font-mono">查询工具：{specs.names.join(' · ')}</p>}
      {specs.tools.map(spec => <div key={spec.name} className="border-l-2 border-accent/50 pl-2">
        <strong className="font-mono">{spec.name}</strong>
        {spec.description && <p>{spec.description}</p>}
        {spec.parameters.length > 0 && <p className="font-mono text-accent">{spec.parameters.join(' · ')}</p>}
      </div>)}
      {specs.missing.length > 0 && <p className="text-warning">未找到：{specs.missing.join('、')}</p>}
      {!specs.tools.length && !specs.missing.length && <Output value={output ?? specs.names.join(' · ')} />}
    </>;
  }
  if (key === 'edit' || key === 'write' || diff) {
    const patch = diff ?? requestedDiff(key, input, result);
    const content = firstString(input, 'content');
    const path = filePathOf(input);
    return <>
      {patch ? <>
        <p className="text-text-muted">{diff ? '执行回执 · Unified Diff' : '请求变更 · 片段内行号'}</p>
        <Card variant="outlined" className="max-h-80 overflow-auto border-code-border"><UnifiedDiffViewer filePath={path} diffText={patch} /></Card>
      </> : content !== undefined ? <>
        <p className="text-text-muted">写入内容（未返回原文或 Diff）</p>
        <CodeBlock language={path?.split('.').at(-1)} code={content} />
      </> : <Output value={input} />}
      {(!diff || item.status === 'failed') && <Output value={output} />}
    </>;
  }
  if (key === 'todowrite') {
    const todos = todoDetails(input, result);
    const done = todos.filter(t => t.status === 'completed').length;
    return <>
      <div className="flex items-center gap-2">任务进度 {done}/{todos.length}
        {!!todos.length && <Progress className="w-20" aria-label="待办完成数" value={done} max={todos.length} />}
      </div>
      <ul className="space-y-1">{todos.map((t, index) => {
        const Icon = t.status === 'completed' ? Check : t.status === 'in_progress' ? Timer : t.status === 'cancelled' ? Minus : Circle;
        return <li key={index} className="flex items-center gap-2"><Icon aria-label={t.status} className="size-3.5" />{t.content}</li>;
      })}</ul>
      {(!todos.length || item.status === 'failed') && <Output value={output} />}
    </>;
  }
  if (['subagent', 'agentspawn', 'agentwait', 'spawn_agent'].includes(key)) {
    const task = firstString(input, 'task', 'description', 'message', 'prompt');
    const progress = record(result?.progress);
    const percent = progress?.percentage ?? result?.percentage ?? result?.progress;
    const state = firstString(result, 'status', 'state') ?? firstString(progress, 'phase');
    const agent = firstString(result, 'subagent', 'agentName') ?? firstString(input, 'agent', 'subagent_type');
    const calls = result?.tool_calls ?? result?.toolCalls;
    const summary = firstString(result, 'summary', 'report');
    return <>
      {agent && <strong>{agent}</strong>}
      {task && <p>{task}</p>}
      <div className="flex flex-wrap gap-2 text-text-muted">
        <span>调用：{item.status}</span>{state && <span>子代理：{state}</span>}
        {typeof calls === 'number' && <span>工具调用 {calls} 次</span>}
        {typeof progress?.roundIndex === 'number' && <span>轮次 {progress.roundIndex}</span>}
        {typeof percent === 'number' && <Progress className="w-20 self-center" aria-label="子代理进度" max={100} value={percent} />}
      </div>
      {item.text && <p role="status">{item.text}</p>}
      <Output value={summary ?? (state ? firstString(result, 'task_id', 'child_session_id') : output)} />
    </>;
  }
  return <><Output value={item.toolInput} /><Output value={output} /></>;
}
