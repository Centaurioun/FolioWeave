import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile, link, symlink, realpath, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  NativeInspectionErrorSchema,
  SCHEMA_VERSION,
  type NativeArtifactMetadata,
  type NativeInspectionRequest,
  type VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import { inspectResolvedNativeTarget } from '../packages/native-bridge/src/local-inspector.ts';
import { resolveNativeTarget, type TrustedTargetEvidence } from '../packages/native-bridge/src/target-resolver.ts';

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const sourceBytes = Buffer.from('synthetic source');
const plan: VersionedIssuePlan = {
  schemaVersion: SCHEMA_VERSION, planId: 'plan-1', projectId: 'project-1', publicationId: 'pub-1',
  issueTitle: 'Synthetic', issueNumber: '1', version: 3, updatedAt: '2026-10-24T00:00:00.000Z',
  status: 'proposed', targetPageBudget: 1, articles: [], createdBy: 'user-authored',
  nativeLayoutVerified: false, isSampleData: true,
};

function metadata(input: Partial<NativeArtifactMetadata> & Pick<NativeArtifactMetadata, 'artifactId' | 'kind' | 'sha256' | 'projectId'>): NativeArtifactMetadata {
  return {
    schemaVersion: 1, sizeBytes: 1, createdAt: '2026-10-24T00:00:00.000Z',
    validationStatus: 'unverified', cleanupState: 'active', cleanupEligible: false, ...input,
  };
}

function request(sourceSha256: string, derivativeSha256: string): NativeInspectionRequest {
  return {
    schemaVersion: SCHEMA_VERSION, projectId: 'project-1', sourceArtifactId: 'source-1', sourceSha256,
    derivativeArtifactId: 'derivative-1', derivativeSha256, expectedIssuePlanId: 'plan-1',
    expectedIssuePlanVersion: 3, requestId: 'request-1', opaqueTargetId: 'opaque-target-1',
    nativeDocumentId: 'native-doc-1', mode: 'inspect', capabilities: ['inspect-geometry'],
  };
}

async function setup(t: { after(fn: () => void | Promise<void>): void }) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'folio-native-target-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourcePath = join(root, 'source.idml');
  const targetPath = join(root, 'derivative.idml');
  const derivativeBytes = Buffer.from('synthetic derivative');
  await writeFile(sourcePath, sourceBytes, { mode: 0o600 });
  await writeFile(targetPath, derivativeBytes, { mode: 0o600 });
  const source = metadata({ artifactId: 'source-1', kind: 'source', sha256: sha(sourceBytes), projectId: 'project-1', sizeBytes: sourceBytes.length });
  const derivative = Object.assign(metadata({ artifactId: 'derivative-1', kind: 'derivative', sha256: sha(derivativeBytes), projectId: 'project-1', sourceArtifactId: 'source-1', sizeBytes: derivativeBytes.length }), {
    canonicalPath: targetPath,
    nativeEligible: true,
  });
  const evidence: TrustedTargetEvidence = {
    projectId: 'project-1', source, sourceCanonicalPath: sourcePath, derivative, issuePlan: plan,
    documents: [{ documentId: 'native-doc-1', canonicalPath: targetPath, state: 'open-saved', opaqueTargetId: 'opaque-target-1' }],
  };
  return { root, targetPath, derivativeBytes, evidence, request: request(source.sha256, derivative.sha256) };
}

function isResolutionError(value: unknown): value is { code: string } {
  return !!value && typeof value === 'object' && 'code' in value;
}

test('exact trusted target resolves only after metadata, plan, open state, path and bytes match', async (t) => {
  const setupResult = await setup(t);
  const resolved = await resolveNativeTarget(setupResult.request, setupResult.evidence);
  assert.equal(isResolutionError(resolved), false);
  if (isResolutionError(resolved)) return;
  assert.equal(resolved.nativeDocumentId, 'native-doc-1');
  assert.equal(resolved.canonicalDerivativePath, setupResult.targetPath);
});

test('project, source, derivative, plan version, and requested native ID mismatches fail closed', async (t) => {
  const base = await setup(t);
  const variants: Array<[string, NativeInspectionRequest, TrustedTargetEvidence]> = [
    ['project', { ...base.request, projectId: 'other-project' }, base.evidence],
    ['source hash', { ...base.request, sourceSha256: 'f'.repeat(64) }, base.evidence],
    ['derivative hash', { ...base.request, derivativeSha256: 'f'.repeat(64) }, base.evidence],
    ['plan version', { ...base.request, expectedIssuePlanVersion: 4 }, base.evidence],
    ['native document ID', { ...base.request, nativeDocumentId: 'other-document' }, base.evidence],
  ];
  for (const [label, req, evidence] of variants) {
    const result = await resolveNativeTarget(req, evidence);
    assert.ok(isResolutionError(result), label);
    assert.equal(NativeInspectionErrorSchema.safeParse(result).success, true, label);
  }
});

