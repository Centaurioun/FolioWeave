import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  IssuePlanTransitionAuditRecord,
  VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import {
  DIRTY_PLAN_ISSUE_SWITCH_BLOCKED_MESSAGE,
  createWorkspaceSessionController,
  evaluateIssuePlanSwitch,
  reconcileActiveIssuePlanSelection,
} from '../src/hooks/useFolioWeaveWorkbench.ts';
import { api } from '../src/lib/api.ts';
import { IssuePlanCreatePanel } from '../src/components/IssuePlanCreatePanel.tsx';
import {
  IssuePlanTransitionAuditPanel,
  formatTransitionTypeLabel,
} from '../src/components/IssuePlanTransitionAuditPanel.tsx';
import { IssuePlannerView } from '../src/components/IssuePlannerView.tsx';

function makePlan(
  planId: string,
  issueNumber: string,
  issueTitle: string,
  version = 1,
  projectId = 'proj-1'
): VersionedIssuePlan {
  return {
    schemaVersion: '1.0.0',
    planId,
    projectId,
    publicationId: `pub-${projectId}`,
    issueTitle,
    issueNumber,
    version,
    updatedAt: '2026-10-25T10:00:00.000Z',
    status: 'proposed',
    targetPageBudget: 64,
    articles: [],
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    isSampleData: false,
  };
}

test('reconcileActiveIssuePlanSelection preserves valid selection and falls back to first plan only when invalid', () => {
  const plan1 = makePlan('plan-01', '1', 'Sayı 1 — Güz');
  const plan2 = makePlan('plan-02', '2', 'Sayı 2 — Kış');

  assert.equal(reconcileActiveIssuePlanSelection([plan1, plan2], 'plan-02'), 'plan-02');
  assert.equal(reconcileActiveIssuePlanSelection([plan1, plan2], 'plan-01'), 'plan-01');
  assert.equal(reconcileActiveIssuePlanSelection([plan1, plan2], null), 'plan-01');
  assert.equal(reconcileActiveIssuePlanSelection([plan1, plan2], 'plan-stale'), 'plan-01');
  assert.equal(reconcileActiveIssuePlanSelection([], 'plan-01'), null);
  assert.equal(reconcileActiveIssuePlanSelection([], null), null);
});

test('evaluateIssuePlanSwitch blocks dirty switches on sayi-planlayici and allows clean or same-plan switches', () => {
  const blocked = evaluateIssuePlanSwitch({
    activeNav: 'sayi-planlayici',
    currentPlanId: 'plan-01',
    nextPlanId: 'plan-02',
    hasUnsavedIssuePlanChanges: true,
  });
  assert.deepEqual(blocked, {
    allowed: false,
    blockedMessage: DIRTY_PLAN_ISSUE_SWITCH_BLOCKED_MESSAGE,
  });

  // Same plan remains allowed even when dirty
  assert.deepEqual(
    evaluateIssuePlanSwitch({
      activeNav: 'sayi-planlayici',
      currentPlanId: 'plan-01',
      nextPlanId: 'plan-01',
      hasUnsavedIssuePlanChanges: true,
    }),
    { allowed: true, nextPlanId: 'plan-01' }
  );

  // Clean sayi-planlayici allows switching
  assert.deepEqual(
    evaluateIssuePlanSwitch({
      activeNav: 'sayi-planlayici',
      currentPlanId: 'plan-01',
      nextPlanId: 'plan-02',
      hasUnsavedIssuePlanChanges: false,
    }),
    { allowed: true, nextPlanId: 'plan-02' }
  );

  // Other navigation tabs allow switching even if flag were set
  assert.deepEqual(
    evaluateIssuePlanSwitch({
      activeNav: 'mizanpaj-calisma-alani',
      currentPlanId: 'plan-01',
      nextPlanId: 'plan-02',
      hasUnsavedIssuePlanChanges: true,
    }),
    { allowed: true, nextPlanId: 'plan-02' }
  );
});

