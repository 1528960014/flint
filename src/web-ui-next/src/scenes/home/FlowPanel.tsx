import { Button, SurfaceGlowCard, Avatar, AvatarFallback, Badge, Card } from '@/ui';
import { spaceThemeStyle } from '@/tokens';
import { useState } from 'react';
import { ArrowRight, Bot, Cable, Server } from 'lucide-react';
import { compact, exact } from './format';
import { PanelHeading } from './PanelHeading';
import type { AssistantNode, ChannelNode, Topology } from './topology';

const COLORS = ['var(--flint-info)', 'var(--flint-accent)', 'var(--flint-success)', 'var(--flint-warning)'];
const nodeColor = (index: number) => COLORS[index % COLORS.length];

interface Controls {
  assistantId?: string;
  channelId?: string;
  onAssistant: (node: AssistantNode) => void;
  onChannel: (node: ChannelNode) => void;
}
interface GalleryProps extends Pick<Controls, 'assistantId' | 'onAssistant'> {
  assistants: AssistantNode[];
  total: number;
  catalogNote?: string;
  rosterFailed: boolean;
}
export function AssistantGallery({ assistants, total, catalogNote, rosterFailed, assistantId, onAssistant }: GalleryProps) {
  return (
    <Card render={<section />} variant="outlined" className="home-panel">
      <PanelHeading index="03" label="ASSISTANT ROSTER" title="助理展台" aside={catalogNote ?? '点击助理，聚焦其账本'} />
      {rosterFailed && <p className="mb-2 text-xs text-warning">助理目录不可用，仅展示账本中的归属身份。</p>}
      {!assistants.length && <p className="home-chart-notice">尚无可展示的助理身份。</p>}
      <div className="home-gallery">
        {assistants.map(a => <SurfaceGlowCard render={<button type="button" />} interactive key={a.id} data-assistant={a.id} aria-pressed={assistantId === a.id}
          style={spaceThemeStyle(a.workspaceId ?? a.id)} className="flint-space home-agent-card" onClick={() => onAssistant(a)} title={a.name + ' · ' + exact(a.tokens) + ' Tokens'}>
          <span className="flex items-start justify-between gap-2">
            <Avatar className="rounded-md"><AvatarFallback>{a.emoji || <Bot size={16} />}</AvatarFallback></Avatar>
            <Badge className="min-w-0 truncate font-mono">{a.engine ?? (a.workspaceId ? '目录助理' : '账本身份')}</Badge>
          </span>
          <strong className="mt-2 block truncate text-sm">{a.name}</strong>
          <span className="mt-0.5 block truncate font-mono text-sm">{exact(a.tokens)} <small className="text-text-muted">Tokens</small></span>
          {a.tokens !== null && <span className="home-meter" aria-hidden><i style={{
            width: (total ? Math.min(100, 100 * a.tokens / total) : 0) + '%', background: 'var(--flint-space-accent)',
          }} /></span>}
        </SurfaceGlowCard>)}
      </div>
    </Card>
  );
}

