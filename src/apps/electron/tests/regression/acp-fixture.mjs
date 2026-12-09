// Minimal offline ACP peer, launched by the real daemon, not by the test driver.
import fs from 'node:fs';
import readline from 'node:readline';
fs.appendFileSync(process.argv[2], process.pid + '\n');
const models = { currentModelId: 'gate-acp-model', availableModels: [{ modelId: 'gate-acp-model', name: 'Gate ACP model' }] };
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id == null) continue;
  let result;
  switch (method) {
    case 'initialize': result = { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [],
      agentInfo: { name: 'gate', version: '1' } }; break;
    case 'session/new': result = { sessionId: 'gate-remote', models }; break;
    case 'session/load': result = { models }; break;
    case 'session/set_model': result = {}; break;
  }
  console.log(JSON.stringify({ jsonrpc: '2.0', id, ...(result ? { result } : { error: { code: -32601, message: 'Unknown fixture method: ' + method } }) }));
}
