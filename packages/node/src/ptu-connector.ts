/**
 * PTU Sidecar Connector — runs inside the enterprise VPC.
 *
 * Enterprise customers with idle Provisioned Throughput Units run this tiny
 * connector next to their Azure OpenAI / Bedrock / vLLM deployment. It is
 * strictly OUTBOUND: it long-polls the router's `/v1/internal/ptu/poll`
 * endpoint for spot work, executes leases against the local upstream using
 * the in-VPC API key (which never leaves the VPC), and posts results back.
 *
 * Local preemption: if the enterprise's own traffic pushes PTU utilization
 * >= 50%, the connector reports that on its next poll and the broker preempts
 * any leased spot work (lease status → preempted, router re-queues / fails
 * over). The connector can also abort in-flight spot leases itself via the
 * `preempt` flag returned by the poll response.
 */
import { createLogger, sleep, type Logger } from '@credz/shared';

export interface PtuConnectorConfig {
  /** Router HTTP base URL (e.g. http://router:8080). */
  routerUrl: string;
  /** Node id this connector reports under (must match the registered PTU session's node). */
  nodeId: string;
  /** Models this VPC can serve on spot capacity. */
  models: string[];
  /** In-VPC OpenAI-compatible upstream base URL (e.g. https://my-ptu.openai.azure.com/openai). */
  upstreamBaseUrl: string;
  /** API key for the upstream. Never sent to the router. */
  upstreamApiKey?: string;
  /** Deployment/model name to use upstream (defaults to the lease model). */
  upstreamDeployment?: string;
  /** Injectable utilization probe (0..1). Default 0 (idle) or env PTU_UTILIZATION. */
  utilization?: () => number | Promise<number>;
  /** Max concurrent spot leases. */
  maxConcurrent?: number;
  /** Injectable fetch (tests). */
  fetchImpl?: typeof fetch;
  logger?: Logger;
}

export interface PtuConnectorStats {
  polls: number;
  leasesHandled: number;
  preempted: number;
  errors: number;
  lastPollAt: number;
}

interface Lease {
  leaseId: string;
  model: string;
  prompt: {
    messages?: Array<Record<string, unknown>>;
    prompt?: string;
    temperature?: number;
    max_tokens?: number;
    logprobs?: boolean;
    top_logprobs?: number;
    json_schema?: Record<string, unknown>;
    response_format?: Record<string, unknown>;
    [k: string]: unknown;
  };
}

export class PtuSidecarConnector {
  private readonly cfg: Required<Pick<PtuConnectorConfig, 'routerUrl' | 'nodeId' | 'upstreamBaseUrl'>> & PtuConnectorConfig;
  private readonly logger: Logger;
  private readonly f: typeof fetch;
  private running = false;
  private loopPromise: Promise<void> | null = null;
  private inFlight = 0;
  private readonly abortControllers = new Set<AbortController>();
  readonly stats: PtuConnectorStats = { polls: 0, leasesHandled: 0, preempted: 0, errors: 0, lastPollAt: 0 };

  constructor(config: PtuConnectorConfig) {
    this.cfg = config as typeof this.cfg;
    this.logger = config.logger ?? createLogger('ptu-sidecar', 'warn');
    this.f = config.fetchImpl ?? fetch;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.loopPromise = this.loop();
  }

  async stop(): Promise<void> {
    this.running = false;
    for (const c of this.abortControllers) c.abort();
    this.abortControllers.clear();
    await this.loopPromise?.catch(() => undefined);
  }

  private async currentUtilization(): Promise<number> {
    if (this.cfg.utilization) return await this.cfg.utilization();
    const env = Number(process.env.PTU_UTILIZATION ?? '0');
    return Number.isFinite(env) ? env : 0;
  }

  private async loop(): Promise<void> {
    while (this.running) {
      let pollAfterMs = 500;
      let gotLease = false;
      try {
        const res = await this.pollOnce();
        pollAfterMs = res.pollAfterMs;
        gotLease = res.lease !== null;
      } catch (err) {
        this.stats.errors++;
        this.logger.debug(`ptu poll failed: ${(err as Error).message}`);
        pollAfterMs = 1_000;
      }
      if (!this.running) break;
      // A handed-out lease means the broker has work queued: re-poll IMMEDIATELY so
      // concurrent leases are dispatched at poll-RTT speed instead of being throttled
      // by the idle backoff. (At concurrency 32 the 50ms idle clamp was the queueing
      // bottleneck: p95 request latency 1.7s in the 10k Phase-0 run.)
      const waitMs = gotLease ? 0 : Math.max(50, pollAfterMs);
      if (waitMs > 0) await sleep(waitMs).catch(() => undefined);
    }
  }

