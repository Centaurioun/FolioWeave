# Reporting Standard

## Finding record

Every substantive finding must have a stable, unique ID and include:

- Primary category ID (01–09), short title, finding type, priority, and status.
- Exact baseline identity or historical source identity (repository, commit/tag/date, document); distinguish historical rationale from current observation.
- Exact code path and line/symbol reference for implementation claims, or credible external source with title, publisher, publication/revision date or `undated`, version, URL/DOI, and access date. Cite current primary sources for changeable technical claims and peer-reviewed literature where appropriate. If a source is undated or likely stale, explain the recency exception and find corroboration or mark the claim unverified.
- Observation separated from inference; reproducible method and scope; evidence status and confidence with rationale.
- Proposed improvement, innovation, or alternative (or explicit “no change”); expected benefit, cost/effort, dependencies, assumptions, and risks.
- Counterarguments, reasons not to implement, affected stakeholders, disconfirming evidence, and independent verification still required.
- Licensing/provenance analysis for third-party sources and explicit relevance/applicability to FolioWeave.

Do not treat a passing unit test as proof of native InDesign operation, a mock as real integration, a roadmap item as implementation, or a merged PR as proof of end-to-end capability. Avoid overclaiming from absent documentation or incomplete searches.

## Finding types and evidence status

Use one finding type: `CONFIRMED_DEFECT`, `SUSPECTED_DEFECT`, `IMPROVEMENT`, `INNOVATION`, or `RESEARCH_HYPOTHESIS`.

Evidence status must be one of: `OBSERVED_CURRENT`, `REPRODUCED_SYNTHETIC`, `HISTORICAL`, `PRIMARY_SOURCE_SUPPORTED`, `INFERRED`, `UNVERIFIED`, or `CONTRADICTED`. Add confidence (`HIGH`, `MEDIUM`, `LOW`) and explain it; confidence is not a substitute for evidence. Mark unsupported dependencies, inaccessible environment, and missing native verification explicitly.

Priority: `P0` blocking safety/integrity issue with direct evidence; `P1` high-impact and evidence-backed; `P2` material but bounded; `P3` exploratory or low urgency. Explain impact and urgency. Do not use priority to imply authorization to implement.

## Package structure

Each substantive package normally contains:

```text
REPORT.md
FINDINGS.json
EVIDENCE.md
ALTERNATIVES.md
REFINEMENT-LEDGER.md
FINAL-VERIFICATION.md
```

`REPORT.md` summarizes scope, method, findings, recommendation, and limits. `FINDINGS.json` is valid UTF-8 JSON using the schema sketch below. `EVIDENCE.md` maps claims to primary evidence and limits. `ALTERNATIVES.md` compares credible options and non-adoption reasons. `REFINEMENT-LEDGER.md` records six cycles. `FINAL-VERIFICATION.md` records a separate final gate. Consolidation or subdivision is acceptable when each required element stays traceable.

### JSON finding shape

```json
{
  "schemaVersion": "1.0",
  "campaign": "SWARM-AUDIT-01",
  "baseline": {"repository": "Centaurioun/FolioWeave", "commit": "843dcdb4798126bd9f04c006ac994943386138be"},
  "findings": [
    {
      "id": "FW-01-001",
      "category": "01",
      "title": "Example only; do not publish without evidence",
      "type": "RESEARCH_HYPOTHESIS",
      "status": "UNVERIFIED",
      "confidence": "LOW",
      "priority": "P3",
      "sources": [
        {
          "sourceId": "SRC-001",
          "kind": "repository|primary-document|peer-reviewed|standard|industry",
          "title": "",
          "publisherOrRepository": "",
          "revisionOrPublicationDate": "YYYY-MM-DD or undated",
          "versionOrCommit": "",
          "urlOrDoi": "",
          "accessedDate": "YYYY-MM-DD",
          "license": "license identifier/URL or not applicable",
          "supports": ["observation or inference field identifier"],
          "limitations": []
        }
      ],
      "evidenceLinks": [
        {"claim": "observation|inference|counterargument", "sourceIds": ["SRC-001"], "method": "", "scope": "", "evidenceStatus": "OBSERVED_CURRENT", "confidence": "MEDIUM"}
      ],
      "observation": "",
      "inference": "",
      "proposedChangeOrAlternative": "",
      "benefit": "",
      "cost": "",
      "dependencies": [],
      "risks": [],
      "counterarguments": [],
      "independentVerification": [],
      "licensing": "not applicable or assessed",
      "applicability": "",
      "limitations": []
    }
  ]
}
```

The example is a schema illustration, not a campaign finding. Use no invented findings to fill it. `sourceId` values must be unique within a package; every material observation, inference, counterargument, and limitation must link to its support or explicitly state that no source is available. The minimum validation contract is: top-level `schemaVersion`, `campaign`, `baseline`, and `findings`; each finding includes every field shown above; `type`, `status`, `confidence`, and `priority` use the declared values; each source includes the source-provenance fields shown; each evidence link names an existing `sourceId` and evidence status/confidence. A report author checks JSON syntax and required fields; a separate Critic checks structure and referential integrity before publication. Use a standard JSON parser for syntax, not application code. These checks validate structure and linkage, not truth.

## Consolidated assessment

Link every included finding to its package and preserve original IDs. Deduplicate identical claims without erasing differences in scope, evidence, or counterargument. Summarize dependencies and trade-offs, compare surviving recommendations and the no-change option on expected benefit, cost/effort, prerequisites, evidence strength, and risk, separate recommendations from findings, state what would change the recommendation, and identify the single next justified phase. PR planning expectation is approximately 6–12 coherent PRs, not a fixed target or acceptance criterion.
