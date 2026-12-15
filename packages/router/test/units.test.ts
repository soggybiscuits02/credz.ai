import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileRequest, finalizeCompletion, stripJsonFence } from '../src/compiler.js';
import { FenceStripper } from '../src/sse.js';
import { SessionVault } from '../src/vault.js';
import { Store } from '../src/store.js';
import { QuotaManager } from '../src/quota.js';
import { Ledger } from '../src/ledger.js';
import { createLogger, resolveModel, epochIdAt, type ChatCompletionRequest } from '@credz/shared';

const logger = createLogger('unit', 'silent');

test('compiler: cloud engine passes messages and tools natively (RAW)', () => {
  const req: ChatCompletionRequest = {
    model: 'gpt-4o',
    messages: [
      { role: 'system', content: 'be terse' },
      { role: 'user', content: 'hello' },
    ],
    tools: [{ type: 'function', function: { name: 'fn', description: 'd', parameters: { type: 'object' } } }],
    temperature: 0.2,
    max_tokens: 100,
  };
  const { compiled, promptText } = compileRequest(req, { engine: 'cloud' });
  assert.equal(compiled.wrapper, 'RAW');
  assert.equal(compiled.messages.length, 2);
  assert.equal(compiled.tools?.length, 1);
  assert.equal(compiled.temperature, 0.2);
  assert.equal(compiled.maxOutputTokens, 100);
  assert.ok(promptText.includes('hello'));
});

test('compiler: web engine without JSON/tools compiles transcript prompt (RAW)', () => {
  const req: ChatCompletionRequest = {
    model: 'gpt-4o',
    messages: [
      { role: 'system', content: 'sys instructions' },
      { role: 'user', content: 'do the thing' },
    ],
  };
  const { compiled } = compileRequest(req, { engine: 'openai_web' });
  assert.equal(compiled.wrapper, 'RAW');
  assert.ok(compiled.prompt?.includes('SYSTEM INSTRUCTIONS'));
  assert.ok(compiled.prompt?.includes('do the thing'));
  assert.equal(compiled.messages.length, 0);
});

test('compiler: web engine + json_object → XML schema enforced with schema block', () => {
  const req: ChatCompletionRequest = {
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'extract entities' }],
    response_format: { type: 'json_object' },
    temperature: 0,
  };
  const { compiled } = compileRequest(req, { engine: 'anthropic_web' });
  assert.equal(compiled.wrapper, 'XML_SCHEMA_ENFORCED');
  assert.ok(compiled.prompt?.includes('<schema>'));
  assert.ok(compiled.prompt?.includes('</schema>'));
  assert.ok(compiled.prompt?.includes('<input>'));
  assert.ok(compiled.prompt?.includes('extract entities'));
  assert.equal(compiled.unwrapJsonFence, true);
});

test('compiler: web engine + tools includes function signatures and tool-call spec', () => {
  const req: ChatCompletionRequest = {
    model: 'claude-3-5-sonnet',
    messages: [{ role: 'user', content: 'weather?' }],
    tools: [
      { type: 'function', function: { name: 'get_weather', description: 'weather lookup', parameters: { type: 'object', properties: { city: { type: 'string' } } } } },
    ],
  };
  const { compiled } = compileRequest(req, { engine: 'anthropic_web' });
  assert.equal(compiled.wrapper, 'XML_SCHEMA_ENFORCED');
  assert.equal(compiled.expectToolCalls, true);
  assert.ok(compiled.prompt?.includes('get_weather'));
  assert.ok(compiled.prompt?.includes('tool_calls'));
});

