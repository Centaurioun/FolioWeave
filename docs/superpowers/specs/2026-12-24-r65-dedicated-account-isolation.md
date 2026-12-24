# R65 Track B — dedicated standard account isolation proposal

This supplement preserves the R64 protected-session experiment protocol at
`2026-12-24-r64-protected-session-experiment.md` unchanged. It proposes a
qualification sequence only. No account, permission, process, native host or
licensing state has been changed or verified by this document. Each execution
phase requires a separate Owner ruling with expiry and named operator, observer
and abort authority. Unknown prerequisites leave native dispatch NOT QUALIFIED.

## Proposed boundary

The Owner and administrator would provision a dedicated **standard**, non-admin
macOS account (proposed name `fw-native-lab`) with a unique locally assigned UID
and private home. Record actual UID, primary group, OS build and account type in
private evidence. The Owner explicitly signs into its GUI session using the
normal login UI. Do not automate login, share credentials, or assume a background
service can create a GUI session. The production user remains separate.
The lab account must have no production shared folders, group membership,
privileged helpers, remote-login access or production credentials. Review shared
mounts and system services with the administrator. Record exceptions and stop
if effective access cannot be bounded.

Proposed private lab root is `~/Library/Application Support/FolioWeave-Lab`
resolved under the lab home. Administrator verifies owner and parent traversal,
no symlink or ACL grants to other ordinary users, directory mode 0700 and
sensitive files 0600. Use separate synthetic inputs, outputs, state and receipts
beneath that root. The service and GUI agent must use the same canonical root
and fixed lock domain, with no environment override or fallback. Reject paths
outside it, symlink traversal and changed identity at use time. Identify
production roots, private homes, mounted shares, credential stores and legacy
worktrees as protected. Do not copy their contents into the lab. Record only
redacted identifiers in shared evidence.

An account boundary limits ordinary filesystem access. Administrators, root,
shared system services and any process running as the lab user remain capable
of crossing or undermining the boundary. An authorized GUI session does not
prove the identity of an open document or exclusive access to a native host.

## P1 — provision and inspect without InDesign

Only after separate Owner approval, the administrator creates the standard
account and private root and records ownership, ACLs, effective groups, login
session and approved launcher digest. Use disposable canary files with the same
permissions as protected data. From each ordinary account, test allowed access
to its own canary and denied read, write and directory traversal to the other
account's canary. Include symlink and alternate-path attempts against canaries.
Check production root access by metadata and authorized non-content access
checks only, with the production owner approving the checks. Do not open private
files or modify production. Verify denied access in both directions where
required. Stop on unexpected access, shared ACL, identity mismatch or uncertain
ownership. For the proposed inspection use `id`, `stat -f '%u:%g %Sp %N'`,
`ls -lde` on the approved root and its parents, and a session inventory
approved by the administrator. Run the canary checks as the actual ordinary
accounts, without sudo. Attempt read and creation in each canary directory
using unique disposable names, then repeat via a symlink to the other canary.
Record errno, identity and redacted path class, never file contents.

## P2 — qualify the nonnative launcher

The administrator pins a reviewed launcher and executable digest in an
administrator-controlled location that the lab user cannot modify. The Owner
approves the exact executable, arguments, environment allowlist and private root.
The GUI agent runs in the lab login session as the lab UID. A service without
GUI access may coordinate state only. Do not launch arbitrary scripts, accept
caller-supplied executable paths or inherit legacy native credentials. During
this phase the native launch/execute capability is independently denied and
only a fake endpoint is permitted.

Record process UID, session ID, parent identity, executable identity and root.
Use OS-authenticated IPC peer credentials and audit/session identity, checked
against the pinned peer and current session. For XPC, the proposed receiver checks the connection's OS-provided audit
identity and resolves the peer's code signature against the pinned requirement.
Verify the effective login/audit session as well as UID. If the selected
transport cannot expose and validate these identities, stop. A socket path or
claimed UID alone is insufficient. Bind requests to a fresh session, operation, expiry, nonce and
single-use approval. Test wrong UID/session, wrong executable, missing
credential, replay, expired approval, alternate root and concurrent request.
Require refusal before fake-host delivery and zero native dispatch. Check
exclusive lease retention on simulated timeout and verified reconciliation
before release. Stop if peer authentication, independent native denial or
process ownership cannot be demonstrated. Record harness evidence only.

## P3 — assess native feasibility without dispatch

The Owner and administrator identify the installed InDesign version, supported
OS, Adobe entitlement for the lab account, activation limits and whether the
production and lab sessions may run concurrently under the applicable license.
Do not assume a second account permits simultaneous use. Record the licensing
decision and any need for a separate machine or entitlement. Verify whether
legacy executors remain reachable from either account through paths, local
ports, IPC, launch agents or direct native automation. Inventory their effective
principals and lock domains without launching them. A cooperative lock cannot
exclude a legacy executor or direct AppleEvents sender. If a legacy path can
reach the target outside the gate, native dispatch remains blocked.

For the exact proposed transport, identify the sending executable, target
bundle identity, login session, required Apple Events entitlement where
applicable, and Automation/TCC consent scope. Accessibility is a separate
permission. Inspect existing settings only under approved scope. A UXP manifest
and narrow operation require their own review. Do not change permissions,
request consent, launch the host or send AppleEvents in P1–P3. Unknown sender,
cross-session targeting or permission feasibility means NOT QUALIFIED.

## P4 — separate native ruling

Only after P1–P3 evidence is accepted may the Owner authorize the R64 D3–D6
native steps for one synthetic derivative. The ruling must identify the
operator, observer, abort authority, expiry, document hash, exact operation,
expected host and GUI session, permitted sender and target, exclusive lease,
rehearsed recovery action and evidence required for release. Verify process
ownership and document identity through the approved channel. Test cross-session
targeting only with a separately approved safe negative case. Stop if the
sender can target a production session, the host cannot prove document identity,
or the isolation and lease cannot be enforced. Unexpected TCC prompts require
Owner decision under the ruling. Timeout or disconnect is UNKNOWN and retains
the lease until verified reconciliation. No automatic retry.

## Closure and rollback

Record actual observations, refused requests, hashes, timestamps, session and
process identities, approvals and unresolved holds in private receipts. The
Owner decides qualification for the exact environment and operation only.
For rollback, first reconcile outstanding host actions and leases. The
administrator and Owner separately authorize stopping the lab processes,
logging out and removing lab-only resources after evidence retention. Preserve
production data and unresolved holds. Account deletion, permission revocation
and license deactivation require explicit approval and verification. If
reconciliation is unavailable, retain the hold and escalate. Same-user access,
administrator access, shared services and license restrictions remain residual
risks even after scoped tests pass.

## Evidence and authority references

R64 D1–D6 remain the experiment protocol and retain their own rulings. P1–P3
are proposed nonnative checks. P4 requires a fresh native ruling after review
of their receipts. The R63 deployment feasibility note records the alternatives
and links to Apple session, Automation and entitlement documentation and Adobe
licensing guidance. Those references describe platform mechanisms and terms.
They do not qualify this particular installed host or license. Record the
actual versions, relevant documentation and Owner licensing decision at review.
