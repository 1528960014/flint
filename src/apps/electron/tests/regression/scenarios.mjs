import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { once } from 'node:events';
import { modelId, modelKey } from './sandbox.mjs';
import { effortPrompt, note, probeReply, summary, uiTurns } from './model-server.mjs';

const acpId = 'gate-acp-archive';
const acpReply = 'Archived ACP reply from the sandbox.';

async function archiveAcp(rpc, scope) {
  const time = Date.now();
  const created = await rpc('create_session', { ...scope, sessionId: acpId, sessionName: 'Gate ACP',
    agentType: 'acp:gate', config: { modelName: 'gate-acp-model' } });
  assert.equal(created.sessionId, acpId);
  assert.equal(created.agentType, 'acp:gate');
  await rpc('save_session_turn', { ...scope, turnData: { sessionId: acpId, turnId: 'acp-turn', turnIndex: 0,
    timestamp: time, endTime: time, kind: 'user_dialog', agentType: 'acp:gate', status: 'completed',
    userMessage: { id: 'acp-user', content: 'Archive fixture', timestamp: time },
    modelRounds: [{ id: 'acp-round', index: 0, status: 'completed', startTime: time, endTime: time,
      toolItems: [], thinkingItems: [], textItems: [{ id: 'acp-reply', content: acpReply, isStreaming: false, timestamp: time }] }] } });
  const options = await rpc('get_acp_session_options', { ...scope, sessionId: acpId, clientId: 'gate' });
  assert.ok(options.availableModels.some(m => m.id === 'gate-acp-model'));
  assert.equal(options.currentModelId, 'gate-acp-model');
}

async function coreRpc(rpc, scope) {
  const config = { provider: 'openai', model_name: modelId, api_key: modelKey,
    base_url: 'http://127.0.0.1:' + process.env.FLINT_GATE_PORT + '/v1' };
  const models = await rpc('list_ai_models_by_config', { config });
  assert.deepEqual(models.map(m => [m.id, m.display_name, m.context_window]), [[modelId, 'Gate discovery', 64000]]);
  for (const [provider, endpoint, expectedId] of [
    ['anthropic', '/v1/messages', 'gate-anthropic'], ['gemini', '/v1beta', 'gate-gemini'],
  ]) {
    const catalog = await rpc('list_ai_models_by_config', { config: { ...config, provider, base_url: new URL(endpoint, config.base_url).href } });
    assert.deepEqual(catalog.map(m => m.id), [expectedId], provider + ' discovery');
  }
  const invalid = await rpc('test_ai_config_connection', { config: { ...config, api_key: 'invalid-fixture-key' } });
  assert.equal(invalid.success, false);
  assert.match(invalid.error_details, /401/);
  const probe = await rpc('test_ai_config_connection', { config });
  assert.equal(probe.success, true, probe.error);
  assert.equal(probe.model_response, probeReply);
  const { skills, diagnostics } = await rpc('get_skill_configs', { ...scope, includeDiagnostics: true });
  assert.ok(Array.isArray(diagnostics) && skills.some(s => s.name === 'gate-skill'));
  const sparks = await rpc('flint_spark_list');
  assert.ok(sparks.some(s => s.id === 'gate-spark' && s.version === '1.0.0'));
  for (const ready of [true, false]) assert.equal(await rpc('flint_spark_surface_mark_ready', { ready }), null);
  const { slipwing } = await rpc('computer_use_get_status');
  assert.equal(typeof slipwing.running, 'boolean');
  assert.equal(typeof slipwing.browserConnection.connected, 'boolean');
  assert.ok(slipwing.status && path.resolve(slipwing.dataDir).startsWith(process.env.FLINT_DATA_DIR + path.sep));
  const overview = await rpc('flint_super_agent_overview');
  assert.ok(overview.chiefConfig && Array.isArray(overview.templates) && Array.isArray(overview.delegations));
  assert.deepEqual(overview.missions, []);
}

