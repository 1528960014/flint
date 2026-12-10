import type { Tone } from '@/ui';
import type { MissionStatus } from '@/domains/stores/orchestrationStore';

export const statusLabel: Record<MissionStatus | 'draft', string> = {
  planned: '排队中', needs_approval: '待审批', running: '运行中', completed: '已完成',
  failed: '失败', cancelled: '已取消', interrupted: '已中断', draft: '草稿步骤',
};

export const statusTone = {
  needs_approval: 'warning', planned: 'info', running: 'accent', completed: 'success',
  failed: 'danger', cancelled: 'neutral', interrupted: 'warning', draft: 'info',
} satisfies Record<MissionStatus | 'draft', Tone>;
export const canCancel = (s: MissionStatus) => s === 'planned' || s === 'running' || s === 'interrupted';
export const canRetry = (s: MissionStatus) => s === 'interrupted' || s === 'failed' || s === 'cancelled';
export const canUseUpstream = (s: MissionStatus) => s !== 'failed' && s !== 'cancelled';
