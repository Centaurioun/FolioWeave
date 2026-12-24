# R63 protected deployment feasibility

Authority: Exchange 0147, Track B. Recommendation: retain cooperative nonnative operation now. Evaluate a dedicated standard macOS user and an explicitly opened GUI session as the first native candidate under separate authorization. This is a design proposal, not a qualified boundary or permission to provision.

## Alternatives

| Candidate | Assessment |
| --- | --- |
| Separate user and GUI session | Per-user processes and file permissions provide a useful boundary. Fast User Switching is supported; InDesign behavior across sessions, TCC and actual document ownership remain untested. |
| Constrained worker in current session | Easier setup but shares user and application state. A cooperative policy alone cannot exclude access to existing documents. |
| Protected service with limited worker | A daemon can constrain filesystem requests and IPC, but has no user GUI session. A separately authenticated user agent and application identity remain necessary. |
| Dedicated physical Mac | Stronger operational separation, with hardware, management and licensing cost. |
| VM | Adobe lists virtualization support limitations. Do not assume a supported or licensed native qualification environment. |
| Nonnative human review | Current safe fallback; structural previews remain approximate and supplied PDFs remain source proofs. |

## Proposed qualification after separate authorization

1. Owner creates a standard account and explicitly starts its GUI session; verify Adobe entitlement and activation limits. Do not share credentials. Confirm actual UID, session, process ownership and approved roots.
2. Restrict the service to its own authenticated IPC and allowlisted derivative roots. Verify deny tests for other users, private roots, symlinks and alternate paths. Separate service and GUI agent responsibilities.
3. Verify the actual caller's Automation permission if Apple Events are used; Accessibility permission is distinct. Prefer a narrow UXP plugin manifest and never enable general scripting as a substitute for authorization.
4. Use synthetic input copies with recorded hashes. Check exact target document identity, output scope, approval, concurrent requests and interruption. Demonstrate denial for wrong identity, missing approval and other sessions; verify originals unchanged.
5. Verify durable status, recovery, output hashes and genuine native proof. Stop if process/session ownership or lock exclusivity cannot be demonstrated. No background GUI login is assumed.

## Observations and limits

Prior R62 host observation found shared same-user access and no OS enforced exclusion. Separate accounts share physical resources, administrators and system services; explicit IPC and shared files can cross sessions. Process ownership alone does not establish document identity. No account, permission, process, license or native operation was changed in R63. Cost and setup time were not measured.

Apple documents [Fast User Switching](https://support.apple.com/en-il/guide/mac-help/mchlp2439/mac), [XPC process environments](https://developer.apple.com/documentation/xpc), [session contexts](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPMultipleUsers/Concepts/SystemContexts.html), [Automation permissions](https://support.apple.com/en-au/guide/mac-help/mchl07817563/mac) and [Apple Events entitlement](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.automation.apple-events). [Apple DTS](https://developer.apple.com/forums/thread/775067) notes no supported background GUI session creation path for loading a user agent. [Adobe activation rules](https://helpx.adobe.com/download-install/apps/licensing-activation/activate-deactivate-apps/install-apps-number-of-computers.html) distinguish activation from simultaneous use; [InDesign requirements](https://helpx.adobe.com/indesign/desktop/get-started/system-and-product-info/adobe-indesign-technical-requirements.html) describe supported environments. [UXP manifest permissions](https://developer.adobe.com/indesign/uxp/resources/fundamentals/manifest/) require separate review. Shared device and named user licensing differ. Independent review confirmed that a separate user does not establish native isolation.