test('compiler: finalizeCompletion parses tool_calls JSON from fenced text', () => {
  const compiled = compileRequest(
    { model: 'gpt-4o', messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function', function: { name: 'f', parameters: {} } }] },
    { engine: 'openai_web' },
  ).compiled;
  const raw = '```json\n{"tool_calls":[{"name":"get_weather","arguments":{"city":"Paris"}}]}\n```';
  const out = finalizeCompletion({ rawText: raw, compiled, wantsTools: true, wantsJson: false });
  assert.equal(out.content, null);
  assert.equal(out.finishReason, 'tool_calls');
  assert.equal(out.toolCalls?.length, 1);
  assert.equal(out.toolCalls?.[0].function.name, 'get_weather');
  assert.deepEqual(JSON.parse(out.toolCalls![0].function.arguments), { city: 'Paris' });
});

test('compiler: finalizeCompletion strips fences for JSON mode', () => {
  const compiled = compileRequest({ model: 'gpt-4o', messages: [{ role: 'user', content: 'x' }], response_format: { type: 'json_object' } }, { engine: 'openai_web' }).compiled;
  const out = finalizeCompletion({ rawText: '```json\n{"a":1}\n```', compiled, wantsTools: false, wantsJson: true });
  assert.equal(out.content, '{"a":1}');
  assert.equal(out.finishReason, 'stop');
});

test('compiler: finalizeCompletion returns prose when tools requested but model replied in text', () => {
  const compiled = compileRequest({ model: 'gpt-4o', messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function', function: { name: 'f', parameters: {} } }] }, { engine: 'openai_web' }).compiled;
  const out = finalizeCompletion({ rawText: 'I think the answer is 4.', compiled, wantsTools: true, wantsJson: false });
  assert.equal(out.content, 'I think the answer is 4.');
  assert.equal(out.finishReason, 'stop');
});

test('compiler: stripJsonFence handles plain and nested fences', () => {
  assert.equal(stripJsonFence('```json\n{"x":1}\n```'), '{"x":1}');
  assert.equal(stripJsonFence('plain text'), 'plain text');
  assert.equal(stripJsonFence('  ```\n{"x":1}\n```  '), '{"x":1}');
});

test('FenceStripper: strips leading and trailing fences across arbitrary chunk splits', () => {
  const input = '```json\n{"answer": 42, "items": [1,2,3]}\n```';
  for (let size = 1; size <= 10; size++) {
    const s = new FenceStripper(true);
    let out = '';
    for (let i = 0; i < input.length; i += size) out += s.push(input.slice(i, i + size));
    out += s.end();
    assert.equal(out, '{"answer": 42, "items": [1,2,3]}', `chunk size ${size}`);
  }
});

test('FenceStripper: passes plain text through unchanged', () => {
  const input = 'Hello there, this is a normal reply with no fences at all.';
  for (let size = 1; size <= 7; size++) {
    const s = new FenceStripper(true);
    let out = '';
    for (let i = 0; i < input.length; i += size) out += s.push(input.slice(i, i + size));
    out += s.end();
    assert.equal(out, input, `chunk size ${size}`);
  }
});

test('FenceStripper: disabled passes through', () => {
  const s = new FenceStripper(false);
  assert.equal(s.push('```json\n{"a":1}'), '```json\n{"a":1}');
});

test('vault: seal/open round-trip and tamper rejection', () => {
  const store = new Store();
  const { vault } = SessionVault.loadOrCreate(store);
  const sealed = vault.seal({ sessionToken: 'secret-token', orgId: 'org-1' }, 'session:abc');
  assert.ok(!sealed.includes('secret-token'), 'sealed blob must not contain plaintext');
  const opened = vault.open(sealed, 'session:abc');
  assert.equal(opened.sessionToken, 'secret-token');
  assert.equal(opened.orgId, 'org-1');
  assert.throws(() => vault.open(sealed, 'session:wrong-aad'));
  store.close();
});

test('quota: window consumption, jitter, cooldown and eligible search', () => {
  const store = new Store();
  const quota = new QuotaManager(store, logger);
  const now = 1_000_000;
  store.run(
    `INSERT INTO sessions (id, provider, engine, minter_wallet, nullifier, models, status, credentials_sealed, quota_requests, quota_window_seconds, min_jitter_ms, window_start, window_count, created_at, updated_at)
     VALUES ('s1', 'openai', 'openai_web', '0xabc', '0xn1', '["gpt-4o"]', 'ACTIVE', 'x', 3, 3600, 1000, 0, 0, ?, ?)`,
    now, now,
  );
  const c1 = quota.tryConsume('s1', now);
  assert.ok(c1.ok);
  const c2 = quota.tryConsume('s1', now + 500); // inside jitter window
  assert.equal(c2.ok, false);
  if (!c2.ok) assert.equal(c2.reason, 'jitter');
  const c3 = quota.tryConsume('s1', now + 1001);
  assert.ok(c3.ok);
  const c4 = quota.tryConsume('s1', now + 2002);
  assert.ok(c4.ok);
  assert.equal(c4.ok && c4.windowRemaining, 0);
  const c5 = quota.tryConsume('s1', now + 3003);
  assert.equal(c5.ok, false);
  if (!c5.ok) assert.equal(c5.reason, 'quota_exhausted');
  // Window slides after windowSeconds
  const c6 = quota.tryConsume('s1', now + 3600 * 1000 + 10);
  assert.ok(c6.ok);
  // Eligible search respects cooldown
  quota.setCooldown('s1', now + 3600 * 1000 + 10 + 60_000);
  assert.equal(quota.findEligible({ model: 'gpt-4o', now: now + 3600 * 1000 + 20 }).length, 0);
  assert.equal(quota.findEligible({ model: 'gpt-4o', now: now + 3600 * 1000 + 10 + 62_000 }).length, 1);
  assert.equal(quota.effectiveStatus(store.get('SELECT * FROM sessions WHERE id = ?', 's1')!, now + 3600 * 1000 + 10 + 62_000), 'ACTIVE');
  store.close();
});

test('ledger: recordTaskEarnings conserves value exactly and aggregates cumulative by wallet', () => {
  const store = new Store();
  const treasury = '0x1111111111111111111111111111111111111111' as const;
  const audit = '0x2222222222222222222222222222222222222222' as const;
  const ledger = new Ledger(store, { treasuryWallet: treasury, auditWallet: audit, buyerDiscountBps: 8000 });
  const spec = resolveModel('claude-3-5-sonnet')!;
  const buyer = '0x3333333333333333333333333333333333333333' as const;
  const minter = '0x4444444444444444444444444444444444444444' as const;
  const staker = '0x5555555555555555555555555555555555555555' as const;
  const b = ledger.recordTaskEarnings({ epochId: epochIdAt(), taskId: 't1', buyer, minterWallet: minter, stakerWallet: staker, spec, usage: { inputTokens: 100_000, outputTokens: 20_000 } });
  assert.equal(b.minterMicroUsdc + b.stakerMicroUsdc + b.auditMicroUsdc + b.treasuryMicroUsdc, b.totalMicroUsdc);
  const rows = store.all<{ role: string; wallet: string; amount_micro: number }>("SELECT role, wallet, amount_micro FROM ledger WHERE task_id = 't1'");
  assert.equal(rows.length, 5);
  const spend = rows.find((r) => r.role === 'buyer')!;
  const earns = rows.filter((r) => r.role !== 'buyer').reduce((s, r) => s + r.amount_micro, 0);
  assert.equal(-spend.amount_micro, earns);
  const cum = ledger.cumulativeEarnings();
  assert.equal(cum.find((c) => c.wallet === minter)!.earnedMicro, b.minterMicroUsdc);
  assert.equal(cum.find((c) => c.wallet === staker)!.earnedMicro, b.stakerMicroUsdc);
  const st = ledger.stats();
  assert.equal(st.totalBuyerSpendMicro, b.totalMicroUsdc);
  store.close();
});

test('ledger: slash entry reduces payable balance', () => {
  const store = new Store();
  const treasury = '0x1111111111111111111111111111111111111111' as const;
  const audit = '0x2222222222222222222222222222222222222222' as const;
  const ledger = new Ledger(store, { treasuryWallet: treasury, auditWallet: audit, buyerDiscountBps: 8000 });
  const spec = resolveModel('gpt-4o')!;
  const epoch = epochIdAt();
  ledger.recordTaskEarnings({ epochId: epoch, taskId: 't1', buyer: '0x3333333333333333333333333333333333333333', minterWallet: '0x4444444444444444444444444444444444444444', stakerWallet: '0x5555555555555555555555555555555555555555', spec, usage: { inputTokens: 10_000, outputTokens: 5000 } });
  const before = ledger.cumulativeEarnings().find((c) => c.wallet === '0x5555555555555555555555555555555555555555')!.earnedMicro;
  assert.ok(before > 0n);
  store.run("INSERT INTO ledger (epoch_id, task_id, kind, wallet, role, amount_micro, created_at, settled) VALUES (?, NULL, 'slash', ?, 'staker', ?, ?, 0)", epoch, '0x5555555555555555555555555555555555555555', -Number(before), Date.now());
  const after = ledger.cumulativeEarnings().find((c) => c.wallet === '0x5555555555555555555555555555555555555555')?.earnedMicro ?? 0n;
  assert.equal(after, 0n);
  store.close();
});
