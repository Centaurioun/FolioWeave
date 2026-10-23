# Source Ledger, Licensing and Verification Boundaries

**Date:** 2026-10-23 | **Review style:** Static, pinned code/document reading + GitHub repository metadata; one targeted fresh public web verification for niche/current source context. We did not install/run third-party repositories or Adobe InDesign.

## 1. Pin every upstream candidate before testing or vendoring

| Candidate | Canonical full GitHub address | Inspected default-branch commit | Declared license at inspection | Confidence |
|---|---|---|---|---|
| Nutria InDesign MCP | https://github.com/nutriandrea/adobe-indesign-mcp | `26b01ad2876cfa00e2cfc88dad575a6c2ef95a78` | MIT, read LICENSE | high |
| Rusanivsky Audit MCP | https://github.com/rusanivsky/indesign-audit-mcp | `1e40747860b56923212c3b9f10a87322301bafed` | MIT, read LICENSE | high |
| mjbooth IDML | https://github.com/mjbooth/idml-automation | `15fc723b89547d8426b6470bebb87ad806fdf749` | **No license found** | no direct reuse |
| MoebiusSt DOM/Exec | https://github.com/MoebiusSt/indesign-scripting-mcp | `0fa3ac4d71161430a81076502958970c8ec1783c` | MIT, read LICENSE | high |
| Zach Shallbetter Adobe MCP | https://github.com/zachshallbetter/adobe-mcp | `44b5b505d1518a2e42ed22cd6bc2ba0d4c621931` | MIT, read packages/indesign/LICENSE | high |
| lucdesign InDesign MCP | https://github.com/lucdesign/indesign-mcp-server | `3e3f367634ff761455dcce06222b6e581fd8b7b3` | MIT, read LICENSE | high |
| ajfonthemove InDesign MCP | https://github.com/ajfonthemove/indesign-mcp | `a7221442ce16c8bf1fa910174f1cfce06af766b7` | **No license found** | no direct reuse |
| danpinho scripts | https://github.com/danpinho/design-production-scripts | `25a9d3260716825ed55cb779fd8fa7654e9982ad` | **No license found** | no direct reuse |
| HURIDOCS PDF analysis | https://github.com/huridocs/pdf-document-layout-analysis | `aa4e87658fec7b7a3b81bba4a36df67c386b5a5b` | Apache-2.0 repository; weights/dependencies TBD | conditional |
| DocLayout-YOLO | https://github.com/opendatalab/DocLayout-YOLO | `32a8ec276b3d79bf40561c4bc4b8e21ef32ac6fd` | AGPL-3.0 repository; weights TBD | conditional |
| idmlkit | https://github.com/jimprivate/idmlkit | `0d781d445498e7e4ccd2ab178435a75bdf7c66ea` | MIT | high |
| DesignCraft | https://github.com/storytold/designcraft | `2e36dcf909627c8f0e5662fe6b4825b1c1c24420` | MIT OR Apache-2.0 | high |

For each reference, prefer `https://github.com/<owner>/<repo>/blob/<sha>/<path>` to a mutable `main` link. A GitHub metadata `pushed_at` is not an authoritative `main` commit timestamp and should not be used to claim a branch changed.

## 2. Source-versus-claim guardrails

### Code-level observations

