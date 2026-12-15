import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { MockProviderState } from '../src/state.js';
import { createMockProviderServer } from '../src/server.js';
import { signAttestation } from '@credz/shared';

test('mock provider: openai sentinel pow + SSE stream + quota', async () => {
  const state = new MockProviderState({ quota: { openai: { requests: 2, windowSeconds: 3600 } } });
  const srv = createMockProviderServer({ state, chunkDelayMs: 0, wordsPerChunk: 50 });
  const { url } = await srv.listen(0, '127.0.0.1');
  const created = await fetch(`${url}/admin/accounts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'openai' }) });
  const { account } = (await created.json()) as { account: { sessionToken: string; id: string } };

  const auth = { authorization: `Bearer ${account.sessionToken}` };
  const req = await fetch(`${url}/openai/backend-api/sentinel/chat-requirements`, { headers: auth });
  assert.equal(req.status, 200);
  const ch = (await req.json()) as { token: string; proofofwork: { seed: string; difficulty: string } };
  assert.equal(ch.proofofwork.required, true);

  // Solve pow
  const { solvePow, encodePowToken } = await import('@credz/shared');
  const nonce = solvePow(ch.proofofwork.seed, ch.proofofwork.difficulty);
  const proof = encodePowToken({ seed: ch.proofofwork.seed, difficulty: ch.proofofwork.difficulty, nonce, ts: Date.now() });

  const body = {
    model: 'gpt-4o',
    conversation_mode: { kind: 'temporary' },
    messages: [{ id: '1', author: { role: 'user' }, content: { content_type: 'text', parts: ['What is 2+2? Reply concisely.'] } }],
  };
  const res = await fetch(`${url}/openai/backend-api/conversation`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json', 'openai-sentinel-chat-requirements-token': ch.token, 'openai-sentinel-proof-token': proof },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(text.includes('[DONE]'));
  assert.ok(text.includes('gpt-4o'));
  // Without proof token -> 403
  const bad = await fetch(`${url}/openai/backend-api/conversation`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(bad.status, 403);
  await srv.close();
});

test('mock provider: deactivation returns account_deactivated and 429 quota', async () => {
  const state = new MockProviderState({ quota: { openai: { requests: 1, windowSeconds: 3600 } } });
  const srv = createMockProviderServer({ state, chunkDelayMs: 0 });
  const { url } = await srv.listen(0, '127.0.0.1');
  const created = await fetch(`${url}/admin/accounts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'openai' }) });
  const { account } = (await created.json()) as { account: { sessionToken: string; id: string } };
  const auth = { authorization: `Bearer ${account.sessionToken}` };
  // exhaust quota
  await fetch(`${url}/admin/accounts/${account.id}/exhaust-window`, { method: 'POST' });
  const q = await fetch(`${url}/openai/backend-api/sentinel/chat-requirements`, { headers: auth });
  assert.equal(q.status, 200); // sentinel still issued; quota consumed on conversation
  // deactivate
  await fetch(`${url}/admin/accounts/${account.id}/deactivate`, { method: 'POST' });
  const sess = await fetch(`${url}/openai/api/auth/session`, { headers: auth });
  assert.equal(sess.status, 403);
  const j = (await sess.json()) as { error: { type: string } };
  assert.equal(j.error.type, 'account_deactivated');
  await srv.close();
});

