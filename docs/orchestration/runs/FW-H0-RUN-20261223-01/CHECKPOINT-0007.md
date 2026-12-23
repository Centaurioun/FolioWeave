# Checkpoint 0007 — EXCHANGE-0012 Rulings and Parallel Frontier

Run: `FW-H0-RUN-20261223-01`
Directive: Co-Owner `EXCHANGE-0012`
Product baseline: `843dcdb4798126bd9f04c006ac994943386138be` / tree `7ed4b1e2d476e771062e96b17f4266901d6f7252`
Governance: proposed PR #73 commit `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f`

## Binding rulings recorded

- RUL-047: PR #74 checkpoint `be5abbebd38230ed7c9e689e4f25b6911d301846` publication accepted.
- RUL-048: PR #75 candidate `fe2414abc87986a4bc8181cb3f2075c4858901ec` is `REMEDIATION_REQUIRED`; it is not accepted.
- RUL-049: FW-0.3.2 corrective implementation remains released in a bounded scope. Preserve the existing candidate as an ancestor, use a successor commit, and do not force-push.
- RUL-050/051: the canonical checkout incident is an authority-boundary violation. Keep it open and contained; do not restore or change Git configuration because the previous remote value is unknown.
- RUL-052: every future Git mutation requires an explicit repository target, verified against the authorized repository and Git common directory.
- RUL-053: FW-5.3.1 evidence-first synthetic verification is released; no product implementation.
- RUL-054: FW-1.1.2 bounded read-only threat-model preflight is released; no product implementation or native InDesign operation.
- RUL-055: FW-4.4.2 remains read-only preparation behind its actual prerequisites.
- RUL-056: no integration, merge, main modification, or native host mutation is authorized.

## Product review and R1 disposition

The Co-Owner independently read all three files in PR #75 and withheld acceptance on two high-severity design findings plus two verification findings:

1. The test oracle's fixed exact set rejects legitimate future test additions (FW-REVIEW-001).
2. Runtime discovery depends on an old Git commit object being present (FW-REVIEW-002).
3. Missing tracked tests can be silently filtered; staged deletion must be distinguished from unexpected loss and from untracked additions (FW-REVIEW-003).
4. Duplicate, ignored, symlink, shallow-history, and no-Git behavior needs a deterministic contract (FW-REVIEW-004).

H0 preserved candidate `fe2414abc87986a4bc8181cb3f2075c4858901ec` and created a new clean direct GitHub clone for a normal successor on the same branch. H0 verified the clone's exact baseline/candidate ancestry, origin, branch, tree and clean status; the native Builder returned a matching second identity acknowledgment. Task-local write admission now covers only `package.json`, `scripts/run-unit-tests.ts`, and `tests/test-discovery-regression.test.ts`; synthetic fixtures may be temporary files outside the repository. The prior task clone root with staged deletions and its `.trail/.gitignore` remain untouched. No R1 source write, install, test, commit or push had occurred at checkpoint time.

PR #75's mutable description was sanitized to remove an absolute local executable path and now accurately states the Co-Owner remediation disposition. It remains open, Draft and unmerged at the original candidate. No force update or merge occurred.

The prior candidate-publication event in this append-only ledger contained an absolute executable path. H0 has not rewritten that historical event; a subsequent `sanitized-path-correction` event supersedes its display value. Checkpoint 0007 and mutable PR descriptions use only the repository-relative Bun command context.

## Parallel read-only / synthetic frontier

Native Builder B's targeted, read-only work used a clean exact-baseline source checkout. Trail queries were attempted first; the graph refresh was denied with `EACCES`, and no product files changed.

### FW-5.3.1 artifact audit

Static source inspection found `LocalArtifactStore.load()` creates `objects/report` and `putReport()` writes report objects. `audit()` scans the source and derivative directories for orphan filenames, then checks manifest entries—including reports—for missing/corrupt objects. This indicates that a report object with no manifest entry may not appear in the orphan list; this is a source-derived hypothesis, not a runtime reproduction. Existing tests cover source-object corruption and orphan behavior but do not show a report-object orphan case. No package dependencies were present, so no tests were installed or run.

Pinned catalog edges: FW-0.4.2 CONTRACT → FW-5.3.1 and FW-5.1.1 CONTRACT → FW-5.3.1. FW-0.4.2's exit is a versioned producer-consumer contract matrix plus compatibility fixtures; FW-5.1.1's exit is structural/native/visual/print taxonomy and severity policy. Both are proposed and not accepted. FW-5.3.1's exact exit calls for hash/provenance/reviewer records with tamper-negative tests. Next evidence should separately exercise missing/corrupt report objects, digest mismatch, report orphan, primary artifact loss and malformed manifest in synthetic isolated storage before any product fix is considered.

### FW-1.1.2 approval threat model

Static inspection found a paired local session based on a configured secret; the source comment limits it to proof of secret possession, not OS identity or biometrics. Approval routes bind a recorded actor and scope, but the store explicitly says it does not authenticate actors and that `actorId` is audit data. Verification is read-only and reports native mutation disabled; no approval-consume call site was found in the inspected baseline. Job idempotency and host-channel request/target checks exist separately. This does not establish an approval-to-durable-native-execution chain or separate human confirmation.

Pinned catalog edges: FW-1.1.1 HARD → FW-1.1.2 and FW-0.1.2 HARD → FW-1.1.1/FW-1.1.2; FW-0.4.2 CONTRACT → both FW-1.1.1 and FW-1.1.2. FW-0.1.2 is accepted; FW-1.1.1 and FW-0.4.2 remain proposed/unaccepted. The next receipt should map session identity, approval creation/verification/consumption, job identity and execution target; explicitly separate local pairing from human confirmation and address wrong actor/scope/Story, stale fingerprint/version, expiry, replay, ambiguous outcome and retry. No approval product code or native host operation was performed.

Both Builder B lanes were static-only; neither claims reproduced runtime behavior. No product writes or dependency installation occurred.

## Canonical checkout incident reconciliation

Read-only checks found the canonical checkout remains on the recorded `main` HEAD `1af2d370c1a67e3c92b360988269557c480e2490`, tree `89e7b441302e45e5d4945cfdf60ca7942f28bf90`, with the expected GitHub origin URL currently configured. The earlier Q10 record states that the pre-existing dirty inventory was preserved; the current status remains dirty. The published pre-incident record does not contain a path-by-path inventory or the previous origin URL, so neither a detailed inventory comparison nor prior remote value can be independently reconstructed from that durable record. Current local refs contain no FW-H0 task branch, and current worktree registrations show no FW-H0 task worktree. Existing registrations, including pre-existing prunable entries, were left untouched.

Disposition is `OPEN — CONTAINED — PRIOR_CONFIGURATION_UNVERIFIED`. H0 did not change the canonical remote, reset files, remove refs/worktrees, or otherwise mutate canonical Git state during reconciliation. Record the prior remote as `PRIOR_REMOTE_CONFIGURATION_UNKNOWN`.

## Next frontier

- BUILD: FW-0.3.2-R1 corrective successor, single product-source writer.
- VERIFY: independent Critic reserved for exact successor; Builder B has completed two static-only preflights.
- REPAIR: remediate FW-REVIEW-001–004 and reproduce each required negative case.
- INTEGRATE: no product integration or merge authority.
- Continue contract evidence for FW-0.4.2 as a potential shared prerequisite; do not invent contract versions or duplicate contract definitions in downstream tasks.
- Send material results to the Co-Owner as they close; next sequential exchange is EXCHANGE-0013.