- Nutria's [`RecipeHandler.ts`](https://github.com/nutriandrea/adobe-indesign-mcp/blob/26b01ad2876cfa00e2cfc88dad575a6c2ef95a78/src/handlers/RecipeHandler.ts) includes `recipe_flowTextStory` with `maxPages` and `recipe_exportPreset`.
- Nutria [`ExpressBridgeServer.ts`](https://github.com/nutriandrea/adobe-indesign-mcp/blob/26b01ad2876cfa00e2cfc88dad575a6c2ef95a78/src/bridge/ExpressBridgeServer.ts) authenticates **conditionally** when `options.token` has a value and accepts generic `/execute` script payload.
- Nutria [`documentTarget.ts`](https://github.com/nutriandrea/adobe-indesign-mcp/blob/26b01ad2876cfa00e2cfc88dad575a6c2ef95a78/src/bridge/documentTarget.ts) falls back to `null`/front doc for malformed target.
- Nutria [`import-word.md`](https://github.com/nutriandrea/adobe-indesign-mcp/blob/26b01ad2876cfa00e2cfc88dad575a6c2ef95a78/.opencode/skills/import-word.md) offers sample assignment to **all** document paragraphs; not safe Word-style mapping code.
- Nutria [`style-extractor.md`](https://github.com/nutriandrea/adobe-indesign-mcp/blob/26b01ad2876cfa00e2cfc88dad575a6c2ef95a78/.opencode/skills/style-extractor.md) is an agent workflow, not a demonstrated trained publication designer.
- Rusanivsky [`SECURITY.md`](https://github.com/rusanivsky/indesign-audit-mcp/blob/1e40747860b56923212c3b9f10a87322301bafed/SECURITY.md) exempts arbitrary JSX from its main write envelope.
- mjbooth's [`transformEngine.js`](https://github.com/mjbooth/idml-automation/blob/15fc723b89547d8426b6470bebb87ad806fdf749/src/lib/parser/transformEngine.js) composes transforms; malformed input uses identity fallback.
- Zach [`packages/indesign/README.md`](https://github.com/zachshallbetter/adobe-mcp/blob/44b5b505d1518a2e42ed22cd6bc2ba0d4c621931/packages/indesign/README.md) and [`package.json`](https://github.com/zachshallbetter/adobe-mcp/blob/44b5b505d1518a2e42ed22cd6bc2ba0d4c621931/packages/indesign/package.json) have differing tool-count descriptions (423 vs 135+); actual tool inventory should govern selection.
- lucdesign [`index.js`](https://github.com/lucdesign/indesign-mcp-server/blob/3e3f367634ff761455dcce06222b6e581fd8b7b3/index.js) allows `os.homedir()`; caller `confirmDestructive` is not a stored authorization event.
- ajfonthemove [`src/bridge.ts`](https://github.com/ajfonthemove/indesign-mcp/blob/a7221442ce16c8bf1fa910174f1cfce06af766b7/src/bridge.ts) executes arbitrary JSX via temporary files and platform scripting.
- HURIDOCS [`pyproject.toml`](https://github.com/huridocs/pdf-document-layout-analysis/blob/aa4e87658fec7b7a3b81bba4a36df67c386b5a5b/pyproject.toml) lists Python/ML dependencies and pinned versions.
- DocLayout-YOLO [`pyproject.toml`](https://github.com/opendatalab/DocLayout-YOLO/blob/32a8ec276b3d79bf40561c4bc4b8e21ef32ac6fd/pyproject.toml) declares AGPL.

### Maintainer claims, not independently benchmarked

- Nutria tool count and automated test totals; live version support.
- Audit MCP's measured books and preflight coverage.
- idmlkit byte-level structural preservation and real export compatibility.
- DesignCraft's own text composer/export fidelity and readiness.
- HURIDOCS / DocLayout model accuracy on magazine pages.
- Any third-party runtime safety statements.

Every candidate must pass separate FolioWeave authorized corpus tests before a production compatibility claim.

## 3. FolioWeave-specific source baseline

- [main code](https://github.com/Centaurioun/FolioWeave/tree/2cc7a4310b423a43cf208dbba2dd69a55dec2259), [AGENTS.md](https://github.com/Centaurioun/FolioWeave/blob/2cc7a4310b423a43cf208dbba2dd69a55dec2259/AGENTS.md)
- [Native adapter stub](https://github.com/Centaurioun/FolioWeave/blob/2cc7a4310b423a43cf208dbba2dd69a55dec2259/packages/renderer-contracts/src/index.ts)
- [Contracts](https://github.com/Centaurioun/FolioWeave/blob/2cc7a4310b423a43cf208dbba2dd69a55dec2259/packages/contracts/src/index.ts)
- [IDML inspector](https://github.com/Centaurioun/FolioWeave/blob/2cc7a4310b423a43cf208dbba2dd69a55dec2259/packages/idml-core/src/index.ts)
- [DOCX parser](https://github.com/Centaurioun/FolioWeave/blob/2cc7a4310b423a43cf208dbba2dd69a55dec2259/packages/docx-core/src/index.ts)
- [Prior research PR #1](https://github.com/Centaurioun/FolioWeave/pull/1), **still open/unmerged when checked**. This new package is a distinct branch off current `main`; it references the prior report without editing or overwriting that branch.
- [Existing red CI run](https://github.com/Centaurioun/FolioWeave/actions/runs/39959875307); this research does not fix CI.

## 4. Licensing protocol

Read direct project LICENSE at **pinned commit**; check that actual runtime packages and model weights/assets share or differ from repo license. MIT/Apache-2.0 require preservation of notices. AGPL-3.0 triggers special network/deployment and derivative obligations; consult legal counsel before integration. When no license is found, treat direct code use as **not authorized without express permission**, even for intended private use. “Learning the API/algorithmic idea and independently coding it” is not the same as copying an implementation verbatim.

Before adding any dependency: software bill of materials, transitive licenses, CVE/security review, pin version and checksum, provide unit tests and privacy boundaries. Do not copy licensed font files or unpublished manuscripts into public fixtures.

## 5. Review limitations and unresolved facts

- No independent `npm test` or Python tests run on third-party source; badges were not trusted as verification.
- No real magazine IDML/INDD/DOCX or PDF proofs available to this review.
- The exact local macOS/InDesign version and package licensing is unknown.
- Local worker security under AI Studio cloud deployment is **not** specified/implemented; avoid exposing an unprotected gateway.
- No complete benchmark of reference applications: conclusions are **screening decisions**, not production product certification.
- GitHub review metadata is a snapshot as of 2026-10-23.

## 6. Official documentation context

- [Adobe InDesign UXP](https://developer.adobe.com/indesign/uxp/)
- [Adobe UXP Story object / overflows](https://developer.adobe.com/indesign/uxp/dom/api/s/story/)
- [MCP specifications](https://modelcontextprotocol.io/specification)
- [GitHub licensing reference](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/licensing-a-repository)

The former “zachshallbetter/indesign-mcp-server” name is replaced by [`zachshallbetter/adobe-mcp`](https://github.com/zachshallbetter/adobe-mcp); current package `adobe-mcp-indesign`.

**No runtime authorization, installation, copying or merging is implied by this research dossier.**
