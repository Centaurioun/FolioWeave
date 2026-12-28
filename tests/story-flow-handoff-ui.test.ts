import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SCHEMA_VERSION, type VersionedIssuePlan } from '../packages/contracts/src/index.ts';
import {
  StoryFlowContinuationHandoffBanner,
  type StoryFlowContinuationHandoffContext,
} from '../src/components/StoryFlowContinuationHandoff.tsx';
import { IssuePlannerView } from '../src/components/IssuePlannerView.tsx';

function createPlanFixture(version = 3): VersionedIssuePlan {
  return {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-handoff-test',
    projectId: 'project-handoff-test',
    publicationId: 'pub-handoff-test',
    issueTitle: 'Karabatak Test Sayı',
    issueNumber: '89',
    version,
    updatedAt: '2026-11-08T00:00:00.000Z',
    status: 'proposed',
    targetPageBudget: 32,
    articles: [],
    createdBy: 'user-or-ai-proposal',
    nativeLayoutVerified: false,
    isSampleData: false,
  };
}

function createHandoffFixture(overrides: Partial<StoryFlowContinuationHandoffContext> = {}): StoryFlowContinuationHandoffContext {
  return {
    planId: 'plan-handoff-test',
    planVersion: 3,
    planDigest: 'a'.repeat(64),
    articleId: 'art-1',
    articleTitle: 'İstanbul Denemeleri',
    sourceFileId: 'idml-1',
    sourceIdmlSha256: 'b'.repeat(64),
    targetStoryId: 'u500',
    proposalId: 'prop-continuation-1',
    alternativeKind: 'review-required-continuation-page',
    pageDelta: 1,
    projectedTotalMaxPages: 19,
    targetPageBudget: 32,
    humanReviewRequired: true,
    nativeVerificationRequired: true,
    constraints: [],
    unknownMeasurements: ['Actual overset'],
    ...overrides,
  };
}

test('StoryFlowContinuationHandoffBanner renders read-only continuation context and stale-plan warning', () => {
  const handoff = createHandoffFixture();
  const matchingPlan = createPlanFixture(3);
  const matchingHtml = renderToStaticMarkup(
    React.createElement(StoryFlowContinuationHandoffBanner, {
      handoff,
      currentPlan: matchingPlan,
      onDismiss: () => {},
    })
  );

  assert.ok(matchingHtml.includes('Öykü Akışı Devam İnceleme Bağlamı (Salt Okunur)'));
  assert.ok(matchingHtml.includes('İstanbul Denemeleri'));
  assert.ok(matchingHtml.includes('Story u500'));
  assert.ok(matchingHtml.includes('Sayfa etkisi: +1'));
  assert.ok(matchingHtml.includes('19/32'));
  assert.ok(matchingHtml.includes('InDesign doğrulaması gerekiyor'));
  assert.ok(matchingHtml.includes('Bağlamı kapat'));
  assert.equal(matchingHtml.includes('Uyarı: Aktif sayı planı'), false);

  const newerPlan = createPlanFixture(4);
  const staleHtml = renderToStaticMarkup(
    React.createElement(StoryFlowContinuationHandoffBanner, {
      handoff,
      currentPlan: newerPlan,
    })
  );
  assert.ok(staleHtml.includes('Uyarı: Aktif sayı planı (v4)'));
});

test('IssuePlannerView renders staged read-only continuation handoff without triggering save or unsaved mutations', () => {
  let saveCalls = 0;
  let unsavedFlag: boolean | undefined;
  const plan = createPlanFixture(3);
  const handoff = createHandoffFixture();

  const html = renderToStaticMarkup(
    React.createElement(IssuePlannerView, {
      plan,
      articles: [],
      archetypes: [],
      idmlReports: {},
      onSavePlan: async () => {
        saveCalls += 1;
        return { warnings: [] };
      },
      onUnsavedChangesChange: (dirty: boolean) => {
        unsavedFlag = dirty;
      },
      isBusy: false,
      continuationHandoff: handoff,
      onDismissContinuationHandoff: () => {},
    })
  );

  assert.ok(html.includes('story-flow-continuation-handoff-banner'));
  assert.ok(html.includes('Öykü Akışı Devam İnceleme Bağlamı (Salt Okunur)'));
  assert.equal(saveCalls, 0);
  assert.equal(unsavedFlag, undefined);
});
