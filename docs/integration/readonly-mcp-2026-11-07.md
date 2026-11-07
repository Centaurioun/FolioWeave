# Read-only MCP integration

Base: `ab938f999c0799dce09c4cb075d7f835bc53569e`. Source PR #37: `42e91a83cd9aa46a4630a55e9c92068d6c4210c5`.

## Six bounded review cycles

1. Requirements/main: optional STDIO facade added to current main; no web/native gateway enabled.
2. Architecture: existing ProjectRepository remains the data authority; package manifest/lock changes are the original SDK addition, installed with Bun 1.4.0 frozen lock. Native publishing scripts remain unchanged and unexecuted.
3. Security/privacy: exactly two read-only tools, strict input/output projection, 100 projects/200 files/100 plans caps; no filenames, prose, source bytes, arbitrary files, shell, export, approval or native write tools. Names/titles are identifying metadata and are disclosed in security documentation.
4. Negative tests: six MCP tests cover unknown/malformed tools, invalid output and limit boundaries. Same-user STDIO trust is explicit; no authentication/tenant isolation claim.
5. Integrated verification: Node 22.23.3, Bun 1.4.0. Full suite **510 passed / 0 failed / 0 skipped**, six focused tests, lint, production build and **18 Chromium E2E passed**. No host/private corpus tests performed.
6. Independent review: nonimplementing GPT-6 Luna Medium reviewer found no P0/P1. Configuration caveat documented: the entry inherits its launcher environment, does not read web `.env`, and requires explicit FOLIOWEAVE_DATA_DIR plus project identity verification. Reviewer did not rerun tests. Hosted checks are pending publication and must be verified on exact head.

PR #33 remains a separate draft inbound Nutria gateway with missing authenticated real-host acceptance; its scripts/tool families are not enabled by this facade. Human owner controls final merge. No native acceptance promotion.
