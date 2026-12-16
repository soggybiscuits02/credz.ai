/**
 * V2-native demo seeding helpers (full blueprint, end-to-end).
 *
 * Everything here uses only public APIs + the mock provider admin routes + the
 * local notary, so the seed flow exercises the exact paths production users,
 * minters and stakers take:
 *
 *   supply   — cloud-credits session (enterprise sub-key) + local vLLM session,
 *              both with REAL notarized zkTLS proofs (`{statement, proof}`),
 *   demand   — buyer deposit + EIP-712 SpendVoucher + chat request,
 *   audit    — canary + TOPLOC logit audit (router reference oracle),
 *   settle   — epoch settlement (on-chain when a settlement chain is wired),
 *   chain    — optional buyer on-chain deposit + supplier bond/claim (manifest).
 *
 * No legacy consumer-subscription sessions are registered: V2 supply routing is
 * authorized capacity only.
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
import { NotaryService, sessionRegistrationStatement } from '@credz/notary';
import type { RouterCore } from '@credz/router';

export interface SeedOptions {
  core: RouterCore;
  apiUrl: string;
  providerUrl: string;
  notaryUrl?: string;
  /** Embedded notary service (used to notarize session-registration proofs). */
  notaryService?: NotaryService;
  logger: Logger;
  /** Optional deployment manifest (scripts/deploy.ts) for the on-chain leg. */
  manifest?: {
    chainId: number;
    clearinghouse: string;
    usdc: string;
    enclaveRegistry?: string;
    rpcUrl?: string;
  };
  /** RPC URL for the local chain (when `manifest` is given). */
  rpcUrl?: string;
  /** Skip the on-chain buyer deposit/claim leg even when a manifest is present. */
  skipChain?: boolean;
}

