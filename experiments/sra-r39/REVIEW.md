# SRA R39 synthetic prototype review

Status: experiment only; no production endpoint, consumer migration, durable writer, or implementation acceptance claim. Initial checkpoint `387fedfea09e1c11dcc4ccd589e7b05db2d45c10` was preserved before all forward changes.

The six cycles below were serial self-review by one agent. They did not provide independent Builder/Critic separation or an independent final gate. Subsequent R40 work records new evidence below and does not rewrite the initial commit.

## Six cumulative Builder–Critic–Quality cycles

1. **Builder — contract shape.** Added a bounded continuation tuple (`projectId`, `planId`, `version`, cursor, limit), explicit scope/version binding, and reconstruction checks for completeness, duplicate identities, and large records.
2. **Critic — trust boundary.** Found that a plain SHA-256 embedded beside a cursor is recomputable and must not imply authenticity. **Quality — correction:** removed the digest. The cursor is an opaque encoding only, never an authorization credential; callers must independently bind its project, plan, and version and apply authorization outside this experiment.
3. **Builder — revision identity.** Added an incarnation plus monotonic process-local generation and plan version preconditions; modeled committed, failed, uncertain, and restore outcomes.
4. **Critic — durability boundary.** The prototype cannot establish an atomic relationship between generation/incarnation and persisted writes, and it has no restart persistence. **Quality — correction:** labeled transaction coupling as a required production property and kept generation process-local. Restore requires a changed incarnation to reject the demonstrated ABA token.
5. **Builder — access index.** Added project buckets, stable sorted IDs, bounded page size, and counters for selected records and serialized bytes.
6. **Critic — performance claim.** A synthetic Node run cannot establish deployed heap/RSS, median/p95, index maintenance cost, or datastore query plan. **Quality — disposition:** measurements are limited to deterministic operation counters and a single test fixture; no performance acceptance. The index has O(n) insertion shifts for a project bucket and requires a production data-structure comparison before adoption.

## Adversarial cases exercised

- Malformed and out-of-range cursor; wrong project, plan, and stale version binding.
- Missing expected records, duplicate IDs, malformed IDs, and a 1 MB synthetic record.
- Stale revision, cross-project plan mutation, invalid version increment, failed commit, uncertain commit, and restore ABA.
- Unrelated-project population, absent project, invalid cursor, bounded selected-page count.

## Evidence and residuals

`node --test tests/sra-r39/prototypes.test.mjs`: 3 tests, 3 passed. This uses Node 26.12.1 and built-in test runner; repository-supported Node/Bun toolchain and full package tests were not run. No Zod production schema, HTTP transport, authorization integration, persistence transaction, restart test, real datastore, heap/RSS sampling, or latency distribution is represented. Prototype measurements cannot pass the R39 production-design rubric.

## R40 forward evidence

- **Cycle 1:** Added strict Zod 4.6.7 summary, detail, cursor-claim and structured-error schemas. Detail payloads accept JSON values only and include a 1 MB Unicode/nested-record round trip test. Cursor binds project, resource, revision, query fingerprint and sort order. Test vectors explicitly show client-carried cursors are alterable; no authorization or integrity is inferred from encoding.
- **Cycle 2:** Compared client-asserted, server-authenticated (existing authority callback only; no key created), and server-maintained TTL state. A test signer is a shape harness, not cryptographic qualification. Restart loss and storage growth for server state remain unmeasured.
- **Cycles 3–4:** Added process-local uncertain-before/after reconciliation and transaction-bound shared-memory CAS simulations. Test confirms stale second writer rejection and restore ABA rejection. No disk transaction, restart, cross-process lock or real restore was executed.
- **Cycles 5–6:** Added scan, sorted project-bucket and per-read project-sort alternatives. `BENCHMARK.json` records 21 isolated Node 22.24.0 child runs; `BENCHMARK-NOTES.md` describes actual counters, timing, heap/RSS observations and limits.
- Canonical-runtime test: `npm exec --yes --package=node@22 -- node --test tests/sra-r39/prototypes.test.mjs` — 5/5 passed.
- Results support the expected reduction in unrelated-record visits for project-bucket reads, with higher measured setup and memory cost for the bucket in the largest fixture. This synthetic single-host run does not establish product limits or acceptance.

The six R40 follow-on cycles are also serial work by the same agent, so they are cumulative refinement but not independent review. No implementation score is assigned; production qualification is not met.
