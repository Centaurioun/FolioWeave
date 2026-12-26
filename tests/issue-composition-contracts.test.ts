import test from 'node:test';
import assert from 'node:assert/strict';
import {
  IssueCompositionRequestSchema,
  IssueCompositionRecordSchema,
  IssueCompositionRecordV2Schema,
  canonicalizeIssueCompositionProposal,
  digestIssueCompositionProposal,
  isIssueCompositionRecordComplete,
  resolveIssueCompositionStyleMapping,
  SCHEMA_VERSION,
} from '../packages/contracts/src/index.ts';

const hash = (letter: string) => letter.repeat(64);
const block = (sourceBlockId: string, orderIndex: number, role = 'body') => ({
  sourceBlockId, orderIndex, role, preservationStatus: 'preserved',
});
const article = (index: number) => ({
  articleId: `article-${index}`,
  docxFileId: `docx-${index}`,
  docxSha256: hash(String.fromCharCode(96 + index)),
  targetStoryId: `story-${index}`,
  roleStyleMappings: [{ role: 'body', paragraphStyleId: 'ParagraphStyle/body' }],
  blocks: [block(`block-${index}-1`, 0), block(`block-${index}-2`, 1)],
});
const proposal = {
  schemaVersion: SCHEMA_VERSION,
  projectId: 'project-1',
  idmlSourceFileId: 'idml-source',
  idmlSourceSha256: hash('f'),
  planId: 'plan-1',
  planVersion: 4,
  mode: 'issue',
  articles: [article(1), article(2), article(3)],
  idempotencyKey: 'issue-key-123',
};

test('validates an issue request and rejects duplicate article, target, source, role, or block identities', () => {
  assert.equal(IssueCompositionRequestSchema.safeParse(proposal).success, true);
  assert.equal(IssueCompositionRequestSchema.safeParse({ ...proposal, articles: [article(1)] }).success, false);
  assert.equal(IssueCompositionRequestSchema.safeParse({ ...proposal, articles: [article(1), { ...article(2), targetStoryId: 'story-1' }] }).success, false);
  assert.equal(IssueCompositionRequestSchema.safeParse({ ...proposal, articles: [article(1), article(1)] }).success, false);
  assert.equal(IssueCompositionRequestSchema.safeParse({ ...proposal, articles: [article(1), { ...article(2), docxFileId: 'docx-1' }] }).success, false);
  assert.equal(IssueCompositionRequestSchema.safeParse({ ...proposal, articles: [{ ...article(1), roleStyleMappings: [...article(1).roleStyleMappings, article(1).roleStyleMappings[0]] }, article(2)] }).success, false);
  assert.equal(IssueCompositionRequestSchema.safeParse({ ...proposal, articles: [{ ...article(1), blocks: [block('same', 0), block('same', 1)] }, article(2)] }).success, false);
  assert.equal(IssueCompositionRequestSchema.safeParse({ ...proposal, articles: [{ ...article(1), blocks: [block('b', 1)] }, article(2)] }).success, false);
  assert.equal(IssueCompositionRequestSchema.safeParse({ ...proposal, idmlSourceSha256: 'bad' }).success, false);
});

test('single mode explicitly carries one article and issue mode requires several', () => {
  assert.equal(IssueCompositionRequestSchema.safeParse({ ...proposal, mode: 'single', articles: [article(1)] }).success, true);
  assert.equal(IssueCompositionRequestSchema.safeParse({ ...proposal, mode: 'single' }).success, false);
});

