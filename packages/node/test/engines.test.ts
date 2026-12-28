import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MockProviderState, createMockProviderServer, type MockProviderServer } from '../../mock-provider/src/index.js';
import { makeOpenAiWebEngine, makeAnthropicWebEngine, makeCopilotEngine, makeCloudCreditsEngine, makeMockEngine, EngineError } from '../src/engines/index.js';
import type { TaskPayload } from '@credz/shared';
import { countTokens } from '@credz/shared';

let state: MockProviderState;
let server: MockProviderServer;
let base: string;

before(async () => {
  state = new MockProviderState();
  server = createMockProviderServer({ state, chunkDelayMs: 0, wordsPerChunk: 4 });
  const l = await server.listen(0, '127.0.0.1');
  base = l.url;
});
after(async () => {
  await server.close();
});

function task(over: Partial<TaskPayload>): TaskPayload {
  return {
    taskId: 'tsk_test',
    executionMode: 'SESSION_PROXY',
    targetModel: 'gpt-4o',
    slotId: 'slot_1',
    sessionId: 'sess_1',
    compiled: { messages: [], prompt: 'Say hello', wrapper: 'RAW', stream: true },
    timeoutMs: 15000,
    createdAtMs: Date.now(),
    isCanary: false,
    ...over,
  } as TaskPayload;
}

const ctx = () => ({ endpoints: { openai: base, anthropic: base, copilot: base, cloud: base } });

