# Editable Issue Composer Design

## Intent

Add an authoring flow to FolioWeave Studio that takes an immutable IDML layout and DOCX manuscript, asks the editor to confirm a supported source-to-Story/style mapping, and downloads a new editable IDML with those Story contents changed. The existing nine-section application and production handoff ZIP remain available. Structural validation is not native InDesign verification.

## Goals and constraints

- Place supported manuscript text in the intended active document Stories and preserve unrelated IDML package entry bytes.
- Keep original IDML and DOCX artifacts immutable; bind operations to project, hashes, plan version and explicit confirmation.
- Account for every manuscript block. Refuse complete composition if any required block is unsupported or unplaced.
- Reparse output, compare approved text and package entries, persist derivative and QC record, and expose them in the existing application.
- Use only synthetic/redistributable fixtures. Do not run or open Adobe InDesign.
- Stay on the pinned Bun/TypeScript/React/Express/XML/JSZip stack and preserve the existing nine-section UI.

## Approaches considered

1. **Handoff ZIP only:** already supported and preserves source evidence, but fails the required editable Story output.
2. **DOM parse and whole-Story serialization:** convenient, but can normalize namespaces, processing instructions, unknown nodes or metadata. Rejected for the editing boundary.
3. **Bounded lexical Story edit in the existing IDML package:** validate with the existing hardened ZIP/XML inspection, locate one exact active `Story Self`, permit only a documented subset of Story structures, replace its text nodes while retaining surrounding markup, rebuild with leading uncompressed `mimetype`, then independently reparse and byte-compare every untouched decompressed entry. Chosen because it meets the output requirement while minimizing rewrite surface; unsupported structures fail closed.

## Composition and content policy

The first complete vertical slice supports ordered DOCX paragraphs and safe plain text plus paragraph boundaries, tabs, and forced line breaks where represented and mapped to existing IDML paragraph/character styles. The current structured article projection does not expose run boundaries; the versioned fidelity ledger records that run evidence is unavailable and marks unsupported constructs so the composer can refuse rather than silently flatten unsupported formatting, revisions, tables, footnotes, links, or images. Style references must exist in the selected IDML. A single article maps to one confirmed, active, editable Story; duplicate target/source-block use and stale/foreign identities are rejected. The operation replaces the target Story's supported content while preserving Story identity, frame binding and threading.

## Application and persistence

Extend the current layout/planner flow with an accessible Turkish composer panel. Keep mutation behind same-origin project APIs, existing repository and artifact/job stores, and typed versioned contracts. Store the derivative as a new artifact with source hash, request digest, changed Story IDs, placement accounting, structural QC and `nativeLayoutVerified: false`. Expose a download for the actual `.idml` and for QC; retain the handoff ZIP as a distinct option. Persistence state is committed only after durable writes succeed.

## Validation

Unit tests cover lexical writer allow/deny cases, fidelity accounting, style and binding guards, archive MIME ordering and source preservation. Synthetic integration tests create a source IDML and DOCX, compose the derivative, independently inspect it, compare target and untouched parts, verify hashes and download/reopen persisted output. Negative tests cover orphan/hidden/master-only/ambiguous Stories, malformed or unsafe ZIP/XML, unsupported DOCX content, stale plan, wrong project/hash, duplicate placement, unconfirmed mapping and persistence failure. UI checks cover confirmation and refusal/success states. Structural success never implies measured fit or native rendering.

## Implementation calls

- One branch/worktree from verified remote `main`; no commits or pushes to `main` and no merge.
- Shared contracts, server route registration, top-level App integration, CI/test registration and final integration belong to the lead. Workers have exclusive files and must not revert other work.
- Narrow the complete-composition claim to the explicitly supported fidelity subset; show unsupported source constructs and block complete output when required content cannot be placed.
- A single integrated PR is the requested delivery; native verification is `NOT TESTED`.