  /** One poll cycle. Public for tests. */
  async pollOnce(): Promise<{ pollAfterMs: number; lease: Lease | null; preempt: boolean }> {
    this.stats.polls++;
    this.stats.lastPollAt = Date.now();
    const utilization = await this.currentUtilization();
    const res = await this.f(`${this.cfg.routerUrl.replace(/\/$/, '')}/v1/internal/ptu/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        nodeId: this.cfg.nodeId,
        utilization,
        inFlight: this.inFlight,
        maxConcurrent: this.cfg.maxConcurrent ?? 4,
        models: this.cfg.models,
      }),
    });
    if (!res.ok) throw new Error(`poll failed: HTTP ${res.status}`);
    const body = (await res.json()) as { lease: Lease | null; preempt: boolean; pollAfterMs: number };
    if (body.preempt) {
      // Local utilization crossed the threshold: abort our spot leases.
      for (const c of this.abortControllers) c.abort();
      this.abortControllers.clear();
      this.stats.preempted++;
    }
    if (body.lease) {
      // Execute asynchronously; keep polling for more work if we have capacity.
      void this.handleLease(body.lease);
    }
    return { pollAfterMs: body.pollAfterMs ?? 500, lease: body.lease, preempt: body.preempt };
  }

  /** Execute a lease against the in-VPC upstream and post the result back. */
  async handleLease(lease: Lease): Promise<void> {
    this.stats.leasesHandled++;
    this.inFlight++;
    const ac = new AbortController();
    this.abortControllers.add(ac);
    try {
      const deployment = this.cfg.upstreamDeployment ?? lease.model;
      const upstreamRes = await this.f(`${this.cfg.upstreamBaseUrl.replace(/\/$/, '')}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.cfg.upstreamApiKey ? { authorization: `Bearer ${this.cfg.upstreamApiKey}` } : {}),
        },
        body: JSON.stringify({
          model: deployment,
          messages:
            Array.isArray(lease.prompt.messages) && lease.prompt.messages.length > 0
              ? lease.prompt.messages
              : [{ role: 'user', content: lease.prompt.prompt ?? '' }],
          stream: false,
          ...(lease.prompt.temperature !== undefined ? { temperature: lease.prompt.temperature } : {}),
          ...(lease.prompt.max_tokens ? { max_tokens: lease.prompt.max_tokens } : {}),
          ...(lease.prompt.json_schema ? { response_format: { type: 'json_schema', json_schema: { name: 'response', schema: lease.prompt.json_schema } }, guided_json: lease.prompt.json_schema } : {}),
          ...(lease.prompt.response_format ? { response_format: lease.prompt.response_format } : {}),
          ...(lease.prompt.logprobs ? { logprobs: true, top_logprobs: Number(lease.prompt.top_logprobs ?? 8) } : {}),
        }),
        signal: ac.signal,
      });
      if (!upstreamRes.ok) {
        const text = await upstreamRes.text().catch(() => '');
        await this.complete(lease.leaseId, { error: `upstream HTTP ${upstreamRes.status}: ${text.slice(0, 200)}` });
        return;
      }
      const data = (await upstreamRes.json()) as {
        choices?: Array<{
          message?: { content?: string };
          finish_reason?: string;
          logprobs?: { content?: Array<{ token: string; logprob: number; top_logprobs?: Array<{ token: string; logprob: number }> }> };
        }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const text = data.choices?.[0]?.message?.content ?? '';
      const lp = data.choices?.[0]?.logprobs?.content;
      await this.complete(lease.leaseId, {
        result: {
          text,
          usage: { inputTokens: data.usage?.prompt_tokens ?? 0, outputTokens: data.usage?.completion_tokens ?? 0 },
          finishReason: data.choices?.[0]?.finish_reason ?? 'stop',
          upstreamStatus: upstreamRes.status,
          ...(lp && lp.length > 0 ? { logprobs: lp.map((t) => ({ token: t.token, logprob: t.logprob, ...(t.top_logprobs ? { top_logprobs: t.top_logprobs.map((x) => ({ token: x.token, logprob: x.logprob })) } : {}) })) } : {}),
        },
      });
    } catch (err) {
      const aborted = ac.signal.aborted;
      await this.complete(lease.leaseId, aborted ? { preempted: true, error: 'local_utilization_threshold' } : { error: (err as Error).message }).catch(() => undefined);
    } finally {
      this.inFlight = Math.max(0, this.inFlight - 1);
      this.abortControllers.delete(ac);
    }
  }

  private async complete(leaseId: string, payload: { result?: { text: string; usage?: { inputTokens?: number; outputTokens?: number }; finishReason?: string; upstreamStatus?: number; logprobs?: Array<{ token: string; logprob: number; top_logprobs?: Array<{ token: string; logprob: number }> }> }; preempted?: boolean; error?: string }): Promise<void> {
    await this.f(`${this.cfg.routerUrl.replace(/\/$/, '')}/v1/internal/ptu/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ leaseId, ...payload }),
    });
  }
}