export interface SeedResult {
  minter: string;
  buyer: string;
  staker: string;
  sessions: Array<{ sessionId: string; provider: string; providerUserId: string }>;
  depositMicro: string;
  chatStatus: number;
  chatTextPreview: string;
  settlement?: { epochId: number; merkleRoot: string; treeSize: number; txHash: string | null; submittedOnChain: boolean };
  canary?: { canaryId: string; passed: boolean } | null;
  chain?: { buyerDepositTx?: string; settledOnChain?: boolean } | null;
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

/**
 * Mint a real zkTLS session-registration proof: build the statement, notarize
 * it against the (embedded) notary log, and return `{statement, proof}` exactly
 * as a minter's browser/mobile wallet would.
 */
export async function notarizedSessionProof(args: {
  notaryService: NotaryService;
  provider: string;
  providerUserId: string;
  /** Optional SPKI hash that a TLS oracle observed for the provider endpoint. */
  serverCertSpkiHash?: string;
  plan?: string;
}): Promise<{ statement: Record<string, unknown>; proof: Record<string, unknown> }> {
  const statement = sessionRegistrationStatement({
    provider: args.provider,
    url: `https://provider.credz.local/${args.provider}/v1/whoami`,
    status: 200,
    responseBody: JSON.stringify({ activeSubscription: true, account: args.providerUserId, scope: ['chat.completions'] }),
    serverCertSpkiHash: args.serverCertSpkiHash ?? `0x${'11'.repeat(32)}`,
    providerUserId: args.providerUserId,
    activeSubscription: true,
    ...(args.plan ? { plan: args.plan } : {}),
    salt: 'credz-devnet-seed',
  });
  const { proof } = await args.notaryService.notarize({ statement });
  return { statement: statement as unknown as Record<string, unknown>, proof: proof as unknown as Record<string, unknown> };
}

export async function seedDemo(opts: SeedOptions): Promise<SeedResult> {
  const { core, apiUrl, providerUrl, logger } = opts;
  const minter = demoSigner('minter-demo').signer.address;
  const buyer = demoSigner('buyer-demo');
  const staker = demoSigner('staker-dev').signer.address;

  // 1. Create provider accounts at the mock provider (the "seller" side).
  const cloudAcct = await createProviderAccount(providerUrl, 'cloud');

  // 2. Register V2 supply sessions with the router via public API — cloud
  //    credits (enterprise sub-key) and local open-weight (vLLM stand-in).
  const sessions: SeedResult['sessions'] = [];
  const register = async (
    provider: string,
    creds: Record<string, string>,
    providerUserId: string,
    models?: string[],
    plan?: string,
  ) => {
    const zkProof = opts.notaryService
      ? await notarizedSessionProof({ notaryService: opts.notaryService, provider, providerUserId, plan: plan ?? 'enterprise' })
      : undefined;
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
        quota_requests: 500,
        quota_window_seconds: 3600,
        min_jitter_ms: 0,
        ...(zkProof ? { zk_proof: zkProof } : {}),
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
  await register('cloud', { apiKey: cloudAcct.sessionToken, baseUrl: providerUrl }, cloudAcct.id, ['gpt-4o', 'gpt-4o-mini', 'claude-3-5-sonnet', 'o3-mini'], 'enterprise');
  await register('local', {}, 'local-vllm-1', ['llama-3.3-70b', 'qwen-2.5-coder', 'deepseek-r1'], 'owned-gpu');

  // 3. Fund the demo buyer via the public deposit endpoint ($100 demo ledger).
  const depositMicro = 100_000_000n; // $100
  const dep = await fetch(`${apiUrl}/v1/deposit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ buyer: buyer.signer.address, amount_micro: depositMicro.toString() }),
  });
  if (!dep.ok) logger.warn(`seed: deposit failed: ${dep.status} ${await dep.text().catch(() => '')}`);

  // 3b. Optional on-chain buyer deposit (real USDC into CredzClearinghouse).
  let buyerDepositTx: string | undefined;
  if (opts.manifest && opts.rpcUrl && !opts.skipChain) {
    try {
      const { CredzChainClient } = await import('@credz/sdk');
      const { defineChain } = await import('viem');
      const chainId = opts.manifest.chainId;
      const chain = defineChain({
        id: chainId,
        name: `credz-${chainId}`,
        nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
        rpcUrls: { default: { http: [opts.rpcUrl] } },
      });
      const onchain = new CredzChainClient({
        rpcUrl: opts.rpcUrl,
        chain,
        clearinghouse: opts.manifest.clearinghouse as `0x${string}`,
        usdc: opts.manifest.usdc as `0x${string}`,
        ...(opts.manifest.enclaveRegistry ? { enclaveRegistry: opts.manifest.enclaveRegistry as `0x${string}` } : {}),
        privateKey: buyer.privateKey,
      });
      const { depositTx } = await onchain.depositUsdc(5_000_000n);
      buyerDepositTx = depositTx;
      logger.info(`seed: buyer deposited 5 USDC on-chain (tx ${depositTx})`);
    } catch (err) {
      logger.warn(`seed: on-chain buyer deposit skipped: ${(err as Error).message}`);
    }
  }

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
  if (settled) {
    logger.info(`seed: epoch ${settled.epochId} settled root=${settled.merkleRoot.slice(0, 14)}… leaves=${settled.treeSize}${settled.submittedOnChain ? ` on-chain tx=${settled.txHash}` : ''}`);
  }

  return {
    minter,
    buyer: buyer.signer.address,
    staker,
    sessions,
    depositMicro: depositMicro.toString(),
    chatStatus: chatRes.status,
    chatTextPreview: chatText.slice(0, 140),
    ...(settled
      ? {
          settlement: {
            epochId: settled.epochId,
            merkleRoot: settled.merkleRoot,
            treeSize: settled.treeSize,
            txHash: settled.txHash,
            submittedOnChain: settled.submittedOnChain,
          },
        }
      : {}),
    canary: canary ? { canaryId: canary.canaryId, passed: canary.passed } : null,
    ...(buyerDepositTx ? { chain: { buyerDepositTx, settledOnChain: settled?.submittedOnChain } } : {}),
  };
}
