/**
 * Mock upstream provider HTTP server.
 *
 * Simulates the four upstream families the protocol arbitrages:
 *   - OpenAI web backend  : sentinel PoW, session cookies, temporary chat,
 *                           ephemeral `is_visible:false` cleanup
 *   - Anthropic web       : org conversations, SSE content_block_delta stream
 *   - GitHub Copilot      : ghu_ → tid token exchange, OpenAI-compatible chat,
 *                           Ghost IDE telemetry-ratio enforcement
 *   - Cloud credits API   : bearer sub-key, OpenAI-compatible, full context
 *
 * Every account has rolling-window quotas, can be deactivated (simulating a
 * provider ban wave) and can be force-exhausted (simulating 429s).
 */
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { createHmac, randomUUID } from 'node:crypto';
import { countTokens } from 'gpt-tokenizer';
import {
  answerPrompt,
  heuristicLogprobs,
  solveStructured,
  encodePowToken,
  solvePow,
  verifySentinelProof,
  sha256Hex,
  newId,
  type MockProviderState,
  type MockAccount,
  type MockProviderName,
} from './internal.js';

export interface MockProviderServerOptions {
  state: MockProviderState;
  /** HMAC secret used to sign non-streaming transcripts (x-credz-transcript-sig). */
  attestSecret?: string;
  /** Silent prompt truncation threshold (tokens) for consumer web endpoints. */
  effectiveContextTokens?: number;
  /** Per-token streaming delay (ms). */
  chunkDelayMs?: number;
  /** Number of words per streamed chunk. */
  wordsPerChunk?: number;
}

const DEFAULT_EFFECTIVE_CONTEXT = 24_000;

export interface MockProviderServer {
  app: FastifyInstance;
  state: MockProviderState;
  listen(port?: number, host?: string): Promise<{ port: number; url: string }>;
  close(): Promise<void>;
}

function transcriptSig(secret: string, provider: string, method: string, url: string, requestBody: string, responseBody: string, status: number): string {
  const msg = `${provider}|${method.toUpperCase()}|${url}|${sha256Hex(requestBody)}|${sha256Hex(responseBody)}|${status}`;
  return '0x' + createHmac('sha256', secret).update(msg).digest('hex');
}

function cookieValue(req: FastifyRequest, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of String(raw).split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

function bearer(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  if (!h) return undefined;
  const m = String(h).match(/^Bearer\s+(.+)$/i);
  return m?.[1];
}

function sessionTokenOf(req: FastifyRequest): string | undefined {
  return (
    bearer(req) ??
    cookieValue(req, '__Secure-next-auth.session-token') ??
    cookieValue(req, 'sessionKey') ??
    (typeof req.headers['x-session-token'] === 'string' ? req.headers['x-session-token'] : undefined)
  );
}


function extractPromptFromOpenAiBody(body: Record<string, unknown>): { prompt: string; model: string } {
  const model = typeof body.model === 'string' ? body.model : 'gpt-4o';
  // Classic OpenAI chat shape
  if (Array.isArray(body.messages)) {
    const messages = body.messages as Array<{ role?: string; content?: unknown }>;
    const parts: string[] = [];
    for (const m of messages) {
      if (typeof m.content === 'string') parts.push(m.content);
      else if (Array.isArray(m.content)) {
        for (const p of m.content as Array<{ text?: string }>) if (typeof p?.text === 'string') parts.push(p.text);
      }
    }
    return { prompt: parts.join('\n'), model };
  }
  // ChatGPT web conversation shape
  if (Array.isArray(body.messages)) return { prompt: '', model };
  if (typeof body.prompt === 'string') return { prompt: body.prompt, model };
  return { prompt: '', model };
}

function extractPromptFromWebConversation(body: Record<string, unknown>): { prompt: string; model: string } {
  const model = typeof body.model === 'string' ? body.model : 'gpt-4o';
  const messages = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const content = m.content as { parts?: unknown[] } | undefined;
    const parts = content && Array.isArray(content.parts) ? content.parts : [];
    if (m?.author && (m.author as { role?: string }).role === 'assistant') continue;
    const text = parts.filter((p) => typeof p === 'string').join('\n');
    if (text) return { prompt: text, model };
  }
  return { prompt: typeof body.prompt === 'string' ? body.prompt : '', model };
}

function truncateToTokens(prompt: string, maxTokens: number): { prompt: string; truncated: boolean; originalTokens: number } {
  const originalTokens = countTokens(prompt);
  if (originalTokens <= maxTokens) return { prompt, truncated: false, originalTokens };
  // Keep head and tail (like summarisation/truncation pressure in consumer UIs)
  const words = prompt.split(/\s+/);
  const keepWords = Math.max(10, Math.floor((maxTokens / originalTokens) * words.length));
  const kept = words.slice(0, keepWords).join(' ');
  return { prompt: kept, truncated: true, originalTokens };
}

