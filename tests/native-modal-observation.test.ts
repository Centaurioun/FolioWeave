import assert from 'node:assert/strict';
import test from 'node:test';
import { validateModalObservation } from '../packages/native-bridge/src/modal-observation.ts';

const now = Date.now();
const clear = () => ({
  ok: true,
  operation: 'preflight-host',
  capturedAt: new Date(now).toISOString(),
  host: {
    name: 'Adobe InDesign 2027', version: '22.0.1.10', documentCount: 0,
    modalState: false,
    modalObservation: { state: 'clear', source: 'indesign-dom-modal-state' },
  },
});

test('only explicit fresh matching modal observation establishes clear', () => {
  assert.equal(validateModalObservation(clear(), now).state, 'clear');
  const modal = clear();
  modal.host.modalState = true;
  (modal.host.modalObservation as {state: string}).state = 'modal-present';
  assert.equal(validateModalObservation(modal, now).state, 'modal-present');
});

test('missing, legacy, malformed, contradictory and stale observations fail closed', () => {
  const cases: unknown[] = [
    undefined, null, {}, { ...clear(), ok: false },
    { ...clear(), capturedAt: new Date(now - 60_001).toISOString() },
    { ...clear(), capturedAt: new Date(now + 60_001).toISOString() },
    { ...clear(), capturedAt: 'invalid' },
    { ...clear(), host: { ...clear().host, modalObservation: undefined } },
    { ...clear(), host: { ...clear().host, modalState: null } },
    { ...clear(), host: { ...clear().host, modalState: 'false' } },
    { ...clear(), host: { ...clear().host, modalState: true } },
    { ...clear(), host: { ...clear().host, modalObservation: { state: 'clear', source: 'fallback' } } },
    { ...clear(), host: { ...clear().host, modalObservation: { state: 'unknown', source: 'indesign-dom-modal-state' } } },
  ];
  for (const value of cases) assert.notEqual(validateModalObservation(value, now).state, 'clear');
});

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assertHostIdleAndClean } from '../packages/native-bridge/src/preflight.ts';
import { createMockExtendScriptHost } from './helpers/extendscript-vm-harness.ts';

test('host runtime and preflight reject unavailable, malformed and throwing modal properties', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fw-modal-observation-'));
  const host = createMockExtendScriptHost();
  try {
    for (const descriptor of [
      { value: undefined },
      { value: null },
      { value: 'false' },
      { get() { throw new Error('unavailable'); } },
    ]) {
      Object.defineProperty(host.app, 'modalState', { ...descriptor, configurable: true });
      const result = await host.runDispatch({ runDir: dir, stepName: 'observe', params: { operation: 'preflight-host' } });
      assert.equal(result.parsedResult.host.modalState, null);
      assert.equal(result.parsedResult.host.modalObservation.state, 'unknown');
      await assert.rejects(assertHostIdleAndClean(host.runDispatch, { runDir: dir }), /HOST_MODAL_UNKNOWN/);
      assert.equal(host.documents.length, 0);
    }
  } finally {
    host.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

test('native mutation routes refuse modal or unavailable state before touching documents', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fw-modal-routes-'));
  const host = createMockExtendScriptHost();
  try {
    for (const state of [true, undefined, null, 'false']) {
      Object.defineProperty(host.app, 'modalState', { value: state, configurable: true });
      for (const operation of ['create-synthetic-fixture', 'open-target-document', 'place-docx-target-story',
        'save-indd-derivative', 'export-pdf-proof', 'close-target-document', 'close-synthetic-fixture']) {
        const r = await host.runDispatch({ runDir: dir, stepName: operation, params: { operation } });
        assert.equal(r.parsedResult.ok, false, operation);
        assert.equal(r.parsedResult.error, 'host-in-modal-state-or-unknown', operation);
      }
    }
    assert.equal(host.documents.length, 0);
  } finally {
    host.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

test('unavailable or invalid document collection cannot establish an idle host', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fw-modal-docs-'));
  const host = createMockExtendScriptHost();
  try {
    for (const documents of [undefined, null, {}, { length: -1 }, { length: '0' }]) {
      Object.defineProperty(host.app, 'documents', { value: documents, configurable: true });
      await assert.rejects(assertHostIdleAndClean(host.runDispatch, { runDir: dir }), /HOST_UNAVAILABLE/);
    }
  } finally {
    host.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a known pre-dispatch refusal closes the running lifecycle without claiming an unknown native outcome', async () => {
  const { createDurableJobLifecycleHooks } = await import('../src/server/native-admission-verifier.ts');
  const transitions: unknown[] = [];
  const store = {
    async reload() {},
    async reloadAndReconcile() { return { clearedPoisoned: false, diagnostics: [] }; },
    async get() { return { state: 'running' }; },
    async transition(...args: unknown[]) { transitions.push(args); },
  };
  const hooks = createDurableJobLifecycleHooks(store as never);
  await hooks.onFailed({ jobId: 'synthetic-job', stage: 'dispatch-preflight', error: 'unknown modal state' });
  assert.deepEqual(transitions, [['synthetic-job', 'failed', { failureCode: 'dispatch-preflight' }]]);
  transitions.length = 0;
  await hooks.onFailed({ jobId: 'synthetic-job', stage: 'post-dispatch', error: 'uncertain' });
  assert.deepEqual(transitions, []);
});
