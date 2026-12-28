/**
 * credz.ai Seller Node — pull-only connector core (shared by offscreen + tests).
 *
 * This is the browser-portable equivalent of `packages/node/src/ptu-connector.ts`.
 * It speaks ONLY the router's public HTTP surface:
 *
 *   POST {routerUrl}/v1/internal/ptu/poll      { nodeId, utilization, inFlight, maxConcurrent, models }
 *        -> { lease: { leaseId, model, prompt } | null, preempt, pollAfterMs }
 *   POST {routerUrl}/v1/internal/ptu/complete  { leaseId, result?, preempted?, error? }
 *
 * COMPLIANCE: the extension ONLY attaches capacity the seller is authorized to
 * resell — enterprise PTU headroom, enterprise cloud credits (a tenant sub-key
 * scoped to chat.completions), a bring-your-own-key OpenAI-compatible endpoint
 * (the seller's own API key, provisioned on the provider's developer console),
 * or a local open-weight endpoint (vLLM / Ollama / llama.cpp) on hardware the
 * seller owns. There is NO consumer-subscription
 * DOM scraping, NO session-cookie reuse, NO anti-bot evasion, and the
 * extension never touches chatgpt.com / claude.ai / any consumer web UI.
 *
 * No build step: plain ESM, runs in a browser service worker, an offscreen
 * document, or Node (for tests).
 */

/** @typedef {'ptu' | 'cloud' | 'local' | 'byok'} CapacityKind */

/**
 * @typedef {Object} ConnectorConfig
 * @property {string} routerUrl          Router base URL, e.g. https://router.credz.ai
 * @property {string} nodeId             Registered node id (advertised in hello)
 * @property {CapacityKind} kind         Which authorized capacity this attaches
 * @property {string[]} models           Model ids this node can serve
 * @property {string} upstreamBaseUrl    OpenAI-compatible upstream base URL
 * @property {string} [upstreamApiKey]   Tenant scoped key for cloud/PTU/BYOK (kept in chrome.storage.local)
 * @property {string} [upstreamDeployment]
 * @property {() => number | Promise<number>} [utilization]
 * @property {number} [maxConcurrent]    Default 4
 * @property {typeof fetch} [fetchImpl]  Injectable fetch (tests)
 */

export const CONNECTOR_VERSION = '3.0.0';

/** Default poll backoff when the broker has no work. */
const DEFAULT_POLL_AFTER_MS = 500;
const MIN_IDLE_WAIT_MS = 50;

export class PullConnector {
  /**
   * @param {ConnectorConfig} config
   */
  constructor(config) {
    /** @type {ConnectorConfig} */
    this.config = config;
    this.f = config.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.running = false;
    this.loopPromise = null;
    this.inFlight = 0;
    /** @type {Set<AbortController>} */
    this.abortControllers = new Set();
    /** @type {{polls:number, leasesHandled:number, preempted:number, errors:number, lastPollAt:number, lastResultAt:number}} */
    this.stats = { polls: 0, leasesHandled: 0, preempted: 0, errors: 0, lastPollAt: 0, lastResultAt: 0 };
    /** @type {(evt: {type:string, [k:string]: unknown}) => void | undefined} */
    this.onEvent = undefined;
  }

  emit(type, data = {}) {
    try {
      this.onEvent?.({ type, ...data });
    } catch {
      /* listener errors are non-fatal */
    }
  }

  async start() {
    if (this.running) return;
    this.running = true;
    this.emit('started', { nodeId: this.config.nodeId });
    this.loopPromise = this.loop();
  }

  async stop() {
    this.running = false;
    for (const c of this.abortControllers) c.abort();
    this.abortControllers.clear();
    await this.loopPromise?.catch(() => undefined);
    this.emit('stopped', { nodeId: this.config.nodeId });
  }

  async currentUtilization() {
    if (typeof this.config.utilization === 'function') {
      try {
        return Number(await this.config.utilization()) || 0;
      } catch {
        return 0;
      }
    }
    return 0;
  }

  async loop() {
    while (this.running) {
      let pollAfterMs = DEFAULT_POLL_AFTER_MS;
      let gotLease = false;
      try {
        const res = await this.pollOnce();
        pollAfterMs = res.pollAfterMs;
        gotLease = res.lease !== null;
      } catch (err) {
        this.stats.errors++;
        this.emit('poll_error', { message: err instanceof Error ? err.message : String(err) });
        pollAfterMs = 1_000;
      }
      if (!this.running) break;
      // A handed-out lease means the broker has queued work: re-poll at once.
      const waitMs = gotLease ? 0 : Math.max(MIN_IDLE_WAIT_MS, pollAfterMs);
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    }
  }

