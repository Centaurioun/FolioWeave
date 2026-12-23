# Domain 07 — Evidence Log (`SWARM-AUDIT-01`)
> **Publication-candidate locator note:** This package contains documentation only; it does not include the pinned FolioWeave source tree or Audit Lab evidence files. Every `source/...` locator below is relative to the root of `Centaurioun/FolioWeave` at commit `843dcdb4798126bd9f04c006ac994943386138be`. That repository is private, so corresponding GitHub links require authenticated access and are not public citations. `evidence/...` and `<AUDIT_LAB>/...` locators refer to local-only campaign evidence that is not packaged here; evidence behind those locators cannot be independently reproduced from this Draft PR alone.


All evidence was collected via read-only inspection on `2026-12-23` against `Centaurioun/FolioWeave` commit `843dcdb4798126bd9f04c006ac994943386138be`. No FolioWeave builds, tests, scripts, or Adobe InDesign actions were executed.

| Source ID | Kind | Location | Observed Fact |
| :--- | :--- | :--- | :--- |
| `SRC-07-001` | `repository` | `source/server.ts` | `1,626` lines; `48` Express route/middleware registrations (`app.get/post/put/patch/delete/use`). |
| `SRC-07-002` | `repository` | `source/server.ts#L1-L62` | Directly imports repository, approval store, pairing, artifact store, local backup lease, native job store, IDML inspector/composer, native channel/discovery, issue composition, AI consent, story flow, Vite, and multer. |
| `SRC-07-003` | `repository` | `source/packages/` | 10 directories: `ai-provider`, `contracts`, `design-dna`, `docx-core`, `fixtures`, `idml-core`, `issue-planner`, `native-bridge`, `renderer-contracts`, `story-flow`. |
| `SRC-07-004` | `repository` | `source/packages/*/package.json` | Only `design-dna/package.json` and `story-flow/package.json` exist (2 of 10 packages). |
| `SRC-07-005` | `repository` | `source/packages/`, `source/src/server/`, `source/src/components/`, `source/tools/native-inspector/` | `35,889` total lines across inspected `.ts/.tsx/.js/.jsx/.mjs/.json` files. Largest: `packages/contracts/src/index.ts` (2,842), `packages/idml-core/src/index.ts` (1,505), `extendscript/folioweave-host-runtime.jsx` (1,133), `packages/docx-core/src/index.ts` (1,128), `packages/fixtures/src/index.ts` (977), `LayoutWorkspaceView.tsx` (923), `IssuePlannerView.tsx` (876), `repository.ts` (848), `DesignDnaAndQualityViews.tsx` (778), `IdmlInspectorView.tsx` (706). |
| `SRC-07-006` | `repository` | `source/tools/native-inspector/` | 5 UXP plugin bundles (`a4-read-only-candidate`, `channel-candidate`, `discovery-candidate`, `pilot`, `synthetic-fixture-creator`) plus 4 CLI scripts (`activate-synthetic-pilot.ts`, `prepare-synthetic-pilot.ts`, `run-goal-a-task-02.ts`, `run-native-publishing-engine.ts`). |
| `SRC-07-007` | `repository` | `source/tools/native-inspector/*/main.js`, `extendscript/folioweave-host-runtime.jsx` | `main.js` line counts: `194`, `160`, `59`, `61`, `157`; ExtendScript runtime: `1,133` lines (total `1,764` lines). |
| `SRC-07-008` | `repository` | `source/docs/` | `114` files under `source/docs/` (plus `109` files under `source/tests/`). |

## Per-Package Line Totals

- `native-bridge`: 5,017
- `docx-core`: 4,089
- `issue-planner`: 3,832
- `contracts`: 2,842
- `idml-core`: 2,394
- `design-dna`: 1,755
- `renderer-contracts`: 1,337
- `fixtures`: 977
- `story-flow`: 630
- `ai-provider`: 159

## Reproducible Read-Only Verification Commands

Run from `<SOURCE_ROOT>` (read-only; no builds, tests, or mutations):

```sh
wc -l server.ts
grep -cE 'app\.(get|post|put|patch|delete|use)' server.ts
find packages -maxdepth 2 -name package.json | sort
find docs -type f | wc -l
find tests -type f | wc -l
find packages src/server src/components tools/native-inspector -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.js' -o -name '*.jsx' -o -name '*.mjs' -o -name '*.json' \) -print0 | xargs -0 wc -l | tail -n 1
wc -l tools/native-inspector/*/main.js tools/native-inspector/extendscript/folioweave-host-runtime.jsx
```
