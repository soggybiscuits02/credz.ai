import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash } from 'node:crypto';
import {
  signExecutionReceipt,
  verifyExecutionReceipt,
  makeReceiptBody,
  LocalEnclave,
  loadEnclaveFixtures,
  verifyEnclaveAttestation,
  sealPromptToEnclave,
  verifyNitroAttestation,
  decodeAttestation,
  buildAttestationDocument,
  measurementForImage,
  fromHex,
  toHex,
  AttestationError,
  HPKE_INFO,
  hpkeSealJson,
  hpkeOpenJson,
} from '../src/index.js';
import { hpkeGenerateKeyPair, hpkeSeal, hpkeOpen, HPKE_SUITE_X25519_SHA256_CHACHA20POLY1305 } from '@credz/shared';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, 'fixtures');
const rootDer = readFileSync(join(FIX, 'root.der'));
const fixtureOpts = loadEnclaveFixtures(FIX);

function newEnclave(): LocalEnclave {
  return new LocalEnclave({ ...fixtureOpts, imageTag: 'credz-test-image' });
}

test('attest: local enclave attests its HPKE key and the buyer verifies chain + PCRs + nonce', () => {
  const enclave = newEnclave();
  const nonce = randomBytes(32);
  const doc = enclave.attest(nonce);
  const { verified, hpkePublicKey } = verifyEnclaveAttestation({
    attestation: doc,
    rootCert: rootDer,
    expectedPcrs: { pcr0: enclave.measurements.pcr0, pcr1: enclave.measurements.pcr1, pcr2: enclave.measurements.pcr2 },
    nonce,
    expectedHpkePublicKey: enclave.publicKey,
  });
  assert.equal(verified.moduleId, 'i-local-enclave-sim');
  assert.equal(verified.pcrs['0'], enclave.measurements.pcr0);
  assert.equal(toHex(hpkePublicKey), toHex(enclave.publicKey));
  assert.equal(toHex(verified.nonce!), toHex(nonce));
});

test('attest: derived-independent check — PCR0 is sha384 of the image tag', () => {
  const enclave = newEnclave();
  const expected = createHash('sha384').update('credz-enclave-image:v1:credz-test-image').digest('hex');
  assert.equal(enclave.measurements.pcr0, expected);
  assert.equal(measurementForImage('credz-test-image'), expected);
});

test('attest: rejects a wrong PCR0 (different enclave image)', () => {
  const enclave = newEnclave();
  const doc = enclave.attest();
  assert.throws(
    () => verifyEnclaveAttestation({ attestation: doc, rootCert: rootDer, expectedPcrs: { pcr0: '00'.repeat(48) } }),
    (err: unknown) => err instanceof AttestationError && err.code === 'pcr_mismatch',
  );
});

test('attest: rejects a nonce mismatch (replayed attestation)', () => {
  const enclave = newEnclave();
  const doc = enclave.attest(randomBytes(32));
  assert.throws(
    () => verifyEnclaveAttestation({ attestation: doc, rootCert: rootDer, expectedPcrs: { pcr0: enclave.measurements.pcr0 }, nonce: randomBytes(32) }),
    (err: unknown) => err instanceof AttestationError && err.code === 'nonce_mismatch',
  );
});

test('attest: rejects a document signed by an untrusted/rogue certificate chain', () => {
  // Attacker builds an attestation with the rogue self-signed cert (not chained to the pinned root).
  const rogueDer = readFileSync(join(FIX, 'rogue.der'));
  // Reuse our legitimate leaf key but a rogue leaf certificate that is self-signed:
  const doc = buildAttestationDocument({
    payload: {
      module_id: 'i-evil',
      digest: 'SHA384',
      timestamp: Date.now(),
      pcrs: { '0': fromHex('11'.repeat(48)) },
      certificate: rogueDer,
      cabundle: [],
      user_data: new Uint8Array(hpkeGenerateKeyPair().pk),
    },
    leafKeyPkcs8Der: readFileSync(join(FIX, 'leaf-test-signing.key')),
  });
  assert.throws(
    () => verifyNitroAttestation(doc, { rootCert: rootDer }),
    (err: unknown) => err instanceof AttestationError && (err.code === 'bad_signature' || err.code === 'untrusted_chain'),
  );
});

