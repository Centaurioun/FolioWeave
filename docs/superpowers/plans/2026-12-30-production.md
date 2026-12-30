# Controlled issue production implementation plan
**Goal** Minimize editor intervention from incoming Word files to a reviewed issue.
**Architecture** MCP and an in-process CLI share the same repository and proposal interfaces. Paired execution remains authoritative.
**Stack** TypeScript, MCP SDK, Zod.
**Spec** ../specs/controlled-production.md
- [ ] P5 expose registered tools through tools/folioweave.ts.
- [ ] P6–P9 connect native handoff, bounded fitting, planning and content accounting.
- [ ] P10–P13 combine publication, image, revision and proof evidence.
- [ ] P14–P15 support resumption, diagnostics and client setup.
Owner deferred tests, verification and integration to a separate phase.