test('canonical proposal digest binds all relevant identities, mappings, blocks and ordered articles', async () => {
  const canonical = canonicalizeIssueCompositionProposal(proposal);
  assert.equal(canonical, canonicalizeIssueCompositionProposal({ ...proposal, articles: proposal.articles }));
  const variants = [
    { ...proposal, articles: [...proposal.articles].reverse() },
    { ...proposal, projectId: 'project-2' },
    { ...proposal, idmlSourceSha256: hash('e') },
    { ...proposal, planVersion: 5 },
    { ...proposal, articles: [{ ...article(1), docxSha256: hash('e') }, ...proposal.articles.slice(1)] },
    { ...proposal, articles: [{ ...article(1), targetStoryId: 'story-other' }, ...proposal.articles.slice(1)] },
    { ...proposal, articles: [{ ...article(1), roleStyleMappings: [{ role: 'body', paragraphStyleId: 'different' }] }, ...proposal.articles.slice(1)] },
    { ...proposal, articles: [{ ...article(1), blocks: [block('block-1', 0, 'heading'), block('block-1-2', 1)] }, ...proposal.articles.slice(1)] },
    { ...proposal, articles: proposal.articles.slice(0, 2) },
  ];
  for (const variant of variants) assert.notEqual(canonical, canonicalizeIssueCompositionProposal(variant));
  assert.match(await digestIssueCompositionProposal(proposal), /^[0-9a-f]{64}$/);
});

