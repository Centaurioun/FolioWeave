import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CompiledManuscriptCompositionContractSchema,
  CompositionCapabilityFlagsSchema,
  CompositionEmphasisStyleMappingsSchema,
  CompositionJobMetadataSchema,
  CompositionProducerBindingSchema,
  DEFAULT_COMPOSITION_CAPABILITY_FLAGS,
  IssueCompositionRequestSchema,
  IssueCompositionRecordSchema,
  IssueCompositionRecordV2Schema,
  NATIVE_AUTHORITY_CONTRACT_ID,
  NATIVE_AUTHORITY_CONTRACT_VERSION,
  NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  canonicalizeIssueCompositionProposal,
  digestDocxLossAccountingReport,
  digestIssueCompositionProposal,
  isIssueCompositionRecordComplete,
  isValidNativeProducerAuthority,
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

test('accepts overflow-safe-v2 alongside overflow-safe-v1 across request, binding, record, and native authority contracts', () => {
  const v2ProfileRef = {
    profileId: 'overflow-safe-v2',
    profileVersion: 2,
    profileContentSha256: hash('2'),
  };
  const v1ProfileRef = {
    profileId: 'overflow-safe-v1',
    profileVersion: 1,
    profileContentSha256: hash('1'),
  };
  const singleBase = { ...proposal, mode: 'single' as const, articles: [article(1)] };

  assert.equal(IssueCompositionRequestSchema.safeParse({
    ...singleBase, producer: 'overflow-safe-v2', profileRef: v2ProfileRef,
  }).success, true);
  assert.equal(IssueCompositionRequestSchema.safeParse({
    ...singleBase, producer: 'overflow-safe-v1', profileRef: v1ProfileRef,
  }).success, true);
  assert.equal(IssueCompositionRequestSchema.safeParse({
    ...singleBase, producer: 'overflow-safe-v2',
  }).success, false);
  assert.equal(IssueCompositionRequestSchema.safeParse({
    ...singleBase, producer: 'existing-story-v1', profileRef: v2ProfileRef,
  }).success, false);

  const v2Binding = {
    producer: 'overflow-safe-v2' as const,
    implementationId: 'story-flow-solver-v1+idml-multi-frame-composer-v2',
    profileRef: v2ProfileRef,
    sourceTextHash: hash('a'),
    frameAssignmentsHash: hash('b'),
    typographyHash: hash('c'),
    overflowLayoutSha256: hash('d'),
    orderedFrameIds: ['tf_1', 'cont-frame-1'],
    totalPagesUsed: 2,
    totalFramesUsed: 2,
    paragraphCount: 4,
    characterCount: 1200,
  };
  assert.equal(CompositionProducerBindingSchema.safeParse(v2Binding).success, true);

  const recordBase = {
    schemaVersion: SCHEMA_VERSION,
    compositionId: 'comp-v2',
    jobId: 'job-v2',
    projectId: 'project-1',
    planId: 'plan-1',
    planVersion: 4,
    idmlSourceFileId: 'idml',
    idmlSourceSha256: hash('a'),
    articles: [{
      articleId: 'article-1',
      docxFileId: 'docx-1',
      docxSha256: hash('b'),
      targetStoryId: 'story-1',
      blocks: [block('block-1', 0)],
    }],
    requestDigest: hash('c'),
    producer: 'overflow-safe-v2' as const,
    producerBinding: v2Binding,
    lifecycleStatus: 'completed' as const,
    derivativeArtifactId: 'derivative',
    derivativeSha256: hash('d'),
    qcArtifactId: 'qc',
    classification: 'structurally-composed' as const,
    warnings: [],
    overset: 'not-measured' as const,
    nativeLayoutVerified: false as const,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  assert.equal(IssueCompositionRecordV2Schema.safeParse(recordBase).success, true);
  assert.equal(IssueCompositionRecordV2Schema.safeParse({ ...recordBase, producerBinding: undefined }).success, false);
  assert.equal(IssueCompositionRecordV2Schema.safeParse({
    ...recordBase,
    producer: 'overflow-safe-v1' as const,
    producerBinding: v2Binding,
  }).success, false);

  const contract = {
    contractId: NATIVE_AUTHORITY_CONTRACT_ID,
    contractVersion: NATIVE_AUTHORITY_CONTRACT_VERSION,
    schemaFingerprint: NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  };
  assert.equal(isValidNativeProducerAuthority({ contract, producer: 'overflow-safe-v2', producerBindingSha256: hash('e') }), true);
  assert.equal(isValidNativeProducerAuthority({ contract, producer: 'overflow-safe-v2' }), false);
});

test('validates CompiledManuscriptCompositionContract, capability flags, emphasis mappings, and loss-report digest', async () => {
  assert.deepEqual(CompositionCapabilityFlagsSchema.parse({}), DEFAULT_COMPOSITION_CAPABILITY_FLAGS);
  assert.equal(DEFAULT_COMPOSITION_CAPABILITY_FLAGS.inlineRuns, true);
  assert.equal(DEFAULT_COMPOSITION_CAPABILITY_FLAGS.tables, false);
  assert.equal(DEFAULT_COMPOSITION_CAPABILITY_FLAGS.notes, false);
  assert.equal(DEFAULT_COMPOSITION_CAPABILITY_FLAGS.media, false);
  assert.equal(DEFAULT_COMPOSITION_CAPABILITY_FLAGS.hyperlinks, false);

  const emphasis = CompositionEmphasisStyleMappingsSchema.parse({
    bold: 'CharacterStyle/Konusmaci_Kalin',
    italic: 'CharacterStyle/Vurgu_Italik',
  });
  assert.equal(emphasis.bold, 'CharacterStyle/Konusmaci_Kalin');

  const sampleReport = {
    format: 'folioweave-docx-loss-accounting-report',
    version: 1,
    sourceSha256: hash('a'),
    overallDisposition: 'supported',
    summary: {
      totalSourceBlocks: 1, supportedBlocks: 1, reviewRequiredBlocks: 0, unsupportedBlocks: 0,
      totalCharacters: 11, preservedCharacters: 11, reviewRequiredCharacters: 0, unsupportedCharacters: 0,
      totalCodePoints: 11, tableCount: 0, footnoteCount: 0, endnoteCount: 0, mediaAssetCount: 0, fieldReferenceCount: 0,
    },
    findings: [],
  };
  const digestA = await digestDocxLossAccountingReport(sampleReport);
  const digestB = await digestDocxLossAccountingReport({ ...sampleReport, findings: [] });
  assert.match(digestA, /^[0-9a-f]{64}$/);
  assert.equal(digestA, digestB);

  const contract = CompiledManuscriptCompositionContractSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    format: 'folioweave-compiled-manuscript-composition-contract',
    articleId: 'article-1',
    docxFileId: 'docx-1',
    docxSha256: hash('a'),
    irMetadata: {
      irSchemaVersion: SCHEMA_VERSION,
      irFormat: 'folioweave-docx-fidelity-ir',
      sourceBytesSha256: hash('a'),
      sourceTextSha256: hash('b'),
      representationSha256: hash('c'),
      lossReportDigest: digestA,
      lossReportDisposition: 'supported',
    },
    blocks: [{
      sourceBlockId: 'block-1',
      orderIndex: 0,
      kind: 'paragraph',
      role: 'body',
      text: 'Hello bold!',
      codePointCount: 11,
      classification: 'supported-text',
      runs: [
        { id: 'block-1:run-0', sourceOrder: 0, text: 'Hello ', startUtf16: 0, endUtf16: 6, startCodePoint: 0, endCodePoint: 6, formatting: { bold: false, italic: false, underline: false, characterStyle: null }, revision: null },
        { id: 'block-1:run-1', sourceOrder: 1, text: 'bold!', startUtf16: 6, endUtf16: 11, startCodePoint: 6, endCodePoint: 11, formatting: { bold: true, italic: false, underline: false, characterStyle: null }, revision: null },
      ],
      unsupportedConstructs: [],
    }],
    emphasisStyleMappings: emphasis,
    capabilities: DEFAULT_COMPOSITION_CAPABILITY_FLAGS,
  });
  assert.equal(contract.blocks[0]!.runs.length, 2);

  const jobMeta = CompositionJobMetadataSchema.parse({
    compiledIrSchemaVersion: SCHEMA_VERSION,
    capabilities: DEFAULT_COMPOSITION_CAPABILITY_FLAGS,
    articleLossReportDigests: [{
      articleId: 'article-1',
      lossReportDigest: digestA,
      irRepresentationSha256: hash('c'),
    }],
  });
  assert.equal(jobMeta.compiledIrSchemaVersion, SCHEMA_VERSION);

  const enrichedRequest = IssueCompositionRequestSchema.parse({
    ...proposal,
    mode: 'single',
    capabilities: DEFAULT_COMPOSITION_CAPABILITY_FLAGS,
    articles: [{
      ...article(1),
      lossReportDigest: digestA,
      emphasisStyleMappings: emphasis,
      compiledManuscript: contract,
    }],
  });
  assert.equal(enrichedRequest.articles[0]!.lossReportDigest, digestA);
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
