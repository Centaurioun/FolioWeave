# Candidate 02 — InDesign Audit MCP (Rusanivsky)

**Source:** https://github.com/rusanivsky/indesign-audit-mcp  
**Reviewed commit:** `1e40747860b56923212c3b9f10a87322301bafed` (2026-08-31)  
**License:** MIT; copyright and additional license files require normal notice review.  
**Environment:** macOS + Adobe InDesign 2026 + Node 24+ as stated in README.  
**Decision:** **ADOPT THE COVERAGE-AWARE AUDIT SCHEMA AND SELECTED READ-ONLY MEASUREMENTS; CONSIDER LATER NATIVE CHECKS AS AN OPTIONAL BACKEND.**

## Distinctive contribution

This is **not** simply another MCP bridge. It distinguishes measured, skipped, disabled and inapplicable checks, exposes live measurements and makes the human designer the adjudicator. FolioWeave currently shows structural validations but cannot test actual font substitutions/overset/prepress coverage; this audit design is the strongest template for reliable native quality states.

## Source evidence

- [README](https://github.com/rusanivsky/indesign-audit-mcp/blob/1e40747860b56923212c3b9f10a87322301bafed/README.md): 24 live tools, read/audit/write separation, `caveat`/`skipped`/`notMeasured`/`notCompared`/`rulesDisabled` fields, measured source claims.
- [SECURITY.md](https://github.com/rusanivsky/indesign-audit-mcp/blob/1e40747860b56923212c3b9f10a87322301bafed/SECURITY.md): trust boundary, arbitrary `indesign_run_jsx` intentionally not protected by full safety envelope.
- [Measured preflight facts](https://github.com/rusanivsky/indesign-audit-mcp/blob/1e40747860b56923212c3b9f10a87322301bafed/docs/measured-facts-preflight.md): preflight option coverage tests.
- [Measured geometry](https://github.com/rusanivsky/indesign-audit-mcp/blob/1e40747860b56923212c3b9f10a87322301bafed/docs/measured-facts-scaled-frames.md): visual/scaled bounds.
- [Unit privacy gate](https://github.com/rusanivsky/indesign-audit-mcp/blob/1e40747860b56923212c3b9f10a87322301bafed/tests/unit/privacy-gate.test.ts): enforce example-data hygiene.

## What to adopt

| Subsystem | FolioWeave delta | Suggested reuse mode |
|---|---|---|
| Audit coverage grammar | `NativeAuditResult` with `checksRequested, checked, skipped, notMeasured, disabled, reason` | **Implement in own contracts** |
| Preflight transparency | Do not label “0 warnings” press-ready if profile disables image-resolution checks | **Hard gate / measured check** |
| Ink/CMYK/bleed and resolution checks | Meaningful press QA beyond structural XML | **Optional native plugin/adapter** |
| Backup / undo group / text-before-write verification | Trust envelope on derived files | **Adapt mechanism**, strengthen authorization |
| Page rendering and live geometry | FolioWeave proof pipeline | **Read-only adapter candidate** |
| Report HTML / CLI | Audit trail for designer | **UI/report inspiration** |

## Reasons not to integrate wholesale

- Domain specialization: many typography/bibliography rules were developed for Ukrainian/English books, not a Turkish literary magazine. Applying Ukrainian, Chicago or Oxford orthography to Turkish editorial copy would be actively dangerous. Disable those by default.
- Availability: prototype `0.1.0` (README), not a general released, multi-user service; the author's measured real-book cases are valuable but not a FolioWeave validation.
- Platform/version restrictions may be narrower than Nutria. Avoid two independent native bridges issuing concurrent writes.
- [SECURITY.md](https://github.com/rusanivsky/indesign-audit-mcp/blob/1e40747860b56923212c3b9f10a87322301bafed/SECURITY.md) explicitly exempts raw JSX execution from backup/document/text protections; **do not expose this tool** to unreviewed agent requests.

## Proposed integration

Create separate `AuditProvider` contract independent of `RendererAdapter`:
`auditNativeDocument({docSha,profileId,requestedChecks}) → {checks:[{id,status,coverage,findings,notMeasuredReason}],blockingFindings,proofRef}`.
Never let an audit write to the source. Consider implementing the audit metrics inside the *same* single native worker that runs Nutria-selected commands, borrowing these design patterns rather than running two competing persistent connections.

## Pilot and pass/fail

- Test known overset, missing font, nonlinked image, 72-dpi image, bleed issue and disabled profile rule on an **authorized test duplicate**.
- Every negative and disabled check must be distinguishable from `pass`. Confirm count of active preflight rules and profile identity.
- Run read-only twice; file SHA/time and InDesign modified flag must not change.
- Confirm Turkish-specific typography checks are not mistakenly enabled.
- Compare findings with a human InDesign operator, record false positives and report scope.

**Take:** audit coverage model, print diagnostics, optional native reads.  
**Not take:** language-specific copy rewriting, unrestricted raw script, dual-agent concurrent edits.  
**Status:** **HIGH-PRIORITY QUALITY ARCHITECTURE**, moderate-priority code integration.
