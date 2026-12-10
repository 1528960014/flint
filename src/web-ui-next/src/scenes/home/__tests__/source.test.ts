import { afterEach, describe, expect, it, vi } from 'vitest';
import { daemonRpc, DaemonSdkError } from '@/daemon-sdk';
import { readCatalogCount, readRoster } from '../homeSource';
import { makePoster } from '../snapshot';
import { parseLedger } from '../ledger';
import { directory, wire } from './wireFixtures';

afterEach(() => vi.restoreAllMocks());
describe('host and export boundaries', () => {
  it('uses list_workspaces compatibility only on a missing method, never promotes projects to assistants', async () => {
    const rpc = vi.spyOn(daemonRpc, 'invoke').mockRejectedValueOnce(new DaemonSdkError({
      command: 'get_assistant_workspaces', kind: 'METHOD_NOT_FOUND', message: 'Unknown command',
    })).mockResolvedValue({ workspaces: [...directory, { id: 'project', name: 'Repo', workspaceKind: 'normal' }] });
    const roster = await readRoster(new AbortController().signal);
    expect(rpc.mock.calls.map(c => c[0])).toEqual(['get_assistant_workspaces', 'list_workspaces']);
    expect(roster.map(w => [w.id, w.name])).toEqual([['agent-a', 'Atlas'], ['agent-b', 'Beacon']]);
  });

  it('does not fall back to unrelated local data on transport failure', async () => {
    const rpc = vi.spyOn(daemonRpc, 'invoke').mockRejectedValue(new Error('offline'));
    await expect(readRoster(new AbortController().signal)).rejects.toThrow('offline');
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('does not normalize an incompatible session catalog into a count of zero', async () => {
    const rpc = vi.spyOn(daemonRpc, 'invoke').mockResolvedValue({});
    await expect(readCatalogCount('ws-a', new AbortController().signal)).rejects.toThrow('Invalid session catalog');
    rpc.mockResolvedValue([{}]);
    await expect(readCatalogCount('ws-a', new AbortController().signal)).rejects.toThrow('Invalid session identity');
  });

  it('serializes labels as inert XML text and freezes the active skin colors', () => {
    const style = document.createElement('div').style;
    style.setProperty('--flint-accent', 'rebeccapurple');
    const selection = 'Atlas <path id="extra"/> & Co.';
    const xml = makePoster({ days: 365, stats: parseLedger(wire()), asOf: '2026-11-03 12:00',
      timeZone: 'America/New_York', selection }, style);
    const doc = new DOMParser().parseFromString(xml, 'image/svg+xml');
    expect(doc.querySelector('parsererror, #extra')).toBeNull();
    expect(doc.documentElement.textContent).toContain(selection);
    expect(doc.querySelector('rect[fill="rebeccapurple"]')).not.toBeNull();
  });
});
