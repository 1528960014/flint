// Exercise the actual sidecar, session persistence, ACP adapter and request compiler.
// Only the HTTP recipient is a fixture. Never inherit a user profile or provider keys.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createRoot, resolveDaemon, sandboxEnv, seed } from './sandbox.mjs';

const withOmp = process.argv.includes('--omp'); // Optional: requires the real OMP CLI on PATH.
if (!process.argv.includes('--probe')) {
  const root = createRoot();
  try {
    const env = sandboxEnv(root, resolveDaemon(), 9);
    seed(root, env);
    const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--probe', ...(withOmp ? ['--omp'] : [])],
      { cwd: root, env, stdio: 'inherit', timeout: 180_000, windowsHide: true });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
} else {
  assert.equal(process.cwd(), process.env.FLINT_GATE_ROOT);
  const calls = [];
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || !/^\/[abp]\/v1\/chat\/completions$/.test(req.url)) {
      res.writeHead(404).end(); return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    calls.push({ path: req.url, model: body.model, ...Object.fromEntries(['reasoning_effort', 'thinking', 'reasoning', 'enable_thinking', 'chat_template_kwargs'].filter(k => k in body).map(k => [k, body[k]])), authOK: req.headers.authorization === 'Bearer fixture-' + req.url[1] });
    const base = { id: 'offline-response', model: body.model, created: 1 };
    const message = { role: 'assistant', content: 'Confirmed.' };
    if (!body.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ...base,
        object: 'chat.completion', choices: [{ index: 0, message, finish_reason: 'stop' }] }));
    } else {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const [delta, finish_reason] of [[message, null], [{}, 'stop']]) {
        res.write('data: ' + JSON.stringify({ ...base, object: 'chat.completion.chunk',
          choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const file = process.env.FLINT_CONFIG_PATH, config = JSON.parse(fs.readFileSync(file));
  const ids = ['a', 'b', 'p'];
  // "max" exists on both deployments so re-validating just the preset ID
  // cannot accidentally pass the cross-deployment isolation check.
  const presets = [['low', 'max'], ['Quick', 'ExactCase', 'max'], []];
  config.ai.models = ids.map((id, index) => ({ ...config.ai.models[0], id, name: index === 0 ? 'b' : id, // A display alias collides with another catalog ID.
    model_name: 'same-upstream-name', api_key: 'fixture-' + id,
    base_url: 'http://127.0.0.1:' + server.address().port + '/' + id + '/v1',
    supported_reasoning_efforts: index === 0 ? presets[0] : index === 2 ? [] : undefined,
    ...(index === 1 ? { reasoning: { catalog: { source: 'disabled' }, default_preset: 'Quick', presets: presets[1].map((key, i) => ({
      id: key, label: key, order: i, actions: [{ type: 'effort', value: i ? 'high' : 'low' }],
    })) } } : {}),
  }));
  config.ai.default_models = { primary: 'a', fast: 'a' };
  config.ai.agent_model_selections.mode.model_ref = 'a';
  fs.writeFileSync(file, JSON.stringify(config));
  const ompModels = ['wire-alpha', 'wire-beta', 'wire-plain'];
  const ompLevels = [['low', 'high'], ['medium', 'xhigh'], []];
  if (withOmp) {
    const dir = path.join(process.cwd(), 'omp');
    fs.mkdirSync(dir);
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.OMP_AGENT_DIR = dir;
    process.env.GOOGLE_APPLICATION_CREDENTIALS = path.join(dir, 'no-adc.json');
    // JSON is valid YAML. No actual provider credentials, endpoints or profile.
    const providers = Object.fromEntries(ids.map((id, i) => ['wire-' + id, {
      baseUrl: config.ai.models[i].base_url, api: 'openai-completions', apiKey: 'fixture-' + id,
      authHeader: true, models: [{ id: ompModels[i], name: ompModels[i], reasoning: i !== 2,
        ...(i !== 2 ? { thinking: { mode: 'effort', efforts: ompLevels[i], defaultLevel: ompLevels[i][0] } } : {}),
        compat: { supportsReasoningEffort: i !== 2, thinkingFormat: 'openai' }, input: ['text'],
        contextWindow: 64000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }],
    }]));
    fs.writeFileSync(path.join(dir, 'models.yml'), JSON.stringify({ providers }));
  }
  const { FlintDaemonClient } = await import('../../src/daemonClient.ts');
  const events = [];
  const start = () => {
    const d = new FlintDaemonClient({ onHostEvent: e => events.push(e), requestTimeoutMs: 30_000 });
    d.start(); return d;
  };
  let daemon = start();
  const rpc = (cmd, request) => daemon.invoke(cmd, { request });
  async function turn(session, label, id, effort, model = 'same-upstream-name') {
    const turnId = session.sessionId + '-' + label;
    const before = calls.length;
    await rpc(session.clientId ? 'start_acp_dialog_turn' : 'start_dialog_turn', { ...session, turnId, userInput: label });
    const deadline = Date.now() + 25_000;
    let event;
    do {
      event = events.find(e => e.payload?.turnId === turnId && /dialog-turn-(completed|failed)$/.test(e.event));
      if (event) break;
      await sleep(50);
    } while (Date.now() < deadline);
    assert.ok(event?.event.endsWith('completed'), JSON.stringify({ label, event, calls: calls.slice(before) }));
    const request = { path: '/' + id + '/v1/chat/completions', model, ...(effort === null ? {} : { reasoning_effort: effort }), authOK: true };
    assert.deepEqual(calls.slice(before), [request], turnId);
    console.log('PASS HTTP', turnId, JSON.stringify(request));
  }
  try {
    await rpc('initialize_acp_clients');
    const project = await rpc('open_workspace', { path: path.join(process.cwd(), 'workspace') });
    const scope = { workspaceId: project.id, workspacePath: project.rootPath };
    const catalog = await rpc('get_acp_client_models', { clientId: 'freehand' });
    assert.deepEqual(catalog.map(m => [m.id,m.supportedReasoningEfforts]), ids.map((id,i) => [id,presets[i]]));
    const native = { ...scope, sessionId: 'native-wire' };
    const free = { ...scope, sessionId: 'freehand-wire', clientId: 'freehand' };
    for (const s of [native, free]) {
      const created = await rpc('create_session', { ...s, sessionName: 'Wire test',
        agentType: s.clientId ? 'acp:freehand' : 'Standard', config: { modelName: 'a', reasoningPreset: 'max' } });
      assert.equal(created.sessionId, s.sessionId);
      await turn(s, 'draft-first', 'a', 'max');
    }
    // A different project, engine, deployment or missing record must not be
    // able to mutate the selection (or the live native kernel) by guessing an ID.
    const otherPath = path.join(process.cwd(), 'other-project');
    fs.mkdirSync(otherPath);
    const otherProject = await rpc('open_workspace', { path: otherPath });
    const other = { workspaceId: otherProject.id, workspacePath: otherProject.rootPath };
    const nativeWrite = (target, extra = {}) => rpc('update_session_model', {
      ...target, modelName: 'b', reasoningPreset: 'ExactCase', ...extra,
    });
    await assert.rejects(nativeWrite({ ...native, ...other }), /selected workspace/);
    await assert.rejects(nativeWrite({ ...native, workspacePath: otherPath }), /selected workspace/);
    await assert.rejects(nativeWrite({ ...scope, sessionId: 'absent' }), /not found/);
    await assert.rejects(nativeWrite(free), /native engine/);
    await assert.rejects(nativeWrite(native, { expectedModelId: 'p' }), /model changed/);
    await assert.rejects(rpc('set_acp_session_model', { ...free, ...other, modelId: 'b' }), /not found/);
    await assert.rejects(rpc('set_acp_session_model', { ...free, clientId: 'omp', modelId: 'b' }), /engine changed/);
    await assert.rejects(rpc('start_dialog_turn', {
      ...native, ...other, turnId: 'wrong-project', userInput: 'must not send',
    }), /selected workspace/);
    const remote = { ...other, sessionId: 'remote-record' };
    await rpc('create_session', { ...remote, agentType: 'Standard', remoteConnectionId: 'fixture-ssh',
      remoteSshHost: 'fixture-host', config: { modelName: 'a' } });
    await assert.rejects(nativeWrite(remote), /native engine|selected workspace/);
    await rpc('create_session', { ...native, ...other, agentType: 'Standard', config: { modelName: 'b' } });
    await assert.rejects(nativeWrite({ ...native, ...other }), /different workspace/);
    await turn(native, 'unchanged-after-rejections', 'a', 'max');
    await turn(free, 'unchanged-after-rejections', 'a', 'max');

    // Same project catalog, distinct bound execution root. A legitimate
    // worktree path can update its own record; a sibling path cannot.
    const boundRoot = path.join(process.cwd(), 'linked-execution-root');
    fs.mkdirSync(boundRoot);
    const linked = { ...scope, sessionId: 'native-bound' };
    await rpc('create_session', { ...linked, agentType: 'Standard', config: { modelName: 'a' },
      executionTarget: { rootPath: boundRoot } });
    await nativeWrite({ ...linked, workspacePath: boundRoot });
    await turn(linked, 'bound-worktree', 'b', 'high');
    await assert.rejects(nativeWrite({ ...linked, workspacePath: otherPath }), /selected workspace/);

    const setModel = modelId => rpc('set_acp_session_model', { ...free, modelId });
    const setEffort = value => rpc('set_acp_session_config_option', { ...free, configId: 'thinking', value: { type: 'select', value } });
    await setModel('b');
    await assert.rejects(setEffort('exactcase'));
    await setEffort('ExactCase');
    await assert.rejects(rpc('update_session_model', { ...native, modelName: 'b', reasoningPreset: 'exactcase' }), /Unsupported reasoning preset/);
    await rpc('update_session_model', { ...native, modelName: 'b', reasoningPreset: 'ExactCase' });
    for (const s of [native, free]) await turn(s, 'changed', 'b', 'high');
    await daemon.stopAndWait(); daemon = start();
    for (const s of [native, free]) await turn(s, 'reloaded', 'b', 'high');
    await rpc('update_session_model', { ...native, modelName: 'b', reasoningPreset: null });
    await turn(native, 'auto-restores-default', 'b', 'low');
    await daemon.stopAndWait(); daemon = start();
    await turn(native, 'auto-after-restart', 'b', 'low');
    const plain = await setModel('p');
    assert.equal(plain.configOptions.some(c => c.id === 'thinking'), false, 'old model control survived switch');
    await assert.rejects(setEffort('ExactCase'));
    await rpc('update_session_model', { ...native, modelName: 'p', reasoningPreset: null });
    for (const s of [native, free]) await turn(s, 'plain', 'p', null);
    for (const slot of ['fast', 'primary']) {
      const target = { ...scope, sessionId: 'slot-' + slot };
      await rpc('create_session', { ...target, agentType: 'Standard', config: { modelName: slot, reasoningPreset: 'max' } });
      await turn(target, 'draft-first', 'a', 'max');
      await rpc('update_session_model', { ...target, modelName: slot, expectedModelId: 'a', reasoningPreset: 'low' });
      await daemon.stopAndWait(); daemon = start();
      await turn(target, 'reloaded', 'a', 'low');
      await rpc('update_session_model', { ...target, modelName: slot, expectedModelId: 'a', reasoningPreset: 'max' });
      await rpc('set_config', { path: 'ai.default_models.' + slot, value: 'b' });
      await daemon.stopAndWait(); daemon = start();
      // Keep following the named slot, but not the former deployment's override.
      await turn(target, 'rebound', 'b', 'low');
      await assert.rejects(rpc('update_session_model', { ...target, modelName: slot, expectedModelId: 'a', reasoningPreset: 'max' }), /model changed/);
      await rpc('set_config', { path: 'ai.default_models.' + slot, value: 'a' });
    }
    if (withOmp) {
      const omp = { ...scope, sessionId: 'omp-wire', clientId: 'omp' };
      const selectors = ids.map((id, i) => 'wire-' + id + '/' + ompModels[i]);
      const catalog = await rpc('get_acp_client_models', { clientId: 'omp' });
      const choices = selectors.map(id => catalog.find(m => m.id === id)?.supportedReasoningEfforts ?? []);
      console.log('OMP discovered', JSON.stringify(choices));
      assert.deepEqual(choices, ompLevels);
      await rpc('create_session', { ...omp, sessionName: 'OMP wire test', agentType: 'acp:omp',
        config: { modelName: selectors[0], reasoningPreset: 'high' } });
      await turn(omp, 'draft-first', 'a', 'high', ompModels[0]);
      const model = modelId => rpc('set_acp_session_model', { ...omp, modelId });
      const beta = await model(selectors[1]);
      const thought = beta.configOptions.find(c => c.id === 'thinking');
      console.log('OMP live beta', JSON.stringify(thought));
      assert.ok(thought?.options.some(o => o.value === 'xhigh') && !thought.options.some(o => o.value === 'low'));
      const choose = (value, expectedModelId) => rpc('set_acp_session_config_option', {
        ...omp, expectedModelId, configId: thought.id, value: { type: 'select', value },
      });
      await assert.rejects(choose('xhigh', selectors[0]), /model changed/);
      await assert.rejects(choose('max', selectors[1]), /does not advertise/);
      await choose('xhigh', selectors[1]);
      await turn(omp, 'changed', 'b', 'xhigh', ompModels[1]);
      const plain = await model(selectors[2]);
      const plainControl = plain.configOptions.find(c => c.id === 'thinking');
      console.log('OMP live plain', JSON.stringify({ model: plain.currentModelId, control: plainControl ?? null }));
      await turn(omp, 'plain', 'p', null, ompModels[2]);
      assert.ok(!plainControl);
      await assert.rejects(choose('auto', selectors[2]), /does not advertise|not found/i);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(file)).ai.models, JSON.parse(JSON.stringify(config.ai.models)),
      'session controls must not modify model configuration');
  } finally {
    await daemon.stopAndWait();
    server.close(); server.closeAllConnections();
  }
}
