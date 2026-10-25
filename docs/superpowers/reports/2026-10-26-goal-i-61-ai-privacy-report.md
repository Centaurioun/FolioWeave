# Goal I-61: conditional AI privacy controls

Date: 2026-10-26
Branch: `goal/i-local-data-protection-2026-10-26`

## Finding and disposition

Before this change, clicking the article AI suggestion action directly sent a request to `@google/genai`. The prompt included article ID, title, byline, subtitle, word/segment counts, IDs and excerpts from up to six headings/pull quotes, and user-authored archetype labels. The server accepted the request without a consent check and returned provider exception text to the client. The server called Gemini only when configured; the browser action was still a direct transmission path.

This implements #61 conditionally: the new path fails closed unless the user confirms a disclosure for the current article and then presents a short-lived grant. The grant is volatile, one-use, source-digest-bound, and revocable before use. This does not establish strong local user identity or zero retention by Google.

## Changes

- Added an explicit purpose/provider/data-scope/retention disclosure fetched by the browser and shown with a native confirmation dialog before any grant request.
- Added server-side default deny, consent version enforcement, two-minute grant expiry, one-use consumption, revocation, and binding to project/article/current source SHA-256.
- Reduced the outbound prompt to aggregate structural counts, editorial role, distinct segment roles, typed archetype roles, and allowlisted slot tokens. Arbitrary authored slot strings are omitted. It excludes user-authored content, IDs, filenames, source digest, and media references. Archetypes use ordinals that are resolved back to local IDs.
- Replaced provider failure details with a generic error response. No prompt or credential is logged by this path.
- Added synthetic route/grant and injected fake-provider payload tests. No Google API call was made.
- Updated `docs/security/local-data-protection.md` with the conditional #61 disposition and external processing limits.

## Six-cycle refinement record

1. Traced current data flow and identified the direct click-to-Gemini path and exposed provider errors.
2. Verified current official terms and made the disclosure conditional on billing/service configuration.
3. Added failing-by-default grant validation with source digest binding, expiry, single use, and revocation.
4. Added a browser disclosure confirmation before grant issuance; cancel does not request a grant.
5. Minimized provider payload and added a fake provider assertion against all source text, identifiers, and digest fields.
6. Added replay/revocation/error tests, then independently reviewed arbitrary archetype slot strings, filtered slots against a fixed allowlist, added an identifying-slot regression, reran focused/full suites and build, reviewed docs/diff, and recorded remaining uncertainty.

## Provider retention evidence

Official Google materials checked on 2026-10-26:

- [Gemini API Additional Terms](https://ai.google.dev/gemini-api/terms): unpaid content may be used to improve/develop products and ML technologies and may be reviewed by humans; paid service content is not used for product improvement, while prompts/responses can be retained for a limited period for abuse monitoring and legal requirements. The applicable tier depends on billing status and region.
- [Zero Data Retention guide](https://ai.google.dev/gemini-api/docs/zdr): retention differs by feature; Files API items remain until deletion/expiry, Interactions storage defaults on unless disabled, Live API resumptions can retain state, and explicit caching is separately retained. This code uses none of those features.
- [Logging and sharing](https://ai.google.dev/gemini-api/docs/logs-policy): configured project logs default to maximum 55-day retention, configurable 7/14/28/55 days; logs saved into datasets have no set retention period. This is not asserted as a universal retention period for every API request.

FolioWeave cannot determine billing status, region, service terms for a particular key, or Google project logging/dataset configuration. The disclosure says so and does not claim zero retention. Provider terms/settings are changeable and require re-check before use.

## Verification

- `./node_modules/.bin/tsx --test tests/ai-privacy.test.ts` — 3 passed: grant binding/expiry/revocation/single use; API default denial and explicit consent; minimized request contents including distinctive arbitrary-slot exclusion with injected fake provider.
- `npm test` — 439 passed, 0 failed.
- `npm run build` — passed.
- `npm run lint` — blocked by missing installed dev dependencies `@playwright/test` and `@axe-core/playwright`; ensuing implicit-any diagnostics are in existing E2E files. Dependencies were not installed.

Synthetic test material only; no private magazine archive read, copied, uploaded, or modified. No production backup action occurred. No encryption behavior was added or claimed.

## Remaining risks

- A browser-controlled local user/process can assert consent; the loopback application does not authenticate a human identity.
- Structural metadata may be identifying in small or distinctive corpora even after text and identifiers are removed.
- Google controls processing and retention according to the active service terms, region, billing status, and project settings.
- `window.confirm` is intentionally simple and has no persistent audit record; grants disappear on process restart.

Commit SHA: recorded in the containing Git commit metadata.
