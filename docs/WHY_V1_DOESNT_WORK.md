# credz.ai — Why V1 Doesn't Work: The OAuth Token → API Credits Wall

This document answers the question the whole project started with:

> *A seller logs in via OAuth. We turn that OAuth token into API credits. We sell those
> API credits to buyers for cheap. How does the middle phase work?*

The honest answer: **it doesn't, and it can't.** There is no conversion primitive between a
consumer subscription and API credits. This is not a missing engineering piece — it is an
architectural wall that exists by design. Understanding *why* the wall exists is the difference
between a serious engineering document and a hype pitch.

---

## 1. The original idea, in one sentence

A $20/month flat-rate subscription yields $200–$600 of raw API token value under heavy usage.
That gap is real. The engineering to bridge it is real. The reasons you can't run it
commercially are also real. This document covers all three honestly.

---

## 2. Two systems, no bridge

OpenAI (and Anthropic, and GitHub) run **two completely separate products** with **two
completely separate billing systems** that share nothing except the user's email address.

### System A: Consumer subscription

```
User logs in via Google OAuth
    → Identity token proves "this is john@gmail.com"
    → Backend checks: does john@gmail.com have an active $20/mo Stripe subscription?
    → Yes → Grant access to the chatgpt.com web UI
    → Entitlement: "can use the web chat interface, subject to rolling rate limits"
    → Billing: flat $20/month via Stripe, regardless of usage
```

### System B: API platform

```
Developer signs up at platform.openai.com
    → Creates an API key (sk-proj-...)
    → Loads $50 of prepaid credits via Stripe
    → Each API call deducts from the credit balance per token
    → Entitlement: "can call /v1/chat/completions up to your Tier rate limit"
    → Billing: usage-based, per token
```

**These two systems have no connection to each other.** There is no internal API, no endpoint,
no function, no database join that says:

```
convert_subscription_to_api_credits(oauth_token) → api_credits
```

The OAuth token from System A proves identity and grants web UI access. It has **zero
authority** over System B's credit ledger. They are different Stripe products, different
databases, different rate-limit systems, different teams.

---

## 3. The cryptographic barrier: audience and scope isolation

Bridging two independent authorization domains requires either **shared cryptographic
authority** or **explicit protocol support from the upstream provider**. Without provider
cooperation, creating a true "bridge" between consumer flat-rate subscriptions and metered
API tokens is structurally impossible.

Consumer OAuth tokens are cryptographically signed (typically RS256/ES256) by the provider's
authorization server with specific, non-transferable claims:

- **`aud` (Audience)**: restricted to the web client domain (e.g., `https://chatgpt.com`).
- **`scope`**: restricted to user-interactive actions (e.g., reading/writing the user's own
  conversation tree).

Because the private signing keys belong exclusively to the provider, an intermediary cannot
re-sign, expand the scope of, or re-target a consumer token to make it acceptable to the
developer platform API gateway (`https://api.openai.com`), which requires completely
different authentication headers and scopes.

```
┌─────────────────────────────────┐        ┌─────────────────────────────────┐
│     CONSUMER IDENTITY REALM     │        │      DEVELOPER INFERENCE REALM  │
├─────────────────────────────────┤        ├─────────────────────────────────┤
│ Auth: OAuth 2.0 / Session JWTs  │   ≠    │ Auth: Provisioned API Keys      │
│ Audience: chatgpt.com           │        │ Audience: api.openai.com        │
│ Scope: Interactive Web UI       │        │ Scope: Metered /v1/completions  │
│ State: Stateful User Profile    │        │ State: Stateless Token Ledger   │
└─────────────────────────────────┘        └─────────────────────────────────┘
                 ▲                                          ▲
                 │                                          │
                 └──────────────[ NO ROUTE ]────────────────┘
                      (Cryptographically isolated domains)
```

---

## 4. Stateless metering vs. stateful conversation engines

