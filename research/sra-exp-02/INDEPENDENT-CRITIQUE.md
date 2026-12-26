# EXP-02 independent critique record

Campaign: `FW-STITCH-PR-PORTFOLIO-01`
Ruling: `FW-STITCH-R45`
Candidate: synthetic model in this directory, preserved on current main `84a7a97ae5b6a61de5a53496fd80bd6f83e9bc33`.

## Review sequence and corrections

The independent reviewer examined the working-tree model read-only. The first review found that an uncertain operation A could be superseded by committed operation B before A was reconciled. Because the model only remembered the latest operation, it could incorrectly return `NOT_PUBLISHED` for A. The model now stores publication receipts and reports `COMMITTED_THEN_SUPERSEDED`; a regression test exercises the A→B interleaving.

The reviewer also found three additional counterexamples: a successful operation ID could be reused; concurrent first initialization was not serialized; and a caller-supplied non-string operation ID could be persisted, reported as committed, and make the next read fail validation. The model now locks initialization, rejects reused and invalid IDs before publication, and tests concurrent initialization plus `null`, numeric, object, and blank IDs. A lock setup failure after successful exclusive creation also leaked a stale lock; setup now closes the descriptor and removes only the lock created by that call.

The final review found that uncertain derived-index repair also needed a receipt because the repair publishes a new manifest and can raise an uncertain post-rename outcome. Repair now records an operation receipt without advancing the resource generation, and an injected post-rename failure test reconciles that receipt.

After these changes, the independent reviewer reported no remaining blocking counterexample in the reviewed model paths. The reviewer did not run tests. The author ran `node --test research/sra-exp-02/writer-model.test.mjs`: 14 passed, 0 failed. `git diff --check` passed.

## Review boundary

The independent review covers model logic and the listed adversarial paths. It does not establish production repository correctness, cross-host or network-filesystem lock behavior, process-kill or power-loss durability, bounded receipt retention, performance, real document handling, restore safety, or deployment compatibility. The reviewer explicitly identified unbounded receipt history as an unresolved production-design requirement. No production migration or user-data operation was performed or authorized.