type Endpoint = { side: 'assistant' | 'channel'; id: string };
export function FlowPanel({ data, total, routesAvailable, assistantId, channelId, onAssistant, onChannel }:
  Controls & { data: Topology; total: number; routesAvailable: boolean }) {
  const [hover, setHover] = useState<Endpoint | null>(null);
  const { assistants, channels, flows } = data;
  const height = Math.max(1, assistants.length, channels.length) * 48;
  const row = (i: number, count: number) => (i + .5) * height / count;
  const left = new Map(assistants.map((a, i) => [a.id, { y: row(i, assistants.length), name: a.name }]));
  const right = new Map(channels.map((c, i) => [c.id, { y: row(i, channels.length), color: nodeColor(i), name: c.name }]));
  const notRouted = total - flows.reduce((sum, f) => sum + f.tokens, 0);
  const max = flows.reduce((peak, route) => Math.max(peak, route.tokens), 1);
  const events = (endpoint: Endpoint) => ({
    onFocus: () => setHover(endpoint), onBlur: () => setHover(null),
    onPointerEnter: () => setHover(endpoint), onPointerLeave: () => setHover(null),
  });
  return (
    <Card render={<section />} variant="outlined" className="home-panel">
      <PanelHeading index="04" label="COMPUTE FABRIC" title="算力渠道拓扑" aside="线宽表示已归属的Token用量" />
      <div className="mb-2 flex justify-between border-b-[length:var(--flint-hairline)] border-border pb-2 text-xs font-medium text-text-muted">
        <span className="flex items-center gap-1.5"><Bot size={14} />账本归属</span>
        <span className="flex items-center gap-1.5">算力渠道<Server size={14} /></span>
      </div>
      {!!(assistants.length || channels.length) && <div className="home-flow-scroll">
        <div className="home-flow-grid" style={{ height }}>
          <div className="home-flow-column">
            {assistants.map(a => <Button size="sm" key={a.id} className="home-flow-node" aria-pressed={a.id === assistantId}
              title={a.name + ' · ' + exact(a.tokens) + ' Tokens'} onClick={() => onAssistant(a)} {...events({ side: 'assistant', id: a.id })}>
              <strong>{a.name}</strong><small>{compact(a.tokens)} Tokens</small>
            </Button>)}
          </div>
          <svg width="100%" height={height} viewBox={'0 0 180 ' + height} preserveAspectRatio="none" role="img" aria-label="助理到算力渠道的已记录流向">
            {flows.map(f => {
              const a = left.get(f.assistantId)!, ch = right.get(f.channelId)!;
              const highlighted = !hover || (hover.side === 'assistant' ? hover.id === f.assistantId : hover.id === f.channelId);
              return <path key={JSON.stringify([f.assistantId, f.channelId])} fill="none"
                data-route-tokens={f.tokens} d={'M0 ' + a.y + ' C80 ' + a.y + ' 100 ' + ch.y + ' 180 ' + ch.y}
                stroke={ch.color} strokeOpacity={highlighted ? .8 : .13} vectorEffect="non-scaling-stroke"
                strokeWidth={1 + 5 * Math.sqrt(f.tokens / max)}>
                <title>{a.name} → {ch.name} · {exact(f.tokens)} Tokens</title>
              </path>;
            })}
          </svg>
          <div className="home-flow-column">
            {channels.map((c, i) => <Button size="sm" key={c.id} data-channel={c.id} className="home-flow-node"
              aria-pressed={c.id === channelId} onClick={() => onChannel(c)} {...events({ side: 'channel', id: c.id })}
              style={{ borderInlineStartColor: nodeColor(i) }}
              title={c.name + ' · ' + (c.protocol ? c.protocol + ' · ' : '') + exact(c.tokens) + ' Tokens'}>
              <strong>{c.name}</strong><small>{c.subscription ? '含订阅 · ' : ''}{c.protocol ? c.protocol + ' · ' : ''}{compact(c.tokens)} Tokens</small>
            </Button>)}
          </div>
        </div>
      </div>}
      {flows.length ?
        <details className="home-route-details"><summary>{exact(flows.length)}条流向 · 查看明细</summary>
          <ul>{flows.map(f => <li key={JSON.stringify([f.assistantId, f.channelId])}>
            <span>{left.get(f.assistantId)?.name}</span><ArrowRight size={12} aria-hidden />
            <span>{right.get(f.channelId)?.name}</span><b>{exact(f.tokens)} Tokens</b>
          </li>)}</ul>
        </details> :
        <p className="mt-3 flex items-center gap-2 text-xs text-text-muted"><Cable size={15} />
          {routesAvailable ? '当前区间没有可连线的归属回执。' : '主机未提供助理与渠道的精确流向。'}
        </p>}
      {routesAvailable && notRouted > 0 && <p className="mt-2 text-meta text-text-muted">
        {exact(notRouted)} Tokens缺少完整流向，未连线。
      </p>}
    </Card>
  );
}
