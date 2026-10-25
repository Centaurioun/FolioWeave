# G-50 UI refinement review

1. **Scope fit:** Reused returned job state in existing export actions; did not add a second native discovery console.
2. **Honest progress:** The API returns terminal results, not a polling stream. The panel labels returned state and does not invent percentage progress.
3. **Recovery safety:** No cancel/retry action is exposed because this surface has no acknowledgement or idempotent retry contract. Unknown outcomes explicitly require operator reconciliation.
4. **Proof semantics:** The panel states `native-app-verified` is unavailable; structural validation is not described as a native render.
5. **Accessibility:** Status uses polite live announcements; failure and uncertain outcomes use alerts. Job ID and version remain readable.
6. **Verification boundary:** The worktree has no Playwright or axe packages; shared dependencies provide TypeScript only. E2E and whole-suite execution are blocked until the integration environment supplies E2E dependencies.

7. **Fresh verification:** `npm run build` passed and `npm test` passed (418/418). E2E execution and `npm run lint` are blocked because the shared dependency tree lacks `@playwright/test` and `@axe-core/playwright`; no packages or lockfiles were added.
