import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  NATIVE_AUTHORITY_CONTRACT_ID,
  NATIVE_AUTHORITY_CONTRACT_VERSION,
  NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  canonicalizeUtf8NfcJson,
  isValidNativeProducerAuthority,
  isValidNativeProducerAuthorityPair,
  sha256Utf8NfcJson,
} from '../packages/contracts/src/approval.ts';
import { signNativePublishingApproval } from '../packages/native-bridge/src/native-publishing-engine.ts';

const ARTIFACT_DIR = path.resolve(process.cwd(), 'docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-1.1.2');
const CONTRACT_REF = {
  contractId: NATIVE_AUTHORITY_CONTRACT_ID,
  contractVersion: NATIVE_AUTHORITY_CONTRACT_VERSION,
  schemaFingerprint: NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
};
const BINDING_SHA256 = 'a'.repeat(64);
const APPROVAL_KEY = 'r37-native-authority-contract-test-key-0001';

test('R37 native-authority v2 descriptor fingerprint has exact constant and receipt parity', async () => {
  const descriptor = JSON.parse(await readFile(path.join(ARTIFACT_DIR, 'C-FW-0.4.2-FW-1.1.2-v2.json'), 'utf8')) as {
    schemaDescriptor: unknown; schemaCanonicalJson: string; schemaFingerprint: string; provenance: { contractVersion: number };
  };
  const producer = JSON.parse(await readFile(path.join(ARTIFACT_DIR, 'PRODUCER-RECEIPT-FW-0.4.2-v2.json'), 'utf8')) as Record<string, unknown>;
  const consumer = JSON.parse(await readFile(path.join(ARTIFACT_DIR, 'CONSUMER-RECEIPT-FW-1.1.2-v2.json'), 'utf8')) as Record<string, unknown>;
  const historicalV1 = JSON.parse(await readFile(path.join(ARTIFACT_DIR, 'C-FW-0.4.2-FW-1.1.2-v1.json'), 'utf8')) as Record<string, any>;
  assert.equal(descriptor.provenance.contractVersion, 2);
  assert.equal(descriptor.schemaCanonicalJson, canonicalizeUtf8NfcJson(descriptor.schemaDescriptor));
  assert.equal(await sha256Utf8NfcJson(descriptor.schemaDescriptor), descriptor.schemaFingerprint);
  assert.equal(descriptor.schemaFingerprint, NATIVE_AUTHORITY_SCHEMA_FINGERPRINT);
  assert.equal(producer.schemaFingerprint, descriptor.schemaFingerprint);
  assert.equal(consumer.schemaFingerprint, descriptor.schemaFingerprint);
  assert.equal(historicalV1.provenance.contractVersion, 1);
  assert.equal(historicalV1.schemaFingerprint, '86a1c8372beee339ff99e92e84245b12f0d9ccc1949ae2e1342078ceb85811bf');
  assert.equal(historicalV1.provenance.status, 'PROPOSED_FOR_CONTRACT_GROUP_01_ACCEPTANCE');
});

test('R37 producer-specific binding rules reject omission, malformed digests, and legacy overflow replay', () => {
  assert.equal(isValidNativeProducerAuthority({ contract: CONTRACT_REF, producer: 'overflow-safe-v1', producerBindingSha256: BINDING_SHA256 }), true);
  assert.equal(isValidNativeProducerAuthority({ contract: CONTRACT_REF, producer: 'overflow-safe-v1' }), false);
  assert.equal(isValidNativeProducerAuthority({ contract: CONTRACT_REF, producer: 'overflow-safe-v1', producerBindingSha256: 'A'.repeat(64) }), false);
  assert.equal(isValidNativeProducerAuthority({ contract: CONTRACT_REF, producer: 'overflow-safe-v1', producerBindingSha256: 'a'.repeat(63) }), false);
  assert.equal(isValidNativeProducerAuthority({ contract: CONTRACT_REF, producer: 'existing-story-v1' }), true);
  assert.equal(isValidNativeProducerAuthority({ contract: CONTRACT_REF, producer: 'existing-story-v1', producerBindingSha256: BINDING_SHA256 }), false);
  assert.equal(isValidNativeProducerAuthority({ allowLegacyV1: true }), true);
  assert.equal(isValidNativeProducerAuthority({ allowLegacyV1: true, producer: 'overflow-safe-v1', producerBindingSha256: BINDING_SHA256 }), false);
  assert.equal(isValidNativeProducerAuthority({ contract: { ...CONTRACT_REF, contractVersion: 1 }, producer: 'existing-story-v1' }), false);
  assert.equal(isValidNativeProducerAuthority({ contract: { ...CONTRACT_REF, schemaFingerprint: '0'.repeat(64) }, producer: 'existing-story-v1' }), false);
  const legacyApproval = {};
  const v2StoryClaim = { contract: CONTRACT_REF, producer: 'existing-story-v1' as const };
  assert.equal(isValidNativeProducerAuthorityPair({ approval: legacyApproval, claim: v2StoryClaim }), false);
  assert.equal(isValidNativeProducerAuthorityPair({ approval: legacyApproval, claim: legacyApproval }), true);
  assert.equal(isValidNativeProducerAuthorityPair({
    approval: { contract: CONTRACT_REF, producer: 'overflow-safe-v1', producerBindingSha256: BINDING_SHA256 },
    claim: { contract: CONTRACT_REF, producer: 'overflow-safe-v1', producerBindingSha256: BINDING_SHA256 },
  }), true);
  assert.equal(isValidNativeProducerAuthorityPair({
    approval: { contract: CONTRACT_REF, producer: 'overflow-safe-v1', producerBindingSha256: BINDING_SHA256 },
    claim: { contract: CONTRACT_REF, producer: 'overflow-safe-v1', producerBindingSha256: 'f'.repeat(64) },
  }), false);
});

test('R37 producer kind and producer binding digest are covered by the native approval HMAC', () => {
  const base = {
    jobId: 'job-r37-contract-test',
    actorId: 'paired-actor',
    operationId: 'operation-r37',
    operation: 'native-publish',
    sourceDocxSha256: 'b'.repeat(64),
    sourceIdmlSha256: 'c'.repeat(64),
    templateInddSha256: null,
    composedIdmlSha256: 'd'.repeat(64),
    documentFingerprint: 'fingerprint-r37',
    targetStoryId: 'story-r37',
    expectedVersion: 2,
    planVersion: 2,
    outputScope: '/tmp/r37-contract-test',
    nativeAuthorityContract: CONTRACT_REF,
    producer: 'overflow-safe-v1' as const,
    producerBindingSha256: BINDING_SHA256,
    approvedAt: '2026-12-24T00:00:00.000Z',
    expiresAt: '2026-12-24T00:05:00.000Z',
  };
  const signed = signNativePublishingApproval(base, APPROVAL_KEY);
  const expected = createHmac('sha256', APPROVAL_KEY).update(canonicalizeUtf8NfcJson(base)).digest('hex');
  assert.equal(signed.signature, expected);
  assert.notEqual(signNativePublishingApproval({ ...base, producerBindingSha256: 'e'.repeat(64) }, APPROVAL_KEY).signature, signed.signature);
  assert.notEqual(signNativePublishingApproval({ ...base, producer: 'existing-story-v1', producerBindingSha256: undefined }, APPROVAL_KEY).signature, signed.signature);
  assert.notEqual(signNativePublishingApproval({ ...base, nativeAuthorityContract: { ...CONTRACT_REF, schemaFingerprint: 'f'.repeat(64) } }, APPROVAL_KEY).signature, signed.signature);
});
