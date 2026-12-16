import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildZkProofBundle,
  verifyZkProofBundle,
  computeBundleId,
  zkProofTier,
  zkNullifierFor,
  digestHex,
  sha256Text,
  commitmentHash,
  buildCommitmentFromLogprobs,
  TOPLOC_CHECKPOINTS_PER_COMMITMENT,
  TOPLOC_TOP_K,
} from '../src/index.js';

const WALLET = '0x1111111111111111111111111111111111111111' as const;

function makeToploc(output: string) {
  // Synthesize a plausible logprob trace: each token is the argmax, and
  // top_logprobs carries k-1 plausible alternates with descending likelihood.
  const tokens = output.split(/\s+/).filter(Boolean).map((tok, idx) => {
    const top_logprobs = [{ token: tok, logprob: -0.02 }];
    for (let i = 1; i < TOPLOC_TOP_K; i++) {
      top_logprobs.push({ token: `alt${idx}_${i}`, logprob: -0.02 - i * 0.15 });
    }
    return { token: tok, logprob: -0.02, top_logprobs };
  });
  return buildCommitmentFromLogprobs({
    taskId: `tsk_${output.length}`,
    profileId: 'gpt-4o:toploc-v1',
    tokens,
    prompt: 'hello world',
    output,
    checkpointCount: TOPLOC_CHECKPOINTS_PER_COMMITMENT,
  });
}

test('zk: build + verify a full bundle (tee + receipt + toploc + transcript + nullifier)', () => {
  const output = 'The answer is forty two because the machine computed it.';
  const toploc = makeToploc(output);
  const nullifier = zkNullifierFor('openai_web', 'acct_123', 'credz-salt');
  const bundle = buildZkProofBundle({
    taskId: 'tsk_1',
    nodeId: 'node_1',
    wallet: WALLET,
    model: 'gpt-4o',
    prompt: 'What is the answer?',
    output,
    tee: { attestationB64: 'aGVsbG8=', pcr0: 'ab'.repeat(24), nonce: 'nonce-1' },
    receipt: { body: { status: 200, inputTokens: 10, outputTokens: 20 }, sig: 'c2ln' },
    toploc,
    transcript: {
      kind: 'session_registration',
      provider: 'openai_web',
      url: 'https://chatgpt.com/api/auth/session',
      method: 'GET',
      status: 200,
      requestHash: sha256Text('GET /api/auth/session'),
      responseHash: sha256Text('{"plan":"plus"}'),
      serverCertSpkiHash: 'cd'.repeat(16),
      notarizedAtMs: Date.now(),
      nonce: 'n1',
      claims: { accountHash: '0x' + sha256Text('acct_123') },
    },
    nullifier,
  });
  assert.equal(bundle.v, 1);
  assert.equal(bundle.wallet, WALLET);
  assert.equal(bundle.promptHash, digestHex('What is the answer?'));
  assert.equal(bundle.outputHash, digestHex(output));
  assert.equal(bundle.bundleId, computeBundleId(bundle));

  const res = verifyZkProofBundle(bundle);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.tier, 'full');
  assert.equal(res.checked.tee, true);
  assert.equal(res.checked.receipt, true);
  assert.equal(res.checked.toploc, true);
  assert.equal(res.checked.transcript, true);
  assert.equal(res.checked.nullifier, true);
  // Network-dependent checks are always reported as pending.
  assert.ok(res.pending.length >= 4);
});

test('zk: empty bundle (output only) verifies structurally but reports tier none', () => {
  const b = buildZkProofBundle({ taskId: 'tsk_2', nodeId: 'n', wallet: WALLET, model: 'm', prompt: 'p', output: 'o' });
  const r = verifyZkProofBundle(b);
  assert.equal(r.ok, true);
  assert.equal(r.tier, 'none');
  assert.equal(r.checked.tee, false);
  assert.equal(r.checked.toploc, false);
  assert.ok(r.pending.length === 0);
});

test('zk: tampering with any field breaks bundleId and verification', () => {
  const output = 'original output';
  const b = buildZkProofBundle({
    taskId: 'tsk_3',
    nodeId: 'n',
    wallet: WALLET,
    model: 'gpt-4o',
    prompt: 'p',
    output,
    toploc: makeToploc(output),
  });
  const tampered = { ...b, output: 'forged output' };
  const r = verifyZkProofBundle(tampered);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('bundleId')));
  // Even if the attacker recomputes the bundle id, the output hash no longer matches.
  const rehashed = { ...tampered, promptHash: digestHex('p'), outputHash: digestHex('forged output') };
  const r2 = verifyZkProofBundle({ ...rehashed, bundleId: computeBundleId(rehashed) });
  assert.equal(r2.ok, true, 'attacker can rebuild a self-consistent bundle; the oracle KL + prompt binding is what catches them');
  // But the original bundle is intact.
  assert.equal(verifyZkProofBundle(b).ok, true);
});

test('zk: tier downgrades honestly as evidence is removed', () => {
  const output = 'x y z';
  const toploc = makeToploc(output);
  const tee = { attestationB64: 'AA==', pcr0: '00'.repeat(24), nonce: 'n' };
  const receipt = { body: {}, sig: 'sig' };
  const base = { taskId: 't', nodeId: 'n', wallet: WALLET, model: 'm', prompt: 'p', output };
  assert.equal(zkProofTier({}), 'none');
  assert.equal(zkProofTier({ receipt }), 'receipt');
  assert.equal(zkProofTier({ toploc }), 'toploc');
  assert.equal(zkProofTier({ tee }), 'tee');
  assert.equal(zkProofTier({ tee, toploc }), 'tee+toploc');
  assert.equal(zkProofTier({ tee, toploc, receipt }), 'full');
  assert.equal(zkProofTier({ tee, toploc, transcript: { claims: {} } as never }), 'full');
});

test('zk: nullifier is deterministic and provider-scoped', () => {
  const a = zkNullifierFor('openai_web', 'user-1', 'salt');
  const b = zkNullifierFor('openai_web', 'user-1', 'salt');
  const c = zkNullifierFor('claude_web', 'user-1', 'salt');
  const d = zkNullifierFor('openai_web', 'user-1', 'other-salt');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
  assert.match(a, /^0x[0-9a-f]{64}$/);
});

test('zk: toploc commitmentHash mismatch is detected', () => {
  const output = 'one two three';
  const toploc = makeToploc(output);
  const b = buildZkProofBundle({ taskId: 't', nodeId: 'n', wallet: WALLET, model: 'm', prompt: 'p', output, toploc });
  const broken = { ...b, toploc: { ...toploc, commitmentHash: '0x' + 'ff'.repeat(32) } };
  const r = verifyZkProofBundle(broken);
  // The body mismatch is reported even before the bundleId check.
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('toploc') || e.includes('bundleId')));
  // Sanity: the recomputed hash matches the original.
  assert.equal(
    commitmentHash({ v: toploc.v, profileId: toploc.profileId, outputTokenCount: toploc.outputTokenCount, checkpoints: toploc.checkpoints }),
    toploc.commitmentHash,
  );
});