test('attest: rejects a tampered payload (signature covers the exact payload bytes)', async () => {
  const { Encoder, Decoder } = await import('cbor-x');
  const enc = new Encoder({ useRecords: false, mapsAsObjects: false });
  const dec = new Decoder({ useRecords: false, mapsAsObjects: false });
  const enclave = newEnclave();
  const doc = enclave.attest();
  // Decode the COSE_Sign1, rewrite the payload with a mutated timestamp, and re-encode
  // keeping the original signature: this yields structurally valid CBOR whose Sig_structure
  // no longer matches — exactly the tamper the signature check must catch.
  const cose = dec.decode(doc) as Map<number, unknown>;
  const payloadRaw = Buffer.from(cose.get(2) as Uint8Array);
  const payloadMap = dec.decode(payloadRaw) as Map<unknown, unknown>;
  payloadMap.set('timestamp', Number(payloadMap.get('timestamp')) + 60_000);
  const tamperedCose = new Map<number, unknown>(cose);
  tamperedCose.set(2, Buffer.from(enc.encode(payloadMap)));
  const tamperedDoc = new Uint8Array(enc.encode(tamperedCose));
  assert.throws(
    () => verifyNitroAttestation(tamperedDoc, { rootCert: rootDer }),
    (err: unknown) => err instanceof AttestationError && err.code === 'bad_signature',
  );
  // A raw byte flip somewhere in the document must also be rejected (parse or signature).
  const flipped = Buffer.from(doc);
  flipped[Math.floor(flipped.length / 2)] ^= 0xff;
  assert.throws(() => verifyNitroAttestation(flipped, { rootCert: rootDer }), AttestationError);
});

test('attest: rejects stale attestations (timestamp skew)', () => {
  const enclave = new LocalEnclave({ ...fixtureOpts, nowMs: () => Date.now() - 60 * 60 * 1000 });
  const doc = enclave.attest();
  assert.throws(
    () => verifyNitroAttestation(doc, { rootCert: rootDer }),
    (err: unknown) => err instanceof AttestationError && err.code === 'time_skew',
  );
  // A fresh attestation (same chain) verifies against the same root.
  const fresh = newEnclave().attest();
  const verified = verifyNitroAttestation(fresh, { rootCert: rootDer });
  assert.equal(verified.leafSpkiSha384.length, 96);
  // Skew is bounded by maxTimeSkewMs: a 4-minute-old doc fails a 60s window.
  const fourMinOld = new LocalEnclave({ ...fixtureOpts, nowMs: () => Date.now() - 4 * 60 * 1000 }).attest();
  assert.throws(
    () => verifyNitroAttestation(fourMinOld, { rootCert: rootDer, maxTimeSkewMs: 60_000 }),
    (err: unknown) => err instanceof AttestationError && err.code === 'time_skew',
  );
});

test('attest: rejects a document with unsupported COSE alg / malformed CBOR', () => {
  assert.throws(() => verifyNitroAttestation(new Uint8Array([1, 2, 3, 4]), { rootCert: rootDer }), AttestationError);
  const junk = Buffer.from('not-a-cose-message');
  assert.throws(() => verifyNitroAttestation(junk, { rootCert: rootDer }), AttestationError);
});

test('attest: enclave prompt round-trip — buyer seals to the attested HPKE key, enclave decrypts', () => {
  const enclave = newEnclave();
  const nonce = randomBytes(32);
  const doc = enclave.attest(nonce);
  const { hpkePublicKey } = verifyEnclaveAttestation({ attestation: doc, rootCert: rootDer, expectedPcrs: { pcr0: enclave.measurements.pcr0 }, nonce });

  const prompt = {
    messages: [{ role: 'user', content: 'Confidential: explain the acquisition terms.' }],
    model: 'gpt-4o',
    taskId: 'tsk_xyz123',
    maxOutputTokens: 256,
    temperature: 0,
  };
  const { envelope, info } = sealPromptToEnclave({ hpkePublicKey, prompt, pcr0: enclave.measurements.pcr0 });
  assert.equal(info, HPKE_INFO.prompt('tsk_xyz123', enclave.measurements.pcr0));
  const opened = enclave.openJson<typeof prompt>(envelope, info);
  assert.deepEqual(opened, prompt);
  // Wrong context info fails to open (AEAD binding)
  assert.throws(() => enclave.openJson(envelope, HPKE_INFO.prompt('tsk_other', enclave.measurements.pcr0)));
});