- **API endpoints (`/v1/chat/completions`)** connect directly to stateless inference routers.
  Every request is independently authorized, metered against a credit ledger, and billed
  per token.
- **Consumer endpoints** connect to a stateful orchestration layer that handles user
  history, conversational context, safety moderation, and rolling human-scale rate limits.

Any system attempting to simulate an API on top of the consumer layer is inherently an
**unauthorized proxy**, not a protocol bridge. Because the upstream provider continuously
alters internal schemas, challenge tokens (proof-of-work puzzles), and behavioral
fingerprinting on the consumer layer to protect infrastructure capacity, any non-standard
proxy inevitably degrades and breaks.

---

## 5. What an OAuth token actually gives you

When a seller logs in via OAuth, you get:

1. **An identity assertion** — "this person is X"
2. **A session cookie / bearer token** — lets you make requests to the consumer web backend
   (`chatgpt.com/backend-api/*`) *as that user*
3. **Access to the consumer web interface** — the chat UI, with its rolling message caps

You do **not** get:

- ❌ Any API key (`sk-proj-...`)
- ❌ Any API credit balance
- ❌ Any access to `api.openai.com`
- ❌ Any way to call `/v1/chat/completions`
- ❌ Any token-level billing meter

The token is an **identity credential for the web UI**, not a **billing credential for the
API**. OAuth answers "who is this?" — it says nothing about "how much API credit do they
have?", because the subscription system doesn't track API credit at all.

---

## 6. The only possible path — and why it was ruled out

The only thing the token lets you do is **act as that user on the consumer web interface**.
So the only conceivable "conversion" is session routing:

```
OAuth token
    → Use it to send prompts to the consumer web backend
    → Scrape the responses
    → Re-serve those responses to buyers via your own /v1/chat/completions endpoint
    → Charge buyers less than the API would cost
```

This is the architecture that was evaluated and ruled out. Not because it's hard to build —
because it fails on every axis that matters:

| Failure mode | Why it kills the idea |
|---|---|
| **Terms of Service** | Every major provider explicitly prohibits account sharing, automated access, and resale. This is not a gray area; it's the first paragraph of the ToS. |
| **Rate limits** | Consumer plans have aggressive rolling caps (e.g. 40–80 messages per 3 hours). Real throughput per seller is far lower than the theoretical maximum the pricing math assumes. |
| **Account bans** | Automated traffic patterns trigger provider detection. Seller accounts will eventually be flagged, restricted, or terminated — taking the "supply" with them. |
| **API translation loss** | Consumer web interfaces don't natively support structured JSON mode, function calling, or 128k+ context windows. The translation layer is lossy, so the product you sell isn't the product buyers expect. |
| **Fragility** | Internal web endpoints change without notice. DOM structures, auth tokens, and rate-limit policies shift frequently. Any system built on them is one silent deploy away from breaking. |

**There is no shortcut around this.** The "middle phase" isn't a missing engineering piece —
it's a wall that exists by design. Providers deliberately keep consumer subscriptions and API
credits isolated precisely to prevent this arbitrage.

---

## 7. Why the wall exists by design

The pricing gap isn't a bug providers overlooked — it's the business model:

- **Consumer subscriptions are acquisition subsidies.** A $20/month flat rate buys lock-in,
  habit, and data. The provider prices below the marginal API cost because the customer is
  also a future enterprise buyer, a brand ambassador, and a churn statistic to minimize.
- **API pricing is enterprise economics.** Per-token pricing at $3/$15 per million tokens
  reflects provisioned capacity, SLA guarantees, and support — not the cost of a single
  inference.
- **The isolation between the two is the moat.** If a subscription could be converted into
  API credits, the entire per-token pricing model would collapse. The wall isn't an oversight;
  it's load-bearing.

Any architecture that "bridges" the two systems is therefore not exploiting a loophole — it's
circumventing a deliberate design decision, which is exactly what the ToS prohibits.

---

