# Proofs of ZK — the credz.ai Evidence Layer

> **Honesty note up front.** credz.ai does **not** ship a succinct zk-SNARK
> proving neural-network inference. What it ships is a **composed-evidence
> proof**: five independent, independently-verifiable cryptographic artefacts
> that together establish *"this node ran this model on this prompt, produced
> this output, on capacity its owner was authorized to resell, from an
> account that is not a burned Sybil"*. Every component is checkable by the
> router or a contract; the bundle is only as strong as the weakest evidence
> present, and the verifier **reports the tier it can actually back** — it
> never claims more.

The code lives in [`packages/shared/src/zk.ts`](../packages/shared/src/zk.ts)
and the API in [`packages/router/src/api.ts`](../packages/router/src/api.ts)
(`POST /v1/proofs/verify`, `GET /v1/proofs/summary`).

---

## 1. The five evidences

| # | Evidence | Question it answers | Where it comes from | Verified by |
|---|---|---|---|---|
| 1 | **TEE attestation** | "Is this node running the measured, honest enclave image?" | `@credz/attest` — AWS Nitro COSE_Sign1 (ES384) | `verifyNitroAttestation`: chain walk to pinned root, PCR0 pin, nonce + `user_data` HPKE-key binding, 10-min skew |
| 2 | **Execution receipt** | "Did the enclave actually see this request and produce this response?" | `@credz/attest` — enclave-signed ES384 receipt over HTTP status, token counts, request/response digests | `verifyExecutionReceipt` against the attested leaf cert; binds `requestDigest`/`responseDigest` (no TOCTOU) |
| 3 | **TOPLOC commitment** | "Did the node compute the tokens it claims, with the model it claims?" | `@credz/shared/toploc` — top-k logprobs at Fiat-Shamir indices `HMAC_SHA256(taskId, prompt‖Y)` | `verifyToplocCommitment`: exact indices, sorted valid logprobs, KL vs a reference prefill on the same `ProfileID` (<1e-3 honest, >0.5 swapped) |
| 4 | **zkTLS transcript** | "Was this capacity authorized by the provider?" | `@credz/notary` — notarized TLS transcript of `GET /api/auth/session` (or billing/quota endpoint), Merkle-proofed in an append-only log | `verifyStatementSync`: schema → leaf hash → RFC-6962 inclusion proof → checkpoint root → EIP-712 checkpoint signature |
| 5 | **Sybil nullifier** | "Is this a fresh account, not a burned cheater re-registering?" | `computeNullifier(provider, providerUserId, salt)` = `Hash(provider, account, salt)` | Router checks the burning registry; burned nullifiers are slashed and rejected at registration |

The bundle binds all of them to one task with two digests and a canonical id:

```
ZkProofBundle {
  v: 1
  bundleId            = keccak256(canonicalJson(all fields except bundleId))
  taskId, nodeId, wallet, model
  promptHash          = 0x sha256(prompt)
  outputHash          = 0x sha256(output)
  tee?       { attestationB64, pcr0, nonce, hpkeKeySha384? }
  receipt?   { body, sig, keyId? }
  toploc?    ToplocCommitment  (v, profileId, outputTokenCount, checkpoints, commitmentHash)
  transcript?{ kind, provider, url, method, status, requestHash, responseHash,
               serverCertSpkiHash, notarizedAtMs, nonce, claims?, proof? }
  nullifier? 0x bytes32
  issuedAtMs
}
```

`buildZkProofBundle(input)` assembles it (uses the same `toploc.commitmentHash`
as a task receipt so a commitment cannot be swapped between tasks).
`computeBundleId(bundle)` recomputes the id; any edit to any field breaks the
match.

---

## 2. Evidence tiers (capability is downgraded honestly)

`zkProofTier(bundle)` reports the strongest tier the *present* evidence backs:

| Tier | Requires | Meaning |
|---|---|---|
| `full` | TEE + TOPLOC + (receipt or transcript) | The strongest claim: measured enclave, receipt inside it, logit-distribution proof, plus either in-enclave receipt or notarized authorization. |
| `tee+toploc` | TEE + TOPLOC | Enclave + logit proof, no receipt/transcript attached. |
| `tee` | TEE only | "Ran in a measured image" — nothing about the computation. |
| `toploc` | TOPLOC only | "Computed the right tokens" — nothing about the enclave. |
| `receipt` | Receipt only | Enclave-signed status/token digest — no logit proof, no attestation in the bundle. |
| `none` | none | Output-only bundle (hashes + ids only). Structurally valid, proves nothing beyond self-consistency. |

