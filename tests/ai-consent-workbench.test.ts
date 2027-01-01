import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useWorkbenchOperations } from '../src/hooks/r27/useWorkbenchOperations.ts';
import { createWorkspaceSessionController, type StatusBannerState } from '../src/hooks/useFolioWeaveWorkbench.ts';
import { api, DEFAULT_AI_FETCH_TIMEOUT_MS } from '../src/lib/api.ts';

const disclosure = {
  provider: 'Synthetic provider',
  purpose: 'Synthetic ranking',
  scope: 'Counts only',
  retention: 'Synthetic terms',
  disclosureVersion: 'gemini-minimized-v1',
};
const grant = { grant: 'synthetic-single-use', expiresInMs: 120000 };
const endpoints = ['/api/ai/disclosure', '/api/ai/consent', '/api/ai/suggest-article'];

function mountOperations(t: test.TestContext) {
  const sessionController = createWorkspaceSessionController('project');
  const banners: StatusBannerState[] = [];
  const setAiProposals = t.mock.fn(() => {});
  const ignore = () => {};
  let request!: (articleId: string) => Promise<void>;
  function Probe() {
    request = useWorkbenchOperations({
      apiClient: api, sessionController, activeNav: 'icerik-kutuphanesi', selectedProjectId: 'project', activeSnapshot: null,
      projectStoreRef: { current: null }, setProjectStore: ignore,
      health: null, isBusy: false, hasUnsavedIssuePlanChanges: false,
      refreshWorkspace: async () => false, refreshOverview: async () => false,
      resetProjectSelectionState: ignore, activateProjectSession: ignore,
      setSelectedFileId: ignore, setSelectedIdmlFileId: ignore, setSelectedPdfFileId: ignore,
      setSelectedArticleId: ignore, setDesignerSelection: ignore, setAiProposals,
      newProjName: '', newPubTitle: '', newIssn: '', setNewProjName: ignore, setNewPubTitle: ignore,
      setNewIssn: ignore, setShowNewProjectForm: ignore,
      setStatusBanner: (banner) => {
        if (banner && typeof banner !== 'function') banners.push(banner);
      },
    }).handleRequestAISuggestion;
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return { request, banners, sessionController, setAiProposals };
}

function mockConfirmation(t: test.TestContext, approve: boolean) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const confirm = t.mock.fn(() => {
    t.mock.timers.tick(3 * DEFAULT_AI_FETCH_TIMEOUT_MS);
    return approve;
  });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { confirm } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  return confirm;
}

function stall(signal: AbortSignal, phase: string): Promise<Response> {
  if (phase === 'headers') {
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }
  return Promise.resolve(new Response(new ReadableStream({
    start(controller) {
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  })));
}

for (const [stage, endpoint] of endpoints.entries()) {
  for (const phase of ['headers', 'body']) {
    test(`AI workbench releases busy state on stalled ${endpoint} ${phase} without retry or continuation`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const confirm = mockConfirmation(t, true);
      const { request, banners, sessionController, setAiProposals } = mountOperations(t);
      let stalledSignal: AbortSignal | null | undefined;
      const calls = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        if (input !== endpoint) return Response.json(input === endpoints[0] ? disclosure : grant);
        stalledSignal = init?.signal;
        assert.ok(stalledSignal);
        return stall(stalledSignal, phase);
      });
      const pending = request('article');
      await setImmediate();
      assert.ok(stalledSignal);
      t.mock.timers.tick(DEFAULT_AI_FETCH_TIMEOUT_MS - 1);
      assert.equal(sessionController.isBusy(), true);
      assert.equal(stalledSignal.aborted, false);
      t.mock.timers.tick(1);
      await setImmediate();
      assert.equal(stalledSignal.aborted, true);
      assert.equal(sessionController.isBusy(), false);
      await pending;
      assert.deepEqual(calls.mock.calls.map(call => call.arguments[0]), endpoints.slice(0, stage + 1));
      assert.equal(confirm.mock.callCount(), stage === 0 ? 0 : 1);
      assert.equal(setAiProposals.mock.callCount(), 0);
      assert.equal(banners.at(-1)?.type, 'error');
      assert.match(banners.at(-1)!.text, /zaman aşımına/);
    });
  }
}

test('declining after a long review ends the operation without a grant or suggestion', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const confirm = mockConfirmation(t, false);
  const { request, banners, sessionController } = mountOperations(t);
  const calls = t.mock.method(globalThis, 'fetch', async () => Response.json(disclosure));
  await request('article');
  assert.equal(confirm.mock.callCount(), 1);
  assert.deepEqual(calls.mock.calls.map(call => call.arguments[0]), [endpoints[0]]);
  assert.equal(sessionController.isBusy(), false);
  assert.match(banners.at(-1)!.text, /iptal edildi/);
});

for (const [stage, invalid] of [{ ...disclosure, scope: '' }, { ...grant, grant: '' }].entries()) {
  test(`incomplete ${endpoints[stage]} cannot advance the opt-in workflow`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const confirm = mockConfirmation(t, true);
    const { request, sessionController } = mountOperations(t);
    const calls = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) =>
      Response.json(input === endpoints[stage] ? invalid : disclosure));
    await request('article');
    assert.deepEqual(calls.mock.calls.map(call => call.arguments[0]), endpoints.slice(0, stage + 1));
    assert.equal(confirm.mock.callCount(), stage);
    assert.equal(sessionController.isBusy(), false);
  });
}

test('accepting after a long review requests one grant and uses it once for the same article', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const confirm = mockConfirmation(t, true);
  const { request, banners, sessionController, setAiProposals } = mountOperations(t);
  const proposal = {
    schemaVersion: '1.0.0', articleId: 'article', suggestedEditorialType: 'essay', matchStatus: 'matched',
    recommendedArchetypeIds: ['example'], rationale: 'Synthetic', confidence: 0.5, unknowns: [], reviewRequired: true,
  };
  const responses = [disclosure, grant, { proposal }];
  const calls = t.mock.method(globalThis, 'fetch', async () => Response.json(responses.shift()));
  await request('article');
  assert.equal(confirm.mock.callCount(), 1);
  assert.deepEqual(calls.mock.calls.map(call => call.arguments[0]), endpoints);
  const identity = { projectId: 'project', articleId: 'article' };
  const posts = calls.mock.calls.slice(1).map(call => JSON.parse(String(call.arguments[1]?.body)));
  assert.deepEqual(posts, [
    { ...identity, confirmed: true, disclosureVersion: disclosure.disclosureVersion },
    { ...identity, grant: grant.grant },
  ]);
  assert.equal(setAiProposals.mock.callCount(), 1);
  assert.equal(sessionController.isBusy(), false);
  assert.equal(banners.at(-1)?.type, 'success');
});