async function dispatchReadOnly({ rpc, expectRejection, wait }, project) {
  const assistant = await rpc('create_assistant_workspace', { name: 'Gate reviewer' });
  assert.ok(fs.realpathSync(assistant.rootPath).startsWith(fs.realpathSync(process.env.FLINT_HOME_DIR) + path.sep));
  // A new assistant can offer this file as a draft when its history first opens.
  fs.writeFileSync(path.join(assistant.rootPath, 'BOOTSTRAP.md'), 'Local test assistant.\n', { flag: 'wx' });
  const scope = { workspaceId: assistant.id, workspacePath: assistant.rootPath };
  const request = { callerTier: 'chief', leadAssistantId: assistant.id, title: 'Gate read-only review',
    kind: 'solo', sessionPolicy: 'new', templateIds: ['researcher'], projectWorkspaceId: project.id,
    workspacePath: project.rootPath, modelId, reasoningPreset: 'max', serviceTier: 'priority' };
  await expectRejection('flint_super_agent_dispatch_mission', { ...request, leadAssistantId: '' }, /Missing 'leadAssistantId'/);
  await expectRejection('flint_super_agent_dispatch_mission', { ...request, reasoningPreset: {} }, /invalid type: map, expected a string/i);
  const result = await rpc('flint_super_agent_dispatch_mission', request);
  assert.ok(result.mission.id && result.delegation.delegationId);
  const sessionId = await wait('receiving native session', async () => {
    const { delegations } = await rpc('flint_super_agent_overview');
    const d = delegations.find(d => d.delegationId === result.delegation.delegationId);
    if (d?.status === 'failed') throw new Error('Delegation failed: ' + JSON.stringify(d));
    return d?.sessionId;
  });
  const metadata = await wait('persisted dispatch settings', async () => {
    const page = await rpc('list_persisted_sessions_page', { ...scope, limit: 20 });
    return page.sessions.find(s => s.sessionId === sessionId);
  });
  assert.equal(metadata.modelName, modelId);
  assert.equal(metadata.customMetadata.reasoningPreset, 'max');
  assert.equal(metadata.customMetadata.serviceTier, 'priority');
  assert.equal((await rpc('get_session_permission_mode', { ...scope, sessionId })).mode, 'read_only');
  return { ...scope, sessionId, mode: 'read_only' };
}

async function compact({ rpc, evaluate, wait, wc, compactReceipts }, scope) {
  const request = { ...scope, sessionId: 'gate-ask' };
  const setting = 'ai.compaction.keep_recent_tokens';
  assert.equal(await rpc('get_config', { path: setting }), 1);
  await rpc('set_config', { path: setting, value: 2 });
  assert.equal(await rpc('get_config', { path: setting }), 2);
  assert.equal(JSON.parse(fs.readFileSync(process.env.FLINT_CONFIG_PATH, 'utf8')).ai.compaction.keep_recent_tokens, 2);
  await evaluate(async sessionId => {
    window.gateEvents = [];
    for (const name of ['dialog-turn-completed', 'dialog-turn-failed', 'context-compression-completed']) {
      await window.__FLINT_DESKTOP_HOST__.transport.listen('agentic://' + name, payload => {
        if (payload.sessionId === sessionId) window.gateEvents.push({ name, payload });
      });
    }
  }, request.sessionId);
  const event = (name, turnId) => wait(name, () => evaluate(([name, turnId]) => {
    const events = window.gateEvents.filter(e => e.payload.turnId === turnId);
    const failed = events.find(e => e.name === 'dialog-turn-failed');
    if (failed) throw new Error(JSON.stringify(failed.payload));
    return events.find(e => e.name === name)?.payload;
  }, [name, turnId]));
  const turn = await rpc('start_dialog_turn', { ...request, turnId: 'gate-history', userInput: note + ' details'.repeat(180), modelId });
  assert.equal(turn.success, true);
  await event('dialog-turn-completed', 'gate-history');
  await wait('editable chat composer', () => evaluate(() => {
    const field = [...document.querySelectorAll('[data-testid="chat-input-textarea"]')]
      .find(e => e.isContentEditable && e.checkVisibility());
    field?.focus();
    return !!field && field === document.activeElement;
  }));
  await wc.debugger.sendCommand('Input.insertText', { text: '/compact' });
  await wait('send /compact', () => evaluate(() => {
    const field = document.activeElement;
    if (field?.textContent.trim() !== '/compact') return false;
    const button = field.closest('[data-testid="chat-input-container"]')?.querySelector('[data-testid="chat-input-send-btn"]');
    if (!button?.checkVisibility() || button.disabled) return false;
    button.click();
    return true;
  }));
  const invocation = await wait('UI compact_session RPC', () => compactReceipts.find(r => r.sessionId === request.sessionId));
  const receipt = invocation.result;
  assert.equal(receipt.success, true);
  assert.ok(receipt.turnId && receipt.turnId === invocation.turnId);
  assert.equal((await event('context-compression-completed', receipt.turnId)).summaryContent, summary);
  await event('dialog-turn-completed', receipt.turnId);
  const view = await rpc('restore_session_view', request);
  assert.ok(view.turns.some(t => t.kind === 'manual_compaction'));
  assert.equal(view.session.compactionCount, 1);
}

