import { describe, expect, it, vi } from 'vitest';
import { DomainEventBus } from './domainEventBus';

describe('DomainEventBus', () => {
  it('delivers typed cross-domain events and cleans up on unsubscribe', () => {
    const bus = new DomainEventBus();
    const listener = vi.fn();
    const unsub = bus.on('session:selected', listener);

    bus.emit('session:selected', { sessionId: 'sess-1', workspaceId: 'ws-1' });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith({ sessionId: 'sess-1', workspaceId: 'ws-1' });

    unsub();
    bus.emit('session:selected', { sessionId: 'sess-2' });
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