test('api.createIssuePlan and api.listIssuePlanTransitions call existing backend routes with typed payloads', async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const createdPlan = makePlan('plan-02', '2', 'Sayı 2 — Kış');
  const transitionRecord: IssuePlanTransitionAuditRecord = {
    transitionId: 'tr-001',
    planId: 'plan-02',
    projectId: 'proj-1',
    priorVersion: 1,
    nextVersion: 2,
    transitionType: 'reassign-membership',
    affectedSectionIds: ['sec-dosya', 'sec-kultur'],
    reason: 'Dosya makalesi kültür bölümüne aktarıldı.',
    recordedAt: '2026-10-25T12:30:00.000Z',
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    if (url === '/api/issue-plans' && init?.method === 'POST') {
      return new Response(JSON.stringify({ plan: createdPlan, warnings: [] }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === '/api/issue-plans/plan%2F02/transitions') {
      return new Response(JSON.stringify({ transitions: [transitionRecord] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: 'unexpected route' }), { status: 404 });
  }) as typeof fetch;

  try {
    const createRes = await api.createIssuePlan({
      projectId: 'proj-1',
      publicationId: 'pub-proj-1',
      issueTitle: 'Sayı 2 — Kış',
      issueNumber: '2',
      targetPageBudget: 64,
    });
    assert.equal(createRes.plan.planId, 'plan-02');
    assert.deepEqual(createRes.warnings, []);
    assert.equal(calls[0]?.url, '/api/issue-plans');
    assert.equal(calls[0]?.init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), {
      projectId: 'proj-1',
      publicationId: 'pub-proj-1',
      issueTitle: 'Sayı 2 — Kış',
      issueNumber: '2',
      targetPageBudget: 64,
    });

    const listRes = await api.listIssuePlanTransitions('plan/02');
    assert.equal(listRes.transitions.length, 1);
    assert.equal(listRes.transitions[0]?.transitionId, 'tr-001');
    assert.equal(calls[1]?.url, '/api/issue-plans/plan%2F02/transitions');
    assert.equal(calls[1]?.init?.cache, 'no-store');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('session staleness guard discards delayed issue creation and transition history responses across project switches', () => {
  const controller = createWorkspaceSessionController('proj-a');
  const createOp = controller.beginOperation({ trackBusy: true });
  const transitionsOp = controller.beginOperation({ trackBusy: false });

  assert.equal(createOp.isCurrent(), true);
  assert.equal(transitionsOp.isCurrent(), true);
  assert.equal(controller.isBusy(), true);

  controller.activateProject('proj-b');

  assert.equal(createOp.isCurrent(), false);
  assert.equal(transitionsOp.isCurrent(), false);
  assert.equal(controller.isBusy(), false);

  createOp.finish();
  transitionsOp.finish();
  assert.equal(controller.getCurrentSession().projectId, 'proj-b');
});

test('IssuePlanCreatePanel disables creation on sample projects and suggests next issue number on real projects', () => {
  const existingPlans = [makePlan('plan-01', '1', 'Sayı 1')];

  const sampleHtml = renderToStaticMarkup(
    React.createElement(IssuePlanCreatePanel, {
      existingPlans,
      defaultPageBudget: 64,
      isSampleProject: true,
      hasUnsavedChanges: false,
      isBusy: false,
      onCreateIssuePlan: async () => null,
      onClose: () => {},
    })
  );
  assert.match(sampleHtml, /Örnek proje salt okunurdur/);
  assert.match(sampleHtml, /disabled=""/);

  const realHtml = renderToStaticMarkup(
    React.createElement(IssuePlanCreatePanel, {
      existingPlans,
      defaultPageBudget: 80,
      isSampleProject: false,
      hasUnsavedChanges: false,
      isBusy: false,
      onCreateIssuePlan: async () => null,
      onClose: () => {},
    })
  );
  assert.match(realHtml, /Yeni Sayı Planı Oluştur/);
  assert.match(realHtml, /value="Sayı 2 Planı"/);
  assert.match(realHtml, /value="2"/);
  assert.match(realHtml, /value="80"/);
});

test('IssuePlanTransitionAuditPanel renders persisted transition records and empty states', () => {
  assert.equal(formatTransitionTypeLabel('remove-section'), 'Kalıcı Bölüm Kaldırma');
  assert.equal(formatTransitionTypeLabel('reassign-membership'), 'Makale Üyeliği Yeniden Atama');

  const record: IssuePlanTransitionAuditRecord = {
    transitionId: 'tr-audit-42',
    planId: 'plan-02',
    projectId: 'proj-1',
    priorVersion: 2,
    nextVersion: 3,
    transitionType: 'remove-section',
    affectedSectionIds: ['sec-dosya'],
    reason: 'Dosya bölümü kaldırıldı ve yazılar arşive alındı.',
    recordedAt: '2026-10-25T14:15:00.000Z',
  };

  const expandedHtml = renderToStaticMarkup(
    React.createElement(IssuePlanTransitionAuditPanel, {
      planId: 'plan-02',
      planVersion: 3,
      onLoadTransitions: async () => [record],
      initialExpanded: true,
      initialRecords: [record],
    })
  );
  assert.match(expandedHtml, /Bölüm Geçiş Denetim Geçmişi \(1\)/);
  assert.match(expandedHtml, /tr-audit-42/);
  assert.match(expandedHtml, /v2 → v3/);
  assert.match(expandedHtml, /Kalıcı Bölüm Kaldırma/);
  assert.match(expandedHtml, /sec-dosya/);
  assert.match(expandedHtml, /Dosya bölümü kaldırıldı ve yazılar arşive alındı\./);

  const emptyHtml = renderToStaticMarkup(
    React.createElement(IssuePlanTransitionAuditPanel, {
      planId: 'plan-02',
      planVersion: 1,
      onLoadTransitions: async () => [],
      initialExpanded: true,
      initialRecords: [],
    })
  );
  assert.match(emptyHtml, /Bu sayı planı için kayıtlı incelemeli bölüm geçişi bulunmuyor\./);
});

test('IssuePlannerView renders new-issue trigger and transition audit panel when wired', () => {
  const plan1 = makePlan('plan-01', '1', 'Sayı 1 — Güz');
  const plan2 = makePlan('plan-02', '2', 'Sayı 2 — Kış');
  const html = renderToStaticMarkup(
    React.createElement(IssuePlannerView, {
      plan: plan2,
      issuePlans: [plan1, plan2],
      isSampleProject: false,
      articles: [],
      archetypes: [],
      idmlReports: {},
      onSelectIssuePlan: () => true,
      onCreateIssuePlan: async () => null,
      onLoadTransitions: async () => [],
      onSavePlan: async () => ({ warnings: [] }),
      isBusy: false,
    })
  );
  assert.match(html, /Sayı 2 — Kış/);
  assert.match(html, /Yeni Sayı Planı/);
  assert.match(html, /Bölüm Geçiş Denetim Geçmişi/);
});