test('attest: the ciphertext is opaque to anyone without the enclave key', () => {
  const enclave = newEnclave();
  const pk = enclave.publicKey;
  const env = hpkeSealJson({ prompt: 'secret' }, pk, 'info', 'aad');
  assert.ok(!Buffer.from(env.ct, 'base64url').toString('utf8').includes('secret'));
  // A different keypair cannot open it
  const other = hpkeGenerateKeyPair();
  assert.throws(() => hpkeOpenJson(other.sk, env, 'info', 'aad'));
  // The enclave can
  assert.deepEqual(enclave.openJson(env, 'info', 'aad'), { prompt: 'secret' });
});

test('attest: low-level hpkeSeal/hpkeOpen roundtrip + ciphertext tamper detection', () => {
  const kp = hpkeGenerateKeyPair();
  const sealed = hpkeSeal(kp.pk, Buffer.from('hello'), Buffer.from('ctx'), Buffer.from('aad'), HPKE_SUITE_X25519_SHA256_CHACHA20POLY1305);
  assert.equal(hpkeOpen(kp.sk, sealed, Buffer.from('ctx'), Buffer.from('aad')).toString(), 'hello');
  const bad = { ...sealed, ct: Buffer.from(sealed.ct) };
  bad.ct[bad.ct.length - 1] ^= 1;
  assert.throws(() => hpkeOpen(kp.sk, bad, Buffer.from('ctx'), Buffer.from('aad')));
});

test('attest: execution receipt — sign in enclave, verify with leaf cert, reject tampering', () => {
  const leafCertDer = readFileSync(join(FIX, 'leaf.der'));
  const leafKeyDer = new Uint8Array(readFileSync(join(FIX, 'leaf-test-signing.key')));
  const body = makeReceiptBody({
    taskId: 'tsk_receipt_1',
    upstreamStatus: 200,
    inputTokens: 120,
    outputTokens: 340,
    enclaveKeyId: 'abc123',
    nonce: 'n-1',
    requestBody: '{"model":"gpt-4o","messages":[]}',
    responseBody: 'data: [DONE]\n\n',
  });
  const receipt = signExecutionReceipt(body, leafKeyDer);
  const ok = verifyExecutionReceipt(receipt, new Uint8Array(leafCertDer));
  assert.equal(ok.ok, true, ok.reason);
  // Tampered status → signature mismatch
  const tampered = { ...receipt, body: { ...receipt.body, upstreamStatus: 429 } };
  const bad = verifyExecutionReceipt(tampered, new Uint8Array(leafCertDer));
  assert.equal(bad.ok, false);
  assert.match(bad.reason ?? '', /signature/);
  // Wrong expected key id → mismatch
  const wrongKey = verifyExecutionReceipt(receipt, new Uint8Array(leafCertDer), { expectedKeyId: 'other' });
  assert.equal(wrongKey.ok, false);
  // Stale receipt → outside window
  const stale = verifyExecutionReceipt(receipt, new Uint8Array(leafCertDer), { nowMs: Date.now() + 60 * 60 * 1000, maxAgeMs: 60_000 });
  assert.equal(stale.ok, false);
  assert.match(stale.reason ?? '', /window/);
  // Wrong leaf cert (rogue) → signature does not verify
  const rogueDer = readFileSync(join(FIX, 'rogue.der'));
  const rogue = verifyExecutionReceipt(receipt, new Uint8Array(rogueDer));
  assert.equal(rogue.ok, false);
});
