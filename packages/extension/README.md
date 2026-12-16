# credz.ai Seller Node — Chrome extension (MV3)

Monetize **authorized AI capacity** from the browser with zero inbound ports.

The extension is the browser-portable form of the `PtuSidecarConnector`
(`packages/node/src/ptu-connector.ts`). It is **pull-only**: it long-polls the
router's `/v1/internal/ptu/*` endpoints for leases, executes each lease against
the capacity you attach, and posts the result back. The router never dials you.

## Compliance boundary (read first)

The extension attaches **only capacity you are authorized to resell**:

| Capacity type | What it is | Where the key lives |
|---|---|---|
| `local` | Open-weight model (vLLM / Ollama / llama.cpp) on a GPU you own | none (local endpoint) |
| `cloud` | Enterprise cloud credits (Bedrock / Azure OpenAI / Vertex) via a tenant sub-key scoped to `chat.completions` | `chrome.storage.local` on your device, sent only to your upstream |
| `ptu` | Enterprise Provisioned Throughput headroom (your in-VPC endpoint) | `chrome.storage.local` on your device, sent only to your upstream |

There is **no** consumer-subscription DOM scraping, **no** session-cookie
reuse, **no** IDE-header spoofing, **no** anti-bot evasion, and the extension
never touches `chatgpt.com`, `claude.ai`, or any consumer web UI. See
[`docs/SECURITY.md`](../../docs/SECURITY.md) §1.

## Architecture (Manifest V3)

```
popup.html / popup.js            ← config + live status, talks to the SW
        │ chrome.runtime messages
        ▼
service-worker.js                ← owns config, ensures the offscreen doc,
        │                         20s chrome.alarms keep-alive, badge state
        ▼ chrome.offscreen (reason: WORKERS)
offscreen.html / offscreen.js    ← persistent PullConnector poll loop
        │ fetch (outbound only)
        ▼
connector.js                     ← POST /v1/internal/ptu/poll   → lease
                                   POST /v1/internal/ptu/complete → result
        │ fetch
        ▼
your upstream (OpenAI-compatible)  ← the capacity you attach
```

Why an offscreen document: MV3 service workers are killed after ~30s idle. The
offscreen document hosts the poll loop and survives suspension; the service
worker wakes it and keeps it warm with a 20s heartbeat (the same cadence the
protocol spec calls for). It also provides a DOM context (WebGPU-capable) for a
future local open-weight engine.

## Install (unpacked, developer mode)

1. `npm run extension:zip` (or just use this directory).
2. Open `chrome://extensions`, enable **Developer mode**.
3. **Load unpacked** → select `packages/extension` (or the unpacked zip output in
   `packages/extension/dist/`).
4. Open the popup, fill in:
   - **Capacity type** — `local`, `cloud`, or `ptu`
   - **Router URL** — e.g. `http://localhost:8787` (dev) or your production router
   - **Node ID** — the node id you registered with the router
   - **Models** — comma-separated model ids you can serve
   - **Upstream base URL** — OpenAI-compatible base (e.g. `http://localhost:11434/v1`)
   - **Upstream API key** — only for `cloud` / `ptu`; stored on-device
5. **Save → Start.** The badge turns green (`ON`) and status streams live.

## Protocol

```http
POST {routerUrl}/v1/internal/ptu/poll
{ "nodeId": "...", "utilization": 0, "inFlight": 0, "maxConcurrent": 4, "models": ["llama-3.3-70b"] }

→ { "lease": { "leaseId": "lease_…", "model": "…", "prompt": { "messages": [...] } } | null,
    "preempt": false,
    "pollAfterMs": 500 }
```

```http
POST {routerUrl}/v1/internal/ptu/complete
{ "leaseId": "lease_…", "result": { "text": "…", "usage": { "inputTokens": 0, "outputTokens": 0 },
  "finishReason": "stop", "upstreamStatus": 200, "logprobs": [...] } }
```

Preemption: when the broker replies `preempt: true` (your own traffic pushed
utilization ≥ 50%), the connector aborts in-flight spot leases and reports them
as `preempted` — the router re-routes or returns `upstream_preempted` ($0).

## Files

| File | Purpose |
|---|---|
| `manifest.json` | MV3 manifest (permissions: storage, alarms, offscreen, notifications) |
| `service-worker.js` | Config + offscreen lifecycle + 20s keep-alive + badge |
| `connector.js` | Plain-ESM `PullConnector` (browser + Node, injectable `fetch`) |
| `offscreen.html` / `offscreen.js` | Persistent poll loop host |
| `popup.html` / `popup.js` | Seller-facing configuration + status UI |
| `icons/` | 16/32/48/128 px icons |
| `test/connector.test.mjs` | Node test for the connector protocol |

## Test

```bash
node --test packages/extension/test/connector.test.mjs
```

## Security notes

- The upstream API key is stored only in `chrome.storage.local` and is sent only
  to your upstream endpoint — never to the router or another origin.
- `connect-src` in the extension CSP is restricted to the origins you configure.
- The connector only makes outbound requests; it opens no listening sockets.
- The router's admin surface is separate (`/v1/admin/*`) and protected by
  `CREDZ_ADMIN_TOKEN` in production; the extension only ever calls
  `/v1/internal/ptu/*`.
