import { Box, Check, ChevronRight, KeyRound, Monitor, Network, Server } from 'lucide-react';
import { Badge, Button, Card, cn } from '@/ui/primitives';
import { EmptyState } from '@/ui/feedback';

export interface DirectoryProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: { type: string };
  container?: { name: string; local: boolean };
  wsl?: { distribution: string };
}

interface Props {
  profiles: readonly DirectoryProfile[];
  selectedId: string | null;
  disabled?: boolean;
  onSelect: (id: string) => void;
}
function destination(profile: DirectoryProfile) {
  if (profile.wsl) return profile.wsl.distribution;
  if (profile.container?.local) return profile.container.name;
  const address = (profile.username ? profile.username + '@' : '') + profile.host + ':' + profile.port;
  return profile.container ? address + ' › ' + profile.container.name : address;
}

export function ConnectionDirectory({ profiles, selectedId, disabled, onSelect }: Props) {
  if (profiles.length === 0) return <EmptyState title="还没有保存的连接"
    icon={<Server className="size-6" aria-hidden />} description="添加 SSH 主机，或从 SSH Config 导入一个别名。" />;
  return <ul data-slot="remote-connection-directory" aria-label="已保存的连接"
    className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,16rem),1fr))] gap-2">
    {profiles.map(profile => {
      const selected = selectedId === profile.id;
      const Icon = profile.wsl ? Monitor : profile.container ? Box : Network;
      return <li key={profile.id} className="min-w-0"><Card variant="outlined"
        className={cn('h-full', selected && 'border-accent')}>
        <Button variant="ghost" aria-pressed={selected} disabled={disabled} onClick={() => onSelect(profile.id)}
          aria-label={`管理连接 ${profile.name || profile.host}`}
          className="h-auto w-full items-start justify-start gap-3 whitespace-normal rounded-xl px-3 py-3 text-left">
          <span className="rounded-lg border border-border bg-canvas p-2"><Icon aria-hidden className="size-4" /></span>
          <span className="grid min-w-0 flex-1 gap-1">
            <span className="truncate text-sm font-semibold text-text">{profile.name || profile.host}</span>
            <span className="truncate font-mono text-xs text-text-muted" title={destination(profile)}>{destination(profile)}</span>
            <span className="flex flex-wrap items-center gap-1.5 text-xs"><Badge>{profile.wsl ? 'WSL' : profile.container ? 'Docker' : 'SSH'}</Badge>
              <KeyRound className="size-3" aria-hidden />{profile.authType.type}</span>
          </span>
          {selected ? <Check className="mt-1 size-4 text-accent" aria-hidden /> : <ChevronRight className="mt-1 size-4" aria-hidden />}
        </Button>
      </Card></li>;
    })}
  </ul>;
}