test('same basenames never select a different path and duplicate opaque bindings are ambiguous', async (t) => {
  const base = await setup(t);
  const other = join(base.root, 'other');
  await mkdir(other);
  const otherPath = join(other, 'derivative.idml');
  await writeFile(otherPath, Buffer.from('different derivative'));
  const sameName = { ...base.evidence, documents: [
    ...base.evidence.documents,
    { documentId: 'native-doc-2', canonicalPath: otherPath, state: 'open-saved' as const, opaqueTargetId: 'opaque-other' },
  ] };
  const good = await resolveNativeTarget(base.request, sameName);
  assert.equal(isResolutionError(good), false);
  const requestWithoutNativeId = { ...base.request };
  delete requestWithoutNativeId.nativeDocumentId;
  const ambiguous = await resolveNativeTarget(requestWithoutNativeId, { ...base.evidence, documents: [
    ...base.evidence.documents,
    { ...base.evidence.documents[0]!, documentId: 'native-doc-2' },
  ] });
  assert.ok(isResolutionError(ambiguous));
});

test('unsaved, closed, missing, and implicit front-document targets are rejected', async (t) => {
  const base = await setup(t);
  for (const state of ['open-unsaved', 'closed', 'unknown'] as const) {
    const result = await resolveNativeTarget(base.request, { ...base.evidence, documents: [{ ...base.evidence.documents[0]!, state }] });
    assert.ok(isResolutionError(result), state);
  }
  assert.ok(isResolutionError(await resolveNativeTarget(base.request, { ...base.evidence, documents: [] })));
  const noNativeId = { ...base.request } as Partial<NativeInspectionRequest>;
  delete noNativeId.nativeDocumentId;
  assert.ok(isResolutionError(await resolveNativeTarget(noNativeId, base.evidence)));
});

test('symlink, hardlink, blob candidate, and changed derivative bytes are refused', async (t) => {
  const base = await setup(t);
  const changedSourcePath = join(base.root, 'changed-source.idml');
  await writeFile(changedSourcePath, Buffer.from('wrong source bytes'));
  assert.ok(isResolutionError(await resolveNativeTarget(base.request, { ...base.evidence, sourceCanonicalPath: changedSourcePath })));
  const aliasPath = join(base.root, 'alias.idml');
  await symlink(base.targetPath, aliasPath);
  const symlinkEvidence = { ...base.evidence, derivative: { ...base.evidence.derivative, canonicalPath: aliasPath }, documents: [{ ...base.evidence.documents[0]!, canonicalPath: aliasPath }] };
  assert.ok(isResolutionError(await resolveNativeTarget(base.request, symlinkEvidence)));

  const hardlinkPath = join(base.root, 'hardlink.idml');
  await link(base.targetPath, hardlinkPath);
  const hardlinkEvidence = { ...base.evidence, derivative: { ...base.evidence.derivative, canonicalPath: hardlinkPath }, documents: [{ ...base.evidence.documents[0]!, canonicalPath: hardlinkPath }] };
  assert.ok(isResolutionError(await resolveNativeTarget(base.request, hardlinkEvidence)));

  const blobEvidence = { ...base.evidence, derivative: { ...base.evidence.derivative, canonicalPath: `${base.targetPath}.blob` } };
  assert.ok(isResolutionError(await resolveNativeTarget(base.request, blobEvidence)));
  await writeFile(base.targetPath, Buffer.from('changed after catalog verification'));
  assert.ok(isResolutionError(await resolveNativeTarget(base.request, base.evidence)));
});

test('invalid exact targets cause zero transport dispatch attempts', async (t) => {
  const base = await setup(t);
  let dispatches = 0;
  const invalid = await resolveNativeTarget({ ...base.request, derivativeSha256: 'a'.repeat(64) }, base.evidence);
  assert.ok(isResolutionError(invalid));
  if (isResolutionError(invalid)) {
    const result = await inspectResolvedNativeTarget(invalid as never, {
      async inspect() { dispatches += 1; return { kind: 'disconnected' }; },
    });
    assert.equal(result.ok, false);
  }
  assert.equal(dispatches, 0);
});

