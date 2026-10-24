# G1 First Live Communication Pilot — Owner Authorization Packet

**Disposition:** synthetic preparation may be exercised locally. A live InDesign communication is **NOT TESTED / NOT AUTHORIZED**. Do not install or load the candidate, launch InDesign, open a document in Adobe, or send a real host request until the owner signs the exact authorization section below and the compatibility blocker is resolved.

## Scope and boundaries

The proposed pilot is one UXP user-clicked report of exactly one already-open synthetic disposable IDML document to the existing FolioWeave Express app at `http://127.0.0.1:3000/api/native-channel/report`. The Express server uses its existing numeric loopback listener. A paired owner issues a one-use ticket for one successful synthetic readiness job, exact materialization/path, source/derivative hashes, issue-plan digest, candidate source digest, and exact InDesign/UXP version strings. Ticket lifetime is at most 60 seconds.

The candidate reads only `app.documents.length`; when exactly one document exists it reads that document's `id`, `fullName`, `filePath`, `saved`, and `modified`, plus `host.name`, `host.version`, and `versions.uxp`. It performs one fixed HTTP POST only after the user presses **Send one report**. There is no automatic retry. It does not select a frontmost document, extract content, mutate, save, export, run arbitrary code, or issue native commands. Server responses remain untrusted; native inspection, native proof, and mutation remain false.

## Verified facts and values requiring measurement

| Item | Current evidence |
|---|---|
| Repository baseline | `bc31b0495729ffee004df045fca9ede183deea4d` (`origin/main` at task start) |
| Approved machine | `NOT_MEASURED — owner must identify exact Mac and OS build` |
| Installed licensed InDesign version | `NOT_MEASURED — owner must inspect the actual installed app` |
| UXP runtime version | `NOT_MEASURED — owner must inspect the actual installed runtime` |
| Fixture project/job/path and source/derivative SHA-256 | `NOT_MEASURED — generated only by the synthetic preparation procedure below` |
| Network destination | `http://127.0.0.1:3000` only; existing FolioWeave loopback listener |
| Candidate minimum | Manifest declares InDesign `18.5.0`; synthetic server rejects below InDesign `18.5.0` or UXP `7.1.0` |
| Candidate SHA-256 | See immutable package inventory below; re-run the command and compare before any future authorization |
| Actual Adobe communication | `NOT TESTED` |

The candidate's source digest does not identify a signed or installed package and does not prove which code UXP executes. A reported path does not prove the bytes InDesign parsed. A matching Origin, ticket, host version, or document ID does not authenticate Adobe process identity. Before/after hashes cannot independently close the host-open TOCTOU gap.

## Candidate inventory (measured from this worktree)

Exactly these three plugin files are in scope:

| File | SHA-256 |
|---|---|
| `tools/native-inspector/channel-candidate/manifest.json` | `bc25e69135df1ceabd57d19db7220721f9b57d9975cd98b506e60a52078fd8f6` |
| `tools/native-inspector/channel-candidate/index.html` | `768cd7b0ef96a9f15b30ac832550f5d05e7d97649dabad71f7238d9dc3fb3dce` |
| `tools/native-inspector/channel-candidate/main.js` | `69540637581e471e365d8d4a8d4edca69e7b32b78f553d2c2c3d61324de3aeea` |

Verify without installing or executing the plugin:

```sh
cd /Users/yusuf/Repos/FolioWeave
shasum -a 256 tools/native-inspector/channel-candidate/manifest.json \
  tools/native-inspector/channel-candidate/index.html \
  tools/native-inspector/channel-candidate/main.js
```

The manifest is UXP v5, InDesign host `ID`, minimum `18.5.0`, one panel entrypoint, and one network permission: `http://127.0.0.1:3000`. No other network destination is declared. Do not treat these source hashes as a signature or proof of loaded package identity.

## Compatibility gate

The Adobe InDesign UXP network recipe and manifest documentation describe UXP networking, manifest permissions, and plugin entrypoints. The reviewed documents do **not** establish that the exact port-qualified loopback permission works for this InDesign release, nor the actual request Origin/CORS behavior. Adobe's InDesign network recipe and general UXP guidance differ on insecure HTTP behavior on macOS. This is an unresolved compatibility blocker. Do not add wildcard CORS, broaden host permissions, change the endpoint, or claim compatibility. The first future authorized test would need to verify this exact configuration and stop if it fails.