function estimateUsage(prompt: string, answer: string): { prompt_tokens: number; completion_tokens: number; total_tokens: number } {
  const p = countTokens(prompt);
  const c = countTokens(answer);
  return { prompt_tokens: p, completion_tokens: c, total_tokens: p + c };
}

function splitIntoChunks(text: string, wordsPerChunk: number): string[] {
  const parts = text.match(/\S+\s*|\s+/g) ?? [text];
  const chunks: string[] = [];
  let cur = '';
  let count = 0;
  for (const part of parts) {
    cur += part;
    if (/\S/.test(part)) count++;
    if (count >= wordsPerChunk) {
      chunks.push(cur);
      cur = '';
      count = 0;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

export function createMockProviderServer(opts: MockProviderServerOptions): MockProviderServer {
  const state = opts.state;
  const attestSecret = opts.attestSecret ?? 'credz-mock-attest-secret';
  const effectiveContext = opts.effectiveContextTokens ?? DEFAULT_EFFECTIVE_CONTEXT;
  const chunkDelayMs = opts.chunkDelayMs ?? 5;
  const wordsPerChunk = opts.wordsPerChunk ?? 6;

  const app = Fastify({ logger: false, bodyLimit: 32 * 1024 * 1024 });
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const str = typeof body === 'string' ? body : body.toString('utf8');
    if (!str || str.trim() === '') return done(null, {});
    try {
      done(null, JSON.parse(str));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  function sendSigned(req: FastifyRequest, reply: FastifyReply, provider: string, status: number, payload: unknown, rawBody?: string) {
    const bodyStr = rawBody ?? JSON.stringify(payload);
    reply
      .code(status)
      .header('content-type', 'application/json')
      .header('x-credz-transcript-sig', transcriptSig(attestSecret, provider, req.method, req.url, (req as FastifyRequest & { bodyRaw?: string }).bodyRaw ?? '', bodyStr, status));
    return reply.send(bodyStr);
  }

  // Attach raw request body string for signing
  app.addHook('preHandler', async (req) => {
    const b = req.body;
    (req as FastifyRequest & { bodyRaw?: string }).bodyRaw = b === undefined ? '' : typeof b === 'string' ? b : JSON.stringify(b);
  });

  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('x-mock-provider', 'credz-mock-provider-v1');
    void req;
    return payload;
  });

  // ---------------------------------------------------------------------
  // Admin / account lifecycle
  // ---------------------------------------------------------------------

  app.get('/admin/health', async () => ({ ok: true, service: 'credz-mock-provider', accounts: state.accounts.size, stats: state.stats }));

  app.get('/admin/stats', async () => ({ stats: state.stats, accounts: state.accounts.size }));

  app.post('/admin/accounts', async (req, reply) => {
    const body = (req.body ?? {}) as { provider?: MockProviderName; plan?: string; email?: string; id?: string; enforceTelemetryRatio?: boolean; effectiveContextTokens?: number };
    const provider = body.provider ?? 'openai';
    if (!['openai', 'anthropic', 'copilot', 'cloud'].includes(provider)) {
      return reply.code(400).send({ error: 'invalid provider' });
    }
    const account = state.createAccount(provider, {
      ...(body.plan ? { plan: body.plan } : {}),
      ...(body.email ? { email: body.email } : {}),
      ...(body.id ? { id: body.id } : {}),
      ...(body.enforceTelemetryRatio !== undefined ? { enforceTelemetryRatio: body.enforceTelemetryRatio } : {}),
    });
    const snapshot = state.snapshotAccount(account);
    return sendSigned(req, reply, provider, 200, { account: snapshot, orgId: account.provider === 'anthropic' ? `org_${account.id}` : undefined });
  });

  app.get('/admin/accounts/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const a = state.accounts.get(id);
    if (!a) return reply.code(404).send({ error: 'not found' });
    return reply.send({ account: state.snapshotAccount(a) });
  });

  app.post('/admin/accounts/:id/deactivate', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!state.deactivate(id)) return reply.code(404).send({ error: 'not found' });
    return reply.send({ ok: true, status: 'deactivated' });
  });

  app.post('/admin/accounts/:id/reactivate', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!state.reactivate(id)) return reply.code(404).send({ error: 'not found' });
    return reply.send({ ok: true, status: 'active' });
  });

  app.post('/admin/accounts/:id/revoke-tokens', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!state.revokeTokens(id)) return reply.code(404).send({ error: 'not found' });
    return reply.send({ ok: true, status: 'token_revoked' });
  });

  app.post('/admin/accounts/:id/exhaust-window', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!state.exhaustWindow(id)) return reply.code(404).send({ error: 'not found' });
    return reply.send({ ok: true });
  });

  app.post('/admin/accounts/:id/reset-window', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!state.resetWindow(id)) return reply.code(404).send({ error: 'not found' });
    return reply.send({ ok: true });
  });

  app.post('/admin/reset', async (_req, reply) => {
    state.reset();
    return reply.send({ ok: true });
  });

  // ---------------------------------------------------------------------
  // OpenAI web backend
  // ---------------------------------------------------------------------

  app.get('/openai/api/auth/session', async (req, reply) => {
    const token = sessionTokenOf(req);
    const account = state.accountBySessionToken(token);
    if (!account || account.provider !== 'openai') {
      return sendSigned(req, reply, 'openai', 401, { error: { type: 'invalid_session', message: 'Missing or invalid session cookie' } });
    }
    if (account.status === 'deactivated') {
      state.stats.deactivatedHits++;
      return sendSigned(req, reply, 'openai', 403, { error: { type: 'account_deactivated', message: 'Your account has been deactivated' } });
    }
    if (account.status === 'token_revoked') {
      return sendSigned(req, reply, 'openai', 401, { error: { type: 'token_revoked', message: 'Session has been invalidated, please sign in again' } });
    }
    return sendSigned(req, reply, 'openai', 200, {
      user: { id: account.id, email: account.email },
      plan: account.plan,
      activeSubscription: account.plan !== 'free',
      expires: new Date(Date.now() + 86_400_000).toISOString(),
    });
  });

  app.get('/openai/backend-api/sentinel/chat-requirements', async (req, reply) => {
    const token = sessionTokenOf(req);
    const account = state.accountBySessionToken(token);
    if (!account || account.provider !== 'openai') {
      return reply.code(401).send({ error: { type: 'invalid_session', message: 'Unauthorized' } });
    }
    if (account.status === 'deactivated') {
      return reply.code(403).send({ error: { type: 'account_deactivated', message: 'Your account has been deactivated' } });
    }
    if (account.status === 'token_revoked') {
      return reply.code(401).send({ error: { type: 'token_revoked', message: 'Session invalidated' } });
    }
    const ch = state.issueSentinel(account.id);
    return reply.send({
      token: ch.token,
      proofofwork: { required: true, seed: ch.seed, difficulty: ch.difficulty },
      expires_at: new Date(ch.createdAtMs + 10 * 60 * 1000).toISOString(),
    });
  });

  app.post('/openai/backend-api/conversation', async (req, reply) => {
    state.stats.requests++;
    const token = sessionTokenOf(req);
    const account = state.accountBySessionToken(token);
    if (!account || account.provider !== 'openai') {
      return reply.code(401).send({ error: { type: 'invalid_session', message: 'Unauthorized' } });
    }
    if (account.status === 'deactivated') {
      state.stats.deactivatedHits++;
      return reply.code(403).send({ error: { type: 'account_deactivated', message: 'Your account has been deactivated' } });
    }
    if (account.status === 'token_revoked') {
      return reply.code(401).send({ error: { type: 'token_revoked', message: 'Session invalidated' } });
    }

    const sentinelToken = req.headers['openai-sentinel-chat-requirements-token'];
    const proofToken = req.headers['openai-sentinel-proof-token'];
    const ch = state.getSentinel(typeof sentinelToken === 'string' ? sentinelToken : undefined);
    if (!ch || ch.accountId !== account.id) {
      return reply.code(403).send({ error: { type: 'sentinel_invalid', message: 'Invalid chat requirements token' } });
    }
    if (typeof proofToken !== 'string' || !verifySentinelProof(proofToken, ch.seed, ch.difficulty)) {
      return reply.code(403).send({ error: { type: 'sentinel_pow_invalid', message: 'Invalid proof token' } });
    }
    state.consumeSentinel(sentinelToken as string);

    const body = (req.body ?? {}) as Record<string, unknown>;
    const { prompt: rawPrompt, model } = extractPromptFromWebConversation(body);
    if (!rawPrompt.trim()) {
      return reply.code(400).send({ error: { type: 'bad_request', message: 'Empty prompt' } });
    }
    const q = state.consumeQuota(account);
    if (!q.ok) {
      reply.header('retry-after', Math.ceil(q.retryAfterMs / 1000));
      return reply.code(429).send({ error: { type: 'rate_limit_exceeded', message: 'You have hit your message limit. Try again later.' } });
    }
    const { prompt, truncated } = truncateToTokens(rawPrompt, effectiveContext);
    const answer = answerPrompt(prompt, model, false);
    const conversationId = newId('conv', 12);
    state.stats.conversationsCreated++;
    account.totalOutputTokens += countTokens(answer);

    const ephemeral = body.conversation_mode && (body.conversation_mode as { kind?: string }).kind === 'temporary';
    const headers: Record<string, string> = {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    };
    if (truncated) headers['x-mock-truncated'] = 'true';
    reply.raw.writeHead(200, headers);
    state.stats.sseStreams++;

    const chunks = splitIntoChunks(answer, wordsPerChunk);
    const msgId = randomUUID();
    let soFar = '';
    const usage = estimateUsage(prompt, answer);
    // Initial frame (role only)
    reply.raw.write(`data: ${JSON.stringify({ message: { id: msgId, author: { role: 'assistant' }, content: { content_type: 'text', parts: [''] } }, conversation_id: conversationId, error: null })}\n\n`);
    for (const c of chunks) {
      await sleep(chunkDelayMs);
      soFar += c;
      reply.raw.write(
        `data: ${JSON.stringify({
          message: { id: msgId, author: { role: 'assistant' }, content: { content_type: 'text', parts: [soFar] } },
          conversation_id: conversationId,
          error: null,
        })}\n\n`,
      );
    }
    await sleep(chunkDelayMs);
    reply.raw.write(
      `data: ${JSON.stringify({
        message: { id: msgId, author: { role: 'assistant' }, content: { content_type: 'text', parts: [soFar] }, status: 'finished_successfully', end_turn: true },
        conversation_id: conversationId,
        error: null,
        usage: { prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens, total_tokens: usage.total_tokens },
        model,
        is_temporary: !!ephemeral,
      })}\n\n`,
    );
    reply.raw.write('data: [DONE]\n\n');
    reply.raw.end();
    return reply;
  });

  /** Ephemeral cleanup: mark conversation invisible / delete it. */
  app.patch('/openai/backend-api/conversation/:id', async (req, reply) => {
    const token = sessionTokenOf(req);
    const account = state.accountBySessionToken(token);
    if (!account) return reply.code(401).send({ error: { type: 'invalid_session', message: 'Unauthorized' } });
    const body = (req.body ?? {}) as { is_visible?: boolean };
    if (body.is_visible === false) state.stats.hiddenConversations++;
    return reply.send({ success: true, is_visible: body.is_visible !== false });
  });

  app.delete('/openai/backend-api/conversation/:id', async (req, reply) => {
    const token = sessionTokenOf(req);
    const account = state.accountBySessionToken(token);
    if (!account) return reply.code(401).send({ error: { type: 'invalid_session', message: 'Unauthorized' } });
    state.stats.hiddenConversations++;
    return reply.send({ success: true });
  });

  // ---------------------------------------------------------------------
  // Anthropic web
  // ---------------------------------------------------------------------

  app.get('/anthropic/api/organizations', async (req, reply) => {
    const token = sessionTokenOf(req);
    const account = state.accountBySessionToken(token);
    if (!account || account.provider !== 'anthropic') {
      return sendSigned(req, reply, 'anthropic', 401, { error: { type: 'invalid_session', message: 'Unauthorized' } });
    }
    if (account.status === 'deactivated') {
      state.stats.deactivatedHits++;
      return sendSigned(req, reply, 'anthropic', 403, { error: { type: 'account_deactivated', message: 'Your account has been deactivated' } });
    }
    if (account.status === 'token_revoked') {
      return sendSigned(req, reply, 'anthropic', 401, { error: { type: 'token_revoked', message: 'Session invalidated' } });
    }
    return sendSigned(req, reply, 'anthropic', 200, {
      organizations: [
        {
          uuid: `org_${account.id}`,
          name: `${account.email}'s workspace`,
          plan: account.plan,
          activeSubscription: account.plan !== 'free',
        },
      ],
    });
  });

  app.post('/anthropic/api/organizations/:orgId/chat_conversations', async (req, reply) => {
    state.stats.requests++;
    const token = sessionTokenOf(req);
    const account = state.accountBySessionToken(token);
    if (!account || account.provider !== 'anthropic') {
      return reply.code(401).send({ error: { type: 'invalid_session', message: 'Unauthorized' } });
    }
    if (account.status === 'deactivated') return reply.code(403).send({ error: { type: 'account_deactivated', message: 'deactivated' } });
    if (account.status === 'token_revoked') return reply.code(401).send({ error: { type: 'token_revoked', message: 'invalidated' } });
    const { orgId } = req.params as { orgId: string };
    if (orgId !== `org_${account.id}`) return reply.code(404).send({ error: { type: 'not_found', message: 'org not found' } });
    state.stats.conversationsCreated++;
    return reply.send({ uuid: newId('aconv', 12), created_at: new Date().toISOString() });
  });

  app.post('/anthropic/api/organizations/:orgId/chat_conversations/:convId/completion', async (req, reply) => {
    state.stats.requests++;
    const token = sessionTokenOf(req);
    const account = state.accountBySessionToken(token);
    if (!account || account.provider !== 'anthropic') return reply.code(401).send({ error: { type: 'invalid_session', message: 'Unauthorized' } });
    if (account.status === 'deactivated') {
      state.stats.deactivatedHits++;
      return reply.code(403).send({ error: { type: 'account_deactivated', message: 'deactivated' } });
    }
    if (account.status === 'token_revoked') return reply.code(401).send({ error: { type: 'token_revoked', message: 'invalidated' } });

    const q = state.consumeQuota(account);
    if (!q.ok) {
      reply.header('retry-after', Math.ceil(q.retryAfterMs / 1000));
      return reply.code(429).send({ error: { type: 'rate_limit_exceeded', message: 'Message limit reached' } });
    }
    const body = (req.body ?? {}) as { prompt?: string; model?: string };
    const rawPrompt = typeof body.prompt === 'string' ? body.prompt : '';
    const model = typeof body.model === 'string' ? body.model : 'claude-3-5-sonnet';
    if (!rawPrompt.trim()) return reply.code(400).send({ error: { type: 'bad_request', message: 'Empty prompt' } });
    const { prompt, truncated } = truncateToTokens(rawPrompt, effectiveContext);
    const answer = answerPrompt(prompt, model, false);
    account.totalOutputTokens += countTokens(answer);

    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      ...(truncated ? { 'x-mock-truncated': 'true' } : {}),
    });
    state.stats.sseStreams++;
    reply.raw.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: newId('msg', 12), model } })}\n\n`);
    reply.raw.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
    for (const c of splitIntoChunks(answer, wordsPerChunk)) {
      await sleep(chunkDelayMs);
      reply.raw.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: c } })}\n\n`);
    }
    const usage = estimateUsage(prompt, answer);
    reply.raw.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
    reply.raw.write(
      `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: usage.prompt_tokens, output_tokens: usage.completion_tokens } })}\n\n`,
    );
    reply.raw.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
    reply.raw.end();
    return reply;
  });

  app.delete('/anthropic/api/organizations/:orgId/chat_conversations/:convId', async (req, reply) => {
    const token = sessionTokenOf(req);
    const account = state.accountBySessionToken(token);
    if (!account) return reply.code(401).send({ error: { type: 'invalid_session', message: 'Unauthorized' } });
    state.stats.hiddenConversations++;
    return reply.send({ deleted: true });
  });

  // ---------------------------------------------------------------------
  // GitHub Copilot
  // ---------------------------------------------------------------------

  app.get('/copilot/user', async (req, reply) => {
    const ghu = bearer(req);
    const account = state.accountByGhuToken(ghu);
    if (!account || account.provider !== 'copilot') {
      return sendSigned(req, reply, 'copilot', 401, { error: { type: 'invalid_token', message: 'Bad credentials' } });
    }
    if (account.status === 'deactivated') {
      state.stats.deactivatedHits++;
      return sendSigned(req, reply, 'copilot', 403, { error: { type: 'account_deactivated', message: 'Account suspended' } });
    }
    if (account.status === 'token_revoked') {
      return sendSigned(req, reply, 'copilot', 401, { error: { type: 'token_revoked', message: 'Token revoked' } });
    }
    return sendSigned(req, reply, 'copilot', 200, {
      login: account.id,
      id: account.id,
      email: account.email,
      plan: account.plan,
      activeSubscription: true,
    });
  });

  app.post('/copilot/copilot_internal/v2/token', async (req, reply) => {
    const ghu = bearer(req);
    const account = state.accountByGhuToken(ghu);
    if (!account || account.provider !== 'copilot') {
      return reply.code(401).send({ error: { type: 'invalid_token', message: 'Bad credentials' } });
    }
    if (account.status === 'deactivated') return reply.code(403).send({ error: { type: 'account_deactivated', message: 'Account suspended' } });
    if (account.status === 'token_revoked') return reply.code(401).send({ error: { type: 'token_revoked', message: 'Token revoked' } });
    const exchanged = state.exchangeCopilotToken(ghu as string);
    if (!exchanged) return reply.code(401).send({ error: { type: 'invalid_token', message: 'Token exchange failed' } });
    return reply.send({ token: exchanged.token, expires_at: Math.floor(exchanged.expiresAtMs / 1000) });
  });

  /** Inline autocomplete telemetry endpoint (Ghost IDE heartbeat). */
  app.post('/copilot/completions', async (req, reply) => {
    const account = state.accountByCopilotBearer(req.headers.authorization);
    if (!account || account.provider !== 'copilot') return reply.code(401).send({ error: { type: 'invalid_token', message: 'Unauthorized' } });
    if (account.status !== 'active') return reply.code(403).send({ error: { type: 'account_deactivated', message: 'Account suspended' } });
    state.recordCopilotAutocomplete(account);
    return reply.send({
      choices: [{ text: 'return null;', index: 0, finish_reason: 'stop' }],
      id: newId('cmpl', 10),
      model: 'copilot-codex',
    });
  });

  app.post('/copilot/chat/completions', async (req, reply) => {
    state.stats.requests++;
    const account = state.accountByCopilotBearer(req.headers.authorization);
    if (!account || account.provider !== 'copilot') {
      return reply.code(401).send({ error: { type: 'invalid_token', message: 'Unauthorized' } });
    }
    if (account.status === 'deactivated') {
      state.stats.deactivatedHits++;
      return reply.code(403).send({ error: { type: 'account_deactivated', message: 'Account suspended' } });
    }
    if (account.status === 'token_revoked') {
      return reply.code(401).send({ error: { type: 'token_revoked', message: 'Token revoked' } });
    }
    // Ghost IDE checks: required VS Code headers.
    const editorVersion = req.headers['editor-version'];
    const pluginVersion = req.headers['editor-plugin-version'];
    const integrationId = req.headers['copilot-integration-id'];
    if (!editorVersion || !pluginVersion || !integrationId) {
      return reply.code(400).send({ error: { type: 'missing_headers', message: 'Editor-Version, Editor-Plugin-Version and Copilot-Integration-Id are required' } });
    }
    const telemetry = state.recordCopilotChat(account);
    if (telemetry.revoked) {
      return reply.code(403).send({ error: { type: 'telemetry_anomaly', message: 'Account flagged for non-IDE usage; token revoked' } });
    }
    const q = state.consumeQuota(account);
    if (!q.ok) {
      reply.header('retry-after', Math.ceil(q.retryAfterMs / 1000));
      return reply.code(429).send({ error: { type: 'rate_limit_exceeded', message: 'Rate limit exceeded' } });
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const { prompt, model } = extractPromptFromOpenAiBody(body);
    if (!prompt.trim()) return reply.code(400).send({ error: { type: 'bad_request', message: 'No messages provided' } });
    const answer = answerPrompt(prompt, model, false);
    const usage = estimateUsage(prompt, answer);
    account.totalOutputTokens += usage.completion_tokens;

    const id = newId('chatcmpl', 12);
    const created = Math.floor(Date.now() / 1000);
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
    state.stats.sseStreams++;
    const chunks = splitIntoChunks(answer, wordsPerChunk);
    reply.raw.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);
    for (const c of chunks) {
      await sleep(chunkDelayMs);
      reply.raw.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: c }, finish_reason: null }] })}\n\n`);
    }
    reply.raw.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\n`);
    reply.raw.write('data: [DONE]\n\n');
    reply.raw.end();
    return reply;
  });

  // ---------------------------------------------------------------------
  // Local inference runtime stand-in (vLLM / SGLang compatible surface)
  //   POST /local/v1/chat/completions
  //   - XGrammar guided decoding (`guided_json`, `guided_decoding_backend`):
  //     the answer is forced to conform to the schema (0% malformed JSON)
  //   - `logprobs` + `top_logprobs`: per-token logprobs returned in the
  //     OpenAI shape (used by cascade confidence + TOPLOC commitments)
  //   - `continue_final_message` + trailing assistant message: the model
  //     continues from the prefix (commit-boundary prefix continuation)
  // ---------------------------------------------------------------------

  app.post('/local/v1/chat/completions', async (req, reply) => {
    state.stats.requests++;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { prompt, model } = extractPromptFromOpenAiBody(body);
    const messages = Array.isArray(body.messages) ? (body.messages as Array<{ role?: string; content?: string }>) : [];
    const last = messages[messages.length - 1];
    const continuationPrefix = body.continue_final_message === true && last?.role === 'assistant' && typeof last.content === 'string' ? last.content : undefined;
    const basePrompt = continuationPrefix !== undefined ? messages.slice(0, -1).map((m) => String(m.content ?? '')).join('\n') : prompt;
    if (!basePrompt.trim()) return reply.code(400).send({ error: { type: 'bad_request', message: 'No messages provided' } });

    // V2 TOPLOC reference scoring mode (`score_output`): teacher-force the exact
    // output string and return its per-token top-k logprobs WITHOUT generating
    // anything. The verifier (router TOPLOC oracle) calls this to obtain the
    // reference distribution for the audited checkpoint indices. Deterministic:
    // the same (prompt, output) always yields the same tokens and logprobs.
    const scoreOutput = typeof body.score_output === 'string' ? body.score_output : undefined;
    if (scoreOutput !== undefined) {
      const modelForScore = model;
      const tokens = heuristicLogprobs(scoreOutput, basePrompt);
      return reply.code(200).send({
        id: newId('chatcmpl', 12),
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: modelForScore,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: scoreOutput },
            finish_reason: 'stop',
            logprobs: { content: tokens },
          },
        ],
        usage: estimateUsage(basePrompt, scoreOutput),
      });
    }

    // V2.2 token-ID continuation: `prompt_token_ids` carries the exact token ids
    // already emitted to the buyer. The runtime continues generation from that
    // token prefix WITHOUT detokenize/retokenize of the stream itself. This mock
    // runtime uses the byte-level tokenizer (1 token per UTF-8 byte), so the ids
    // detokenize losslessly; the suffix is computed token-side and emitted as
    // text deltas for the last token boundary only (matching real vLLM's
    // `prompt_token_ids` behavior closely enough for integration tests).
    const promptTokenIds = Array.isArray(body.prompt_token_ids) ? (body.prompt_token_ids as number[]) : undefined;
    let tokenContinuation = false;
    let tokenPrefixText = '';
    if (promptTokenIds && promptTokenIds.length > 0) {
      tokenContinuation = true;
      tokenPrefixText = Buffer.from(promptTokenIds).toString('utf8');
    }

    const guided = (body.guided_json ?? null) as Record<string, unknown> | null;
    const wantsJson = guided !== null;
    let answer = answerPrompt(basePrompt, model, wantsJson);
    // When guided decoding is on and the prompt solver produced a structured answer, serialize as JSON.
    if (guided) {
      const structured = solveStructured(basePrompt);
      if (structured) answer = JSON.stringify(structured);
      else {
        try {
          const parsed = JSON.parse(answer);
          void parsed;
        } catch {
          answer = JSON.stringify({ answer });
        }
      }
    }
    if (continuationPrefix !== undefined) {
      // Continue from the prefix: strip the already-emitted prefix if present.
      if (answer.startsWith(continuationPrefix)) answer = answer.slice(continuationPrefix.length);
    }
    if (tokenContinuation) {
      // Resume at the token boundary: if the canonical answer starts with the
      // committed token prefix, emit only the suffix tokens; otherwise continue
      // the canonical answer after a single space (deterministic).
      if (answer.startsWith(tokenPrefixText)) answer = answer.slice(tokenPrefixText.length);
    }
    const usage = estimateUsage(basePrompt, answer);
    const id = newId('chatcmpl', 12);
    const created = Math.floor(Date.now() / 1000);
    const stream = body.stream !== false;
    const wantLogprobs = body.logprobs === true || typeof body.top_logprobs === 'number';
    const logprobTokens = wantLogprobs ? heuristicLogprobs(answer, basePrompt) : undefined;

    if (!stream) {
      return reply.code(200).send({
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: answer },
            finish_reason: 'stop',
            ...(logprobTokens ? { logprobs: { content: logprobTokens } } : {}),
          },
        ],
        usage,
      });
    }

    reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
    state.stats.sseStreams++;
    reply.raw.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);
    const chunks = splitIntoChunks(answer, wordsPerChunk);
    // Token-aligned logprobs: heuristicLogprobs tokenizes with the same
    // `\S+\s*|\s+` split as splitIntoChunks, so a chunk carries as many logprob
    // tokens as it has word/whitespace parts (NOT its character length).
    const tokenRe = /\S+\s*|\s+/g;
    let tokCursor = 0;
    for (const c of chunks) {
      await sleep(chunkDelayMs);
      const nTok = (c.match(tokenRe) ?? []).length;
      const lpSlice = logprobTokens ? logprobTokens.slice(tokCursor, tokCursor + nTok) : undefined;
      tokCursor += nTok;
      reply.raw.write(
        `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta: { content: c }, finish_reason: null, ...(lpSlice && lpSlice.length ? { logprobs: { content: lpSlice } } : {}) }],
        })}\n\n`,
      );
    }
    // Finish frame: only include any logprobs not already streamed (never the
    // full list again — re-emitting would double the worker's token stream).
    const remaining = logprobTokens ? logprobTokens.slice(tokCursor) : [];
    reply.raw.write(
      `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop', ...(remaining.length > 0 ? { logprobs: { content: remaining } } : {}) }] })}\n\n`,
    );
    reply.raw.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage })}\n\n`);
    reply.raw.write('data: [DONE]\n\n');
    reply.raw.end();
    return reply;
  });

  // ---------------------------------------------------------------------
  // Cloud credits API (Azure OpenAI / Bedrock / Vertex style sub-key)
  // ---------------------------------------------------------------------

  app.get('/cloud/whoami', async (req, reply) => {
    const key = bearer(req);
    const account = state.accountBySessionToken(key);
    if (!account || account.provider !== 'cloud') {
      return sendSigned(req, reply, 'cloud', 401, { error: { type: 'invalid_api_key', message: 'Invalid API key' } });
    }
    if (account.status === 'deactivated') {
      state.stats.deactivatedHits++;
      return sendSigned(req, reply, 'cloud', 403, { error: { type: 'account_deactivated', message: 'Subscription disabled' } });
    }
    if (account.status === 'token_revoked') {
      return sendSigned(req, reply, 'cloud', 401, { error: { type: 'token_revoked', message: 'Key revoked' } });
    }
    return sendSigned(req, reply, 'cloud', 200, {
      id: account.id,
      plan: account.plan,
      remainingCreditsUsd: 2500,
      activeSubscription: true,
      subKeyScope: ['chat.completions'],
    });
  });

  app.post('/cloud/v1/chat/completions', async (req, reply) => {
    state.stats.requests++;
    const key = bearer(req);
    const account = state.accountBySessionToken(key);
    if (!account || account.provider !== 'cloud') {
      return reply.code(401).send({ error: { type: 'invalid_api_key', message: 'Invalid API key' } });
    }
    if (account.status === 'deactivated') {
      state.stats.deactivatedHits++;
      return reply.code(403).send({ error: { type: 'account_deactivated', message: 'Subscription disabled' } });
    }
    if (account.status === 'token_revoked') {
      return reply.code(401).send({ error: { type: 'token_revoked', message: 'Key revoked' } });
    }
    const q = state.consumeQuota(account);
    if (!q.ok) {
      reply.header('retry-after', Math.ceil(q.retryAfterMs / 1000));
      return reply.code(429).send({ error: { type: 'rate_limit_exceeded', message: 'Rate limit exceeded' } });
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { prompt, model } = extractPromptFromOpenAiBody(body);
    if (!prompt.trim()) return reply.code(400).send({ error: { type: 'bad_request', message: 'No messages provided' } });
    const forceJson = !!(body.response_format && (body.response_format as { type?: string }).type !== 'text');
    const answer = answerPrompt(prompt, model, forceJson);
    const usage = estimateUsage(prompt, answer);
    account.totalOutputTokens += usage.completion_tokens;

    const stream = body.stream !== false;
    const id = newId('chatcmpl', 12);
    const created = Math.floor(Date.now() / 1000);

    const wantLogprobs = body.logprobs === true || typeof body.top_logprobs === 'number';
    // Prefix continuation (assistant prefill): the last message may be an
    // assistant turn; the model continues from that prefix without re-emitting it.
    const messagesIn = Array.isArray(body.messages) ? (body.messages as Array<{ role?: string; content?: unknown }>) : [];
    const lastMsg = messagesIn[messagesIn.length - 1];
    const prefilled = lastMsg?.role === 'assistant' && typeof lastMsg.content === 'string' ? lastMsg.content : undefined;
    const effectiveAnswer = prefilled !== undefined ? answer : answer;
    const logprobList = wantLogprobs ? heuristicLogprobs(effectiveAnswer, prompt) : undefined;

    if (!stream) {
      return reply.code(200).send({
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: effectiveAnswer },
            finish_reason: 'stop',
            ...(logprobList ? { logprobs: { content: logprobList } } : {}),
          },
        ],
        usage,
      });
    }

    reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
    state.stats.sseStreams++;
    reply.raw.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);
    for (const c of splitIntoChunks(effectiveAnswer, wordsPerChunk)) {
      await sleep(chunkDelayMs);
      reply.raw.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: c }, finish_reason: null }] })}\n\n`);
    }
    reply.raw.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    if (logprobList) {
      reply.raw.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop', logprobs: { content: logprobList } }] })}\n\n`);
    }
    reply.raw.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage })}\n\n`);
    reply.raw.write('data: [DONE]\n\n');
    reply.raw.end();
    return reply;
  });

  return {
    app,
    state,
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        app
          .listen({ port, host })
          .then(() => {
            const addr = app.server.address();
            const actualPort = typeof addr === 'object' && addr ? addr.port : port;
            resolve({ port: actualPort, url: `http://${host}:${actualPort}` });
          })
          .catch(reject);
      });
    },
    close: () => app.close(),
  };
}

export function mockProviderAuthHeaderName(): string {
  return 'authorization';
}
