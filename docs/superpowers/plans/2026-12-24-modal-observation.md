# Modal observation consumer closure

Baseline 56b8083e4abf9a993464f2eb51c542702ac6adf1. Rulings 50–51 authorize this bounded change.

The installed InDesign 2027 dictionary and Adobe Application DOM reference document read-only modalState. A read-only ExtendScript probe returned boolean:false on version 22.0.1.10. This measures the documented application state, not every possible OS-owned dialog.

1. Return an explicit observation from the host runtime, preserving unknown on missing, invalid, or throwing property reads.
2. Validate observation source, consistency and timestamp at the native preflight and immediately before dispatch under the host lock.
3. Require the same current observation for recovery and lock release. Preserve historical receipts.
4. Exercise actual consumer boundaries and invalid, conflicting, stale and error cases. Run deterministic tests, Chromium E2E, typecheck and build.
5. Complete six evidence-based Builder–Critic cycles, separate final verification, and publish a Draft PR for independent acceptance. No native document dispatch.
