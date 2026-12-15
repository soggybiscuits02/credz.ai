/**
 * V2.2 SDK three-step dual-pin verification tests.
 *
 *   1. COSE_Sign1 attestation verifies to the pinned Nitro root
 *   2. attested PCR0 is approved in the on-chain EnclaveRegistry
 *   3. attested PCR0 == HARDCODED_SDK_RELEASE_PCR0
 *
 * Every failure step must throw `SecurityAttestationMismatchError` and never
 * yield an HPKE public key / sealed prompt envelope.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import {
  HARDCODED_SDK_RELEASE_PCR0,
  SecurityAttestationMismatchError,
  verifyEnclaveDualPin,
  sealPromptToVerifiedEnclave,
  createRpcRegistryReader,
  type RegistryReader,
} from '../src/index.js';
import { LocalEnclave, loadEnclaveFixtures, measurementForImage } from '../../attest/src/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, '../../attest/test/fixtures');
const rootDer = readFileSync(join(FIX, 'root.der'));
const fixtureOpts = loadEnclaveFixtures(FIX);

// The SDK pin is sha384("credz-enclave-image:v1:credz-router-enclave-v1").
const PINNED_IMAGE_TAG = 'credz-router-enclave-v1';

function enclaveFor(tag: string): LocalEnclave {
  return new LocalEnclave({ ...fixtureOpts, imageTag: tag });
}

function memRegistry(approved: Set<string>): RegistryReader {
  return {
    async isValidPcr0(pcr0Hex: string): Promise<boolean> {
      return approved.has(pcr0Hex.toLowerCase().replace(/^0x/, ''));
    },
  };
}

test('dual-pin: HARDCODED_SDK_RELEASE_PCR0 matches the pinned image measurement', () => {
  assert.equal(HARDCODED_SDK_RELEASE_PCR0, measurementForImage(PINNED_IMAGE_TAG));
});

test('dual-pin: passes all three checks for the pinned image approved on-chain, then seals', async () => {
  const enclave = enclaveFor(PINNED_IMAGE_TAG);
  const nonce = randomBytes(32);
  const doc = enclave.attest(nonce);
  const registry = memRegistry(new Set([enclave.measurements.pcr0]));
  const identity = await verifyEnclaveDualPin({
    attestation: doc,
    rootCert: rootDer,
    registry,
    nonce,
    expectedHpkePublicKey: enclave.publicKey,
  });
  assert.equal(identity.pcr0, HARDCODED_SDK_RELEASE_PCR0);
  assert.deepEqual(identity.hpkePublicKey, enclave.publicKey);

  const sealed = await sealPromptToVerifiedEnclave({
    attestation: doc,
    rootCert: rootDer,
    registry,
    nonce,
    taskId: 'tsk_dualpin_1',
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'hello' }],
  });
  assert.equal(sealed.identity.pcr0, HARDCODED_SDK_RELEASE_PCR0);
  // HPKE envelope fields are base64url strings (wire format of hpkeSealJson).
  assert.ok(sealed.envelope.enc.length > 20 && !sealed.envelope.enc.includes(' '));
  assert.ok(sealed.envelope.ct.length > 20 && !sealed.envelope.ct.includes(' '));
  assert.ok(sealed.info.includes(HARDCODED_SDK_RELEASE_PCR0));
});

test('dual-pin step 1: a tampered COSE signature or untrusted signer fails before any registry read', async () => {
  const enclave = enclaveFor(PINNED_IMAGE_TAG);
  const doc = enclave.attest(randomBytes(32));
  // Flip a byte inside the signature region (tail of the document).
  const tampered = new Uint8Array(doc);
  tampered[tampered.length - 3] ^= 0xff;
  let registryRead = false;
  const registry: RegistryReader = {
    async isValidPcr0() {
      registryRead = true;
      return true;
    },
  };
  await assert.rejects(
    () => verifyEnclaveDualPin({ attestation: tampered, rootCert: rootDer, registry }),
    (err: unknown) => err instanceof SecurityAttestationMismatchError && err.step === 'cose_verification',
  );
  assert.equal(registryRead, false, 'step 2 must not run when step 1 fails');
});

test('dual-pin step 2: an unapproved (but correctly signed) measurement fails with onchain_registry', async () => {
  const enclave = enclaveFor(PINNED_IMAGE_TAG);
  const doc = enclave.attest(randomBytes(32));
  // Registry has a different PCR0 approved (or empty) — the attestation's PCR0 is not listed.
  const registry = memRegistry(new Set([measurementForImage('some-other-image')]));
  await assert.rejects(
    () => verifyEnclaveDualPin({ attestation: doc, rootCert: rootDer, registry }),
    (err: unknown) => err instanceof SecurityAttestationMismatchError && err.step === 'onchain_registry',
  );
});

test('dual-pin step 2: an RPC failure surfaces as onchain_registry', async () => {
  const enclave = enclaveFor(PINNED_IMAGE_TAG);
  const doc = enclave.attest(randomBytes(32));
  const registry: RegistryReader = {
    async isValidPcr0() {
      throw new Error('rpc down');
    },
  };
  await assert.rejects(
    () => verifyEnclaveDualPin({ attestation: doc, rootCert: rootDer, registry }),
    (err: unknown) => err instanceof SecurityAttestationMismatchError && err.step === 'onchain_registry',
  );
});

test('dual-pin step 3: an on-chain-approved measurement that differs from the SDK pin is rejected', async () => {
  // Attacker image is approved in the registry (e.g. compromised admin after timelock),
  // but the SDK release pin still refuses it.
  const rogueImage = 'credz-router-enclave-attacker';
  const enclave = enclaveFor(rogueImage);
  const doc = enclave.attest(randomBytes(32));
  assert.notEqual(enclave.measurements.pcr0, HARDCODED_SDK_RELEASE_PCR0);
  const registry = memRegistry(new Set([enclave.measurements.pcr0]));
  await assert.rejects(
    () => verifyEnclaveDualPin({ attestation: doc, rootCert: rootDer, registry }),
    (err: unknown) =>
      err instanceof SecurityAttestationMismatchError &&
      err.step === 'sdk_release_pin' &&
      err.pcr0 === enclave.measurements.pcr0,
  );
});

test('dual-pin: explicit sdkReleasePcr0 override is honoured (SDK release testing)', async () => {
  const enclave = enclaveFor('credz-enclave-next-release');
  const doc = enclave.attest(randomBytes(32));
  const registry = memRegistry(new Set([enclave.measurements.pcr0]));
  const identity = await verifyEnclaveDualPin({
    attestation: doc,
    rootCert: rootDer,
    registry,
    sdkReleasePcr0: enclave.measurements.pcr0,
  });
  assert.equal(identity.pcr0, enclave.measurements.pcr0);
});

test('sealPromptToVerifiedEnclave does not produce an envelope when the pin fails', async () => {
  const enclave = enclaveFor('credz-enclave-attacker');
  const doc = enclave.attest(randomBytes(32));
  const registry = memRegistry(new Set([enclave.measurements.pcr0]));
  await assert.rejects(
    () =>
      sealPromptToVerifiedEnclave({
        attestation: doc,
        rootCert: rootDer,
        registry,
        taskId: 'tsk_dualpin_fail',
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'secret' }],
      }),
    (err: unknown) => err instanceof SecurityAttestationMismatchError,
  );
});

test('createRpcRegistryReader encodes isValidPcr0(bytes) and parses a boolean result', async () => {
  const pcr0Hex = 'ab'.repeat(48);
  let seen: { to?: string; data?: string } = {};
  const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { params: Array<{ to?: string; data?: string }> };
    seen = body.params[0]!;
    // Return true (abi-encoded bool 0x...01)
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x' + '0'.repeat(63) + '1' }), { status: 200 });
  }) as unknown as typeof fetch;
  const reader = createRpcRegistryReader({
    rpcUrl: 'http://127.0.0.1:8545',
    registryAddress: '0x1111111111111111111111111111111111111111',
    fetchImpl: fakeFetch,
  });
  assert.equal(await reader.isValidPcr0(pcr0Hex), true);
  assert.equal(seen.to, '0x1111111111111111111111111111111111111111');
  assert.ok(seen.data?.startsWith('0x6ac8bd70'), 'selector = keccak256("isValidPcr0(bytes)")[0:4]');
  assert.ok(seen.data?.includes('30'), 'abi-encoded length 48');

  // false result
  const falseFetch = (async () =>
    new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x' + '0'.repeat(64) }), { status: 200 })) as unknown as typeof fetch;
  const reader2 = createRpcRegistryReader({ rpcUrl: 'http://127.0.0.1:8545', registryAddress: '0x1111111111111111111111111111111111111111', fetchImpl: falseFetch });
  assert.equal(await reader2.isValidPcr0(pcr0Hex), false);

  // RPC error
  const errFetch = (async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: 'execution reverted' } }), { status: 200 })) as unknown as typeof fetch;
  const reader3 = createRpcRegistryReader({ rpcUrl: 'http://127.0.0.1:8545', registryAddress: '0x1111111111111111111111111111111111111111', fetchImpl: errFetch });
  await assert.rejects(
    () => reader3.isValidPcr0(pcr0Hex),
    (err: unknown) => err instanceof SecurityAttestationMismatchError && err.step === 'onchain_registry',
  );
});
