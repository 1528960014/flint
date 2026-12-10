import type { AssistantIdentity, Ledger } from './ledger';

export interface AssistantNode extends AssistantIdentity { tokens: number | null }
export interface ChannelNode { id: string; name: string; tokens: number; protocol?: string; subscription: boolean }
export interface Flow { assistantId: string; channelId: string; tokens: number }
export interface Topology { assistants: AssistantNode[]; channels: ChannelNode[]; flows: Flow[] }

export function topology(stats: Ledger, roster: AssistantIdentity[], onlyAssistant?: string): Topology {
  const nodes = new Map<string, AssistantNode>();
  const aliases = new Map<string, string>();
  for (const identity of roster) {
    aliases.set(identity.id, identity.id);
    if (identity.workspaceId) aliases.set(identity.workspaceId, identity.id);
    if (!nodes.has(identity.id)) nodes.set(identity.id, { ...identity, tokens: stats.byAssistant ? 0 : null });
  }
  for (const row of stats.byAssistant ?? []) {
    const id = aliases.get(row.key) ?? row.key;
    // Includes historical ledger owners no longer present in the live roster.
    const node = nodes.get(id) ?? { id, name: row.name, tokens: 0 };
    node.tokens = (node.tokens ?? 0) + row.tokens;
    nodes.set(id, node);
  }
  const assistants = [...nodes.values()].filter(node => !onlyAssistant || node.id === onlyAssistant)
    .sort((a, b) => (b.tokens ?? -1) - (a.tokens ?? -1) || a.name.localeCompare(b.name));
  const channels = (stats.byChannel ?? []).filter(row => row.key !== 'legacy_unknown_channel').map(row => ({
    id: row.key, name: row.name, tokens: row.tokens, protocol: row.protocol,
    subscription: row.models?.some(m => m.authentication === 'subscription') ?? false,
  })).sort((a, b) => b.tokens - a.tokens || a.id.localeCompare(b.id));
  const channelIds = new Set(channels.map(c => c.id));
  const agentIds = new Set(assistants.map(a => a.id));
  const flows = new Map<string, Flow>();
  for (const route of stats.byAssistantChannel ?? []) {
    const assistantId = aliases.get(route.assistantKey) ?? route.assistantKey;
    if (!route.tokens || !agentIds.has(assistantId) || !channelIds.has(route.channelKey)) continue;
    const key = JSON.stringify([assistantId, route.channelKey]);
    const flow = flows.get(key) ?? { assistantId, channelId: route.channelKey, tokens: 0 };
    flow.tokens += route.tokens;
    flows.set(key, flow);
  }
  return { assistants, channels, flows: [...flows.values()] };
}
