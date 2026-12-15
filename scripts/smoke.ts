/**
 * credz.ai end-to-end smoke test — boots the entire stack in-process on ephemeral
 * ports, then exercises the real buyer journey over HTTP:
 *
 *   health → models → session registration → deposit → voucher → chat (non-stream)
 *   → streaming chat → JSON mode → canary → batch → settlement → proof verify
 *   → earnings → dashboard
 *
 * Exit code 0 = all checks passed. Prints a step table.
 *
 * Usage: npm run smoke
 */
import { createLogger, demoSigner, voucherDomain, signVoucher, encodeVoucherHeader, HEADER_VOUCHER, epochIdAt, settlementLeaf } from '@credz/shared';
import { MockProviderState, createMockProviderServer } from '@credz/mock-provider';
import { NotaryService, createNotaryServer } from '@credz/notary';
import { StakerNode } from '@credz/node';
import { RouterCore, createApiServer } from '@credz/router';
import { CredzClient } from '@credz/sdk';
import { privateKeyToAccount } from 'viem/accounts';
import { buildMerkleTree } from '@credz/shared';

const logger = createLogger('smoke', 'warn');
const results: Array<{ step: string; ok: boolean; detail: string }> = [];
let failed = 0;

function check(step: string, ok: boolean, detail = ''): boolean {
  results.push({ step, ok, detail });
  if (!ok) failed++;
  return ok;
}