`verifyZkProofBundle` fills `pending[]` with the checks that are **owed** to the
network-dependent roots — so a caller cannot mistake a structural check for a
full verification:

- TEE root chain + PCR0 pin + nonce binding (`verifyNitroAttestation` / router attestation registry),
- receipt ES384 signature vs attested leaf cert + digest binding,
- TOPLOC KL against the reference oracle for the same `profileId`,
- notary inclusion proof + checkpoint signature (`verifyStatementSync`).

A structural `ok: true` means: canonical `bundleId` matches, field shapes are
well-formed, `toploc.commitmentHash` matches its body, and the nullifier is a
well-formed bytes32 bound to the transcript when one is supplied. It does **not**
mean the pending checks passed.

---

## 3. Verification flow (who checks what, when)

```
node ──(attach evidences)──► ZkProofBundle ──► POST /v1/proofs/verify ──► router
                                                │
                                                ├─ structural check (synchronous, every field)
                                                ├─ tier + pending list
                                                └─ router layers on:
                                                     • attestation registry (TEE root/PCR0/nonce)
                                                     • oracle KL on sampled audits (TOPLOC)
                                                     • notary verifyStatementSync (transcript)
                                                     • nullifier burn table (Sybil)
```

- **At request time** the router separately performs TEE verification (hello),
  execution-receipt verification (receipt path), and TOPLOC sampling — the
  bundle endpoint is the *aggregator / attestation surface*, not a replacement
  for those live checks.
- **Offline / third-party verifiers** can take a bundle and re-run
  `verifyZkProofBundle`, then resolve the `pending[]` roots themselves (the root
  cert, the oracle, the notary checkpoint, the burn table) without trusting the
  router.
- **On-chain**, the contract enforces the economic half: `slash(wallet, nullifier)`
  burns a Sybil account; `slashWithToplocReceipt(wallet, receiptHash, divergenceKl, minKl)`
  seizes the staker bond on a verified divergence receipt (`divergenceKl > minKl`,
  receipt hash non-zero, single-use).

---

## 4. Endpoints

### `POST /v1/proofs/verify`

Body: `{ "bundle": ZkProofBundle }` (or the bundle at the top level).

```json
{
  "object": "zk_proof_verification",
  "bundle_id": "0x…",
  "task_id": "tsk_…",
  "verified": true,
  "tier": "tee",
  "checked": { "tee": true, "receipt": false, "toploc": false, "transcript": false, "nullifier": true },
  "pending": ["verify TEE attestation root chain + PCR0 pin + nonce binding …"],
  "errors": []
}
```

- `verified` is the structural result only; the `pending[]` array names the
  network-dependent checks still owed.
- A tampered bundle returns HTTP 200 with `verified: false` and a non-empty
  `errors[]` (the check ran; the bundle failed).
- A body without `bundleId`/`taskId` returns HTTP 400 `invalid_bundle`.

### `GET /v1/proofs/summary`

Describes the layer and reports what the router has observed:
`observed: { commitments, sampled, verified, tiers }` from the `toploc_audits`
table, plus the tier legend and an `honest_note` pointing at this document.

---

## 5. What is guaranteed — and what is not

**Backed by code + tests**

- `bundleId` is a canonical, tamper-evident hash of every field.
- Tiers are computed from what is present; absent evidence is `null` and
  downgrades the tier (never inflated).
- TOPLOC commitment hashes are self-verifying; Fiat-Shamir indices prevent
  cherry-picking easy checkpoints.
- Nullifiers are deterministic and provider-scoped; re-registration of a burned
  account is rejected and the on-chain burn is enforced by `slash`.
- zkTLS transcripts are Merkle-proofed and checkpoint-signed; offline
  verification needs no trust in the notary beyond its checkpoint key.

**Not backed by this layer (stated, not hidden)**

- No succinct zk proof of inference; the "proof" is composed evidence.
- TEE root + PCR0 pinning and the oracle KL are *pending* network checks, not
  re-executed inside `verifyZkProofBundle`.
- Reproducible-build provenance of the enclave image is anchored by the PCR0
  pin, not proven by the bundle.
- GPU attestation and physical/side-channel resistance are out of scope.
- Upstream provider retention is a contract matter (pair with ZDR agreements);
  the notary proves authorization, not deletion.

See [`SECURITY.md`](SECURITY.md) for the full threat model and
[`MATH.md`](MATH.md) for the KL / nullifier / audit-probability math.
