import { MonitorSmartphone, Network, Server } from 'lucide-react';
import { useCallback, useLayoutEffect, useState, useSyncExternalStore, type ComponentProps } from 'react';
import { peerDevices } from '@/domains/remote-workspaces/peerSurface';
import type { SurfaceRef } from '@/domains/remote-workspaces/peerTypes';
import { Badge, Button, Tabs, TabsList, TabsPanel, TabsTrigger, cn } from '@/ui/primitives';
import { EmptyState } from '@/ui/feedback';
import { ConnectionsPanel, type ConnectionsPanelProps } from './ConnectionsPanel';
import { RemoteDevicesPanel } from './RemoteDevicesPanel';

export interface RemoteWorkspacesSceneProps extends ConnectionsPanelProps {
  defaultTab?: 'ssh' | 'devices';
  /** Pass the active scope from the workbench. Never issue controller-local SSH RPCs on behalf of a peer. */
  surface?: SurfaceRef;
  epoch?: number;
  isActive?: boolean;
  devicePanelProps?: ComponentProps<typeof RemoteDevicesPanel>;
  className?: string;
}

export function RemoteWorkspacesScene({ defaultTab = 'ssh', surface, epoch, isActive = true,
  devicePanelProps, className, ...connections }: RemoteWorkspacesSceneProps) {
  const [tab, setTab] = useState(defaultTab);
  const manager = devicePanelProps?.devices ?? peerDevices;
  const readScope = useCallback(() => manager.getSnapshot().active, [manager]);
  // Observe an existing attachment without starting account/relay work on the SSH tab.
  const active = useSyncExternalStore(manager.subscribe, readScope);
  const readIntent = useCallback(() => manager.getSnapshot().controlIntent, [manager]);
  const intent = useSyncExternalStore(manager.subscribe, readIntent);
  // The devices tab owns the initial account read. Retain an explicitly selected
  // peer across tab switches; merely viewing local SSH must never start the relay.
  useLayoutEffect(() => {
    if (isActive && intent === 'peer') return manager.start();
  }, [isActive, intent, manager]);
  const peer = surface?.control.kind === 'peer' ? surface.control : active.control.kind === 'peer' ? active.control : null;
  return <section data-scene="remote-workspaces" data-slot="remote-workspaces-scene" aria-label="远程工作区"
    className={cn('h-full min-h-0 min-w-0 overflow-auto bg-canvas text-text', className)}>
    <div className="mx-auto flex max-w-5xl flex-col gap-5 p-4 md:p-6">
      <header className="space-y-2">
        <p className="flex items-center gap-2 font-mono text-xs text-accent">
          <Network aria-hidden className="size-3.5" /> REMOTE WORKSPACES
        </p>
        <h1 className="text-xl font-semibold">远程工作区</h1>
        <p className="max-w-prose text-sm text-text-muted">连接开发主机，或从已授权的设备查看工作区与会话。</p>
      </header>
      <Tabs value={tab} onValueChange={v => { if (v === 'ssh' || v === 'devices') setTab(v); }}>
        <TabsList aria-label="远程工作区工具">
          <TabsTrigger value="ssh" className="inline-flex items-center gap-2"><Server aria-hidden className="size-3.5" />SSH 工作区</TabsTrigger>
          <TabsTrigger value="devices" className="inline-flex items-center gap-2"><MonitorSmartphone aria-hidden className="size-3.5" />设备与手机</TabsTrigger>
        </TabsList>
        <TabsPanel value="ssh" className="mt-4">
          {isActive && tab === 'ssh' && (peer || intent === 'peer'
            ? <EmptyState title={peer ? '当前控制面属于另一台设备' : '所选设备尚无可用的控制连接'}
                description="不会将对端工作区映射为本机路径。要管理本机发起的 SSH 连接，请先返回本机。"
                action={<div className="flex flex-wrap items-center justify-center gap-2">
                  {peer && <Badge>Peer · {peer.deviceId}</Badge>}
                  {surface?.control.kind === 'peer'
                    ? <Button size="sm" onClick={() => setTab('devices')}>管理设备</Button>
                    : <Button size="sm" onClick={() => manager.selectLocal()}>返回本机</Button>}
                </div>} />
            : <ConnectionsPanel key={JSON.stringify([epoch, active.epoch])} {...connections} />)}
        </TabsPanel>
        <TabsPanel value="devices" className="mt-4">{isActive && tab === 'devices' && <RemoteDevicesPanel {...devicePanelProps} />}</TabsPanel>
      </Tabs>
    </div>
  </section>;
}
