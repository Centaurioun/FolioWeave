import assert from 'node:assert/strict';
import test from 'node:test';
import {
  runTocAndFolioConvergenceLoop, type RunTocFolioConvergenceInput, type TocUpdateStepOutput,
} from '../src/server/production/toc-folio-convergence.ts';

const title = 'Rüzgâr';
const article = { articleId: 'a', targetStoryId: '10', position: 1 };
const first = { ...article, physicalStartPage: 1 };
const second = { ...article, physicalStartPage: 2 };
const pages = ['i', 'ii'].map((pageLabel, pageIndex) =>
  ({ pageLabel, pageIndex, pageNumber: pageIndex + 1, itemCount: 2 }));

function measured(tocEntries = [title + '\ti']): TocUpdateStepOutput {
  return {
    documentId: '99', pages, tocEntries,
    convergence: {
      iterations: 2, maxIterations: 3, converged: true, layoutConverged: true, tocContentVerified: true,
      tocEntriesCount: tocEntries.length, mismatchedFolios: [], blankUnexpectedPages: [],
    },
  };
}

function loop(overrides: Partial<RunTocFolioConvergenceInput> = {}) {
  return runTocAndFolioConvergenceLoop({
    targetDocument: { nativeDocumentId: '99' }, runDir: '/synthetic',
    runner: async () => { throw new Error('unexpected host dispatch'); },
    tocStoryId: '20', plannedArticles: [{ ...article, tocLabel: title, expectedStartPage: 99 }],
    initialComposedArticles: [first], updateTocDriver: async () => measured(), ...overrides,
  });
}

test('remeasured starts replace estimates and require stable rows before convergence', async () => {
  let round = 0;
  const result = await loop({
    updateTocDriver: async ({ expectedEntries }) => {
      round++;
      if (round === 1) assert.equal(expectedEntries, undefined);
      else assert.deepEqual(expectedEntries, [{ label: title, expectedPage: 'ii', pageIndex: 1 }]);
      return measured([title + (round === 1 ? '\ti' : '\tii')]);
    },
    remeasureFlow: async iteration => ({ flowChanged: iteration === 1, composedArticles: [second] }),
    crossReferences: [{ targetArticleId: 'a', referencedPage: 'ii' }],
  });
  assert.equal(result.converged, true);
  assert.equal(result.roundsExecuted, 3);
  assert.equal(result.convergence.iterations, 6);
  assert.ok(result.folioFindings.some(finding => finding.code === 'TOC_UNVERIFIED_OBSERVATION'));
});

test('bounded loop refuses last-pass reflow or a persistent blank page despite a stable host flag', async () => {
  const shifting = await loop({ maxRounds: 1, remeasureFlow: async () => ({ flowChanged: true }) });
  const blank = await loop({ maxRounds: 2, updateTocDriver: async () => {
    const step = measured();
    step.convergence.blankUnexpectedPages = [2];
    return step;
  } });
  for (const result of [shifting, blank]) {
    assert.equal(result.roundsExecuted, result.maxRounds);
    assert.equal(result.converged, false);
    assert.ok(result.diagnostics.some(item => item.code === 'TOC_CONVERGENCE_UNSTABLE'));
  }
});

test('an extra prior-issue row, incorrect label, duplicate or missing row invalidates content evidence', async () => {
  for (const rows of [[title + '\ti', 'Eski\tii'], [title + '\t1'], [title + '\ti', title + '\ti'], []]) {
    const result = await loop({ updateTocDriver: async () => measured(rows) });
    assert.equal(result.convergence.tocContentVerified, false);
    assert.equal(result.converged, false);
    assert.ok(result.diagnostics.some(item => item.code === 'TOC_CONTENT_MISMATCH'));
  }
});

test('a substituted Story and an omitted supplied cross-reference cannot be hidden by the driver', async () => {
  const result = await loop({
    crossReferences: [{ targetArticleId: 'a', referencedPage: '1' }],
    updateTocDriver: async () => ({
      ...measured(), crossReferences: [], composedArticles: [{ ...first, targetStoryId: '11' }],
    }),
  });
  assert.equal(result.converged, false);
  const codes = result.diagnostics.map(item => item.code);
  assert.ok(codes.includes('CROSS_REFERENCE_PAGE_MISMATCH'));
  assert.ok(codes.includes('ARTICLE_TARGET_MISMATCH'));
});

test('partial print evidence is never filled with page labels', async () => {
  const result = await loop({
    printedObservations: [{ physicalPage: 2, printedObservation: 'ii', observationSource: 'render', expectedHidden: false }],
  });
  assert.equal(result.converged, false);
  assert.ok(result.folioFindings.some(f => f.physicalPage === 1 && f.code === 'TOC_UNVERIFIED_OBSERVATION'));
});

test('duplicate plan targets and aliased contents Stories fail before the update driver', async () => {
  const unreachable = async () => { throw new Error('driver should not run'); };
  await assert.rejects(loop({ plannedArticles: [article, article], updateTocDriver: unreachable }), /TOC_AMBIGUOUS/);
  await assert.rejects(loop({ tocStoryId: '10', updateTocDriver: unreachable }), /TOC_ARTICLE_STORY_CONFLICT/);
});
