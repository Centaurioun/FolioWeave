---
title: Legacy publishing entrypoint cannot dispatch
author: Centaurioun
date: 2026-12-24
branch: fw/r60-entrypoints
id: l-8b47a958
scope: repo
status: active
src: agent
touches:
  - README.md
  - src/server/execution-authority-routes.ts
  - tools/native-inspector/run-native-publishing-engine.ts
---

## Decided
The standalone command in tools/native-inspector/run-native-publishing-engine.ts refuses before loading credentials or stores. Paired operators use the coordinated execution service.
## Tried and ruled out
Legacy claim files cannot establish coordinated execution authority.
## Watch out
Synthetic coordinator tests do not establish native host qualification.
