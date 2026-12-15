/**
 * BatchEngine — OpenAI-Batch-API-compatible async workloads.
 *
 * Buyers upload a JSONL file of chat completion requests (`/v1/files`),
 * create a batch (`/v1/batches`), and the engine executes each line as an
 * independent task through the same verified dispatch loop (with canary
 * injection + failover). Results are written to an output JSONL file and
 * served via `/v1/files/{id}/content`; errors go to the error file.
 *
 * Latency is decoupled from dispatch: nodes may be slow, may drop, may be
 * rate-limited — the route just retries on another slot until `maxAttempts`.
 */
import {
  newId,
  type BatchLineRequest,
  type BatchLineResult,
  type BatchObject,
  type ChatCompletionRequest,
  type Logger,
  type ModelSpec,
  resolveModel,
} from '@credz/shared';
import type { Store } from './store.js';
import type { RouterCore } from './core.js';

export interface BatchEngineOptions {
  concurrency?: number;
  logger: Logger;
}

interface BatchRow {
  id: string;
  buyer: string;
  input_file_id: string;
  endpoint: string | null;
  completion_window: string | null;
  status: BatchObject['status'];
  output_file_id: string | null;
  error_file_id: string | null;
  total: number;
  completed: number;
  failed: number;
  metadata: string | null;
  created_at: number;
  in_progress_at: number | null;
  completed_at: number | null;
  cancelled_at: number | null;
  errors_json: string | null;
}

export class BatchEngine {
  private readonly cancelled = new Set<string>();
  private readonly running = new Map<string, Promise<void>>();

  constructor(
    private readonly store: Store,
    private readonly core: RouterCore,
    private readonly opts: BatchEngineOptions,
  ) {}

  private toObject(row: BatchRow): BatchObject {
    return {
      id: row.id,
      object: 'batch',
      endpoint: row.endpoint ?? '/v1/chat/completions',
      input_file_id: row.input_file_id,
      completion_window: row.completion_window ?? '24h',
      status: row.status,
      output_file_id: row.output_file_id,
      error_file_id: row.error_file_id,
      created_at: row.created_at,
      in_progress_at: row.in_progress_at,
      expires_at: row.created_at + 24 * 3600 * 1000,
      finalizing_at: null,
      completed_at: row.completed_at,
      failed_at: null,
      expired_at: null,
      cancelling_at: null,
      cancelled_at: row.cancelled_at,
      request_counts: { total: row.total, completed: row.completed, failed: row.failed },
      metadata: row.metadata ? (JSON.parse(row.metadata) as Record<string, string>) : null,
      errors: row.errors_json ? { object: 'list', data: JSON.parse(row.errors_json) as unknown[] } : null,
    };
  }

