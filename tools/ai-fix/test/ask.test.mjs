// Runs the real SDK against a stand-in for the API on this computer. No key, nothing is sent anywhere else.
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { ask } from '../ask.mjs';

const fix = { diagnosis: 'wrong divisor', confident: true, changes: [{ path: 'a', find: 'b', replace: 'c' }], test: { path: 'd', content: 'e' } };

async function withStandIn(reply, run) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ path: req.url, headers: req.headers, body: JSON.parse(body) });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 }, ...reply }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const kept = { ...process.env };
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.ANTHROPIC_API_KEY = 'stand-in-key';
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  try {
    return await run(seen);
  } finally {
    process.env = kept;
    server.closeAllConnections();
    server.close();
  }
}

test('sends the model, the effort and the shape of the answer, and reads the answer back', async () => {
  await withStandIn({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(fix) }] }, async (seen) => {
    const response = await ask({ system: 'rules', user: 'report' });
    assert.deepEqual(response.parsed_output, fix);
    assert.equal(response.usage.input_tokens, 10);
    const { path, body } = seen[0];
    assert.equal(path, '/v1/messages');
    assert.deepEqual([body.model, body.max_tokens, body.system, body.output_config.effort], ['claude-opus-5-5', 16000, 'rules', 'high']);
    assert.deepEqual(body.messages, [{ role: 'user', content: 'report' }]);
    assert.equal(body.output_config.format.type, 'json_schema');
    assert.deepEqual(Object.keys(body.output_config.format.schema.properties), ['diagnosis', 'confident', 'changes', 'test']);
  });
});

test('a refusal reaches the caller as a stop reason, not as an error', async () => {
  await withStandIn({ stop_reason: 'refusal', content: [] }, async () => {
    const response = await ask({ system: 's', user: 'u' });
    assert.equal(response.stop_reason, 'refusal');
    assert.equal(response.parsed_output, null);
  });
});

test('an answer cut off in the middle', async () => {
  await withStandIn({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"diagnosis":"half' }] }, async () => {
    const outcome = await ask({ system: 's', user: 'u' }).then((r) => r.stop_reason, (err) => `threw ${err.constructor.name}`);
    assert.equal(outcome, 'max_tokens');
  });
});
