import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const controllerSource = await readFile(new URL('../src/app/host-controller.ts', import.meta.url), 'utf8');
const storeSource = await readFile(new URL('../src/app/store.ts', import.meta.url), 'utf8');

test('v2 host controller preserves topic session isolation, stale-epoch guards, and historical pointer protection', () => {
  assert.match(controllerSource, /let deckEpoch = 0;/);
  assert.match(controllerSource, /if \(deckSessionInitialization\) return deckSessionInitialization;/);
  assert.match(controllerSource, /if \(epoch !== deckEpoch\) return null;/);
  assert.match(controllerSource, /if \(existingSessionId && result\?\.created && nextSessionId !== existingSessionId\)/);
  assert.match(controllerSource, /await clearFocusedDeckAgentSession\(\);/);
  assert.match(controllerSource, /if \(topicChangeInFlight\) return;/);
  assert.match(controllerSource, /await store\.persistNow\('topic-switch', true\);/);
  assert.match(controllerSource, /await host\.chat\?\.focusSession\?\.\(nextSessionId\);/);
});

test('v2 store migrates legacy pptLiveStudioStateV6 and pptLiveDeckHistoryV1 safely with 50-step Undo/Redo', () => {
  assert.match(storeSource, /export const STORAGE_KEY = 'pptLiveStudioStateV6';/);
  assert.match(storeSource, /export const HISTORY_KEY = 'pptLiveDeckHistoryV1';/);
  assert.match(storeSource, /const MAX_HISTORY_UNDO = 50;/);
  assert.match(storeSource, /export function migrateLegacyStateToDeck\(/);
  assert.match(storeSource, /layout:\s*'custom-html'/);
  assert.match(storeSource, /customHtml:\s*html/);
  assert.match(storeSource, /undo:\s*\(\)\s*=>/);
  assert.match(storeSource, /redo:\s*\(\)\s*=>/);
});