  /** Parse + validate an uploaded JSONL file into batch requests. */
  parseInput(content: string): { lines: BatchLineRequest[]; errors: Array<{ line: number; message: string }> } {
    const lines: BatchLineRequest[] = [];
    const errors: Array<{ line: number; message: string }> = [];
    const seen = new Set<string>();
    const rawLines = content.split('\n');
    rawLines.forEach((raw, idx) => {
      const line = raw.trim();
      if (!line) return;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        errors.push({ line: idx + 1, message: 'invalid JSON' });
        return;
      }
      const customId = typeof obj.custom_id === 'string' ? obj.custom_id : null;
      const body = obj.body as ChatCompletionRequest | undefined;
      if (!customId) {
        errors.push({ line: idx + 1, message: 'missing custom_id' });
        return;
      }
      if (seen.has(customId)) {
        errors.push({ line: idx + 1, message: `duplicate custom_id ${customId}` });
        return;
      }
      if (!body || typeof body !== 'object' || !Array.isArray(body.messages) || typeof body.model !== 'string') {
        errors.push({ line: idx + 1, message: 'body must include model and messages[]' });
        return;
      }
      seen.add(customId);
      lines.push({ custom_id: customId, method: typeof obj.method === 'string' ? obj.method : 'POST', url: typeof obj.url === 'string' ? obj.url : '/v1/chat/completions', body });
    });
    return { lines, errors };
  }

  /** Create + start a batch for a buyer. Returns the OpenAI-shaped batch object. */
  async createBatch(args: { buyer: string; inputFileId: string; endpoint?: string; completionWindow?: string; metadata?: Record<string, string> }): Promise<{ ok: true; batch: BatchObject } | { ok: false; status: number; message: string }> {
    const file = this.store.get<{ id: string; buyer: string | null; content: string; purpose: string | null }>(
      'SELECT id, buyer, content, purpose FROM files WHERE id = ?',
      args.inputFileId,
    );
    if (!file) return { ok: false, status: 404, message: `No such file: ${args.inputFileId}` };
    if (file.buyer && file.buyer !== args.buyer.toLowerCase()) return { ok: false, status: 403, message: 'File belongs to another buyer' };

    const { lines, errors } = this.parseInput(file.content);
    if (errors.length > 0) {
      return { ok: false, status: 400, message: `Input file has ${errors.length} invalid line(s): ${errors.slice(0, 3).map((e) => `line ${e.line}: ${e.message}`).join('; ')}` };
    }
    if (lines.length === 0) return { ok: false, status: 400, message: 'Input file contains no requests' };

    const id = newId('batch', 12);
    const now = Date.now();
    this.store.run(
      `INSERT INTO batches (id, buyer, input_file_id, endpoint, completion_window, status, total, completed, failed, metadata, created_at, in_progress_at)
       VALUES (?, ?, ?, ?, ?, 'validating', ?, 0, 0, ?, ?, ?)`,
      id, args.buyer.toLowerCase(), args.inputFileId, args.endpoint ?? '/v1/chat/completions', args.completionWindow ?? '24h',
      lines.length, args.metadata ? JSON.stringify(args.metadata) : null, now, now,
    );
    void this.startBatch(id, args.buyer, lines);
    const row = this.store.get<BatchRow>('SELECT * FROM batches WHERE id = ?', id)!;
    return { ok: true, batch: this.toObject(row) };
  }

  private async startBatch(batchId: string, buyer: string, lines: BatchLineRequest[]): Promise<void> {
    const run = (async () => {
      this.store.run("UPDATE batches SET status = 'in_progress', in_progress_at = ? WHERE id = ?", Date.now(), batchId);
      const concurrency = Math.max(1, this.opts.concurrency ?? 4);
      let cursor = 0;
      let completed = 0;
      let failed = 0;
      // Results are indexed by input line so the output JSONL preserves the
      // input order (OpenAI batch semantics), regardless of worker completion order.
      const results: Array<BatchLineResult | undefined> = new Array(lines.length);
      const worker = async (): Promise<void> => {
        for (;;) {
          if (this.cancelled.has(batchId)) return;
          const idx = cursor++;
          if (idx >= lines.length) return;
          const line = lines[idx];
          const res = await this.runLine(batchId, buyer, line);
          results[idx] = res;
          if (res.error) failed++;
          else completed++;
          this.store.run('UPDATE batches SET completed = ?, failed = ? WHERE id = ?', completed, failed, batchId);
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, lines.length) }, () => worker()));

      if (this.cancelled.has(batchId)) {
        this.store.run("UPDATE batches SET status = 'cancelled', cancelled_at = ? WHERE id = ?", Date.now(), batchId);
        return;
      }

      // Write output + error files in input order.
      const ordered = results.filter((r): r is BatchLineResult => r !== undefined);
      const okLines = ordered.filter((r) => !r.error).map((r) => JSON.stringify(r));
      const errLines = ordered.filter((r) => r.error).map((r) => JSON.stringify(r));
      const outputFileId = newId('file', 12);
      const errorFileId = newId('file', 12);
      const now = Date.now();
      this.store.run(
        "INSERT INTO files (id, buyer, filename, purpose, bytes, lines, content, created_at) VALUES (?, ?, ?, 'batch_output', ?, ?, ?, ?)",
        outputFileId, buyer.toLowerCase(), `batch_${batchId}_output.jsonl`, Buffer.byteLength(okLines.join('\n')), okLines.length, okLines.join('\n'), now,
      );
      this.store.run(
        "INSERT INTO files (id, buyer, filename, purpose, bytes, lines, content, created_at) VALUES (?, ?, ?, 'batch_error', ?, ?, ?, ?)",
        errorFileId, buyer.toLowerCase(), `batch_${batchId}_error.jsonl`, Buffer.byteLength(errLines.join('\n')), errLines.length, errLines.join('\n'), now,
      );
      this.store.run(
        "UPDATE batches SET status = 'completed', completed_at = ?, output_file_id = ?, error_file_id = ?, completed = ?, failed = ? WHERE id = ?",
        Date.now(), outputFileId, errorFileId, completed, failed, batchId,
      );
      this.opts.logger.info(`batch ${batchId} completed: ${completed} ok, ${failed} failed`);
      this.store.audit('batch_completed', `batch ${batchId} completed (${completed} ok / ${failed} failed)`, { batchId, completed, failed });
    })();
    this.running.set(batchId, run);
    try {
      await run;
    } finally {
      this.running.delete(batchId);
    }
  }

  private async runLine(batchId: string, buyer: string, line: BatchLineRequest): Promise<BatchLineResult> {
    const request = { ...line.body, stream: false } as ChatCompletionRequest;
    const spec: ModelSpec | null = resolveModel(request.model);
    const requestId = newId('req', 10);
    if (!spec) {
      return { custom_id: line.custom_id, response: null, error: { code: 'model_not_found', message: `Unknown model: ${request.model}` } };
    }
    const res = await this.core.dispatchTask({
      request,
      model: spec,
      buyer: buyer as `0x${string}`,
      kind: 'batch',
      batchId,
      customId: line.custom_id,
    });
    if (res.error || !res.parsed.content && !res.parsed.toolCalls) {
      return { custom_id: line.custom_id, response: null, error: { code: 'dispatch_failed', message: res.error?.message ?? 'No completion produced' } };
    }
    return {
      id: requestId,
      custom_id: line.custom_id,
      response: {
        status_code: 200,
        request_id: requestId,
        body: {
          id: newId('chatcmpl', 12),
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: spec.id,
          system_fingerprint: 'credz-router-v1',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: res.parsed.content,
                ...(res.parsed.toolCalls ? { tool_calls: res.parsed.toolCalls } : {}),
              },
              logprobs: null,
              finish_reason: res.parsed.finishReason,
            },
          ],
          usage: {
            prompt_tokens: res.usage.inputTokens,
            completion_tokens: res.usage.outputTokens,
            total_tokens: res.usage.inputTokens + res.usage.outputTokens,
          },
        },
      },
      error: null,
    };
  }

  getBatch(batchId: string, buyer?: string): BatchObject | null {
    const row = this.store.get<BatchRow>('SELECT * FROM batches WHERE id = ?', batchId);
    if (!row) return null;
    if (buyer && row.buyer !== buyer.toLowerCase()) return null;
    return this.toObject(row);
  }

  listBatches(buyer?: string, limit = 50): BatchObject[] {
    const rows = buyer
      ? this.store.all<BatchRow>('SELECT * FROM batches WHERE buyer = ? ORDER BY created_at DESC LIMIT ?', buyer.toLowerCase(), limit)
      : this.store.all<BatchRow>('SELECT * FROM batches ORDER BY created_at DESC LIMIT ?', limit);
    return rows.map((r) => this.toObject(r));
  }

  cancelBatch(batchId: string, buyer?: string): BatchObject | null {
    const row = this.store.get<BatchRow>('SELECT * FROM batches WHERE id = ?', batchId);
    if (!row) return null;
    if (buyer && row.buyer !== buyer.toLowerCase()) return null;
    if (row.status === 'completed' || row.status === 'cancelled' || row.status === 'failed') return this.toObject(row);
    this.cancelled.add(batchId);
    this.store.run("UPDATE batches SET status = 'cancelling' WHERE id = ?", batchId);
    return this.getBatch(batchId);
  }

  /** Wait for a batch to finish (tests / CLI). */
  async waitForBatch(batchId: string, timeoutMs = 60_000): Promise<BatchObject | null> {
    const run = this.running.get(batchId);
    if (run) {
      await Promise.race([run, new Promise<void>((r) => setTimeout(r, timeoutMs))]);
    }
    return this.getBatch(batchId);
  }

  /** Recover orphaned in-progress batches on boot (mark failed). */
  recoverOrphans(): number {
    const orphans = this.store.all<BatchRow>("SELECT * FROM batches WHERE status IN ('validating', 'in_progress', 'finalizing')");
    for (const b of orphans) {
      this.store.run("UPDATE batches SET status = 'failed', errors_json = ? WHERE id = ?", JSON.stringify([{ code: 'server_restart', message: 'Router restarted mid-batch' }]), b.id);
    }
    return orphans.length;
  }
}