async function switchSession({ evaluate, wait }, { sessionId, workspaceId, mode }) {
  await wait('visible sidebar row: ' + sessionId, () => evaluate(({ sessionId, workspaceId }) => {
    const shown = e => e && e.getClientRects().length && e.checkVisibility();
    const row = [...document.querySelectorAll('[data-testid="nav-session-item"],[data-testid="nav-device-session-item"]')]
      .find(e => e.dataset.sessionId === sessionId && shown(e));
    if (row) { row.scrollIntoView({ block: 'nearest' }); row.click(); return true; }
    const group = document.querySelector('[data-testid="nav-workspace-item"][data-workspace-id="' + CSS.escape(workspaceId) + '"]');
    const expand = group?.querySelector('[data-testid="nav-assistant-history-btn"][aria-expanded="false"],[data-testid="nav-workspace-sessions-toggle"][aria-expanded="false"],[data-session-nav-toggle-action="show-more"]');
    if (shown(expand)) expand.click();
    return false;
  }, { sessionId, workspaceId }));
  await wait('active session and visible toolbar: ' + sessionId + ' / ' + mode, () => evaluate(({ sessionId, mode, modelId, acpReply }) => {
    const shown = selector => [...document.querySelectorAll(selector)].find(e => e.checkVisibility() && e.getClientRects().length);
    const selected = shown('[data-session-id="' + CSS.escape(sessionId) + '"][data-session-active="true"]');
    const permission = shown('[data-testid="chat-input-permission-trigger"]');
    const labels = { ask: 'Ask', auto: 'Automatic approval', full_access: 'Full access', read_only: 'Read-only', acp: 'Ask' };
    if (!selected || permission?.innerText.trim() !== labels[mode] || permission.dataset.permissionMode !== (mode === 'acp' ? 'ask' : mode) || permission.dataset.permissionUnread) return false;
    if (mode === 'acp') return shown('[data-testid="chat-model-selector-btn"]')?.innerText.includes('Gate ACP model')
      && document.body.innerText.includes(acpReply);
    const name = shown('[data-testid="chat-model-selector-btn"] [data-openbitfun-part="name"]');
    const reasoning = shown('[data-testid="chat-model-selector-trigger-reasoning"]');
    return name?.innerText.trim() === modelId && reasoning?.innerText.toLowerCase().includes(mode === 'read_only' ? 'max' : 'auto');
  }, { sessionId, mode, modelId, acpReply }));
}

export async function exerciseUiChat(ctx) {
  const { rpc, wc, root, evaluate, wait } = ctx;
  const project = await rpc('open_workspace', { path: path.join(root, 'workspace') });
  const scope = { workspaceId: project.id, workspacePath: project.rootPath, sessionId: 'gate-ui-chat' };
  await rpc('create_session', { ...scope, sessionName: 'Gate UI chat', agentType: 'agentic',
    config: { modelName: modelId } });
  const loaded = once(wc, 'did-finish-load');
  wc.reload();
  await loaded;
  await switchSession(ctx, { ...scope, mode: 'ask' });

  const click = selector => wait('enabled control: ' + selector, () => evaluate(selector => {
    const button = [...document.querySelectorAll(selector)].find(el => el.checkVisibility() && !el.disabled);
    if (!button) return false;
    button.click();
    return true;
  }, selector));
  async function send({ prompt, reply }) {
    await wait('editable GUI composer', () => evaluate(() => {
      const field = [...document.querySelectorAll('[data-testid="chat-input-textarea"]')]
        .find(e => e.isContentEditable && e.checkVisibility());
      field?.focus();
      return !!field && field === document.activeElement;
    }));
    await wc.debugger.sendCommand('Input.insertText', { text: prompt });
    await click('[data-testid="chat-input-send-btn"]');
    await wait('visible local reply and idle composer: ' + reply, () => evaluate(reply => {
      const shown = selector => [...document.querySelectorAll(selector)].filter(el => el.checkVisibility());
      return shown('[data-testid="chat-assistant-message"]').some(el => el.innerText.includes(reply))
        && !shown('[data-testid="chat-input-cancel-btn"]').length;
    }, reply));
  }

  await send(uiTurns[0]);
  await click('[data-testid="chat-model-selector-btn"]');
  await click('[data-testid="chat-model-selector-settings-model"]');
  const next = uiTurns[1];
  await click('[data-testid="chat-model-selector-option"][data-model-id="' + next.model + '"]');
  await wait('switched model label', () => evaluate(model =>
    [...document.querySelectorAll('[data-testid="chat-model-selector-btn"] [data-openbitfun-part="name"]')]
      .some(el => el.checkVisibility() && el.innerText.trim() === model), next.model));
  await send(next);
}

