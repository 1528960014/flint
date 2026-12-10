import { expect, it, vi } from 'vitest';
import { ReplayWriter } from './replayWriter';

it('paces parser acknowledgments without dropping, reordering or splitting Unicode', async () => {
  const chunks: string[] = [];
  let ack: (() => void) | undefined;
  const writer = new ReplayWriter({ write(data, parsed) { chunks.push(data); ack = parsed; } }, document.createElement('div'));
  const text = 'x'.repeat(16383) + '😀' + '\x1b[31m' + 'y'.repeat(18000) + '\x1b[0m';
  let finished = false;
  const run = writer.write(text, new AbortController().signal).then(() => { finished = true; });
  expect(chunks).toEqual(['x'.repeat(16383) + '😀']);
  while (!finished) {
    await vi.waitFor(() => expect(ack || finished).toBeTruthy());
    const parse = ack; ack = undefined; parse?.();
    await Promise.resolve(); await Promise.resolve();
  }
  await run;
  expect(chunks.length).toBeGreaterThan(2);
  expect(chunks.join('')).toBe(text);
});

it('rejects on disposal even with an outstanding parser buffer; late ACKs cannot resume writes', async () => {
  const controller = new AbortController(), writes = vi.fn();
  let ack: (() => void) | undefined;
  const run = new ReplayWriter({ write(data, parsed) { writes(data); ack = parsed; } }, document.createElement('div'))
    .write('z'.repeat(40000), controller.signal);
  controller.abort();
  await expect(run).rejects.toMatchObject({ name: 'AbortError' });
  ack?.();
  expect(writes).toHaveBeenCalledTimes(1);
});
