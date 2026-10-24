# Multi-Article Editable Issue Composition Design

## Intent

Upgrade PR #15 from single-article/single-Story replacement to one issue-level operation that places multiple approved DOCX manuscripts into distinct active Stories in one new editable IDML archive. Editors need one complete issue artifact, exact approval of its assignments, structural QC across every placement, and safe retry/reopen behavior.

## Requirements and boundaries

- One project, one immutable source IDML, one issue-plan version, multiple DOCX articles, and a distinct active editable Story per article.
- Every article's DOCX hash, ordered source blocks, roles, style mappings, target Story, and source accounting belong to one deterministic proposal digest.
- One request/job produces exactly one final IDML derivative and one QC report. Never rewrite input artifacts.
- Validate all sources, targets, styles, accounting, plan bindings, and content support before publishing output.
- Batch-rewrite each affected Story in one pass and rebuild the ZIP once. Every untouched decompressed package entry must remain byte-identical; every unchanged Story must retain identical XML.
- Verify each affected Story after reopening output; compare ordered text and paragraph boundaries, Unicode, style IDs, active Story and frame bindings, unaffected Story XML, all other entries, and source/output digests before labeling structurally composed.
- Durable completion requires durable output/QC artifacts, successful job transition and completed record. Ambiguous cross-store outcomes remain reconciliation-required and never return as success. Same request/key retries must not republish output; a key reused for different content conflicts.
- Confirmation is reset whenever article set, source, plan version, target Story or styles change. Server recomputes the exact proposal digest and rejects a mismatched digest.
- UI supports choosing one IDML source, multiple manuscripts, distinct Story assignments, style review, full proposal review, explicit confirmation, one consolidated download and QC, and reopening a completed composition.
- Synthetic fixtures and tests only. No InDesign execution or private documents.

## Approaches

1. **Compose articles sequentially by invoking the single-Story ZIP writer:** rejected because each invocation starts from the original bytes unless manually chained, complicates partial failure, and can accidentally lose prior replacements.
2. **One batch API with a prevalidated set of Story replacements:** chosen. Parse and validate the source once; prepare every lexical Story edit against original entry bytes; reject duplicates/unsupported structure before ZIP creation; change all target XML in memory; generate one archive; reopen once and verify every target and untouched entry. Keep the single-Story operation as a wrapper around the batch operation.
3. **Staging one IDML per article and merging later:** rejected because IDML merge changes identities and relationships and does not meet single-derivative issue semantics.

## Data and persistence design

A composition request contains `articles[]`; each element binds article ID, DOCX file ID/hash, target Story ID, role-to-style mapping and exact ordered block ledger. The request also binds project, IDML source ID/hash, issue plan ID/version, deterministic `proposalDigest`, explicit confirmation, and idempotency key. A single article is representable as a one-element batch for compatibility, while the UI presents it explicitly as a single-article composition.

The existing job journal is the idempotency authority. The repository composition record carries an explicit lifecycle state and enough artifact/job identity to reconcile. `completed` is observable only after the job is durably succeeded and the repository record is durably completed. Failures after publishing any immutable artifact retain artifact IDs and place the job/record in reconciliation-required; retries inspect the existing job, pending record and artifacts instead of creating duplicates. Conflicting idempotency keys fail closed.

## UI design

Use one issue composition panel with an IDML selector, multi-select article list, per-article active Story and existing style controls, then a complete review table showing each article, every ordered source block and its Story/style mapping. Any proposal input change clears confirmation and its digest. The completion view identifies the number of placed articles and offers one IDML and one QC download. Persisted completed records remain openable after restart. The existing operation may remain as a one-article instance of this same flow.

## Supported editorial subset

Use only source paragraphs whose text/run evidence is exact and whose formatting is preserved by explicitly selected existing styles. Refuse tables, footnotes, links, revisions, partial/ambiguous inline runs, images, unsupported XML constructs, missing styles, unsafe Stories, duplicate target assignments, and any source block lacking an explicit supported disposition. Preserve text, whitespace, tabs, explicit line breaks, paragraph order and Unicode. Overset stays `not-measured`; live Adobe compatibility stays `NOT TESTED`.

## Validation

The acceptance test uses three synthetic DOCX manuscripts with distinct style roles and three active Stories inside one synthetic IDML. It submits one confirmed issue request, verifies one derivative digest and one QC artifact, reopens the output, compares exact text/style/paragraph boundaries for all three targets, asserts all non-target Stories and every other decompressed entry remain unchanged, verifies source buffers are unchanged, checks downloads, restarts repository/job/artifact stores and reopens the completed record, then repeats the request and proves no additional output was published. Negative tests cover duplicate Stories, wrong identities, stale plan, unsupported content, changed/revoked proposal digest, idempotency conflict and injected failure at each durable boundary.