test('legacy records remain readable but only complete V2 records can satisfy composition lookup', () => {
  const legacy = {
    schemaVersion: SCHEMA_VERSION, compositionId: 'legacy', jobId: 'job-old', projectId: 'project-1',
    issuePlanId: 'plan-old', issuePlanVersion: 1, sourceIdmlFileId: 'idml', sourceIdmlSha256: hash('a'),
    articleId: 'article-old', sourceDocxFileId: 'docx-old', sourceDocxSha256: hash('b'), targetStoryId: 'story-old',
    derivativeArtifactId: 'artifact-old', derivativeSha256: hash('c'), qcArtifactId: 'qc-old', requestDigest: hash('d'),
    classification: 'structurally-composed', blockAccounting: [], warnings: [], overset: 'not-measured',
    nativeLayoutVerified: false, createdAt: new Date().toISOString(),
  };
  assert.equal(IssueCompositionRecordSchema.safeParse(legacy).success, true);
  assert.equal(isIssueCompositionRecordComplete(legacy), false);
  const complete = {
    schemaVersion: SCHEMA_VERSION, compositionId: 'new', jobId: 'job-new', projectId: 'project-1', planId: 'plan-1', planVersion: 4,
    idmlSourceFileId: 'idml', idmlSourceSha256: hash('a'), articles: [1, 2, 3].map((i) => ({
      articleId: `article-${i}`, docxFileId: `docx-${i}`, docxSha256: hash('b'), targetStoryId: `story-${i}`, blocks: [block(`block-${i}`, 0)],
    })), requestDigest: hash('c'), lifecycleStatus: 'completed', derivativeArtifactId: 'derivative', derivativeSha256: hash('d'),
    qcArtifactId: 'qc', classification: 'structurally-composed', warnings: [], overset: 'not-measured', nativeLayoutVerified: false,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  assert.equal(IssueCompositionRecordV2Schema.safeParse(complete).success, true);
  assert.equal(isIssueCompositionRecordComplete(complete), true);
  assert.equal(isIssueCompositionRecordComplete({ ...complete, derivativeArtifactId: undefined }), false);
  assert.equal(isIssueCompositionRecordComplete({ ...complete, lifecycleStatus: 'reconciliation-required' }), false);
});

test('emphasisStyleMappings validates optional character styles strictly and binds into proposal digest', async () => {
  const withEmphasis = {
    ...proposal,
    articles: [
      {
        ...article(1),
        emphasisStyleMappings: {
          bold: 'CharacterStyle/Konusmaci_Kalin',
          italic: 'CharacterStyle/Vurgu_Italik',
          underline: 'CharacterStyle/Alti_Cizili',
          boldItalic: 'CharacterStyle/Kalin_Italik',
        },
      },
      ...proposal.articles.slice(1),
    ],
  };
  assert.equal(IssueCompositionRequestSchema.safeParse(withEmphasis).success, true);
  assert.notEqual(
    canonicalizeIssueCompositionProposal(proposal),
    canonicalizeIssueCompositionProposal(withEmphasis),
  );
  assert.notEqual(
    await digestIssueCompositionProposal(proposal),
    await digestIssueCompositionProposal(withEmphasis),
  );
  assert.equal(
    IssueCompositionRequestSchema.safeParse({
      ...proposal,
      articles: [
        { ...article(1), emphasisStyleMappings: { bold: '' } },
        ...proposal.articles.slice(1),
      ],
    }).success,
    false,
  );
  assert.equal(
    IssueCompositionRequestSchema.safeParse({
      ...proposal,
      articles: [
        { ...article(1), emphasisStyleMappings: { bold: '   ' } },
        ...proposal.articles.slice(1),
      ],
    }).success,
    false,
  );
  assert.equal(
    IssueCompositionRequestSchema.safeParse({
      ...proposal,
      articles: [
        { ...article(1), emphasisStyleMappings: { bold: 'CharacterStyle/Kalin', unknownKey: 'CharacterStyle/X' } },
        ...proposal.articles.slice(1),
      ],
    }).success,
    false,
  );
});

test('roleStyleMappings allow distinct sourceStyleName entries per role, reject duplicates, and prevent role defaults from overriding scoped styles', async () => {
  const twoBodyStylesArticle = {
    ...article(1),
    roleStyleMappings: [
      { role: 'body', sourceStyleName: 'BodyIntro', paragraphStyleId: 'ParagraphStyle/BodyIntro', characterStyleId: 'CharacterStyle/Italic' },
      { role: 'body', sourceStyleName: 'BodyStandard', paragraphStyleId: 'ParagraphStyle/Body' },
    ],
  };
  const validScoped = { ...proposal, mode: 'single', articles: [twoBodyStylesArticle] };
  assert.equal(IssueCompositionRequestSchema.safeParse(validScoped).success, true);

  // Duplicate (role, sourceStyleName) must be rejected
  const duplicateScoped = {
    ...proposal,
    mode: 'single',
    articles: [{
      ...twoBodyStylesArticle,
      roleStyleMappings: [
        twoBodyStylesArticle.roleStyleMappings[0],
        twoBodyStylesArticle.roleStyleMappings[0],
      ],
    }],
  };
  assert.equal(IssueCompositionRequestSchema.safeParse(duplicateScoped).success, false);

  // Digest changes if sourceStyleName changes
  const renamedScoped = {
    ...proposal,
    mode: 'single',
    articles: [{
      ...twoBodyStylesArticle,
      roleStyleMappings: [
        { ...twoBodyStylesArticle.roleStyleMappings[0], sourceStyleName: 'BodyLead' },
        twoBodyStylesArticle.roleStyleMappings[1],
      ],
    }],
  };
  assert.notEqual(
    await digestIssueCompositionProposal(validScoped),
    await digestIssueCompositionProposal(renamedScoped)
  );

  // Resolver matches exact (role, sourceStyleName) and refuses unscoped fallback when scoped mappings exist for the role
  const mixedMappings = [
    { role: 'body', sourceStyleName: 'BodyIntro', paragraphStyleId: 'ParagraphStyle/BodyIntro' },
    { role: 'body', paragraphStyleId: 'ParagraphStyle/BodyDefault' },
  ];
  assert.equal(
    resolveIssueCompositionStyleMapping(mixedMappings, { role: 'body', styleName: 'BodyIntro' })?.paragraphStyleId,
    'ParagraphStyle/BodyIntro'
  );
  assert.equal(
    resolveIssueCompositionStyleMapping(mixedMappings, { role: 'body', styleName: 'BodyStandard' }),
    undefined
  );
  assert.equal(
    resolveIssueCompositionStyleMapping(mixedMappings, { role: 'body', styleName: null })?.paragraphStyleId,
    'ParagraphStyle/BodyDefault'
  );
});
