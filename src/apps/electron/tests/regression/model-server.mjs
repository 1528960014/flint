import http from 'node:http';
import { once } from 'node:events';
import { modelId, modelKey, switchedModelId } from './sandbox.mjs';

export const note = 'Remember the offline regression decision.';
export const transcriptReply = 'The regression decision was recorded.';
export const summary = 'Gate checkpoint: preserve the offline regression decision.';
export const effortPrompt = 'Verify the selected composer effort on this turn.';
export const probeReply = 'Local model connection verified.';
export const uiTurns = [
  { model: modelId, prompt: 'Reply from the original GUI model.', reply: 'Original model replied from loopback.' },
  { model: switchedModelId, prompt: 'Reply from the switched GUI model.', reply: 'Switched model replied from loopback.' },
];

export async function startModelServer() {
  const calls = [];
  const uiCalls = [];
  const effortRequests = [];
  const server = http.createServer(async (req, res) => {
    const json = (status, value) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    // Also acts as a deny-only proxy: never forward a request (including CONNECT).
    if (req.method === 'GET' && req.url === '/repos/fixture/flint/releases?per_page=15') return json(200, []);
    if (req.method === 'GET' && req.url === '/v1/models' && req.headers['x-api-key'] === modelKey &&
        req.headers['anthropic-version'] === '2023-06-01') {
      return json(200, { data: [{ id: 'gate-anthropic', display_name: 'Gate Anthropic' }] });
    }
    if (req.method === 'GET' && req.url === '/v1beta/models' && req.headers['x-goog-api-key'] === modelKey) {
      return json(200, { models: [{ name: 'models/gate-gemini', inputTokenLimit: 32000, supportedGenerationMethods: ['generateContent'] }] });
    }
    if (req.headers.authorization !== 'Bearer ' + modelKey) return json(401, { error: 'Invalid fixture key' });
    if (req.method === 'GET' && req.url === '/v1/models') {
      calls.push('discovery');
      return json(200, { data: [{ id: modelId, display_name: 'Gate discovery', context_length: 64000 }] });
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return json(404, { error: 'Unknown route' });
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      if (![modelId, switchedModelId].includes(body.model) || !Array.isArray(body.messages)) {
        return json(400, { error: 'Invalid chat request' });
      }
      const lastUser = body.messages.findLast(message => message.role === 'user');
      const uiTurn = uiTurns.find(turn => JSON.stringify(lastUser?.content)?.includes(turn.prompt));
      if (uiTurn) {
        uiCalls.push({ prompt: uiTurn.prompt, model: body.model });
        if (body.model !== uiTurn.model) return json(400, { error: 'Unexpected model for GUI turn' });
      }
      const isEffortTurn = typeof lastUser?.content === 'string'
        ? lastUser.content.includes(effortPrompt)
        : Array.isArray(lastUser?.content) && lastUser.content.some(part => part.text?.includes(effortPrompt));
      if (isEffortTurn) effortRequests.push({ model: body.model, reasoning_effort: body.reasoning_effort });
      const messages = JSON.stringify(body.messages);
      const kind = isEffortTurn ? 'composer' : messages.includes(note) ? (body.tools?.length ? 'history' : 'summary') : 'probe';
      calls.push(kind);
      const content = uiTurn?.reply ?? { summary, history: transcriptReply, probe: probeReply, composer: 'Composer turn received.' }[kind];
      const base = { id: 'chatcmpl-gate', model: body.model, created: 1 };
      if (!body.stream) return json(200, { ...base, object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const [delta, finish_reason] of [[{ role: 'assistant', content }, null], [{}, 'stop']]) {
        res.write('data: ' + JSON.stringify({ ...base, object: 'chat.completion.chunk',
          choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
    } catch {
      if (!res.headersSent) json(400, { error: 'Invalid request body' });
      else res.destroy();
    }
  });
  server.on('connect', (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { port: server.address().port, calls, uiCalls, effortRequests, close() { server.close(); server.closeAllConnections(); } };
}
