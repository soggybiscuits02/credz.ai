/**
 * Node test for the extension's PullConnector — exercises the exact
 * poll → execute → complete protocol the router's PTU broker serves.
 *
 * Run: node --test packages/extension/test/connector.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PullConnector } from '../connector.js';

function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init });
}

test('connector: poll → execute lease against upstream → complete with result', async () => {
  const calls = [];
  let pollCount = 0;
  const leases = [
    { leaseId: 'lease_1', model: 'llama-3.3-70b', prompt: { messages: [{ role: 'user', content: 'hi' }], temperature: 0.2, max_tokens: 64 } },
  ];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    const body = init?.body ? JSON.parse(init.body) : {};
    calls.push({ url: u, body });
    if (u.endsWith('/v1/internal/ptu/poll')) {
      pollCount++;
      if (leases.length > 0) {
        const lease = leases.shift();
        return jsonResponse({ lease, preempt: false, pollAfterMs: 0 });
      }
      return jsonResponse({ lease: null, preempt: false, pollAfterMs: 500 });
    }
    if (u.endsWith('/v1/internal/ptu/complete')) {
      return jsonResponse({ ok: true });
    }
    if (u.endsWith('/v1/chat/completions')) {
      return jsonResponse({
        choices: [{ message: { content: 'hello from local model' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 4 },
      });
    }
    throw new Error(`unexpected url ${u}`);
  };

  const c = new PullConnector({
    routerUrl: 'http://router.test',
    nodeId: 'node_test',
    kind: 'local',
    models: ['llama-3.3-70b'],
    upstreamBaseUrl: 'http://upstream.test/v1',
    maxConcurrent: 2,
    fetchImpl,
  });

  // Poll once directly (handleLease is fire-and-forget).
  const poll = await c.pollOnce();
  assert.equal(poll.lease.leaseId, 'lease_1');
  // Wait for the async handleLease to finish posting.
  for (let i = 0; i < 100 && !calls.some((x) => x.url.endsWith('/complete')); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }

  const complete = calls.find((x) => x.url.endsWith('/v1/internal/ptu/complete'));
  assert.ok(complete, 'connector posted the lease result back');
  assert.equal(complete.body.leaseId, 'lease_1');
  assert.equal(complete.body.result.text, 'hello from local model');
  assert.equal(complete.body.result.usage.inputTokens, 5);
  assert.equal(complete.body.result.usage.outputTokens, 4);
  assert.equal(complete.body.result.upstreamStatus, 200);

  const upstream = calls.find((x) => x.url.endsWith('/v1/chat/completions'));
  assert.ok(upstream, 'connector called the configured upstream');
  assert.equal(upstream.body.model, 'llama-3.3-70b');
  assert.equal(upstream.body.stream, false);
  assert.equal(upstream.body.max_tokens, 64);
  assert.equal(c.stats.leasesHandled, 1);
  assert.equal(c.stats.polls, 1);
  assert.equal(pollCount, 1);
});

test('connector: preempt flag aborts in-flight work and reports preempted', async () => {
  let aborted = false;
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, body: init?.body ? JSON.parse(init.body) : {} });
    if (u.endsWith('/poll')) return jsonResponse({ lease: null, preempt: true, pollAfterMs: 10 });
    if (u.endsWith('/complete')) return jsonResponse({ ok: true });
    return jsonResponse({ ok: true });
  };
  const c = new PullConnector({
    routerUrl: 'http://router.test',
    nodeId: 'node_preempt',
    kind: 'ptu',
    models: ['gpt-4o'],
    upstreamBaseUrl: 'http://upstream.test/v1',
    fetchImpl,
  });
  // Simulate an in-flight aborted controller.
  const ac = new AbortController();
  ac.signal.addEventListener('abort', () => (aborted = true));
  c.abortControllers.add(ac);
  const res = await c.pollOnce();
  assert.equal(res.preempt, true);
  assert.equal(aborted, true, 'preempt aborted in-flight lease');
  assert.equal(c.stats.preempted, 1);
});

test('connector: upstream error is reported as complete error (not a fabricated success)', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, body: init?.body ? JSON.parse(init.body) : {} });
    if (u.endsWith('/poll')) {
      return jsonResponse({ lease: { leaseId: 'lease_err', model: 'm', prompt: { prompt: 'x' } }, preempt: false, pollAfterMs: 0 });
    }
    if (u.endsWith('/complete')) return jsonResponse({ ok: true });
    if (u.endsWith('/chat/completions')) return new Response('upstream boom', { status: 500 });
    throw new Error(`unexpected ${u}`);
  };
  const c = new PullConnector({
    routerUrl: 'http://router.test',
    nodeId: 'node_err',
    kind: 'cloud',
    models: ['m'],
    upstreamBaseUrl: 'http://upstream.test/v1',
    fetchImpl,
  });
  await c.pollOnce();
  for (let i = 0; i < 100 && !calls.some((x) => x.url.endsWith('/complete')); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const complete = calls.find((x) => x.url.endsWith('/complete'));
  assert.ok(complete);
  assert.match(String(complete.body.error), /upstream HTTP 500/);
  assert.equal(complete.body.result, undefined);
});

test('connector: loop stops cleanly and reports utilization', async () => {
  let polls = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/poll')) {
      polls++;
      return jsonResponse({ lease: null, preempt: false, pollAfterMs: 10 });
    }
    return jsonResponse({ ok: true });
  };
  const c = new PullConnector({
    routerUrl: 'http://router.test',
    nodeId: 'node_loop',
    kind: 'local',
    models: ['m'],
    upstreamBaseUrl: 'http://upstream.test/v1',
    utilization: () => 0.25,
    fetchImpl,
  });
  await c.start();
  await new Promise((r) => setTimeout(r, 60));
  await c.stop();
  assert.ok(polls >= 1, 'loop polled at least once');
  assert.equal(c.running, false);
});
