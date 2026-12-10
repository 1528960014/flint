import { Activity, Check, CircleUserRound, Cpu, MessageSquare, NotebookPen, Settings2 } from 'lucide-react';
import { Avatar, AvatarImage, AvatarFallback, SurfaceGlowCard, Separator, Badge, Button } from '@/ui';
import { spaceThemeStyle } from '@/tokens';
import './assistant-card.css';
import { usableWorkspace, type AssistantSummary } from './assistantData';

interface Props {
  assistant: AssistantSummary;
  selected: boolean;
  busy: boolean;
  onSelect: () => void;
  onConfigure: () => void;
  onChat: () => void;
}

export function AssistantCard({ assistant, selected, busy, onSelect, onConfigure, onChat }: Props) {
  const { workspace, name, engine, specialties, tasks } = assistant;
  const avatar = workspace.identity?.avatar ?? workspace.avatar;
  // Custom photos are embedded data. Never load an arbitrary network/file URL from a persona.
  const photo = typeof avatar === 'string' && /^data:image\/(?:png|jpeg|webp);base64,[a-z\d+/=\s]+$/i.test(avatar) ? avatar : undefined;
  const emoji = workspace.identity?.emoji;
  const fallback = (typeof emoji === 'string' && emoji.trim()) || Array.from(name)[0];
  const usable = usableWorkspace(workspace);
  const running = tasks !== null && tasks.length > 0;
  const status = !usable ? '目录不可用' : !tasks ? '状态未知' : running ? '运行中' :
    workspace.status?.toLowerCase() === 'inactive' ? '未打开' : '空闲';
  return (
    <SurfaceGlowCard render={<article />} data-assistant-id={workspace.id} aria-label={name}
      style={spaceThemeStyle(workspace.id, workspace.metadata?.spaceColor)}
      data-selected={selected || undefined}
      className="flint-space assistant-space-card flex flex-col p-4">
      <header className="flex items-start gap-3">
        <Avatar size="lg" className="rounded-lg">
          {photo && <AvatarImage src={photo} />}
          <AvatarFallback>{fallback || <CircleUserRound size={20} strokeWidth={1.75} />}</AvatarFallback>
        </Avatar>
        <div className="min-w-0 flex-1">
          <h2 className="break-words text-section font-semibold">{name}</h2>
          <Badge className="mt-1" tone={!usable ? 'warning' : running ? 'success' : 'neutral'}>{status}</Badge>
        </div>
        <Button size="icon" variant="ghost" className="h-7 w-7" disabled={busy || !usable}
          title="配置助理" aria-label={`配置助理：${name}`} onClick={onConfigure}><Settings2 size={14} /></Button>
      </header>
      <div className="my-3 flex flex-wrap gap-2">
        <Badge className="max-w-full font-mono" icon={<Cpu />}>
          <span className="break-all">{engine}</span>
        </Badge>
        <span title="按任务计数，不重复计算同一任务的委派和工作器"
          className="inline-flex items-center gap-1 text-meta text-text-muted"><Activity size={13} />
          {tasks ? `运行中任务：${tasks.length}` : '任务数未知'}
        </span>
      </div>
      {workspace.description && <p className="mb-2 line-clamp-2 break-words text-xs leading-relaxed text-text-muted">{workspace.description}</p>}
      {specialties.length > 0 ? <ul aria-label="专长" className="mb-3 flex flex-wrap gap-1">
        {specialties.map(value => <li key={value}><Badge className="break-words">#{value}</Badge></li>)}
      </ul> : <p className="mb-3 text-meta text-text-muted">{tasks ? '未设置专长' : '专长暂不可用'}</p>}
      <Separator className="mt-auto mb-2" />
      <footer className="flex flex-wrap gap-2">
        <Button size="sm" aria-pressed={selected} disabled={busy || !usable} onClick={onSelect}>
          <NotebookPen size={14} />人格文件{selected && <Check aria-hidden size={14} />}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy || !usable} onClick={onChat}>
          <MessageSquare size={13} />打开对话
        </Button>
      </footer>
    </SurfaceGlowCard>
  );
}
