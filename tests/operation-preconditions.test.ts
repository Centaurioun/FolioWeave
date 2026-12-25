import test from 'node:test';
import assert from 'node:assert/strict';
import { SCHEMA_VERSION } from '../packages/contracts/src/common.ts';
import {
  validatePreserveConstraints,
  validateStoryTarget,
  type EditOperation,
  type SemanticDocumentContext,
} from '../packages/contracts/src/native-authority.ts';

const framePath = 'frame:f1.parentStoryId';
const snapshot = new Map<string, string | number | boolean | null>([
  ['document.fingerprint', 'fp-current'],
  ['document.sha256', 'a'.repeat(64)],
  ['story:s1.active', true],
  ['story:s1.editSafety', 'safe-editable'],
  [framePath, 's1'],
]);

function operation(overrides: Partial<EditOperation> = {}): EditOperation {
  return {
    schemaVersion: SCHEMA_VERSION,
    operationId: 'op-test',
    documentFingerprint: 'fp-current',
    operation: 'replace_story_content',
    target: { storyId: 's1' },
    bindingState: 'confirmed',
    preconditions: [],
    preserve: [],
    requiresApproval: false,
    ...overrides,
  };
}

function context(
  fields: ReadonlyMap<string, string | number | boolean | null> = snapshot,
  overrides: Partial<SemanticDocumentContext> = {}
): SemanticDocumentContext {
  return {
    fingerprint: 'fp-current',
    activeStoryIds: new Set(['s1']),
    orphanStoryIds: new Set(),
    knownFrameIds: new Set(['f1']),
    knownArchetypeIds: new Set(),
    approvedOperationIds: new Set(),
    resolvedFieldSnapshot: fields,
    ...overrides,
  };
}

test('equals, exists and unchanged-hash preconditions use a typed allowlisted snapshot', () => {
  assert.equal(
    validateStoryTarget(
      operation({
        preconditions: [
          { field: 'story:s1.active', operator: 'equals', value: true },
          { field: framePath, operator: 'exists' },
          { field: 'document.sha256', operator: 'unchanged-hash', value: 'a'.repeat(64) },
        ],
      }),
      context()
    ).valid,
    true
  );
});

test('equals mismatch, missing exists target and stale unchanged-hash refuse', () => {
  assert.throws(
    () => validateStoryTarget(operation({ preconditions: [{ field: 'story:s1.active', operator: 'equals', value: false }] }), context()),
    /ES_ON_KOSUL_UYUSMAZ/
  );
  assert.throws(
    () => validateStoryTarget(operation({ preconditions: [{ field: 'frame:missing.parentStoryId', operator: 'exists' }] }), context()),
    /ES_ON_KOSUL_ALANI_YOK/
  );
  assert.throws(
    () => validateStoryTarget(operation({ preconditions: [{ field: 'document.sha256', operator: 'unchanged-hash', value: '0'.repeat(64) }] }), context()),
    /ES_ON_KOSUL_HASH_UYUSMAZ/
  );
});

test('unknown paths, malformed operands and contradictory preconditions fail closed', () => {
  assert.throws(
    () => validateStoryTarget(operation({ preconditions: [{ field: 'constructor.prototype', operator: 'exists' }] }), context()),
    /ES_ON_KOSUL_ALANI_DESTEKLENMIYOR/
  );
  assert.throws(
    () => validateStoryTarget(operation({ preconditions: [{ field: 'story:s1.active', operator: 'equals', value: 'true' }] }), context()),
    /ES_ON_KOSUL_TIP_UYUSMAZ/
  );
  assert.throws(
    () => validateStoryTarget(operation({ preconditions: [
      { field: 'story:s1.active', operator: 'equals', value: true },
      { field: 'story:s1.active', operator: 'equals', value: false },
    ] }), context()),
    /ES_ON_KOSUL_CELISKISI/
  );
  assert.throws(
    () => validateStoryTarget(operation({ preconditions: [
      { field: 'document.sha256', operator: 'equals', value: 'a'.repeat(64) },
      { field: 'document.sha256', operator: 'unchanged-hash', value: 'b'.repeat(64) },
    ] }), context()),
    /ES_ON_KOSUL_CELISKISI/
  );
  assert.throws(
    () => validateStoryTarget(operation({ preconditions: [{ field: framePath, operator: 'exists', value: true }] }), context()),
    /ES_ON_KOSUL_SEMASI/
  );
});

test('stale fingerprint and unconfirmed, orphan, or master-only stories refuse', () => {
  assert.throws(() => validateStoryTarget(operation(), context(snapshot, { fingerprint: 'fp-stale' })), /BELGE_PARMAK_IZI_UYUSMAZLIGI/);
  assert.throws(() => validateStoryTarget(operation({ bindingState: 'inferred' }), context()), /DOGRULANMAMIS_BAGLANTI/);
  assert.throws(() => validateStoryTarget(operation(), context(snapshot, { activeStoryIds: new Set(), orphanStoryIds: new Set(['s1']) })), /YETIM_OYKU_HEDEFLENDI/);
  assert.throws(() => validateStoryTarget(operation(), context(snapshot, { activeStoryIds: new Set(), masterOnlyStoryIds: new Set(['s1']) })), /MASTER_SPREAD_OYKUSU_HEDEFLENDI/);
});

test('unsupported preservation requirements refuse before execution and never claim verification', () => {
  assert.throws(() => validateStoryTarget(operation({ preserve: ['ParagraphStyle'] }), context()), /KORUMA_KOSULU_DESTEKLENMIYOR/);
  assert.equal(validateStoryTarget(operation({ preserve: [framePath] }), context()).preservationStatus, 'pending');
});

test('post-operation preservation verifies exact frame links and rejects changed or missing values', () => {
  const before = new Map([[framePath, 's1']]);
  const after = new Map([[framePath, 's1']]);
  assert.deepEqual(validatePreserveConstraints([framePath], before, after), { valid: true, status: 'verified' });
  assert.throws(() => validatePreserveConstraints([framePath], before, new Map([[framePath, 's2']])), /KORUMA_KOSULU_IHLALI/);
  assert.throws(() => validatePreserveConstraints([framePath], before, new Map()), /KORUMA_KOSULU_DOGRULANAMADI/);
});

test('modifying operation without a server-recorded approval is rejected', () => {
  assert.throws(() => validateStoryTarget(operation({ requiresApproval: true }), context(snapshot, { approvedOperationIds: new Set() })), /ONAY_GEREKLI/);
});

test('cross-wired frame binding, invalid asset frame, and layout Story target refuse', () => {
  assert.throws(
    () => validateStoryTarget(operation({ target: { storyId: 's1', frameId: 'f2' } }), context()),
    /HEDEF_CERCEVE_OYKU_ESLESMIYOR/
  );
  assert.throws(
    () => validateStoryTarget(operation({ operation: 'replace_linked_asset', target: { frameId: 'f2' } }), context()),
    /HEDEF_CERCEVE_GECERSIZ/
  );
  assert.throws(
    () => validateStoryTarget(operation({ operation: 'assign_article_to_layout', target: { archetypeId: 'a1' } }), context()),
    /HEDEF_OYKU_EKSIK/
  );
});
