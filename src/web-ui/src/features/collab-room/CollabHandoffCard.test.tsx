// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CollabHandoffAckCard,
  CollabHandoffDispatchCard,
} from './CollabHandoffCard';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string, options?: Record<string, unknown>) => {
  if (options && 'status' in options) return `${key}:${String(options.status)}`;
  if (options && 'hop' in options) return `${key}:${String(options.hop)}`;
  if (options && 'agent' in options) return `${key}:${String(options.agent)}`;
  return key;
};

const handoff = {
  handoffId: 'h1',
  autopilotRunId: 'ap1',
  hopIndex: 3,
  targetAgentId: 'dev_a:agent-1',
  objective: 'Fix the collab gate',
  expectedAction: 'patch + gate',
  doneCriteria: ['tsc green', 'vitest green'],
  summary: 'go fix',
  artifactRefs: ['ev-1', 'ev-2'],
};

async function mount(node: React.ReactNode): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(node);
  });
  return { container, root };
}

describe('CollabHandoffDispatchCard', () => {
  let mounted: { container: HTMLDivElement; root: Root } | null = null;

  afterEach(() => {
    if (mounted) act(() => mounted.root.unmount());
    mounted?.container.remove();
  });

  it('renders hop, target, objective, criteria and artifact refs', async () => {
    mounted = await mount(<CollabHandoffDispatchCard handoff={handoff} t={t} />);
    const el = mounted.container;
    expect(el.querySelector('[data-testid="collab-handoff-card-h1"]')).not.toBeNull();
    expect(el.querySelector('.collab-room__handoff-hop')?.textContent).toContain(
      'collabRoom.handoff.hop:3',
    );
    expect(el.querySelector('.collab-room__handoff-target')?.textContent).toContain(
      'collabRoom.handoff.target:dev_a:agent-1',
    );
    expect(el.querySelector('.collab-room__handoff-objective')?.textContent).toBe(
      'Fix the collab gate',
    );
    const criteria = el.querySelector('[data-testid="collab-handoff-criteria"]');
    expect(criteria?.textContent).toContain('tsc green');
    expect(el.textContent).toContain('ev-1');
    expect(el.querySelector('[data-testid="collab-handoff-status-h1"]')?.textContent).toContain(
      'collabRoom.handoff.status.dispatched',
    );
  });

  it('merges the latest ack status into the dispatch state chip', async () => {
    mounted = await mount(
      <CollabHandoffDispatchCard handoff={handoff} ackStatus="completed" ackNote="all green" t={t} />,
    );
    expect(
      mounted.container.querySelector('[data-testid="collab-handoff-status-h1"]')?.textContent,
    ).toContain('collabRoom.handoff.status.completed');
    expect(mounted.container.querySelector('.collab-room__handoff-acknote')?.textContent).toBe(
      'all green',
    );
  });
});

describe('CollabHandoffAckCard', () => {
  let mounted: { container: HTMLDivElement; root: Root } | null = null;

  afterEach(() => {
    if (mounted) act(() => mounted.root.unmount());
    mounted?.container.remove();
  });

  it('renders the ack status tone and note', async () => {
    mounted = await mount(
      <CollabHandoffAckCard handoffId="h1" status="claimed" note="on it" t={t} />,
    );
    const card = mounted.container.querySelector('[data-testid="collab-handoff-ack-h1"]');
    expect(card).not.toBeNull();
    expect(card!.className).toContain('is-claimed');
    expect(card!.textContent).toContain(
      'collabRoom.handoff.ackTitle:collabRoom.handoff.status.claimed',
    );
    expect(card!.querySelector('.collab-room__handoff-ack-note')?.textContent).toBe('on it');
  });

  it('renders rejected tone without a note', async () => {
    mounted = await mount(<CollabHandoffAckCard handoffId="h2" status="rejected" note={null} t={t} />);
    const card = mounted.container.querySelector('[data-testid="collab-handoff-ack-h2"]');
    expect(card!.className).toContain('is-rejected');
    expect(card!.querySelector('.collab-room__handoff-ack-note')).toBeNull();
  });
});