async function createAccount(provider: string) {
  const res = await fetch(`${base}/admin/accounts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider }) });
  return (await res.json()) as { account: { id: string; sessionToken: string; ghuToken?: string } };
}

test('openai web engine: sentinel pow + stream + ephemeral cleanup', async () => {
  const { account } = await createAccount('openai');
  const engine = makeOpenAiWebEngine(ctx());
  const chunks: string[] = [];
  let meta: Record<string, unknown> = {};
  let usage = { inputTokens: 0, outputTokens: 0 };
  const out = await engine.execute(
    task({ credentials: { sessionToken: account.sessionToken }, compiled: { messages: [], prompt: 'Hello mock world', wrapper: 'RAW', stream: true } }),
    { onChunk: (t) => chunks.push(t), onUsage: (u) => { usage = { inputTokens: u.inputTokens, outputTokens: u.outputTokens }; }, onMeta: (m) => { meta = m as never; } },
    new AbortController().signal,
  );
  assert.ok(chunks.length > 0);
  assert.ok(chunks.join('').includes('Hello mock world'));
  assert.ok(out.ttftMs >= 0);
  assert.ok(meta.conversationId);
  assert.equal(meta.ephemeralCleaned, true);
  assert.ok(state.stats.hiddenConversations >= 1);
  void usage;
});

test('openai web engine: deactivated account maps to account_deactivated', async () => {
  const { account } = await createAccount('openai');
  await fetch(`${base}/admin/accounts/${account.id}/deactivate`, { method: 'POST' });
  const engine = makeOpenAiWebEngine(ctx());
  await assert.rejects(
    () => engine.execute(task({ credentials: { sessionToken: account.sessionToken } }), { onChunk: () => {}, onUsage: () => {}, onMeta: () => {} }, new AbortController().signal),
    (err: unknown) => err instanceof EngineError && err.providerErrorType === 'account_deactivated' && err.httpStatus === 403,
  );
});

test('openai web engine: exhausted quota maps to rate_limit with retryAfterMs', async () => {
  const { account } = await createAccount('openai');
  await fetch(`${base}/admin/accounts/${account.id}/exhaust-window`, { method: 'POST' });
  const engine = makeOpenAiWebEngine(ctx());
  await assert.rejects(
    () => engine.execute(task({ credentials: { sessionToken: account.sessionToken } }), { onChunk: () => {}, onUsage: () => {}, onMeta: () => {} }, new AbortController().signal),
    (err: unknown) => err instanceof EngineError && err.providerErrorType === 'rate_limit' && (err.retryAfterMs ?? 0) > 0,
  );
});

test('anthropic web engine: org discovery, completion stream, conversation delete', async () => {
  const { account } = await createAccount('anthropic');
  const engine = makeAnthropicWebEngine(ctx());
  const chunks: string[] = [];
  let meta: Record<string, unknown> = {};
  let usage = { inputTokens: 0, outputTokens: 0 };
  await engine.execute(
    task({ targetModel: 'claude-3-5-sonnet', credentials: { sessionToken: account.sessionToken }, compiled: { messages: [], prompt: 'Analyze this doc', wrapper: 'RAW', stream: true } }),
    { onChunk: (t) => chunks.push(t), onUsage: (u) => { usage = { inputTokens: u.inputTokens, outputTokens: u.outputTokens }; }, onMeta: (m) => { meta = m as never; } },
    new AbortController().signal,
  );
  assert.ok(chunks.join('').length > 0);
  assert.ok(usage.inputTokens > 0 && usage.outputTokens > 0);
  assert.equal(meta.ephemeralCleaned, true);
});

test('copilot engine: token exchange + ghost telemetry keeps account alive over 10 chats', async () => {
  const { account } = await createAccount('copilot');
  const engine = makeCopilotEngine(ctx());
  for (let i = 0; i < 10; i++) {
    const chunks: string[] = [];
    await engine.execute(
      task({ executionMode: 'COPILOT', targetModel: 'gpt-4o', credentials: { ghuToken: account.ghuToken }, compiled: { messages: [{ role: 'user', content: 'hi ' + i }], wrapper: 'OPENAI_NATIVE', stream: true } }),
      { onChunk: (t) => chunks.push(t), onUsage: () => {}, onMeta: () => {} },
      new AbortController().signal,
    );
    assert.ok(chunks.join('').length > 0);
  }
  // Account must not be flagged because ghost IDE telemetry was sent
  const a = state.accounts.get(account.id)!;
  assert.equal(a.status, 'active');
  assert.ok(a.autocompleteRequests >= 20);
});

test('cloud credits engine: OpenAI-native streaming with usage', async () => {
  const { account } = await createAccount('cloud');
  const engine = makeCloudCreditsEngine(ctx());
  const chunks: string[] = [];
  let usage = { inputTokens: 0, outputTokens: 0, upstreamModel: '' };
  await engine.execute(
    task({ executionMode: 'CLOUD_CREDITS', targetModel: 'gpt-4o', credentials: { apiKey: account.sessionToken }, compiled: { messages: [{ role: 'user', content: 'Summarize the report' }], wrapper: 'OPENAI_NATIVE', stream: true } }),
    { onChunk: (t) => chunks.push(t), onUsage: (u) => { usage = { inputTokens: u.inputTokens, outputTokens: u.outputTokens, upstreamModel: u.upstreamModel ?? '' }; }, onMeta: () => {} },
    new AbortController().signal,
  );
  assert.ok(chunks.join('').length > 0);
  assert.ok(usage.inputTokens > 0);
  assert.ok(usage.outputTokens > 0);
});

test('mock engine: streams deterministically and computes canary answers exactly', async () => {
  const { buildCanary, evaluateCanary } = await import('@credz/shared');
  const engine = makeMockEngine({ chunkDelayMs: 0 });
  const c = buildCanary('arithmetic', 42);
  const prompt = c.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
  const chunks: string[] = [];
  let usage = { inputTokens: 0, outputTokens: 0 };
  await engine.execute(
    task({ executionMode: 'MOCK', credentials: undefined, compiled: { messages: [], prompt, wrapper: 'XML_SCHEMA_ENFORCED', stream: true } }),
    { onChunk: (t) => chunks.push(t), onUsage: (u) => { usage = { inputTokens: u.inputTokens, outputTokens: u.outputTokens }; }, onMeta: () => {} },
    new AbortController().signal,
  );
  const answer = chunks.join('');
  const ev = evaluateCanary(c, answer);
  assert.ok(ev.passed, JSON.stringify(ev));
  assert.ok(usage.inputTokens > 0 && usage.outputTokens > 0);
  assert.equal(usage.inputTokens, countTokens(prompt));
});

test('mock engine: aborts promptly', async () => {
  const engine = makeMockEngine({ chunkDelayMs: 50 });
  const ctrl = new AbortController();
  const p = engine.execute(
    task({ executionMode: 'MOCK', compiled: { messages: [], prompt: 'A fairly long prompt that will stream for a while ' .repeat(20), wrapper: 'RAW', stream: true } }),
    { onChunk: () => {}, onUsage: () => {}, onMeta: () => {} },
    ctrl.signal,
  );
  setTimeout(() => ctrl.abort(), 80);
  await assert.rejects(() => p, (e: unknown) => e instanceof EngineError && e.code === 'aborted');
});

test('ptu engine: PTU_SIDECAR dispatches to the enterprise endpoint with the PTU key', async () => {
  const { makePtuEngine } = await import('../src/engines/index.js');
  const { account } = await createAccount('cloud');
  const engine = makePtuEngine({ endpoints: { openai: base, anthropic: base, copilot: base, cloud: base } });
  const chunks: string[] = [];
  let usage = { inputTokens: 0, outputTokens: 0 };
  const outcome = await engine.execute(
    task({
      executionMode: 'PTU_SIDECAR',
      targetModel: 'gpt-4o',
      credentials: { apiKey: account.sessionToken, baseUrl: base },
      compiled: { messages: [{ role: 'user', content: 'PTU hello' }], wrapper: 'OPENAI_NATIVE', stream: true, logprobs: true, topLogprobs: 4 },
    }),
    {
      onChunk: (t) => chunks.push(t),
      onUsage: (u) => { usage = { inputTokens: u.inputTokens, outputTokens: u.outputTokens }; },
      onMeta: () => {},
      onLogprobs: () => {},
    },
    new AbortController().signal,
  );
  assert.ok(chunks.join('').length > 0, 'ptu engine streamed text');
  assert.ok(usage.inputTokens > 0 && usage.outputTokens > 0, 'ptu engine reported usage');
  assert.equal(outcome.finishReason, 'stop');
});

test('ptu engine: reports missing PTU credentials loudly instead of faking', async () => {
  const { makePtuEngine } = await import('../src/engines/index.js');
  const engine = makePtuEngine({ endpoints: { openai: base, anthropic: base, copilot: base, cloud: base } });
  await assert.rejects(
    () =>
      engine.execute(
        task({ executionMode: 'PTU_SIDECAR', targetModel: 'gpt-4o', credentials: {}, compiled: { messages: [{ role: 'user', content: 'x' }], wrapper: 'RAW', stream: true } }),
        { onChunk: () => {}, onUsage: () => {}, onMeta: () => {} },
        new AbortController().signal,
      ),
    (e: unknown) => e instanceof EngineError && e.code === 'missing_credentials',
  );
});

test('byok engine: posts to {baseUrl}/chat/completions with the BYOK key and streams', async () => {
  const { makeByokEngine } = await import('../src/engines/index.js');
  const seen: { url: string; auth: string | null; body: Record<string, unknown> } = { url: '', auth: null, body: {} };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.url = String(url);
    seen.auth = new Headers(init.headers).get('authorization');
    seen.body = JSON.parse(String(init.body)) as Record<string, unknown>;
    const sse = [
      'data: {"model":"gpt-4o","choices":[{"delta":{"content":"Hello "}}]}',
      'data: {"choices":[{"delta":{"content":"BYOK"}}]}',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":3}}',
      'data: [DONE]',
    ].join('\n\n') + '\n\n';
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  const engine = makeByokEngine({ endpoints: { openai: base, anthropic: base, copilot: base, cloud: base }, fetchImpl });
  const chunks: string[] = [];
  let usage = { inputTokens: 0, outputTokens: 0 };
  const outcome = await engine.execute(
    task({
      executionMode: 'BYOK',
      targetModel: 'gpt-4o',
      credentials: { apiKey: 'sk-byok-test', baseUrl: 'https://api.example.com/v1' },
      compiled: { messages: [{ role: 'user', content: 'hi' }], wrapper: 'OPENAI_NATIVE', stream: true },
    }),
    { onChunk: (t) => chunks.push(t), onUsage: (u) => { usage = { inputTokens: u.inputTokens, outputTokens: u.outputTokens }; }, onMeta: () => {} },
    new AbortController().signal,
  );
  assert.equal(seen.url, 'https://api.example.com/v1/chat/completions');
  assert.equal(seen.auth, 'Bearer sk-byok-test');
  assert.equal(seen.body.model, 'gpt-4o');
  assert.equal(chunks.join(''), 'Hello BYOK');
  assert.deepEqual(usage, { inputTokens: 7, outputTokens: 3 });
  assert.equal(outcome.finishReason, 'stop');
});

test('byok engine: honors deployment override, pathPrefix, extraHeaders and extraBody', async () => {
  const { makeByokEngine } = await import('../src/engines/index.js');
  const seen: { url: string; headers: Headers; body: Record<string, unknown> } = { url: '', headers: new Headers(), body: {} };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.url = String(url);
    seen.headers = new Headers(init.headers);
    seen.body = JSON.parse(String(init.body)) as Record<string, unknown>;
    const sse = 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  const engine = makeByokEngine({ endpoints: { openai: base, anthropic: base, copilot: base, cloud: base }, fetchImpl });
  await engine.execute(
    task({
      executionMode: 'BYOK',
      targetModel: 'gpt-4o',
      credentials: {
        apiKey: 'sk-byok-test',
        baseUrl: 'https://azure.example.com/openai',
        deployment: 'my-deployment',
        pathPrefix: '/deployments/my-deployment',
        extraHeaders: { 'api-key': 'sk-byok-test' },
        extraBody: { reasoning_effort: 'low' },
      },
      compiled: { messages: [{ role: 'user', content: 'hi' }], wrapper: 'OPENAI_NATIVE', stream: true },
    }),
    { onChunk: () => {}, onUsage: () => {}, onMeta: () => {} },
    new AbortController().signal,
  );
  assert.equal(seen.url, 'https://azure.example.com/openai/deployments/my-deployment/chat/completions');
  assert.equal(seen.body.model, 'my-deployment');
  assert.equal(seen.headers.get('api-key'), 'sk-byok-test');
  assert.equal(seen.body.reasoning_effort, 'low');
});

test('byok engine: reports missing key and missing base URL loudly instead of faking', async () => {
  const { makeByokEngine } = await import('../src/engines/index.js');
  const engine = makeByokEngine({ endpoints: { openai: base, anthropic: base, copilot: base, cloud: base } });
  const events = { onChunk: () => {}, onUsage: () => {}, onMeta: () => {} };
  await assert.rejects(
    () =>
      engine.execute(
        task({ executionMode: 'BYOK', targetModel: 'gpt-4o', credentials: { baseUrl: 'https://api.example.com/v1' }, compiled: { messages: [{ role: 'user', content: 'x' }], wrapper: 'RAW', stream: true } }),
        events,
        new AbortController().signal,
      ),
    (e: unknown) => e instanceof EngineError && e.code === 'missing_credentials',
  );
  await assert.rejects(
    () =>
      engine.execute(
        task({ executionMode: 'BYOK', targetModel: 'gpt-4o', credentials: { apiKey: 'sk-byok-test' }, compiled: { messages: [{ role: 'user', content: 'x' }], wrapper: 'RAW', stream: true } }),
        events,
        new AbortController().signal,
      ),
    (e: unknown) => e instanceof EngineError && e.code === 'missing_base_url',
  );
});