Official references: [InDesign UXP network recipe](https://developer.adobe.com/indesign/uxp/resources/recipes/network/), [InDesign UXP manifest](https://developer.adobe.com/indesign/uxp/plugins/concepts/manifest/), [InDesign UXP entrypoints](https://developer.adobe.com/uxp/guides/explanation/concepts/entrypoints/).

## Prerequisites before any live pilot

- Owner identifies the exact Mac, macOS build, licensed InDesign install, and UXP runtime; records measured versions.
- Only the licensed operator uses the machine. This design does not defend against a malicious process running as the same OS user, local process injection, or administrator compromise.
- Use Bun `1.4.0`, the repository's locked dependencies, Node runtime, and `shasum` only for the local synthetic workflow. No UXP Developer Tool or other third-party software is authorized by this packet.
- Resolve the Adobe loopback/HTTP/CORS compatibility blocker in a separately authorized controlled check.
- Do not use a real issue, manuscript, image, font, or publication file.

## Synthetic disposable derivative preparation

This is the only workflow currently authorized by this goal. It uses the already-running FolioWeave app at the exact numeric loopback URL, creates a new synthetic project, requests only the fixed `minimal-valid.idml` fixture, pairs through the existing configured local secret, runs one synthetic readiness job, and stores private evidence under ignored `.local`.

1. Verify the checkout and cleanly review the current branch. Confirm `.local/` is ignored (`git check-ignore -v .local/artifacts/g1-live-pilot`).
2. Start the ordinary FolioWeave app manually using its normal development command. It must use the existing loopback listener on port 3000. Do not start another listener.
3. In a private shell, make `FOLIOWEAVE_LOCAL_PAIRING_SECRET` available to the CLI process from the already configured local secret store. Do not put the value in command history, logs, screenshots, ticket, or evidence.
4. Run `bun run pilot:prepare`. The command refuses non-numeric loopback/alternate ports, uses a fixed synthetic fixture key, does not accept a source path, makes one readiness request, and does not retry ambiguous results.
5. Record the generated `synthetic-pilot-evidence.json` path and the measured project/file/plan/job IDs, source and derivative SHA-256, exact materialization path, size/device/inode/link count, and synthetic worker receipt. The classification is `synthetic-structural-idml-not-native-validated`.
6. Check source bytes remain immutable and re-run `shasum -a 256` on the three candidate files. Preserve the evidence directory; do not open the IDML in Adobe during this goal.

No derivative path or hash is known in advance. The CLI's evidence is local synthetic preparation evidence, not Adobe-openability or native proof.

## Future one-shot activation and operator sequence

Only after compatibility is resolved and the owner signs the authorization below:

1. Confirm approved Mac, OS build, licensed InDesign installation, and observed host/UXP versions equal the signed values.
2. Recompute and compare all three candidate hashes. If any mismatch, stop.
3. Confirm the synthetic evidence manifest, source and derivative hashes, materialization identity/path, issue-plan identity/digest, and source immutability. If any field differs or is unknown, stop.
4. Confirm there is no other open document. Manually open only the exact approved disposable derivative by its exact path. If it fails to open, any other document is present, the file is unsaved/modified, or its exact path differs, stop. Never substitute a frontmost document, same-basename file, source file, or another path.
5. With the exact approved version values and owner confirmation, use the existing local pairing secret in a private environment and run `bun run pilot:activate -- --evidence <manifest> --ticket-out <fresh-private-file> --indesign-version <exact-version> --uxp-version <exact-version> --confirm I_AUTHORIZE_ONE_READ_ONLY_REPORT`.
6. The command requires an exact typed confirmation, pairs to `127.0.0.1`, requests a one-job ticket once, and stores the bearer ticket only in a new mode-0600 file below `.local/artifacts/g1-live-pilot/`. Never paste the pairing secret into UXP. If activation response or ticket persistence is uncertain, do not rerun; inspect owner-only session status and reconcile manually.
7. Manually load only the reviewed candidate through a separately approved supported workflow. Paste the one-use ticket and click **Send one report** once.
8. Record panel result, HTTP status, owner-only durable status (`response-received`, `refused`, `expired`, `revoked`, or `reconciliation-required`), exact reported host/UXP versions and document identity fields, and timestamps. Treat all plugin-reported fields as untrusted claims.
9. Immediately compare source and derivative hashes and record the result. Stop on unexpected status, path, version, multiple documents, unsaved/modified flags, timeout, disconnect, process exit, restart, or any ambiguity.

Allowed network interaction is one UXP-initiated `POST` to `http://127.0.0.1:3000/api/native-channel/report`. Owner pairing/activation/status/revocation use the existing local FolioWeave routes. The application pairing secret is never sent to UXP. No automatic retry is permitted.

## Timeout, unknown outcome, revocation, and cleanup

On timeout, connection failure, server restart, panel reload, process exit, malformed/partial response, journal error, or any unknown result: do not resend the ticket or create a replacement ticket for that readiness job. Close the panel, preserve ticket/evidence and server journal, query status using the paired owner route, and have the owner manually reconcile. If uncertain, retain the derivative and all evidence. Revoke any still-unused ticket with the paired owner route. Shut down the existing app normally. Cleanup is permitted only after a durable terminal job/session state and separate confirmation that evidence has been archived; never delete the immutable source or uncertain derivative.

Child worker exit is OS-observed evidence about that synthetic child only; it is not proof that an InDesign GUI process ended. This pilot makes no claim otherwise.

## Evidence categories and privacy

1. **Synthetic channel success:** synthetic client submitted a valid bounded report.
2. **Owner-observed UXP communication:** owner observed a report from a running UXP panel (future only).
3. **Authenticated local session report:** one-use credential and exact request scope matched.
4. **Host-correlated native observation:** independently correlated to the intended InDesign host/document (not established by this candidate).
5. **Accepted native inspection proof:** separate provenance/completeness gate (not in scope).

Categories 1–3 never promote to 4–5. Do not capture editorial content; the candidate is limited to identity/state fields. Keep ticket, pairing secret, cookie, local evidence, and logs private. Never attach them to GitHub or a public issue.

## Exact owner authorization still required

**No live action is authorized by the current goal.** Before a future single test, the owner must explicitly approve this complete bounded tuple:

- Exact machine identifier and macOS build: `________________`
- Licensed InDesign version: `________________`
- UXP runtime version: `________________`
- Candidate files and the three SHA-256 values in this packet, reconfirmed at test time: `________________`
- Synthetic derivative exact absolute path and SHA-256, generated and measured by `pilot:prepare`: `________________`
- Exact action: one user-clicked, one-way read-only report of exactly one saved, unmodified open document's identity/state fields to `http://127.0.0.1:3000/api/native-channel/report`; no content, mutation, save, export, retry, or proof promotion.
- Maximum ticket lifetime: 60 seconds; stop immediately on any mismatch, timeout, refusal, extra document, changed file, or uncertainty.

If any value is blank, unverified, or differs from the measured runtime state, stop. Live communication remains **NOT AUTHORIZED**; G1.3 inspection and all native mutation/save/export remain disabled.
