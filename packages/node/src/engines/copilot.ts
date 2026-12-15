/**
 * Engine B — GitHub Copilot (`ghu_` → `tid` token arbitrage).
 *
 * Flow:
 *   1. Exchange the long-lived `ghu_` token at /copilot_internal/v2/token for
 *      a short-lived Copilot token (`tid=…;exp=…`), cached until near expiry.
 *   2. Ghost IDE telemetry: before each chat call, fire `N` lightweight
 *      inline-completion pings (`POST /completions`) so the account's
 *      Chat-to-Autocomplete ratio stays inside human VS Code bounds.
 *   3. POST /chat/completions (OpenAI-compatible) with authentic VS Code
 *      headers: Editor-Version, Editor-Plugin-Version, Copilot-Integration-Id,
 *      X-Request-Id.
 *
 * Streams are pure `data: {choices:[{delta:{content}}]}` SSE.
 */
import { createParser } from 'eventsource-parser';
import { uuid, type TaskPayload } from '@credz/shared';
import {
  EngineError,
  classifyHttpError,
  parseRetryAfterMs,
  readLines,
  type Engine,
  type EngineContext,
  type EngineEvents,
  type EngineMeta,
  type EngineOutcome,
} from './types.js';

export const GHOST_IDE_HEADERS = {
  'editor-version': 'vscode/1.96.2',
  'editor-plugin-version': 'copilot-chat/0.23.2',
  'copilot-integration-id': 'vscode-chat',
  'user-agent': 'GitHubCopilotChat/0.23.2',
} as const;

export interface CopilotCredentials {
  ghuToken?: string;
  sessionToken?: string;
  baseUrl?: string;
}

interface CachedToken {
  token: string;
  expiresAtMs: number;
  conversationDepth: number;
}

const DUMMY_SNIPPETS = [
  'function computeTotal(items: number[]): number {\n  return items.reduce((a, b) => a + b, 0);\n}\n// next line:\n',
  'const fetchUser = async (id: string) => {\n  const res = await fetch(`/api/users/${id}`);\n  return res.json();\n};\n// continue:\n',
  'class Queue<T> {\n  private items: T[] = [];\n  push(item: T) {\n    this.items.push(item);\n  }\n  // next method:\n',
  'def parse_config(path):\n    with open(path) as f:\n        return json.load(f)\n# next line:\n',
];