async function selectEffortAndSend({ evaluate, wait, wc, root, rpc }, target) {
  const click = (description, selector) => wait(description, () => evaluate(selector => {
    const el = [...document.querySelectorAll(selector)].find(e => !e.disabled && e.checkVisibility() && e.getClientRects().length);
    if (!el) return false;
    el.click(); return true;
  }, selector));
  await click('open composer effort slider', '[data-testid="chat-reasoning-preset-selector-btn"]');
  await click('select advertised Max', '[data-testid="chat-reasoning-preset-selector-menu"] button[data-openbitfun-value="preset:max"]');
  await wait('confirmed Max in composer', () => evaluate(() => [...document.querySelectorAll('[data-testid="chat-model-selector-trigger-reasoning"]')]
    .some(e => e.checkVisibility() && e.innerText.toLowerCase().includes('max'))));
  fs.writeFileSync(path.join(root, 'composer-max.png'), (await wc.capturePage()).toPNG());
  await wait('focus chat input after effort selection', () => evaluate(() => {
    const field = [...document.querySelectorAll('[data-testid="chat-input-textarea"]')].find(e => e.isContentEditable && e.checkVisibility());
    field?.focus();
    return !!field && document.activeElement === field;
  }));
  await wc.debugger.sendCommand('Input.insertText', { text: effortPrompt });
  await evaluate(() => { window.gateEvents.length = 0; });
  await click('send ordinary composer turn', '[data-testid="chat-input-send-btn"]');
  const turnId = await wait('new ordinary composer turn completed', () => evaluate(() =>
    window.gateEvents.find(e => e.name === 'dialog-turn-completed')?.payload.turnId));
  // History writes follow the streamed completion; wait for the matching
  // ordinary record rather than racing the renderer's persistence queue.
  await wait('matching ordinary turn persisted', async () => {
    const view = await rpc('restore_session_view', target);
    return view.turns.some(t => t.turnId === turnId && t.kind !== 'manual_compaction' &&
      JSON.stringify(t.userMessage ?? '').includes(effortPrompt));
  });
}

export async function exercise(ctx) {
  const { rpc, wc, root } = ctx;
  const project = await rpc('open_workspace', { path: path.join(root, 'workspace') });
  const scope = { workspaceId: project.id, workspacePath: project.rootPath };
  assert.equal(scope.workspacePath, path.join(root, 'workspace'));
  await coreRpc(rpc, scope);
  const native = [];
  for (const [backend, mode] of [['ask', 'ask'], ['auto_approve', 'auto'], ['full_access', 'full_access']]) {
    const sessionId = 'gate-' + backend;
    const created = await rpc('create_session', { ...scope, sessionId, sessionName: 'Gate ' + mode,
      agentType: 'agentic', config: { modelName: modelId } });
    assert.equal(created.sessionId, sessionId);
    assert.equal((await rpc('update_session_permission_mode', { ...scope, sessionId, mode: backend })).mode, backend);
    native.push({ ...scope, sessionId, mode });
  }
  const readonly = await dispatchReadOnly(ctx, project);
  await archiveAcp(rpc, scope);
  // Cold renderer: list and restore the persisted records, then use only actual sidebar controls.
  const loaded = once(wc, 'did-finish-load');
  wc.reload();
  await loaded;
  await switchSession(ctx, native[0]);
  await compact(ctx, scope);
  for (const session of [...native.slice(1), readonly, { ...scope, sessionId: acpId, mode: 'acp' }, native[0]]) {
    await switchSession(ctx, session);
  }
  await selectEffortAndSend(ctx, { ...scope, sessionId: native[0].sessionId });
}