test('a valid resolved target dispatches one typed request and never retries a disconnect', async (t) => {
  const base = await setup(t);
  const resolved = await resolveNativeTarget(base.request, base.evidence);
  assert.equal(isResolutionError(resolved), false);
  if (isResolutionError(resolved)) return;
  let dispatches = 0;
  const result = await inspectResolvedNativeTarget(resolved, {
    async inspect(target, req) {
      dispatches += 1;
      assert.equal(target.nativeDocumentId, 'native-doc-1');
      assert.equal(req.requestId, 'request-1');
      return { kind: 'disconnected' };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(dispatches, 1);
  const replay = await inspectResolvedNativeTarget(resolved, {
    async inspect() { dispatches += 1; return { kind: 'disconnected' }; },
  });
  assert.equal(replay.ok, false);
  assert.equal(dispatches, 1);
});

test('timeouts, cancellation, malformed response, and missing transport fail without fallback', async (t) => {
  const base = await setup(t);
  const resolved = await resolveNativeTarget(base.request, base.evidence);
  assert.equal(isResolutionError(resolved), false);
  if (isResolutionError(resolved)) return;
  let dispatches = 0;
  let timeoutSignal: AbortSignal | undefined;
  const hung = inspectResolvedNativeTarget(resolved, { async inspect(_target, _request, signal) { dispatches += 1; timeoutSignal = signal; return new Promise(() => undefined); } }, { timeoutMs: 5 });
  const timeout = await hung;
  assert.equal(timeout.ok, false);
  assert.equal(dispatches, 1);
  assert.equal(timeoutSignal?.aborted, true);
  const absent = await inspectResolvedNativeTarget(resolved);
  assert.equal(absent.ok, false);
  const alreadyCancelled = new AbortController();
  alreadyCancelled.abort();
  const cancelledBeforeDispatch = await inspectResolvedNativeTarget(resolved, {
    async inspect() { dispatches += 1; return { kind: 'disconnected' }; },
  }, { signal: alreadyCancelled.signal });
  assert.equal(cancelledBeforeDispatch.ok, false);
  assert.equal(dispatches, 1);
  const cancelTarget = await resolveNativeTarget(base.request, base.evidence);
  assert.equal(isResolutionError(cancelTarget), false);
  if (isResolutionError(cancelTarget)) return;
  const duringCancel = new AbortController();
  let runningSignal: AbortSignal | undefined;
  const running = inspectResolvedNativeTarget(cancelTarget, { async inspect(_target, _request, signal) { dispatches += 1; runningSignal = signal; return new Promise(() => undefined); } }, { signal: duringCancel.signal });
  await new Promise(resolve => setImmediate(resolve));
  duringCancel.abort();
  assert.equal((await running).ok, false);
  assert.equal(runningSignal?.aborted, true);
  assert.equal(dispatches, 2);
  const malformedTarget = await resolveNativeTarget(base.request, base.evidence);
  assert.equal(isResolutionError(malformedTarget), false);
  if (isResolutionError(malformedTarget)) return;
  const malformed = await inspectResolvedNativeTarget(malformedTarget, { async inspect() { return { kind: 'response', payload: { fake: true } }; } });
  assert.equal(malformed.ok, false);
});

test('schema-valid host-observed claims remain unauthenticated and cannot be reported as inspection success', async (t) => {
  const base = await setup(t);
  const resolved = await resolveNativeTarget(base.request, base.evidence);
  assert.equal(isResolutionError(resolved), false);
  if (isResolutionError(resolved)) return;
  const envelope = JSON.parse(await readFile(new URL('./fixtures/native-inspection-synthetic.json', import.meta.url), 'utf8')) as Record<string, any>;
  const { mode: _mode, capabilities: _capabilities, ...nativeTarget } = base.request;
  envelope.target = nativeTarget;
  envelope.request = base.request;
  envelope.provenance = {
    kind: 'host-observed', host: { status: 'measured', value: 'Adobe InDesign' },
    version: { status: 'measured', value: '21.0' }, capabilities: ['inspect-geometry', 'inspect-stories', 'inspect-styles'],
  };
  const result = await inspectResolvedNativeTarget(resolved, {
    async inspect() { return { kind: 'response', payload: envelope }; },
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error.message, /authenticated local worker/i);
});

test('caller-constructed target values cannot cross the resolved-target transport boundary', async () => {
  let dispatches = 0;
  const forged = {
    request: request('a'.repeat(64), 'b'.repeat(64)),
    canonicalDerivativePath: '/tmp/attacker-controlled.idml',
    nativeDocumentId: 'native-doc-1',
  };
  const result = await inspectResolvedNativeTarget(forged, {
    async inspect() { dispatches += 1; return { kind: 'disconnected' }; },
  });
  assert.equal(result.ok, false);
  assert.equal(dispatches, 0);
});