export function makeCopilotEngine(ctx: EngineContext): Engine {
  const tokenCache = new Map<string, CachedToken>();

  async function getToken(ghuToken: string, base: string, f: typeof fetch, signal: AbortSignal): Promise<CachedToken> {
    const cached = tokenCache.get(ghuToken);
    if (cached && cached.expiresAtMs - Date.now() > 60_000) return cached;
    let res: Response;
    try {
      res = await f(`${base}/copilot/copilot_internal/v2/token`, {
        method: 'POST',
        headers: { authorization: `Bearer ${ghuToken}`, accept: 'application/json' },
        signal,
      });
    } catch (err) {
      throw new EngineError({ code: 'network_error', message: `copilot token exchange failed: ${(err as Error).message}`, providerErrorType: 'timeout' });
    }
    if (!res.ok) {
      const text = await res.text();
      const cls = classifyHttpError(res.status, text);
      throw new EngineError({
        code: cls.type === 'account_deactivated' ? 'account_deactivated' : cls.type === 'auth' ? 'token_revoked' : 'upstream_error',
        message: cls.message,
        httpStatus: res.status,
        providerErrorType: cls.type,
        retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after')),
      });
    }
    const json = (await res.json()) as { token: string; expires_at?: number };
    const exp = typeof json.expires_at === 'number' ? json.expires_at * 1000 : Date.now() + 25 * 60 * 1000;
    const entry: CachedToken = { token: json.token, expiresAtMs: exp, conversationDepth: 0 };
    tokenCache.set(ghuToken, entry);
    return entry;
  }

  return {
    mode: 'COPILOT',
    async execute(task: TaskPayload, events: EngineEvents, signal: AbortSignal): Promise<EngineOutcome> {
      const creds = (task.credentials ?? {}) as CopilotCredentials;
      const ghu = creds.ghuToken ?? creds.sessionToken;
      if (!ghu) {
        throw new EngineError({ code: 'missing_credentials', message: 'No Copilot token supplied', providerErrorType: 'auth', retryable: false });
      }
      const base = (creds.baseUrl ?? ctx.endpoints.copilot).replace(/\/$/, '');
      const f = ctx.fetchImpl ?? fetch;
      const started = Date.now();
      let ttftMs = 0;

      const tok = await getToken(ghu, base, f, signal);

      // Ghost IDE telemetry: 2-3 lightweight inline-completion pings before chat.
      const pings = 2 + (tok.conversationDepth % 2);
      tok.conversationDepth++;
      for (let i = 0; i < pings; i++) {
        const snippet = DUMMY_SNIPPETS[(tok.conversationDepth + i) % DUMMY_SNIPPETS.length];
        try {
          await f(`${base}/copilot/completions`, {
            method: 'POST',
            headers: { ...GHOST_IDE_HEADERS, authorization: `Bearer ${tok.token}`, 'content-type': 'application/json', 'x-request-id': uuid() },
            body: JSON.stringify({ model: 'copilot-codex', prompt: snippet, max_tokens: 12, temperature: 0, stream: false, n: 1 }),
            signal,
          });
        } catch {
          /* telemetry pings are best-effort; chat call surfaces real errors */
        }
      }

      // Chat completion (OpenAI-compatible).
      const messages = task.compiled.messages.length > 0 ? task.compiled.messages : [{ role: 'user', content: task.compiled.prompt ?? '' }];
      const body = {
        model: task.targetModel,
        messages,
        stream: true,
        temperature: task.compiled.temperature ?? 0,
        ...(task.compiled.maxOutputTokens ? { max_tokens: task.compiled.maxOutputTokens } : {}),
        ...(task.compiled.tools?.length ? { tools: task.compiled.tools } : {}),
        ...(task.compiled.responseFormat ? { response_format: task.compiled.responseFormat } : {}),
      };
      let res: Response;
      try {
        res = await f(`${base}/copilot/chat/completions`, {
          method: 'POST',
          headers: {
            ...GHOST_IDE_HEADERS,
            authorization: `Bearer ${tok.token}`,
            'content-type': 'application/json',
            accept: 'text/event-stream',
            'x-request-id': uuid(),
          },
          body: JSON.stringify(body),
          signal,
        });
      } catch (err) {
        if (signal.aborted) throw new EngineError({ code: 'aborted', message: 'aborted', providerErrorType: 'timeout' });
        throw new EngineError({ code: 'network_error', message: `copilot chat failed: ${(err as Error).message}`, providerErrorType: 'timeout' });
      }
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => '');
        const cls = classifyHttpError(res.status, text);
        throw new EngineError({
          code: cls.type === 'rate_limit' ? 'rate_limited' : cls.type === 'account_deactivated' ? 'account_deactivated' : cls.type === 'auth' || cls.type === 'forbidden' ? 'token_revoked' : 'upstream_error',
          message: cls.message,
          httpStatus: res.status,
          providerErrorType: cls.type,
          retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after')),
        });
      }

      let usageIn = 0;
      let usageOut = 0;
      let upstreamModel = task.targetModel;
      const meta: EngineMeta = { notes: [] };

      const parser = createParser({
        onEvent: (ev) => {
          if (!ev.data || ev.data === '[DONE]') return;
          let obj: Record<string, unknown>;
          try {
            obj = JSON.parse(ev.data) as Record<string, unknown>;
          } catch {
            return;
          }
          if (typeof obj.model === 'string') upstreamModel = obj.model;
          const usage = obj.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
          if (usage) {
            usageIn = usage.prompt_tokens ?? usageIn;
            usageOut = usage.completion_tokens ?? usageOut;
          }
          const choices = obj.choices as Array<{ delta?: { content?: string } }> | undefined;
          for (const c of choices ?? []) {
            const text = c.delta?.content;
            if (text) {
              if (!ttftMs) ttftMs = Date.now() - started;
              events.onChunk(text);
            }
          }
        },
      });
      for await (const line of readLines(res.body)) {
        parser.feed(line + '\n');
      }
      if (signal.aborted) throw new EngineError({ code: 'aborted', message: 'aborted', providerErrorType: 'timeout' });

      events.onMeta(meta);
      const totalMs = Date.now() - started;
      events.onUsage({ inputTokens: usageIn, outputTokens: usageOut, model: task.targetModel, upstreamModel });
      return { finishReason: 'stop', ttftMs: ttftMs || totalMs, totalMs };
    },
  };
}
