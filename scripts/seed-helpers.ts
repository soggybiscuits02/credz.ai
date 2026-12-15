/**
 * Demo seeding helpers shared by `scripts/dev.ts` and `scripts/seed-demo.ts`.
 *
 * Everything here uses only public APIs + the mock provider admin routes so the
 * seed flow exercises the same paths real users and minters would.
 */
import {
  demoSigner,
  resolveModel,
  voucherDomain,
  signVoucher,
  encodeVoucherHeader,
  HEADER_VOUCHER,
  epochIdAt,
  type Logger,
} from '@credz/shared';
import type { RouterCore } from '@credz/router';

export interface SeedOptions {
  core: RouterCore;
  apiUrl: string;
  providerUrl: string;
  notaryUrl?: string;
  logger: Logger;
}

export interface SeedResult {
  minter: string;
  buyer: string;
  staker: string;
  sessions: Array<{ sessionId: string; provider: string; providerUserId: string }>;
  depositMicro: string;
  chatStatus: number;
  chatTextPreview: string;
}

async function createProviderAccount(providerUrl: string, provider: string): Promise<{ id: string; sessionToken: string; apiKey?: string }> {
  const res = await fetch(`${providerUrl}/admin/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider }),
  });
  if (!res.ok) throw new Error(`mock provider account creation failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { account: { id: string; sessionToken: string; apiKey?: string } };
  return body.account;
}

export async function seedDemo(opts: SeedOptions): Promise<SeedResult> {
  const { core, apiUrl, providerUrl, logger } = opts;
  const minter = demoSigner('minter-demo').signer.address;
  const buyer = demoSigner('buyer-demo');
  const staker = demoSigner('staker-dev').signer.address;

  // 1. Create provider accounts at the mock provider (the "seller" side).
  const openaiAcct = await createProviderAccount(providerUrl, 'openai');
  const anthropicAcct = await createProviderAccount(providerUrl, 'anthropic');

  // 2. Register quota sessions with the router via public API.
  const sessions: SeedResult['sessions'] = [];
  const register = async (provider: string, creds: Record<string, string>, providerUserId: string, models?: string[], plan?: string) => {
    const res = await fetch(`${apiUrl}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider,
        minter_wallet: minter,
        credentials: creds,
        provider_user_id: providerUserId,
        models,
        plan,
        quota_requests: 200,
        quota_window_seconds: 3600,
        min_jitter_ms: 25,
      }),
    });
    if (!res.ok) {
      logger.warn(`seed: session registration for ${provider} failed: ${res.status} ${await res.text()}`);
      return;
    }
    const out = (await res.json()) as { sessionId: string };
    sessions.push({ sessionId: out.sessionId, provider, providerUserId });
    logger.info(`seed: session ${out.sessionId} registered for ${provider} (account ${providerUserId})`);
  };
  await register('openai', { sessionToken: openaiAcct.sessionToken }, openaiAcct.id, ['gpt-4o', 'gpt-4o-mini', 'o3-mini'], 'plus');
  await register('anthropic', { sessionToken: anthropicAcct.sessionToken }, anthropicAcct.id, ['claude-3-5-sonnet', 'claude-3-5-haiku'], 'pro');

  // 3. Fund the demo buyer (demo ledger deposit; on-chain in production).
  const depositMicro = 25_000_000n; // $25
  core.upsertBuyer(buyer.signer.address, depositMicro, 'buyer-demo');
  const dep = await fetch(`${apiUrl}/v1/deposit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ buyer: buyer.signer.address, amount_micro: '100000000' }),
  });
  if (!dep.ok) logger.warn(`seed: deposit failed: ${dep.status}`);

  // 4. Make one chat request as the buyer (auto-voucher for $5).
  const domain = voucherDomain(core.chain.chainId, core.chain.verifyingContract);
  const message = { buyer: buyer.signer.address, epochId: BigInt(epochIdAt()), cumulativeUsdc: 5_000_000n, nonce: 1n };
  const sig = await signVoucher(buyer.signer, domain, message);
  const header = encodeVoucherHeader(message, sig);
  const chatRes = await fetch(`${apiUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [HEADER_VOUCHER]: header },
    body: JSON.stringify({
      model: 'gpt-4o',
      stream: false,
      messages: [
        { role: 'system', content: 'You are a concise assistant for the credz.ai demo.' },
        { role: 'user', content: 'In one sentence, explain how a DePIN clearinghouse pays idle AI compute suppliers.' },
      ],
    }),
  });
  const chatBody = (await chatRes.json().catch(() => ({}))) as { choices?: Array<{ message?: { content?: string } }>; error?: { message?: string } };
  const chatText = chatBody.choices?.[0]?.message?.content ?? chatBody.error?.message ?? '';
  logger.info(`seed: demo chat ${chatRes.status} — ${chatText.slice(0, 110).replace(/\n/g, ' ')}…`);

  // 5. One canary for the transparency log.
  const modelSpec = resolveModel('gpt-4o');
  const canary = modelSpec
    ? await core.runCanary({ model: modelSpec, seed: 7 }).catch((err: unknown) => {
      logger.warn(`seed: canary failed: ${(err as Error).message}`);
      return null;
    })
    : null;
  if (canary) logger.info(`seed: canary passed=${String(canary.passed)} canaryId=${canary.canaryId ?? '-'}`);

  // 6. Settle the current epoch so the dashboard shows a real root + proofs.
  const settled = await core.settlement.settleEpoch().catch((err: unknown) => {
    logger.warn(`seed: settlement failed: ${(err as Error).message}`);
    return null;
  });
  if (settled) logger.info(`seed: epoch ${settled.epochId} settled root=${settled.merkleRoot.slice(0, 14)}… leaves=${settled.treeSize}`);

  return {
    minter,
    buyer: buyer.signer.address,
    staker,
    sessions,
    depositMicro: depositMicro.toString(),
    chatStatus: chatRes.status,
    chatTextPreview: chatText.slice(0, 140),
  };
}
