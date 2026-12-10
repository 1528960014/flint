import { buildDiffIndex } from './diffIndex';

self.onmessage = (event: MessageEvent<string>) => {
  const index = buildDiffIndex(event.data);
  self.postMessage(index, { transfer: [index.blocks.buffer] });
};
