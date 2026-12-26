# SRA R39 synthetic prototype review

Status: experiment only; no production endpoint, consumer migration, durable writer, or acceptance claim.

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
