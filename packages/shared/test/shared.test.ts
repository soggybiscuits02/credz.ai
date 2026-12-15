import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeEarnings, splitRevenue, retailPriceMicroUsdc, buyerPriceMicroUsdc, microToUsdcString, usdcToMicro,
  buildMerkleTree, settlementLeaf, sealJson, openJson, generateBoxKeyPair, demoSigner, voucherDomain,
  signVoucher, recoverVoucherSigner, encodeVoucherHeader, decodeVoucherHeader, computeNullifier,
  buildCanary, evaluateCanary, CANARY_CATEGORIES, canonicalJson, resolveModel, epochIdAt, textSimilarity,
  extractJsonValue, compareJson, createLogger, silentLogger,
} from '../src/index.js';

test('economics: V2 70% discount on claude-3-5-sonnet matches retail', () => {
  const spec = { inputPerM: 3, outputPerM: 15 };
  const retail = retailPriceMicroUsdc(spec, { inputTokens: 1_000_000, outputTokens: 1_000_000 }); // $18 → 18 USDC
  assert.equal(retail, 18_000_000n);
  const price = buyerPriceMicroUsdc(spec, { inputTokens: 1_000_000, outputTokens: 1_000_000 });
  assert.equal(price, 5_400_000n); // 30% of 18 = 5.4 USDC (70% off)
  const e = computeEarnings(spec, { inputTokens: 1_000_000, outputTokens: 1_000_000 });
  assert.equal(e.totalMicroUsdc, price);
  assert.equal(e.savingsMicroUsdc, retail - price);
  assert.equal(e.minterMicroUsdc + e.stakerMicroUsdc + e.auditMicroUsdc + e.treasuryMicroUsdc, price);
  assert.equal(e.minterMicroUsdc, price / 2n); // 50%
  assert.equal(microToUsdcString(e.totalMicroUsdc), '5.400000');
  assert.equal(usdcToMicro('5.4'), e.totalMicroUsdc);
  // Explicit override still supports the legacy 80% discount.
  assert.equal(buyerPriceMicroUsdc(spec, { inputTokens: 1_000_000, outputTokens: 1_000_000 }, 8000), 3_600_000n);
});

test('economics: split conserves dust exactly', () => {
  for (const total of [1n, 7n, 999n, 12345n, 999_999_999n]) {
    const s = splitRevenue(total);
    assert.equal(s.minterMicroUsdc + s.stakerMicroUsdc + s.auditMicroUsdc + s.treasuryMicroUsdc, total);
  }
});

test('crypto: sealed envelope round-trip with AAD', () => {
  const kp = generateBoxKeyPair();
  const env = sealJson({ token: 'sk-secret', n: 42 }, kp.publicKey, 'session:abc');
  const out = openJson<{ token: string; n: number }>(env, kp.privateKey);
  assert.deepEqual(out, { token: 'sk-secret', n: 42 });
  assert.throws(() => openJson({ ...env, aad: 'tampered' }, kp.privateKey));
  const other = generateBoxKeyPair();
  assert.throws(() => openJson(env, other.privateKey));
});

test('crypto: EIP-712 voucher signing + recovery + header round-trip', async () => {
  const { signer } = demoSigner('buyer-1');
  const domain = voucherDomain(8453, '0x1111111111111111111111111111111111111111');
  const message = { buyer: signer.address, epochId: 42n, cumulativeUsdc: 500_000n, nonce: 3n };
  const sig = await signVoucher(signer, domain, message);
  const recovered = await recoverVoucherSigner(domain, message, sig);
  assert.equal(recovered, signer.address);
  const header = encodeVoucherHeader(message, sig);
  const decoded = decodeVoucherHeader(header);
  assert.ok(decoded);
  assert.equal(decoded!.message.buyer, signer.address);
  assert.equal(decoded!.message.cumulativeUsdc, 500_000n);
  assert.equal(decoded!.message.nonce, 3n);
  assert.equal(decoded!.signature, sig);
});

test('crypto: merkle tree proofs verify and tamper fails', () => {
  const leaves = Array.from({ length: 7 }, (_, i) => settlementLeaf(`0x${(i + 1).toString(16).padStart(40, '0')}` as `0x${string}`, BigInt(1000 * (i + 1))));
  const tree = buildMerkleTree(leaves);
  assert.equal(tree.root.length, 66);
  for (let i = 0; i < leaves.length; i++) {
    const proof = tree.getProof(i);
    assert.ok(tree.verify(leaves[i], proof), `proof ${i}`);
    assert.ok(!tree.verify(settlementLeaf(`0x${(i + 1).toString(16).padStart(40, '0')}` as `0x${string}`, 999999n), proof));
  }
});

test('canary: every category builds and its ground truth passes evaluation', () => {
  assert.equal(CANARY_CATEGORIES.length, 7);
  for (const cat of CANARY_CATEGORIES) {
    for (let seed = 1; seed <= 25; seed++) {
      const c = buildCanary(cat, seed);
      assert.ok(c.messages.length >= 2);
      const answer = JSON.stringify(c.expected);
      const ev = evaluateCanary(c, answer);
      assert.ok(ev.passed, `${cat} seed ${seed} should pass with its own ground truth: ${JSON.stringify(ev)}`);
      // A fenced answer also passes
      const fenced = evaluateCanary(c, '```json\n' + answer + '\n```');
      assert.ok(fenced.passed, `${cat}/${seed} fenced`);
    }
  }
  // Garbage answer fails
  const c = buildCanary('arithmetic', 5);
  const bad = evaluateCanary(c, JSON.stringify({ answer: (c.expectedNumber ?? 0) + 1 }));
  assert.equal(bad.passed, false);
});

test('canary: deterministic across calls', () => {
  const a = buildCanary('structured_extraction', 99);
  const b = buildCanary('structured_extraction', 99);
  assert.deepEqual(a, b);
});

test('similarity: deals with fences and JSON extraction', () => {
  const json = extractJsonValue('Sure!\n```json\n{"answer": 42}\n```\n');
  assert.deepEqual(json, { answer: 42 });
  const cmp = compareJson({ a: 1, b: 'x' }, { a: 1, b: 'x' });
  assert.ok(cmp.equal);
  assert.ok(textSimilarity('hello world', 'hello world') === 1);
});

test('models: aliases resolve', () => {
  assert.equal(resolveModel('claude-3.5-sonnet')?.id, 'claude-3-5-sonnet');
  assert.equal(resolveModel('openai/gpt-4o')?.id, 'gpt-4o');
  assert.equal(resolveModel('nope'), null);
});

test('nullifier + epoch', () => {
  const n1 = computeNullifier('openai', 'user-1', 'salt');
  const n2 = computeNullifier('openai', 'user-1', 'salt');
  assert.equal(n1, n2);
  assert.notEqual(n1, computeNullifier('openai', 'user-2', 'salt'));
  assert.equal(epochIdAt(0), 0);
  assert.equal(epochIdAt(86_400_000), 1);
});

test('canonicalJson stable', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: [1, { z: 1, y: 2 }] } }), '{"a":{"c":[1,{"y":2,"z":1}],"d":2},"b":1}');
  assert.equal(canonicalJson({ x: 10n }), '{"x":"10"}');
});

test('logger silent is quiet', () => {
  const l = silentLogger.child('t');
  l.info('x');
  const l2 = createLogger('t', 'silent');
  l2.error('nope');
  assert.ok(true);
});
