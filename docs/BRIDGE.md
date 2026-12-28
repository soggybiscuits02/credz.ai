# Compliant Bridge Architecture (`docs/BRIDGE.md`)

> **Scope note:** This document describes the **compliant** capacity-bridging architecture implemented in `credz.ai`. It does **not** describe converting consumer flat-rate subscriptions (ChatGPT Plus, Claude Pro, GitHub Copilot consumer seats) into resalable API credits. See [`WHY_V1_DOESNT_WORK.md`](./WHY_V1_DOESNT_WORK.md) for the cryptographic, architectural, and commercial reasons that path is neither buildable nor viable.

## 1. Overview

A **bridge** in `credz.ai` connects a verified, contractually permitted inference capacity source to the router's stateless OpenAI-compatible surface (`/v1/chat/completions`), using:

- **Signed vouchers** (`X-Credz-Voucher`) for buyer authorization and metered spend.
- **Reverse-tunnel nodes** (`TunnelGateway`) so suppliers never need to expose inbound public ports.
- **Deterministic execution modes** (`ExecutionMode`) registered per session and matched against requested models.
- **Verification & auditing** (TOPLOC divergence checks, canary checks, TEE/receipt hooks where supported).

## 2. Supported Bridge Engines

| Mode | Engine | Capacity Source | Auth / Secret Boundary | Streaming & Logprobs |
|---|---|---|---|---|
| `BYOK` | `byok` (`packages/node/src/engines/byok.ts`) | Any OpenAI-compatible API endpoint (enterprise gateway, Azure OpenAI, vLLM/TGI, LiteLLM proxy, partner API) | Bearer API key stored encrypted in `SessionVault`, never persisted in plaintext or logged | SSE streaming, `logprobs`, `tools`, JSON schema |
| `CLOUD` | `cloud-credits` | Tenant-scoped cloud credit / provider API keys (Bedrock, Vertex, Azure, OpenAI org keys) | Vault-encrypted session credentials | Provider-native / OpenAI-compatible |
| `PTU` | `ptu` | Provisioned Throughput Units via pull-only sidecar inside the owner's VPC | Outbound-only tunnel; credentials stay inside the VPC | Native streaming |
| `LOCAL` | `local` | Self-hosted open-weight GPUs (Llama 3.3, DeepSeek, Qwen, etc.) | Local process, hardware-backed / TOPLOC receipts | Full token logprobs + TOPLOC |

### Engine F: `BYOK` (`makeByokEngine`)

Added in `packages/node/src/engines/byok.ts`, `BYOK` is a generic OpenAI-compatible pass-through engine:

- Sends `POST {baseUrl}{pathPrefix}/chat/completions` with `Authorization: Bearer <apiKey>`.
- Supports optional per-session configuration:
  - `baseUrl` (falls back to node runner's `byokBaseUrl` default)
  - `pathPrefix` (e.g. `/v1` or Azure-style prefix)
  - `deployment` (maps model to a provider deployment name)
  - `extraHeaders` (custom gateway headers)
  - `extraBody` (provider-specific parameters)
- Preserves SSE streaming, `logprobs`/`top_logprobs`, `tools`, and structured-output JSON schemas.
- Fails loudly on missing API key or base URL rather than falling back to ambient credentials.

Wire & registry plumbing:

- `packages/shared/src/wire.ts`: `ExecutionModeSchema` includes `BYOK`; `EngineKindSchema` includes `byok`.
- `packages/shared/src/models.ts`: `ModelEngineKind` includes `byok`.
- `packages/router/src/types.ts`: `PROVIDER_ENGINE.byok = { mode: 'BYOK', engine: 'byok' }`.
- `packages/router/src/core.ts` & `api.ts`: accept `provider: 'byok'` during session registration.
- `packages/node/src/runner.ts`: registers `BYOK` capability when the node enables the `byok` engine.
- `packages/extension/*`: exposes `byok` as a selectable `CapacityKind`.

## 3. Request Lifecycle

```text
Buyer Client
  │  POST /v1/chat/completions  (X-Credz-Voucher)
  ▼
Router API (packages/router/src/api.ts)
  ├─ Auth & voucher validation
  ├─ Rate limiting & security headers
  ├─ Model/engine routing (matches active session mode, e.g. BYOK)
  └─ Reverse tunnel dispatch (TunnelGateway)
        ▼
Supplier Node (packages/node/src/runner.ts)
  ├─ Decrypts / receives per-task execution context
  ├─ Calls engine (e.g. makeByokEngine → {baseUrl}{pathPrefix}/chat/completions)
  └─ Streams SSE chunks + usage/logprobs back to router
        ▼
Settlement & Observability
  ├─ Metered token accounting & 18% protocol fee split
  ├─ Optional TOPLOC / canary verification
  └─ Prometheus metrics at GET /v1/metrics
```

## 4. Production Hardening

The router and dev harness support the following opt-in production controls (wired through `scripts/dev.ts` and `ApiServerOptions` / `RouterCore` config):

| Control | Env Var(s) | Behavior |
|---|---|---|
| **Fail-closed admin auth** | `CREDZ_ADMIN_TOKEN`, `CREDZ_REQUIRE_ADMIN_TOKEN=1` | When `requireAdminToken` is enabled and no token is configured, the API server refuses to start (`refusing to start: CREDZ_REQUIRE_ADMIN_TOKEN=1 but no admin token configured`). |
| **TLS termination** | `CREDZ_TLS_KEY`, `CREDZ_TLS_CERT` | Accepts PEM key/cert via `ApiServerOptions.tls` and serves HTTPS from `listen()`. |
| **Vault key injection (KMS/HSM ready)** | `CREDZ_VAULT_PUBLIC_KEY`, `CREDZ_VAULT_PRIVATE_KEY` | `SessionVault.fromKeyPair` allows injecting an external keypair. Resolution order: `config.vaultKey` → env vars → `loadOrCreate`. Half-configured env vars throw at startup. |
| **Signed deposits** | `CREDZ_REQUIRE_SIGNED_DEPOSITS=1` | Requires cryptographic signatures on deposit operations (opt-in; default `false` for local dev). |
| **Prometheus metrics** | `GET /v1/metrics` | Exposes `credz_router_up`, `credz_tasks_total{status}`, `credz_sessions_active`, `credz_sessions_total`, `credz_nodes_connected`, `credz_buyers_total`, `credz_deposits_micro_usdc`, `credz_settlements_total`, `credz_tokens_total`, `credz_canaries_failed`, and `credz_toploc_audits_failed`. |

## 5. Verification

```bash
# Typecheck across workspaces
npm run typecheck

# BYOK engine unit tests (13 tests)
node --disable-warning=ExperimentalWarning --import tsx --test packages/node/test/engines.test.ts

# Router BYOK + production hardening tests (7 tests)
node --disable-warning=ExperimentalWarning --import tsx --test packages/router/test/byok-hardening.test.ts
```

## 6. Related Documents

- [`WHY_V1_DOESNT_WORK.md`](./WHY_V1_DOESNT_WORK.md) — Why consumer OAuth tokens cannot be bridged to API credits.
- [`ARCHITECTURE.md`](./ARCHITECTURE.md) — Full router, tunnel, and settlement architecture.
- [`SECURITY.md`](./SECURITY.md) — Threat model and compliance boundaries.
- [`API.md`](./API.md) — HTTP endpoints and authentication headers.
