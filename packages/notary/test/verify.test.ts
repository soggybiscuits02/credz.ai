import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  NotaryService,
  sessionRegistrationStatement,
  verifyStatementSync,
  verifyCheckpointSync,
  recoverDigestAddressSync,
  checkpointDigest,
  notaryTypedDomain,
} from '../src/index.js';
import type { TranscriptStatement } from '../src/index.js';

function makeStatement(): TranscriptStatement {
  return sessionRegistrationStatement({
    provider: 'cloud',
    url: 'https://provider.example/v1/whoami',
    status: 200,
    responseBody: JSON.stringify({ activeSubscription: true }),
    serverCertSpkiHash: `0x${'11'.repeat(32)}`,
    providerUserId: 'usr_test',
    activeSubscription: true,
    plan: 'enterprise',
    salt: 'unit-test',
  });
}

test('notary verify: sync verifier accepts a real notarized statement (schema → leaf → inclusion → checkpoint sig)', async () => {
  const svc = new NotaryService({ privateKey: `0x${'44'.repeat(32)}`, logId: 'sync-test', chainId: 8453 });
  const stmt = makeStatement();
  const { proof } = await svc.notarize({ statement: stmt });
  const domain = notaryTypedDomain(8453, svc.address);
  const res = verifyStatementSync({ statement: stmt, proof, domain });
  assert.equal(res.ok, true, res.reason);
  // Async and sync paths agree.
  assert.equal(await svc.verifyStatement(stmt, proof), true);
});

test('notary verify: sync verifier rejects tampered statement, wrong notary address, and wrong chain domain', async () => {
  const svc = new NotaryService({ privateKey: `0x${'44'.repeat(32)}`, logId: 'sync-test', chainId: 8453 });
  const stmt = makeStatement();
  const { proof } = await svc.notarize({ statement: stmt });
  const domain = notaryTypedDomain(8453, svc.address);

  // 1. Tampered provider → leaf hash mismatch.
  const tampered = { ...stmt, provider: 'local' };
  const r1 = verifyStatementSync({ statement: tampered, proof, domain });
  assert.equal(r1.ok, false);
  assert.match(r1.reason ?? '', /leaf_hash_mismatch|provider/);

  // 2. Wrong pinned notary address → signature check fails.
  const other = `0x${'99'.repeat(20)}` as const;
  const r2 = verifyStatementSync({ statement: stmt, proof, domain: notaryTypedDomain(8453, other), notaryAddress: other });
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'checkpoint_signature_invalid');

  // 3. Wrong chain id → digest differs → signature check fails.
  const r3 = verifyStatementSync({ statement: stmt, proof, domain: notaryTypedDomain(1, svc.address), notaryAddress: svc.address });
  assert.equal(r3.ok, false);
  assert.equal(r3.reason, 'checkpoint_signature_invalid');

  // 4. Malformed signature.
  const badSig = { ...proof, checkpoint: { ...proof.checkpoint, signature: '0xdeadbeef' as const } };
  const r4 = verifyStatementSync({ statement: stmt, proof: badSig, domain });
  assert.equal(r4.ok, false);
  assert.equal(r4.reason, 'checkpoint_signature_invalid');
});

test('notary verify: sync checkpoint verification matches the service checkpoint and recovers the notary address', async () => {
  const svc = new NotaryService({ privateKey: `0x${'44'.repeat(32)}`, logId: 'sync-test', chainId: 8453 });
  const { proof } = await svc.notarize({ statement: makeStatement() });
  const domain = notaryTypedDomain(8453, svc.address);
  assert.equal(verifyCheckpointSync(proof.checkpoint, domain, svc.address), true);
  assert.equal(await svc.verifyCheckpoint(proof.checkpoint), true);
  const digest = checkpointDigest(proof.checkpoint, domain);
  const recovered = recoverDigestAddressSync(digest, proof.checkpoint.signature);
  assert.equal(recovered?.toLowerCase(), svc.address.toLowerCase());
  // Checkpoint fields tampered → fails.
  const tampered = { ...proof.checkpoint, treeSize: proof.checkpoint.treeSize + 1 };
  assert.equal(verifyCheckpointSync(tampered, domain, svc.address), false);
});

test('notary verify: a multi-statement log produces verifiable historical inclusion proofs for every leaf', async () => {
  const svc = new NotaryService({ privateKey: `0x${'55'.repeat(32)}`, logId: 'multi', chainId: 8453 });
  const domain = notaryTypedDomain(8453, svc.address);
  const proofs: Array<{ stmt: TranscriptStatement; proof: Awaited<ReturnType<NotaryService['notarize']>>['proof'] }> = [];
  for (let i = 0; i < 5; i++) {
    const stmt = makeStatement();
    const { proof } = await svc.notarize({ statement: stmt });
    proofs.push({ stmt, proof });
  }
  for (const { stmt, proof } of proofs) {
    const res = verifyStatementSync({ statement: stmt, proof, domain });
    assert.equal(res.ok, true, res.reason ?? 'unknown');
  }
  // Cross-statement proof substitution fails.
  const swapped = { statement: proofs[0].stmt, proof: proofs[1].proof };
  const bad = verifyStatementSync({ ...swapped, domain });
  assert.equal(bad.ok, false);
});

void randomBytes;