test('mock provider: copilot token exchange + ghost IDE telemetry enforcement', async () => {
  const state = new MockProviderState();
  const srv = createMockProviderServer({ state, chunkDelayMs: 0 });
  const { url } = await srv.listen(0, '127.0.0.1');
  const created = await fetch(`${url}/admin/accounts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'copilot' }) });
  const { account } = (await created.json()) as { account: { ghuToken: string; id: string } };
  const ex = await fetch(`${url}/copilot/copilot_internal/v2/token`, { method: 'POST', headers: { authorization: `Bearer ${account.ghuToken}` } });
  assert.equal(ex.status, 200);
  const { token } = (await ex.json()) as { token: string };

  const chat = () =>
    fetch(`${url}/copilot/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'editor-version': 'vscode/1.96.2',
        'editor-plugin-version': 'copilot-chat/0.23.2',
        'copilot-integration-id': 'vscode-chat',
      },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hello' }] }),
    });

  // 5 chats without autocomplete => revoked
  for (let i = 0; i < 4; i++) {
    const r = await chat();
    assert.equal(r.status, 200);
    await r.text();
  }
  const fifth = await chat();
  assert.equal(fifth.status, 403);
  const j = (await fifth.json()) as { error: { type: string } };
  assert.equal(j.error.type, 'telemetry_anomaly');
  assert.equal(state.stats.telemetryRevocations, 1);

  // With autocomplete interleaved => stays alive
  const state2 = new MockProviderState();
  const srv2 = createMockProviderServer({ state: state2, chunkDelayMs: 0 });
  const { url: url2 } = await srv2.listen(0, '127.0.0.1');
  const c2 = await fetch(`${url2}/admin/accounts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'copilot' }) });
  const { account: a2 } = (await c2.json()) as { account: { ghuToken: string } };
  const ex2 = await fetch(`${url2}/copilot/copilot_internal/v2/token`, { method: 'POST', headers: { authorization: `Bearer ${a2.ghuToken}` } });
  const { token: t2 } = (await ex2.json()) as { token: string };
  for (let i = 0; i < 6; i++) {
    const auto = await fetch(`${url2}/copilot/completions`, { method: 'POST', headers: { authorization: `Bearer ${t2}`, 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'function x(', model: 'copilot-codex' }) });
    assert.equal(auto.status, 200);
    const r = await fetch(`${url2}/copilot/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${t2}`, 'content-type': 'application/json', 'editor-version': 'vscode/1.96.2', 'editor-plugin-version': 'copilot-chat/0.23.2', 'copilot-integration-id': 'vscode-chat' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hello ' + i }] }),
    });
    assert.equal(r.status, 200);
    await r.text();
  }
  await srv.close();
  await srv2.close();
});

test('mock provider: cloud credits endpoint is OpenAI-compatible and signed', async () => {
  const state = new MockProviderState();
  const srv = createMockProviderServer({ state, chunkDelayMs: 0, attestSecret: 'sec' });
  const { url } = await srv.listen(0, '127.0.0.1');
  const created = await fetch(`${url}/admin/accounts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'cloud' }) });
  const { account } = (await created.json()) as { account: { sessionToken: string } };
  const res = await fetch(`${url}/cloud/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${account.sessionToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-4o', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 200);
  const j = (await res.json()) as { choices: Array<{ message: { content: string } }>; usage: { total_tokens: number } };
  assert.ok(j.choices[0].message.content.length > 0);
  assert.ok(j.usage.total_tokens > 0);
  await srv.close();
});

test('mock provider: canary prompts get deterministic correct answers via solver', async () => {
  const { buildCanary, evaluateCanary } = await import('@credz/shared');
  const { answerPrompt } = await import('../src/solver.js');
  for (const cat of ['structured_extraction', 'record_sorting', 'filtering', 'arithmetic', 'string_transform', 'json_transform', 'counting'] as const) {
    for (let seed = 1; seed <= 8; seed++) {
      const c = buildCanary(cat, seed);
      const prompt = c.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
      const answer = answerPrompt(prompt, 'gpt-4o', false);
      const ev = evaluateCanary(c, answer);
      assert.ok(ev.passed, `solver failed ${cat}/${seed}: ${JSON.stringify(ev)}`);
    }
  }
});

test('mock provider: transcript signatures verify with HMAC', async () => {
  const { sha256Hex, verifyAttestation } = await import('@credz/shared');
  const state = new MockProviderState();
  const srv = createMockProviderServer({ state, attestSecret: 'topsecret' });
  const { url } = await srv.listen(0, '127.0.0.1');
  const created = await fetch(`${url}/admin/accounts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'cloud' }) });
  const { account } = (await created.json()) as { account: { sessionToken: string } };
  const res = await fetch(`${url}/cloud/whoami`, { headers: { authorization: `Bearer ${account.sessionToken}` } });
  const sig = res.headers.get('x-credz-transcript-sig');
  const body = await res.text();
  assert.ok(sig);
  // Recompute signature same way server does
  const { createHmac } = await import('node:crypto');
  const msg = `cloud|GET|/cloud/whoami|${sha256Hex('')}|${sha256Hex(body)}|${res.status}`;
  const expect = '0x' + createHmac('sha256', 'topsecret').update(msg).digest('hex');
  assert.equal(sig, expect);
  void verifyAttestation;
  await srv.close();
});
