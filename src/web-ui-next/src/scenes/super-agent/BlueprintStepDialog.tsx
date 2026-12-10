import { useState, type FormEvent } from 'react';
import type { DispatchTarget } from './dispatchTargets';
import { Button, Dialog, DialogContent, DialogDescription, DialogTitle, Input } from '@/ui';
import { Choice, Field } from './SceneFields';
import { useSceneAction } from './useSceneRequest';
import type { DraftStep } from './blueprintApi';

export function BlueprintStepDialog({ draftTitle, profiles, onSave, onClose }: {
  draftTitle?: string; profiles: readonly DispatchTarget[];
  onSave: (title: string, step: DraftStep) => Promise<void>; onClose: () => void;
}) {
  const [title, setTitle] = useState(draftTitle ?? '');
  const [stepTitle, setStepTitle] = useState('');
  const [assistant, setAssistant] = useState(profiles[0]?.assistantId ?? '');
  const [done, setDone] = useState('');
  const action = useSceneAction();
  const valid = title.trim() && stepTitle.trim() && profiles.some(p => p.assistantId === assistant);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    void action.run(async () => {
      await onSave(title.trim(), { id: 'step_' + crypto.randomUUID(), leadAssistantId: assistant,
        title: stepTitle.trim(), summary: '', doneMeans: done.trim() || undefined, dependsOnStepIds: [] });
      onClose();
    });
  };
  return <Dialog open onOpenChange={v => { if (!v && !action.busy) onClose(); }} canClose={() => !action.busy}>
    <DialogContent className="overflow-y-auto p-5">
      <form onSubmit={submit} className="space-y-3">
        <DialogTitle>{draftTitle ? '添加蓝图步骤' : '新建工作流蓝图'}</DialogTitle>
        <DialogDescription>蓝图仅保存计划，连好依赖后再启动。</DialogDescription>
        {!draftTitle && <Field label="蓝图名称"><Input required value={title} onChange={e => setTitle(e.target.value)} /></Field>}
        <Field label="步骤标题"><Input required value={stepTitle} onChange={e => setStepTitle(e.target.value)} /></Field>
        <Field label="负责助理"><Choice value={assistant} onChange={e => setAssistant(e.target.value)}>{profiles.map(p => <option key={p.assistantId} value={p.assistantId}>{p.displayName}</option>)}</Choice></Field>
        <Field label="步骤验收标准"><Input value={done} onChange={e => setDone(e.target.value)} /></Field>
        {action.error && <p role="alert" className="text-sm text-text">{action.error}</p>}
        <div className="flex justify-end gap-2"><Button disabled={action.busy} onClick={onClose}>取消</Button><Button type="submit" variant="primary" disabled={!valid || action.busy}>保存步骤</Button></div>
      </form>
    </DialogContent>
  </Dialog>;
}