async function main() {
  // ---- Boot the stack -------------------------------------------------------
  const providerState = new MockProviderState();
  const providerServer = createMockProviderServer({ state: providerState, chunkDelayMs: 0, wordsPerChunk: 6 });
  const providerUrl = (await providerServer.listen(0, '127.0.0.1')).url;

  const notaryService = new NotaryService({ logId: 'credz-smoke-notary' });
  const notaryServer = createNotaryServer(notaryService);
  const notaryUrl = (await notaryServer.listen(0, '127.0.0.1')).url;

  const VERIFYING_CONTRACT = '0x4444444444444444444444444444444444444444' as const;
  const treasury = demoSigner('smoke-treasury').signer.address;
  const minter = demoSigner('smoke-minter').signer.address;
  const core = new RouterCore({
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    chain: { chainId: 8453, verifyingContract: VERIFYING_CONTRACT },
    treasuryWallet: treasury,
    auditWallet: demoSigner('smoke-audit').signer.address,
    allowUnverifiedSessions: true,
    canaryRate: 0,
    providerQuotas: {
      openai: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 },
      anthropic: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 },
      copilot: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 },
      cloud: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 },
      mock: { requests: 1000, windowSeconds: 3600, minJitterMs: 0 },
    },
    logger,
  });
  const gw = await core.startGateway(0, '127.0.0.1');
  const api = createApiServer({ core, logger });
  const apiUrl = (await api.listen(0, '127.0.0.1')).url;

  const node = new StakerNode({
    wallet: demoSigner('smoke-node').signer.address,
    gatewayHost: '127.0.0.1',
    gatewayPort: gw.port,
    engines: ['mock', 'cloud'],
    slots: [],
    endpoints: { openai: providerUrl, anthropic: providerUrl, copilot: providerUrl, cloud: providerUrl },
    logger,
  });
  await node.start();
  for (let i = 0; i < 100 && !node.isConnected; i++) await new Promise((r) => setTimeout(r, 20));
  check('stack boots: node connects to gateway', node.isConnected);

  try {
    // ---- 1. Health & models --------------------------------------------------
    const health = (await fetch(`${apiUrl}/v1/health`).then((r) => r.json())) as { ok: boolean; service: string };
    check('GET /v1/health', health.ok === true && health.service === 'credz-router');
    const models = (await fetch(`${apiUrl}/v1/models`).then((r) => r.json())) as { data: Array<{ id: string; credz?: { buyer_input_per_m?: number } }> };
    check('GET /v1/models lists gpt-4o', models.data.some((m) => m.id === 'gpt-4o'));
    check('GET /v1/models includes buyer pricing', models.data.find((m) => m.id === 'gpt-4o')?.credz?.buyer_input_per_m !== undefined);

    // ---- 2. Provider account + session registration -------------------------
    const acct = (await fetch(`${providerUrl}/admin/accounts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'cloud' }) }).then((r) => r.json())) as { account: { id: string; sessionToken: string } };
    const sessRes = await fetch(`${apiUrl}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'cloud', minter_wallet: minter, credentials: { apiKey: acct.account.sessionToken, baseUrl: providerUrl }, provider_user_id: acct.account.id, models: ['gpt-4o', 'gpt-4o-mini'], quota_requests: 500 }),
    });
    const sess = (await sessRes.json()) as { sessionId?: string; nullifier?: string; error?: string };
    check('POST /v1/sessions registers a quota session', sessRes.status === 200 && !!sess.sessionId, sess.error ?? '');
    check('session registration mints a nullifier', typeof sess.nullifier === 'string' && sess.nullifier.startsWith('0x'));
    // Register a mock session too, so structured-output checks can run deterministically
    await fetch(`${apiUrl}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'mock', minter_wallet: minter, credentials: { sessionToken: 'mock-smoke' }, provider_user_id: `mock-${Date.now()}`, models: ['gpt-4o', 'claude-3-5-sonnet'] }),
    });

    // ---- 3. Buyer SDK journey ------------------------------------------------
    const buyerKey = `0x${'77'.repeat(32)}` as const;
    const account = privateKeyToAccount(buyerKey);
    const client = new CredzClient({ baseUrl: apiUrl, account, chainId: 8453, verifyingContract: VERIFYING_CONTRACT, autoCapStepMicroUsdc: 10_000_000n });
    await client.deposit(50_000_000n);
    const me = await client.me();
    check('POST /v1/deposit credits the buyer', me.available_micro === '50000000');

    const { text, raw } = await client.complete('gpt-4o', [{ role: 'user', content: 'Explain credz.ai in one sentence.' }]);
    check('POST /v1/chat/completions returns a completion (SDK auto voucher)', raw.object === 'chat.completion' && text.length > 0, text.slice(0, 60));
    check('chat response reports token usage', (raw.usage?.total_tokens ?? 0) > 0);

    const streamed = await client.completeStream('gpt-4o', [{ role: 'user', content: 'Count from one to five.' }]);
    check('streaming chat yields deltas and finish_reason=stop', streamed.finishReason === 'stop' && streamed.text.length > 0);

    // Unverified request without a voucher must be 401
    const noVoucher = await fetch(`${apiUrl}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }) });
    check('request without a voucher is rejected 401', noVoucher.status === 401);

    // JSON mode with fence stripping (routed to the deterministic mock session? model gpt-4o may hit openai session — force cloud? use response_format on gpt-4o and accept parseable JSON either way)
    const jsonRes = await fetch(`${apiUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [HEADER_VOUCHER]: await client.topUpCap(5_000_000n) },
      body: JSON.stringify({
        model: 'gpt-4o',
        stream: false,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: 'Reply ONLY with JSON.' },
          { role: 'user', content: 'Compute the following expression step by step: (12 * 4 + 10) * 3. Return ONLY JSON of the form {"answer": <number>}.' },
        ],
      }),
    });
    const jsonBody = (await jsonRes.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const jsonText = jsonRes.status === 200 ? (jsonBody.choices?.[0]?.message?.content ?? '') : '';
    let jsonOk = false;
    try {
      const parsed = JSON.parse(jsonText) as { answer?: number };
      jsonOk = typeof parsed.answer === 'number';
    } catch {
      jsonOk = false;
    }
    check('JSON mode returns parseable JSON (fences stripped)', jsonOk, jsonText.slice(0, 60));

    // ---- 4. Canary audit -----------------------------------------------------
    const canaryRes = await fetch(`${apiUrl}/v1/admin/canary/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-4o', seed: 3 }) });
    const canary = (await canaryRes.json()) as { passed?: boolean; canaryId?: string };
    check('POST /v1/admin/canary/run passes on an honest node', canaryRes.status === 200 && canary.passed === true, `canary ${canary.canaryId ?? '-'}`);

    // ---- 5. Batch API --------------------------------------------------------
    const jsonl = [
      JSON.stringify({ custom_id: 'a', method: 'POST', url: '/v1/chat/completions', body: { model: 'gpt-4o', messages: [{ role: 'user', content: 'Say alpha.' }] } }),
      JSON.stringify({ custom_id: 'b', method: 'POST', url: '/v1/chat/completions', body: { model: 'gpt-4o', messages: [{ role: 'user', content: 'Say beta.' }] } }),
    ].join('\n');
    const fileForm = new FormData();
    fileForm.append('file', new Blob([jsonl], { type: 'application/jsonl' }), 'smoke.jsonl');
    fileForm.append('buyer', account.address);
    fileForm.append('purpose', 'batch');
    const fileRes = await fetch(`${apiUrl}/v1/files`, { method: 'POST', headers: { [HEADER_VOUCHER]: await client.topUpCap(5_000_000n) }, body: fileForm });
    const file = (await fileRes.json()) as { id?: string; error?: { message?: string } };
    check('POST /v1/files uploads a batch JSONL file', fileRes.status === 200 && !!file.id, file.error?.message ?? '');
    if (file.id) {
      const batchRes = await fetch(`${apiUrl}/v1/batches`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-credz-buyer': account.address }, body: JSON.stringify({ input_file_id: file.id, endpoint: '/v1/chat/completions', completion_window: '24h' }) });
      const batch = (await batchRes.json()) as { id?: string; status?: string; error?: { message?: string } };
      check('POST /v1/batches creates a batch', batchRes.status === 200 && !!batch.id, batch.error?.message ?? '');
      // Poll for terminal status
      let status = batch.status ?? '';
      for (let i = 0; i < 100 && !['completed', 'failed', 'cancelled', 'expired'].includes(status); i++) {
        await new Promise((r) => setTimeout(r, 50));
        const b = (await fetch(`${apiUrl}/v1/batches/${batch.id}`).then((r) => r.json())) as { status: string };
        status = b.status;
      }
      check('batch reaches completed status', status === 'completed', `status=${status}`);
      const outFile = (await fetch(`${apiUrl}/v1/batches/${batch.id}/output`).then((r) => r.text())).trim().split('\n').filter(Boolean);
      check('batch output file has 2 result lines', outFile.length === 2, `lines=${outFile.length}`);
    }

    // ---- 6. Settlement, proofs and earnings ----------------------------------
    const settleRes = await fetch(`${apiUrl}/v1/admin/settlement/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const settlement = (await settleRes.json()) as { epoch_id: number; merkle_root: string; tree_size: number; proofs: Array<{ wallet: string; cumulativeEarned: string; proof: `0x${string}`[] }> };
    check('POST /v1/admin/settlement/run settles an epoch with leaves', settleRes.status === 200 && settlement.tree_size >= 2, `tree_size=${settlement.tree_size}`);
    const leaves = settlement.proofs.map((p) => settlementLeaf(p.wallet as `0x${string}`, BigInt(p.cumulativeEarned)));
    const tree = buildMerkleTree(leaves);
    check('settlement Merkle root matches local recomputation', tree.root === settlement.merkle_root);
    const proofsOk = settlement.proofs.every((p, i) => tree.verify(leaves[i], p.proof));
    check('every settlement proof verifies against the root', proofsOk);
    const stakerProof = settlement.proofs.find((p) => p.wallet.toLowerCase() === node.config.wallet.toLowerCase());
    check('the staker node earned and appears in settlement leaves', !!stakerProof && BigInt(stakerProof.cumulativeEarned) > 0n);
    const earnings = (await fetch(`${apiUrl}/v1/earnings/${node.config.wallet}`).then((r) => r.json())) as { cumulative_micro?: string; proofs?: unknown[] };
    check('GET /v1/earnings/:wallet reports cumulative earnings and proofs', BigInt(earnings.cumulative_micro ?? '0') > 0n && (earnings.proofs?.length ?? 0) >= 1);

    // ---- 7. Notary -----------------------------------------------------------
    const notaryHealth = (await fetch(`${notaryUrl}/v1/health`).then((r) => r.json())) as { ok: boolean };
    check('notary health endpoint responds', notaryHealth.ok === true);

    // ---- 8. Dashboard & transparency ----------------------------------------
    const dashRes = await fetch(`${apiUrl}/v1/dashboard`);
    const dash = (await dashRes.json()) as { stats?: { tasks?: unknown }; economy?: { buyer_spend_usdc?: string }; recent_canaries?: unknown[] };
    check('GET /v1/dashboard returns stats and economy', dashRes.status === 200 && !!dash.stats && typeof dash.economy?.buyer_spend_usdc === 'string');
    const nullifiers = (await fetch(`${apiUrl}/v1/nullifiers`).then((r) => r.json())) as { data?: unknown[] };
    check('GET /v1/nullifiers lists registered sessions', Array.isArray(nullifiers.data) && nullifiers.data.length >= 2);
  } finally {
    await node.stop().catch(() => {});
    await api.close().catch(() => {});
    await notaryServer.close().catch(() => {});
    await providerServer.close().catch(() => {});
    core.close();
  }

  // ---- Report ----------------------------------------------------------------
  const width = Math.max(...results.map((r) => r.step.length), 10);
  console.log('\ncredz.ai smoke test');
  console.log('─'.repeat(width + 30));
  for (const r of results) {
    console.log(`${r.ok ? '✔' : '✖'}  ${r.step.padEnd(width)}  ${r.detail ? `[${r.detail}]` : ''}`);
  }
  console.log('─'.repeat(width + 30));
  console.log(`${results.length - failed}/${results.length} checks passed${failed ? ` — ${failed} FAILED` : ''}\n`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('smoke test crashed:', err);
  process.exit(1);
});
