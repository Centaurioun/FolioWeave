# Print, Visual, PDF/UA, CMYK & Font EULA (`fsType`) Preflight Contract

**Run ID:** `FW-H0-RUN-20261223-01`  
**Work Items:** `FW-5.4.1`, `FW-5.4.2` (`FW-05-003`, `FW-05-004`, `FW-05-005`, `FW-08-003`)  
**Implementation:** `packages/renderer-contracts/src/offline-proof-bundle.ts` (`evaluatePrintVisualPreflight`)

## 1. Core Honesty Invariant

In environments without native PDF rendering/inspection binaries or licensed font binaries, FolioWeave **never fabricates a `PASS` result**.

Every preflight check evaluates to one of three explicit states:

| Status | Meaning |
| --- | --- |
| `PASS` | Required native binary/evidence is present and the measured value satisfies the threshold. |
| `FAIL` | Blocking defect detected (missing/insufficient bleed, unembedded or restricted `fsType` font, missing PDF/UA tags or alt-text, unverified CMYK/ICC profile when asserted print-ready, or low image DPI). |
| `NOT_TESTED` | Required native PDF or font binary / metadata is unavailable and the artifact is **not** asserted as print-ready. |

When `assertedPrintReady: true`, any unmeasured or unverified check escalates from `NOT_TESTED` to a blocking `FAIL`.

## 2. Preflight Checks

| Check ID | Scope | `FAIL` Conditions | `NOT_TESTED` Conditions |
| --- | --- | --- | --- |
| `bleed` | Trim/bleed box (`mm`, default min `3mm`) | Any side `< requiredBleedMm`, or missing when `assertedPrintReady: true`. | Missing measurement and `assertedPrintReady: false`. |
| `color-cmyk-icc` | Color space & ICC output intent | `colorSpace !== 'CMYK'`, `iccProfileVerified !== true`, missing `outputIntentProfile`, or unavailable binary when `assertedPrintReady: true`. | Native PDF binary unavailable and not asserted print-ready (unless explicitly RGB or `iccProfileVerified: false`). |
| `pdf-ua-tags` | PDF/UA structure tagging metadata | `pdfUaTagged === false`, or unavailable when `assertedPrintReady: true`. | Native PDF binary unavailable or tag state absent and `assertedPrintReady: false`. |
| `pdf-ua-alt-text` | Figure alternative text completeness | `altTextComplete === false`, `missingAltTextCount > 0`, or unavailable when `assertedPrintReady: true`. | Native PDF binary unavailable or alt-text state absent and `assertedPrintReady: false`. |
| `font-embedding-and-eula-fstype` | Font embedding, EULA status, OpenType OS/2 `fsType` | `embedded === false`, `(fsType & 0x0002) !== 0` (Restricted License embedding), `eulaVerified === false`, or incomplete metadata when `assertedPrintReady: true`. | Native font binaries unavailable or `fonts` / `fsType` / `eulaVerified` incomplete and `assertedPrintReady: false`. |
| `effective-image-resolution` | Minimum effective image DPI (default `300 DPI`) | `effectiveImageDpiMin < requiredImageDpiMin`, or unmeasured when `assertedPrintReady: true`. | Native PDF binary unavailable / unmeasured and `assertedPrintReady: false`. |

## 3. Verification Boundaries

- **Offline Structural Output (`approximate-structural-idml`):** Verified strictly for archive integrity, SHA-256 provenance, story/frame bindings, and package immutability (`nativeLayoutVerified: false`). Print/visual/PDF-UA/CMYK/font checks default to `NOT_TESTED`.
- **Source Proof PDF (`source-proof-pdf`):** Treated as user-provided input bytes, never as a FolioWeave-generated or print-verified render.
- **Native Verified Proof (`native-app-verified`):** Requires `rendererKind: 'native-indesign'`, `preflight.overallStatus === 'PASS'` (with real native PDF and font binaries), and an approved `HumanEditorialReviewRecord` bound to the exact artifact SHA-256.
