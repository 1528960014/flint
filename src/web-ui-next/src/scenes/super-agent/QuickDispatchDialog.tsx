import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Send } from 'lucide-react';
import type {
  AssistantProfileView,
  DispatchMissionInput,
  SessionReusePolicy,
} from '@/domains/stores/orchestrationStore';
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Input,
  Select,
} from '@/ui';

export interface QuickDispatchDialogProps {
  open: boolean;
  initialAssistantId?: string | null;
  profiles: readonly AssistantProfileView[];
  workspaceId?: string | null;
  workspacePath?: string | null;
  onOpenChange: (open: boolean) => void;
  onSubmit: (input: DispatchMissionInput) => Promise<void>;
}

const SESSION_POLICY_OPTIONS = [
  { value: 'auto', label: '自动匹配历史会话 (auto)' },
  { value: 'reuse', label: '强制复用已有会话 (reuse)' },
  { value: 'new', label: '开启全新独立窗口 (new)' },
] as const;

const MISSION_KIND_OPTIONS = [
  { value: 'solo', label: '单兵任务 (solo)' },
  { value: 'squad', label: '小队协同 (squad)' },
] as const;

export function QuickDispatchDialog({
  open,
  initialAssistantId,
  profiles,
  workspaceId,
  workspacePath,
  onOpenChange,
  onSubmit,
}: QuickDispatchDialogProps) {
  const assistantOptions = useMemo(() => {
    if (profiles.length === 0) {
      return [{ value: 'coder', label: '默认执行助理 (coder)' }];
    }
    return profiles.map(p => ({
      value: p.assistantId,
      label: `${p.displayName} (${p.status === 'busy' ? '执行中' : '空闲'})`,
    }));
  }, [profiles]);

  const [leadAssistantId, setLeadAssistantId] = useState(
    initialAssistantId ?? assistantOptions[0]?.value ?? 'coder',
  );
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [doneMeans, setDoneMeans] = useState('');
  const [kind, setKind] = useState<'solo' | 'squad'>('solo');
  const [sessionPolicy, setSessionPolicy] = useState<SessionReusePolicy>('auto');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setLeadAssistantId(initialAssistantId || assistantOptions[0]?.value || 'coder');
    setError(null);
  }, [open, initialAssistantId, assistantOptions]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setError('请填写任务标题');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit({
        leadAssistantId,
        title: title.trim(),
        summary: summary.trim() || undefined,
        doneMeans: doneMeans.trim() || undefined,
        kind,
        sessionPolicy,
        workspacePath: workspacePath ?? undefined,
        projectWorkspaceId: workspaceId ?? undefined,
      });
      setTitle('');
      setSummary('');
      setDoneMeans('');
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="p-5">
        <form onSubmit={e => void handleSubmit(e)} className="space-y-4">
          <div className="space-y-1">
            <DialogTitle>快捷派单</DialogTitle>
            <DialogDescription>
              向目标 L1 助理派发任务，并指定验收标准与会话复用策略。
            </DialogDescription>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label className="block text-xs font-medium text-text">目标助理</label>
              <Select
                ariaLabel="选择目标助理"
                value={leadAssistantId}
                onValueChange={setLeadAssistantId}
                options={assistantOptions}
                className="w-full"
              />
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-text">任务编排模式</label>
              <Select
                ariaLabel="选择任务编排模式"
                value={kind}
                onValueChange={v => setKind(v === 'squad' ? 'squad' : 'solo')}
                options={MISSION_KIND_OPTIONS}
                className="w-full"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="dispatch-title" className="block text-xs font-medium text-text">
              任务标题
            </label>
            <Input
              id="dispatch-title"
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder="例如：补充 Phase 3B 场景注册与冒烟验证"
              invalid={Boolean(error && !title.trim())}
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="dispatch-done-means" className="block text-xs font-medium text-text">
              完成标准 (Done Means)
            </label>
            <Input
              id="dispatch-done-means"
              value={doneMeans}
              onChange={e => setDoneMeans(e.target.value)}
              placeholder="例如：type-check / lint / vitest 全绿，零告警"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="dispatch-summary" className="block text-xs font-medium text-text">
              补充上下文（可选）
            </label>
            <Input
              id="dispatch-summary"
              value={summary}
              onChange={e => setSummary(e.target.value)}
              placeholder="简述目标路径、约束或前置依赖…"
            />
          </div>

          <div className="space-y-1">
            <label className="block text-xs font-medium text-text">会话复用策略</label>
            <Select
              ariaLabel="选择会话复用策略"
              value={sessionPolicy}
              onValueChange={v => setSessionPolicy(v as SessionReusePolicy)}
              options={SESSION_POLICY_OPTIONS}
              className="w-full"
            />
          </div>

          {error ? <p className="text-xs text-danger">{error}</p> : null}

          <div className="flex items-center justify-end gap-2 pt-1">
            <DialogClose render={<Button size="sm" variant="ghost">取消</Button>} />
            <Button size="sm" variant="primary" type="submit" disabled={submitting}>
              <Send className="h-3.5 w-3.5" />
              {submitting ? '派发中…' : '确认派发'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