## 8. How legitimate programmatic bridges are built

When software platforms legitimately bridge user compute, subscriptions, or accounts into
developer tools, they use one of three standard engineering patterns. credz.ai implements
all three — they are its three supply sources.

### Pattern 1: Bring-Your-Own-Key (BYOK) with user-scoped management

Rather than touching consumer subscriptions, platforms that aggregate or route developer
traffic use explicit API keys provisioned by the user:

- The user generates a restricted-permission API key on the provider's developer console.
- The application routes requests natively to official provider endpoints.
- **Result:** zero ToS conflict, full access to 128k–200k context windows, native
  tool/function calling, and no risk of account termination.

**In credz.ai:** the cloud engine — tenant-scoped sub-keys for Bedrock / Azure OpenAI /
Vertex, routed natively to official endpoints.

### Pattern 2: Enterprise SSO with multi-tenant workspaces

For organizations with flat-rate or reserved capacity (Azure OpenAI Provisioned Throughput,
AWS Bedrock allocations):

- The platform integrates via standard enterprise identity protocols (SAML 2.0 / OIDC).
- Access is managed via fine-grained Role-Based Access Control (RBAC) and Service
  Principals created within the enterprise's own cloud tenant.
- **Result:** guaranteed SLAs, full API compatibility, and compliance with data governance
  standards (SOC 2, HIPAA).

**In credz.ai:** the PTU engine — enterprise provisioned throughput with idle headroom,
connected through the pull-only sidecar inside the owner's VPC
(`packages/node/src/engines/ptu.ts`, `packages/router/src/ptu.ts`).

### Pattern 3: Open-weights native protocol translation

If the goal is high-throughput, low-cost API access via distributed or shared compute:

- The network standardizes on open-weight foundation models (Llama 3.3, DeepSeek, Qwen)
  hosted on provider-owned or decentralized GPU infrastructure (vLLM, SGLang, Ollama).
- The routing layer implements the OpenAI-compatible specification natively over HTTP/gRPC.
- **Result:** complete control over the inference stack, zero dependency on third-party web
  endpoints, and mathematically verifiable output generation (logit checks or TEE execution
  receipts).

**In credz.ai:** the local engine — open-weight models on owned GPUs, with TOPLOC
logit-distribution verification and TEE execution receipts.

The economics still work — idle PTU headroom and cloud credits are priced for peak, not
average, utilization, so the gap between "capacity the owner already paid for" and "retail
API price" is real and resellable. See [`docs/MATH.md`](MATH.md) for the unit economics and
[`docs/LITPAPER.md`](LITPAPER.md) §11 for the compliance posture.

---

## 9. The takeaway

Documenting why the obvious idea doesn't work is not a weakness — it's the credible
engineering story:

- *"This person understands pricing arbitrage at a structural level."* (The gap exists
  because consumer subscriptions are acquisition subsidies and API pricing is enterprise
  economics — not because of a mispricing bug.)
- *"This person can build real distributed systems."* (The compliant architecture routes
  enterprise capacity through attested nodes, a cascade router, and on-chain settlement —
  using the three legitimate bridge patterns above: BYOK, enterprise SSO, open-weights.)
- *"This person is honest about tradeoffs."* (The ToS, rate-limit, ban, and fragility walls
  are documented here, not hidden.)

Anyone who's actually built in this space knows the consumer-subscription arbitrage can't be
run commercially. Pretending the middle phase is an engineering problem to solve signals
naivety. Documenting that it's an architectural wall — and building the compliant version
instead — signals maturity.

---

## References

- [`docs/SECURITY.md`](SECURITY.md) §1 — the compliance boundary (read first)
- [`docs/LITPAPER.md`](LITPAPER.md) §11 — compliance posture
- [`docs/MATH.md`](MATH.md) — unit economics of the compliant supply model
- [`docs/ARCHITECTURE.md`](ARCHITECTURE.md) — the system that actually runs
