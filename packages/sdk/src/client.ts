/**
 * credz.ai buyer SDK.
 *
 * A thin, dependency-light client for the credz.ai OpenAI-compatible router:
 *   - `VoucherManager` signs EIP-712 `SpendVoucher`s with the buyer's wallet
 *     (viem local account), persisting the monotonic cumulative counter.
 *   - `CredzClient` speaks OpenAI chat/completions, streaming SSE, embeddings
 *     are not proxied (use a cloud session), files, batches, and the protocol
 *     endpoints (deposit, me, sessions, earnings, settlements).
 *
 * The client is drop-in compatible with the `openai` SDK pattern:
 *   const client = new CredzClient({ baseUrl, account });
 *   const stream = await client.chat.completions.create({ model, stream: true, messages });
 */
import {
  createWalletClient,
  http,
  type Account,
  type Chain,
  type Hex,
  type Transport,
  type WalletClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';
import {
  HEADER_VOUCHER,
  HEADER_EPOCH,
  epochIdAt,
  decodeVoucherHeader,
  encodeVoucherHeader,
  voucherDomain,
  type SpendVoucherMessage,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ChatCompletionChunk,
  type ApiUsage,
} from '@credz/shared';

export interface VoucherManagerOptions {
  /** viem local account (or any Account that can sign typed data). */
  account: Account;
  /** Chain id of the clearinghouse deployment (default 8453 = Base). */
  chainId?: number;
  /** CredzClearinghouse contract address (the EIP-712 verifyingContract). */
  verifyingContract: `0x${string}`;
  /** Start cumulative value in micro-USDC (default 0). */
  initialCumulative?: bigint;
  /** Start nonce (restored from persistence). */
  initialNonce?: bigint;
  /** Optional persistence hook called whenever the cumulative value changes. */
  onPersist?: (state: { cumulativeUsdc: bigint; nonce: bigint; epochId: bigint }) => void;
}

/**
 * Signs monotonically increasing EIP-712 spend vouchers. The voucher is a
 * *cap*: the router bills against `cumulativeUsdc` and enforces
 * `spent <= cumulativeUsdc <= deposit`. Never sign a higher cumulative value
 * than the buyer is willing to spend on-chain.
 */
export class VoucherManager {
  readonly chainId: number;
  readonly verifyingContract: `0x${string}`;
  readonly address: `0x${string}`;
  private cumulativeUsdc: bigint;
  private nonce: bigint;
  private epochId: bigint;
  private readonly onPersist: VoucherManagerOptions['onPersist'];

  constructor(private readonly opts: VoucherManagerOptions) {
    this.chainId = opts.chainId ?? 8453;
    this.verifyingContract = opts.verifyingContract;
    this.address = opts.account.address;
    this.cumulativeUsdc = opts.initialCumulative ?? 0n;
    this.nonce = opts.initialNonce ?? 0n;
    this.epochId = 0n;
    this.onPersist = opts.onPersist;
  }

  /** Current cumulative cap, nonce, and last epoch used. */
  get state(): { cumulativeUsdc: bigint; nonce: bigint; epochId: bigint } {
    return { cumulativeUsdc: this.cumulativeUsdc, nonce: this.nonce, epochId: this.epochId };
  }

  domain() {
    return voucherDomain(this.chainId, this.verifyingContract);
  }

  /**
   * Advance the spend cap by `deltaMicroUsdc` and sign a fresh voucher for the
   * current epoch. Returns the header value to send as `x-credz-voucher`.
   */
  async raiseCap(deltaMicroUsdc: bigint): Promise<{ header: string; message: SpendVoucherMessage; signature: Hex; epochId: number }> {
    this.cumulativeUsdc += deltaMicroUsdc;
    this.nonce += 1n;
    const epoch = epochIdAt();
    this.epochId = BigInt(epoch);
    const message: SpendVoucherMessage = {
      buyer: this.address,
      epochId: this.epochId,
      cumulativeUsdc: this.cumulativeUsdc,
      nonce: this.nonce,
    };
    const signature = await signTypedData(this.opts.account, this.domain(), message);
    const header = encodeVoucherHeader(message, signature);
    this.onPersist?.({ cumulativeUsdc: this.cumulativeUsdc, nonce: this.nonce, epochId: this.epochId });
    return { header, message, signature, epochId: epoch };
  }

  /** Sign a voucher with an explicit cumulative cap (for advanced callers). */
  async signFor(cumulativeUsdc: bigint, epochId?: number): Promise<{ header: string; message: SpendVoucherMessage; signature: Hex }> {
    if (cumulativeUsdc < this.cumulativeUsdc) throw new Error('voucher cumulative value cannot decrease');
    this.cumulativeUsdc = cumulativeUsdc;
    this.nonce += 1n;
    const epoch = BigInt(epochId ?? epochIdAt());
    this.epochId = epoch;
    const message: SpendVoucherMessage = { buyer: this.address, epochId: epoch, cumulativeUsdc, nonce: this.nonce };
    const signature = await signTypedData(this.opts.account, this.domain(), message);
    const header = encodeVoucherHeader(message, signature);
    this.onPersist?.({ cumulativeUsdc, nonce: this.nonce, epochId: epoch });
    return { header, message, signature };
  }
}

async function signTypedData(account: Account, domain: ReturnType<typeof voucherDomain>, message: SpendVoucherMessage): Promise<Hex> {
  const signer = (account as { signTypedData?: (args: unknown) => Promise<Hex> }).signTypedData;
  if (!signer) throw new Error('account cannot sign typed data (use a local/JSON-RPC account with signTypedData)');
  return signer.call(account, {
    domain: { ...domain, verifyingContract: domain.verifyingContract },
    types: SPEND_VOUCHER_TYPES,
    primaryType: 'SpendVoucher',
    message,
  });
}

/** EIP-712 types for the clearinghouse voucher (mirrors @credz/shared). */
export const SPEND_VOUCHER_TYPES = {
  SpendVoucher: [
    { name: 'buyer', type: 'address' },
    { name: 'epochId', type: 'uint256' },
    { name: 'cumulativeUsdc', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const;

export interface CredzClientOptions {
  baseUrl: string;
  account: Account;
  chainId?: number;
  verifyingContract: `0x${string}`;
  /** How much to raise the voucher cap per auto-sign (micro-USDC; default $1). */
  autoCapStepMicroUsdc?: bigint;
  /** Optional custom fetch (defaults to globalThis.fetch). */
  fetch?: typeof fetch;
  /** Optional initial voucher state from persistent storage. */
  voucherState?: { cumulativeUsdc?: bigint; nonce?: bigint };
}

export class CredzApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body: unknown,
  ) {
    super(message);
    this.name = 'CredzApiError';
  }
}

export class CredzClient {
  readonly baseUrl: string;
  readonly vouchers: VoucherManager;
  readonly fetchImpl: typeof fetch;
  private autoCapStep: bigint;
  private currentHeader: string | null = null;

  readonly chat: { completions: { create: (req: ChatCompletionRequest) => Promise<ChatCompletionResponse>; createStream: (req: ChatCompletionRequest) => Promise<AsyncIterable<ChatCompletionChunk>> } };

  constructor(opts: CredzClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.fetchImpl = opts.fetch ?? fetch;
    this.autoCapStep = opts.autoCapStepMicroUsdc ?? 1_000_000n;
    this.vouchers = new VoucherManager({
      account: opts.account,
      chainId: opts.chainId,
      verifyingContract: opts.verifyingContract,
      ...(opts.voucherState?.cumulativeUsdc !== undefined ? { initialCumulative: opts.voucherState.cumulativeUsdc } : {}),
      ...(opts.voucherState?.nonce !== undefined ? { initialNonce: opts.voucherState.nonce } : {}),
    });
    const self = this;
    this.chat = {
      completions: {
        async create(req: ChatCompletionRequest): Promise<ChatCompletionResponse> {
          const res = await self.request('/v1/chat/completions', { method: 'POST', body: req, requireVoucher: true, stream: false });
          return (await res.json()) as ChatCompletionResponse;
        },
        async createStream(req: ChatCompletionRequest): Promise<AsyncIterable<ChatCompletionChunk>> {
          const res = await self.request('/v1/chat/completions', { method: 'POST', body: { ...req, stream: true }, requireVoucher: true, stream: true });
          if (!res.body) throw new Error('streaming response has no body');
          return parseSseChunks(res.body);
        },
      },
    };
  }

  /** Ensure we have a voucher header; raise the cap automatically if none exists. */
  async ensureVoucher(): Promise<string> {
    if (this.currentHeader) return this.currentHeader;
    const { header } = await this.vouchers.raiseCap(this.autoCapStep);
    this.currentHeader = header;
    return header;
  }

  /** Raise the spend cap and use the new voucher for subsequent requests. */
  async topUpCap(deltaMicroUsdc: bigint): Promise<string> {
    const { header } = await this.vouchers.raiseCap(deltaMicroUsdc);
    this.currentHeader = header;
    return header;
  }

  private async request(
    path: string,
    opts: { method?: string; body?: unknown; requireVoucher?: boolean; stream?: boolean; headers?: Record<string, string> },
  ): Promise<Response> {
    const headers: Record<string, string> = { accept: opts.stream ? 'text/event-stream' : 'application/json', ...(opts.headers ?? {}) };
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (opts.requireVoucher) headers[HEADER_VOUCHER] = await this.ensureVoucher();
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: opts.method ?? 'GET',
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    if (!res.ok) {
      const text = await res.text();
      let parsed: unknown = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        /* keep text */
      }
      const message = (parsed as { error?: { message?: string } })?.error?.message ?? `request failed: ${res.status}`;
      if (res.status === 401 && opts.requireVoucher) {
        // Voucher may have been superseded; re-sign a fresh one and retry once.
        this.currentHeader = null;
        return this.request(path, opts);
      }
      throw new CredzApiError(message, res.status, parsed);
    }
    return res;
  }

  async get<T = unknown>(path: string): Promise<T> {
    const res = await this.request(path, { method: 'GET' });
    return (await res.json()) as T;
  }

  async post<T = unknown>(path: string, body: unknown): Promise<T> {
    const res = await this.request(path, { method: 'POST', body });
    return (await res.json()) as T;
  }

  // ---- Convenience protocol wrappers -------------------------------------

  /** Demo ledger deposit (in production the deposit is an on-chain USDC transfer). */
  async deposit(amountMicroUsdc: bigint): Promise<unknown> {
    return this.post('/v1/deposit', { buyer: this.vouchers.address, amount_micro: amountMicroUsdc.toString() });
  }

  /** Buyer balance, spend, and active voucher state. */
  async me(): Promise<{ buyer: string; deposit_micro: string; spent_micro: string; available_micro: string; deposit_usdc: string; spent_usdc: string; available_usdc: string }> {
    return this.get(`/v1/me?buyer=${this.vouchers.address}`);
  }

  /** Cumulative + per-epoch earnings for a wallet (supply side). */
  async earnings(wallet: `0x${string}`): Promise<{ wallet: string; cumulative_micro: string; cumulative_usdc: string; epoch_id: number; roles?: Record<string, string>; proofs: unknown[] }> {
    return this.get(`/v1/earnings/${wallet}`);
  }

  /** Health probe for the router API. */
  async health(): Promise<{ ok: boolean; service: string; version: string; time: number }> {
    return this.get('/v1/health');
  }

  /** Full non-streaming completion helper that returns the text content. */
  async complete(model: string, messages: ChatCompletionRequest['messages'], extra: Partial<ChatCompletionRequest> = {}): Promise<{ text: string; raw: ChatCompletionResponse; usage: ApiUsage | null }> {
    const raw = await this.chat.completions.create({ model, messages, stream: false, ...extra });
    return { text: raw.choices[0]?.message.content ?? '', raw, usage: raw.usage ?? null };
  }

  /** Read a streaming completion and concatenate text deltas. */
  async completeStream(model: string, messages: ChatCompletionRequest['messages'], extra: Partial<ChatCompletionRequest> = {}, onDelta?: (text: string) => void): Promise<{ text: string; finishReason: string | null }> {
    const iter = await this.chat.completions.createStream({ model, messages, ...extra });
    let text = '';
    let finishReason: string | null = null;
    for await (const chunk of iter) {
      const c = chunk.choices[0];
      if (!c) continue;
      if (c.delta?.content) {
        text += c.delta.content;
        onDelta?.(c.delta.content);
      }
      if (c.finish_reason) finishReason = c.finish_reason;
    }
    return { text, finishReason };
  }
}

/**
 * Parse an OpenAI-style SSE response body into an async iterable of chunk
 * objects. Stops at `data: [DONE]`. Blank lines and comments are ignored.
 */
export async function* parseSseChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<ChatCompletionChunk> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') return;
        if (!data) continue;
        try {
          yield JSON.parse(data) as ChatCompletionChunk;
        } catch {
          /* skip malformed keep-alive */
        }
      }
    }
  } finally {
    reader.releaseLock?.();
  }
}

/**
 * Build a CredzClient from a private key. Convenience for scripts and tests.
 */
export function createClientFromPrivateKey(args: {
  privateKey: Hex;
  baseUrl: string;
  verifyingContract: `0x${string}`;
  chainId?: number;
  autoCapStepMicroUsdc?: bigint;
}): CredzClient {
  const account = privateKeyToAccount(args.privateKey);
  return new CredzClient({
    account,
    baseUrl: args.baseUrl,
    verifyingContract: args.verifyingContract,
    ...(args.chainId !== undefined ? { chainId: args.chainId } : {}),
    ...(args.autoCapStepMicroUsdc !== undefined ? { autoCapStepMicroUsdc: args.autoCapStepMicroUsdc } : {}),
  });
}

/** Buyers who prefer a JSON-RPC wallet (browser/MetaMask) can build a client with a WalletClient. */
export function walletClientFor(account: Account, transport: Transport = http(), chain: Chain = mainnet): WalletClient {
  return createWalletClient({ account, chain, transport });
}

export { decodeVoucherHeader, encodeVoucherHeader, epochIdAt, voucherDomain, HEADER_VOUCHER, HEADER_EPOCH };
export type { Account, Hex };
