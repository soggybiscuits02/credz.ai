import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MerkleLog, verifyInclusion, leafHashOf, nodeHash, NotaryService, createNotaryServer, NotaryClient, HttpTranscriptAttestor, sessionRegistrationStatement, validateStatement, notaryTypedDomain } from '../src/index.js';
import type { TranscriptStatement } from '../src/index.js';

function makeStatement(i: number, extra: Partial<TranscriptStatement> = {}): TranscriptStatement {
  const hex = (tag: string) => `0x${randomBytes(32).toString('hex')}`;
  return {
    v: 1,
    kind: 'tls_transcript',
    provider: 'openai',
    url: `https://chatgpt.com/backend-api/me?i=${i}`,
    method: 'GET',
    requestHash: hex('req'),
    status: 200,
    responseHash: hex('res'),
    serverCertSpkiHash: hex('spki'),
    notarizedAtMs: Date.now(),
    nonce: randomBytes(16).toString('hex'),
    claims: { i },
    ...extra,
  };
}

test('notary: merkle log root is stable for prefixes and audit paths verify for all sizes 1..40', () => {
  const log = new MerkleLog();
  const roots: string[] = [];
  for (let i = 0; i < 40; i++) {
    log.append(makeStatement(i));
    roots.push(log.root);
  }
  for (let size = 1; size <= 40; size++) {
    const root = log.rootAt(size);
    assert.equal(root, roots[size - 1], `rootAt(${size}) must equal historical root`);
    for (let i = 0; i < size; i++) {
      const path = log.auditPath(i, size);
      assert.ok(verifyInclusion(log.leaf(i), path, i, root), `proof ${i}/${size} must verify`);
    }
  }
});

test('notary: empty root is zero and single-leaf root equals the leaf', () => {
  const log = new MerkleLog();
  assert.equal(log.root, `0x${'0'.repeat(64)}`);
  const stmt = makeStatement(0);
  log.append(stmt);
  assert.equal(log.root, leafHashOf(stmt));
  assert.equal(log.auditPath(0, 1).length, 0);
  assert.ok(verifyInclusion(log.leaf(0), [], 0, log.root));
});

test('notary: RFC6962-style node hash is order-sensitive', () => {
  const a = `0x${'11'.repeat(32)}` as const;
  const b = `0x${'22'.repeat(32)}` as const;
  assert.notEqual(nodeHash(a, b), nodeHash(b, a));
  assert.match(nodeHash(a, b), /^0x[0-9a-f]{64}$/);
});

test('notary: service issues signed receipts with verifiable checkpoints and inclusion proofs', async () => {
  const svc = new NotaryService({ privateKey: `0x${'44'.repeat(32)}`, logId: 'test-notary', chainId: 8453 });
  const stmt = makeStatement(1);
  const { receipt, proof } = await svc.notarize({ statement: stmt });
  assert.equal(receipt.leafIndex, 0);
  assert.equal(receipt.logId, 'test-notary');
  assert.equal(receipt.leafHash, leafHashOf(stmt));
  assert.equal(receipt.root, proof.root);
  assert.equal(await svc.verifyReceipt(receipt, stmt), true);
  assert.equal(await svc.verifyCheckpoint(proof.checkpoint), true);
  assert.equal(await svc.verifyStatement(stmt, proof), true);

  // A second statement: inclusion proof for leaf 0 at size 2 uses the sibling hash
  const stmt2 = makeStatement(2);
  const r2 = await svc.notarize({ statement: stmt2 });
  assert.equal(r2.proof.treeSize, 2);
  assert.equal(r2.proof.auditPath.length, 1);
  assert.equal(await svc.verifyStatement(stmt2, r2.proof), true);
  // Old checkpoint (size 1) still verifies as historical
  assert.equal(await svc.verifyCheckpoint(proof.checkpoint), true);
  assert.equal(await svc.verifyReceipt(receipt, stmt), true);
});

test('notary: tampered statement or proof fails verification', async () => {
  const svc = new NotaryService({ privateKey: `0x${'55'.repeat(32)}` });
  const stmt = makeStatement(3);
  const { proof } = await svc.notarize({ statement: stmt });
  const tampered: TranscriptStatement = { ...stmt, claims: { ...stmt.claims, activeSubscription: true } };
  assert.equal(await svc.verifyStatement(tampered, proof), false);
  const badProof = { ...proof, auditPath: [...proof.auditPath, `0x${'00'.repeat(32)}` as const] };
  assert.equal(await svc.verifyStatement(stmt, badProof), false);
  const wrongRoot = { ...proof, root: `0x${'ff'.repeat(32)}` as const };
  assert.equal(await svc.verifyStatement(stmt, wrongRoot), false);
});

test('notary: duplicate statements are rejected (409 at HTTP layer)', async () => {
  const svc = new NotaryService({ privateKey: `0x${'66'.repeat(32)}` });
  const stmt = makeStatement(4);
  await svc.notarize({ statement: stmt });
  await assert.rejects(() => svc.notarize({ statement: stmt }), /duplicate/);
});

