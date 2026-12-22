import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { installOpenBitFunBackendAdapter } from '../src/openbitfun-backend-adapter.js';

const controllerSource = await readFile(new URL('../src/app/host-controller.ts', import.meta.url), 'utf8');
const images = Array.from({ length: 5 }, (_, index) => ({
  id: `reference-${index}`,
  data_url: `data:image/png;base64,${Buffer.from(`image-${index}`).toString('base64')}`,
  mime_type: 'image/png',
}));

test('PPT Live v2 host controller preserves 5-image imageContexts and displayText routing', () => {
  assert.match(controllerSource, /host\.chat\.onUserMessage\(/);
  assert.match(controllerSource, /payload\?\.displayText/);
  assert.match(controllerSource, /payload\?\.imageContexts/);
  assert.match(controllerSource, /imageContexts,\s*\n\s*\}\);/);
  assert.match(controllerSource, /continueAfterInterruption:\s*attempt\s*>\s*1/);
});

test('PPT backend passes image pixels outside its internal text protocol and retains legacy calls', async () => {
  const runs = [];
  const app = { agent: {
    onEvent() {},
    async run(...args) { runs.push(args); return { sessionId: 'deck', turnId: 'turn' }; },
  } };
  installOpenBitFunBackendAdapter(app);
  await app.backend.call('ppt.generate', { instruction: 'Use this reference' }, { imageContexts: images, sessionId: 'deck' });
  assert.equal(runs[0][1].imageContexts, images);
  for (const image of images) assert.ok(!runs[0][0].includes(image.data_url));
  await app.backend.call('ppt.generate', { instruction: 'Text only' });
  assert.equal(runs[1][1].imageContexts, undefined);
});
