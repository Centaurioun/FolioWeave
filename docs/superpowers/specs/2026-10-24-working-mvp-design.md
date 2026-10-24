# FolioWeave Studio Working MVP Design

## Intent

Turn the existing Turkish editorial workbench and its parsers into one local workflow: create/select a project, import IDML and DOCX source files, inspect parsed structure and source content, review design recommendations, plan an issue, bind articles to active Stories, review a structural preview, and download an inspectable production package. Keep user source bytes immutable and available after restart.

## Goals

- Persist projects, source bytes and hashes, parser reports, article ledgers, profiles, plans, and generated artifacts on the local machine.
- Reuse the existing nine sections and components rather than replacing the application.
- Make design recommendations point to source evidence and preserve heuristic/approximate labels.
- Save and reload Story bindings and show active frames in the layout preview.
- Generate a deterministic derivative package containing untouched source layout/manuscript bytes, a versioned issue plan, ordered content ledgers, provenance, warnings, and SHA-256.
- Keep the app loopback-only and protect browser mutation endpoints from cross-origin requests.
- Keep native mutation, InDesign rendering, and native proof promotion unavailable.

## Non-goals

- Editing IDML Story XML or replacing editorial prose.
- Producing an InDesign-rendered PDF or claiming native-app verification.
- Hosted storage, multi-user identity, cloud AI by default, or third-party source integration.
- Replacing the existing UI or adding a new framework/dependency.

## Approaches considered

1. Continue adding isolated readiness gates. Rejected because the owner has explicitly changed priorities to product workflow.
2. Build a fresh prototype alongside the app. Rejected because it would duplicate the existing nine-section design and parsers.
3. Extend the current app, repository, durable artifact store, parsers, and issue-plan contracts. Selected because it produces one connected workflow and reuses existing safety controls.

## Architecture

- The repository keeps its current synchronous read APIs and persists a schema-versioned state snapshot plus immutable source blobs under the configured local data root. Atomic replacement and hash verification are required; corrupt or unsupported state fails closed.
- Existing IDML/DOCX parsers remain authoritative. Structural geometry previews use parsed frame/page coordinates and remain labeled `approximate-structural-idml`.
- Issue plan bindings continue to name an IDML file and Story. A human-visible confirmation state distinguishes a selected candidate from a confirmed association; validation still rejects orphan, master-only, hidden, unsupported, or foreign-project targets.
- Production generation runs locally as a deterministic structural job. Its ZIP derivative carries exact original IDML/DOCX bytes, issue-plan JSON, source-ordered extracted content ledgers, binding/frame map, warning list, and a manifest with source/output hashes and `validationStatus: structural`.
- Derivatives are stored by the existing local artifact store and downloaded by artifact ID after hash verification.
- Mutation APIs accept same-origin loopback browser requests and reject cross-origin Origin/Fetch-Metadata claims. API calls without browser origin metadata remain available for local CLI/test clients.
- AI recommendations remain opt-in. Every recommendation includes evidence from parsed articles/archetypes and requires editorial/design review.

## Constraints and success evidence

Root `AGENTS.md` is authoritative. Original uploads are immutable. Native and source-proof labels cannot be promoted by browser code. Existing local artifact/job stores and ignored local data directories are reused. Success is measured by a connected API/UI journey, restart persistence, focused regression tests, full lint/build/test results where dependencies are already available, and a reviewed PR #14 diff. PR #14 must remain open and unmerged.

## Implementation calls

- Use existing `FOLIOWEAVE_DATA_DIR`, defaulting to `~/.local/share/folioweave`.
- Generate an inspectable ZIP package rather than a fabricated rendered page.
- Keep edits limited to the existing PR #14 branch and its local-only private data root.
- Mark any unavailable test toolchain honestly; do not install dependencies just to make verification pass.