test('notary: validateStatement rejects malformed statements', () => {
  const good = makeStatement(5);
  assert.equal(validateStatement(good), null);
  assert.match(validateStatement({ ...good, v: 2 as never })!, /version/);
  assert.match(validateStatement({ ...good, kind: 'nope' as never })!, /kind/);
  assert.match(validateStatement({ ...good, url: 'file:///etc/passwd' })!, /url/);
  assert.match(validateStatement({ ...good, status: 999 })!, /status/);
  assert.match(validateStatement({ ...good, responseHash: 'zz' })!, /responseHash/);
  assert.match(validateStatement({ ...good, nonce: 'x' })!, /nonce/);
});

test('notary: sessionRegistrationStatement hashes the account with salt and sets claims', () => {
  const st = sessionRegistrationStatement({
    provider: 'openai',
    url: 'https://chatgpt.com/backend-api/me',
    status: 200,
    responseBody: '{"id":"u-1","subscription":true}',
    serverCertSpkiHash: `0x${'aa'.repeat(32)}`,
    providerUserId: 'u-1',
    activeSubscription: true,
    plan: 'plus',
    salt: 'pepper',
  });
  assert.equal(st.kind, 'session_registration');
  assert.equal(st.claims?.activeSubscription, true);
  assert.equal(st.claims?.plan, 'plus');
  assert.match(String(st.claims?.accountHash), /^0x[0-9a-f]{64}$/);
  assert.equal(validateStatement(st), null);
  // Salt changes the account hash (privacy-preserving identity)
  const st2 = sessionRegistrationStatement({ provider: 'openai', url: 'https://chatgpt.com/backend-api/me', status: 200, responseBody: '{}', serverCertSpkiHash: `0x${'aa'.repeat(32)}`, providerUserId: 'u-1', activeSubscription: true, salt: 'other' });
  assert.notEqual(st.claims?.accountHash, st2.claims?.accountHash);
});

test('notary: HttpTranscriptAttestor hashes request/response bytes of a live mock endpoint', async () => {
  const http = await import('node:http');
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', 'x-credz-server-spki-hash': `0x${'ab'.repeat(32)}` });
      res.end(JSON.stringify({ echo: body, ok: true }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  try {
    const attestor = new HttpTranscriptAttestor();
    const { statement, body } = await attestor.attest({
      provider: 'openai',
      url: `http://127.0.0.1:${port}/v1/me`,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"hello":"world"}',
      claims: { test: true },
    });
    assert.equal(statement.status, 200);
    assert.equal(statement.method, 'POST');
    assert.equal(statement.serverCertSpkiHash, `0x${'ab'.repeat(32)}`);
    assert.equal(JSON.parse(body).ok, true);
    const { createHash } = await import('node:crypto');
    assert.equal(statement.responseHash, createHash('sha256').update(body).digest('hex'));
    assert.equal(statement.requestHash, createHash('sha256').update('{"hello":"world"}').digest('hex'));
    assert.equal(validateStatement(statement), null);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('notary: HTTP service notarizes, serves checkpoints/statements, rejects duplicates', async () => {
  const svc = new NotaryService({ privateKey: `0x${'77'.repeat(32)}`, logId: 'http-notary' });
  const srv = createNotaryServer(svc);
  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    const client = new NotaryClient(url);
    const health = await client.health();
    assert.equal(health.ok, true);
    assert.equal(health.size, 0);
    assert.equal(health.root, null);
    assert.equal(health.address.toLowerCase(), svc.address.toLowerCase());

    const stmt = makeStatement(6);
    const { receipt, proof } = await client.notarize(stmt);
    assert.equal(receipt.leafIndex, 0);
    assert.equal(await svc.verifyStatement(stmt, proof), true);

    // Duplicate -> 409
    const dup = await fetch(`${url}/v1/notarize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ statement: stmt }) });
    assert.equal(dup.status, 409);

    // Malformed -> 400
    const bad = await fetch(`${url}/v1/notarize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ statement: { ...stmt, status: 1 } }) });
    assert.equal(bad.status, 400);

    // Checkpoint
    const cp = await client.getCheckpoint() as { seq: number; treeSize: number; root: string };
    assert.equal(cp.treeSize, 1);
    assert.equal(cp.root, proof.root);
    assert.equal(await svc.verifyCheckpoint(cp as never), true);

    // Statement by index
    const got = await fetch(`${url}/v1/statement/0`).then((r) => r.json()) as { statement: TranscriptStatement; proof: { root: string } };
    assert.equal(got.statement.nonce, stmt.nonce);
    assert.equal(got.proof.root, proof.root);
    assert.equal((await fetch(`${url}/v1/statement/99`)).status, 404);
    assert.equal((await fetch(`${url}/v1/nope`)).status, 404);

    const h2 = await client.health();
    assert.equal(h2.size, 1);
    assert.equal(h2.root, proof.root);
  } finally {
    await srv.close();
  }
});

test('notary: domain uses shared constants', () => {
  const d = notaryTypedDomain(8453, '0x1111111111111111111111111111111111111111');
  assert.equal(d.name, 'CredzNotary');
  assert.equal(d.version, '1');
  assert.equal(d.chainId, 8453);
});