  /** One poll cycle. Public for tests. */
  async pollOnce() {
    this.stats.polls++;
    this.stats.lastPollAt = Date.now();
    const utilization = await this.currentUtilization();
    const res = await this.f(`${this.base()}/v1/internal/ptu/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        nodeId: this.config.nodeId,
        utilization,
        inFlight: this.inFlight,
        maxConcurrent: this.config.maxConcurrent ?? 4,
        models: this.config.models,
      }),
    });
    if (!res.ok) throw new Error(`poll failed: HTTP ${res.status}`);
    const body = await res.json();
    if (body.preempt) {
      for (const c of this.abortControllers) c.abort();
      this.abortControllers.clear();
      this.stats.preempted++;
      this.emit('preempted', { nodeId: this.config.nodeId });
    }
    if (body.lease) {
      // Execute asynchronously so polling can continue while there is headroom.
      void this.handleLease(body.lease);
    }
    return { pollAfterMs: typeof body.pollAfterMs === 'number' ? body.pollAfterMs : DEFAULT_POLL_AFTER_MS, lease: body.lease ?? null, preempt: !!body.preempt };
  }

  /** Execute one lease against the seller's authorized upstream and report back. */
  async handleLease(lease) {
    this.stats.leasesHandled++;
    this.inFlight++;
    const ac = new AbortController();
    this.abortControllers.add(ac);
    const started = Date.now();
    try {
      this.emit('lease_start', { leaseId: lease.leaseId, model: lease.model });
      const deployment = this.config.upstreamDeployment ?? lease.model;
      const prompt = lease.prompt ?? {};
      const messages = Array.isArray(prompt.messages) && prompt.messages.length > 0 ? prompt.messages : [{ role: 'user', content: prompt.prompt ?? '' }];
      const upstreamRes = await this.f(`${this.config.upstreamBaseUrl.replace(/\/$/, '')}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.config.upstreamApiKey ? { authorization: `Bearer ${this.config.upstreamApiKey}` } : {}),
        },
        body: JSON.stringify({
          model: deployment,
          messages,
          stream: false,
          ...(prompt.temperature !== undefined ? { temperature: prompt.temperature } : {}),
          ...(prompt.max_tokens ? { max_tokens: prompt.max_tokens } : {}),
          ...(prompt.json_schema ? { response_format: { type: 'json_schema', json_schema: { name: 'response', schema: prompt.json_schema } }, guided_json: prompt.json_schema } : {}),
          ...(prompt.response_format ? { response_format: prompt.response_format } : {}),
          ...(prompt.logprobs ? { logprobs: true, top_logprobs: Number(prompt.top_logprobs ?? 8) } : {}),
        }),
        signal: ac.signal,
      });
      if (!upstreamRes.ok) {
        const text = await upstreamRes.text().catch(() => '');
        await this.complete(lease.leaseId, { error: `upstream HTTP ${upstreamRes.status}: ${text.slice(0, 200)}` });
        return;
      }
      const data = await upstreamRes.json();
      const choice = data.choices?.[0];
      const text = choice?.message?.content ?? '';
      const lp = choice?.logprobs?.content;
      this.stats.lastResultAt = Date.now();
      this.emit('lease_done', { leaseId: lease.leaseId, model: lease.model, ms: Date.now() - started });
      await this.complete(lease.leaseId, {
        result: {
          text,
          usage: { inputTokens: data.usage?.prompt_tokens ?? 0, outputTokens: data.usage?.completion_tokens ?? 0 },
          finishReason: choice?.finish_reason ?? 'stop',
          upstreamStatus: upstreamRes.status,
          ...(Array.isArray(lp) && lp.length > 0
            ? {
                logprobs: lp.map((t) => ({
                  token: t.token,
                  logprob: t.logprob,
                  ...(t.top_logprobs ? { top_logprobs: t.top_logprobs.map((x) => ({ token: x.token, logprob: x.logprob })) } : {}),
                })),
              }
            : {}),
        },
      });
    } catch (err) {
      const aborted = ac.signal.aborted;
      await this.complete(lease.leaseId, aborted ? { preempted: true, error: 'local_utilization_threshold' } : { error: err instanceof Error ? err.message : String(err) }).catch(() => undefined);
    } finally {
      this.inFlight = Math.max(0, this.inFlight - 1);
      this.abortControllers.delete(ac);
    }
  }

  async complete(leaseId, payload) {
    await this.f(`${this.base()}/v1/internal/ptu/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ leaseId, ...payload }),
    });
  }

  base() {
    return String(this.config.routerUrl).replace(/\/$/, '');
  }
}
