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

After separate Owner approval, the administrator would use System Settings >
Users & Groups > Add User, select Standard and create `fw-native-lab` with a
new private home. The Owner supplies its password privately. Review Sharing
settings for remote login and file sharing and remove no existing access.
If policy prevents a local standard account or requires a conflicting grant,
stop for an administrator decision. The Owner logs in through the normal UI.
Record `id`, actual UID, groups, account type and login session on each side.
Reject UID reuse, admin membership, unexpected group grants or shared credentials.

Under that login, create the proposed root and separate inputs, outputs, state
and receipts directories with umask 077. Resolve the actual home and root with
realpath, record device and inode, and compare against the administrator-approved
canonical path. Inspect each ancestor and root with `stat -f '%u:%g %Sp %N'`
and `ls -lde`. Check ownership and effective traversal, write permissions and
inherited ACL entries, including the home and Library ancestors. System-owned
ancestors need not be private, but no untrusted principal may replace the
root or grant access. Require root mode 0700, files 0600 and no symlink in
the approved path. Stop on unexpected ACLs, aliases, ownership or shared mounts.
Do not change production permissions.

The administrator prepares two disposable canary directories with the same
ownership and permissions as the proposed private roots, one per account.
Without sudo, each account reads its own known canary and creates a uniquely
named file in its own directory. It then attempts to open the other canary
for reading, create a unique file in the other directory and list/traverse
that directory. Expect EACCES or EPERM on the denied operations. Record
actual errno. ENOENT alone is inconclusive and requires administrator
confirmation of the target. Repeat through a symlink from the caller's
canary and an alternate spelling of the same target. Clean up only the
caller-created canary files after recording results. Unexpected access stops
qualification. Production paths receive only separately approved metadata or
non-content access checks. Never open private contents or write production.

## P2 — qualify the nonnative launcher

The administrator pins a reviewed launcher and executable digest in an
administrator-controlled location that the lab user cannot modify. The Owner
approves the exact executable, arguments, environment allowlist and private root.
The GUI agent runs in the lab login session as the lab UID. A service without
GUI access may coordinate state only. Do not launch arbitrary scripts, accept
caller-supplied executable paths or inherit legacy native credentials. During this phase native launch and execution require independent denial.
The administrator must first select a disposable test environment with no
production login, mounted production roots, native host or native credentials.
For example, use a separately managed test Mac with no InDesign installed and
administrator-enforced application and outbound IPC restrictions. Absence of
the application alone does not deny remote AppleEvents or arbitrary execution.
The administrator must document the actual enforcement mechanism and its
coverage of child processes, AppleEvents, launch services and remote routes.
Use a harmless signed sentinel application and fake endpoint to test denied
launch, denied script execution and denied cross-session messaging from the
launcher and its children. Require OS denial and zero sentinel deliveries.
Do not send a request to InDesign. If no supported enforceable control is
available, or a route cannot be tested without native access, stop P2 as
NOT QUALIFIED. A fake endpoint or application-level refusal alone is insufficient.

Record process UID, session ID, parent identity, executable identity and root.
Pin the launcher and its dependencies in an administrator-owned directory
unwritable by the lab UID. Record the executable digest and designated code
signing requirement. The proposed XPC receiver obtains the OS-provided peer
audit token, checks effective UID and audit session, and validates the running
peer's code signature against the pinned requirement using Security.framework.
Verify the receiver identity in the other direction as well. This requires an
implementation and validation on the selected macOS version. If the chosen
API cannot securely bind the token and signature to the live peer, stop.
A socket path or claimed UID alone is insufficient. Bind requests to a fresh
session, operation, expiry, nonce and single-use approval. Test wrong
UID/session, wrong signed executable, missing credential, replay, expired
approval, alternate root and concurrent request. Require refusal before
fake-host delivery and zero native dispatch. Check exclusive lease retention
on simulated timeout and verified reconciliation before release. Stop if
peer authentication, independent native denial or ownership cannot be
demonstrated. Record harness evidence only.

## P3 — assess native feasibility without dispatch

The Owner and administrator identify the installed InDesign version, supported
OS, Adobe entitlement for the lab account, activation limits and whether the
production and lab sessions may run concurrently under the applicable license.
Do not assume a second account permits simultaneous use. Record the licensing
decision and any need for a separate machine or entitlement. For legacy reachability, inventory known worktrees and entrypoint paths,
their executable and configuration permissions, registered launch agents,
listening sockets and ports, and IPC service identities. Record owner UID,
session, effective root and lock domain for each route. Use read-only
administrator-approved process and listener metadata and source inspection.
Do not start a legacy executor, connect to a live native endpoint or send
AppleEvents. Check ordinary-account access against disposable replicas of
each route and verify the actual filesystem permissions and service policy
against the inventory. A listening service or executable path alone does
not prove authorization. Record each route as denied with evidence, reachable,
or unknown. If a live route's authorization cannot be established without
dispatch, mark unknown and block native qualification. A cooperative lock
cannot exclude a legacy executor or direct AppleEvents sender. If any route
can reach the target outside the gate, native dispatch remains blocked.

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
For rollback, first reconcile outstanding host actions and leases. Record
the authority's reconciliation receipt and verify no operation remains active.
If proof is unavailable, retain the hold and escalate. With separate Owner
and administrator approval, stop only the recorded lab processes after
checking UID, session and executable identity. Verify their exit and absence
of relaunch or listeners. Log out the lab GUI session and verify its session
and processes ended. Retain private receipts and hashes before removing
approved lab-only files. Verify the resolved deletion target and ownership
against the provisioned inventory before each removal. Verify production
roots and production session remain unchanged using the approved checks.
Account deletion, permission revocation and license deactivation each
require explicit approval and verification of the resulting state. Record
any retained resources and unresolved holds. Do not delete production data
or release an unverified lease. Same-user access, administrator access,
shared services and license restrictions remain residual risks even after
scoped tests pass.

## Evidence and authority references

R64 D1–D6 remain the experiment protocol and retain their own rulings. P1–P3
are proposed nonnative checks. P4 requires a fresh native ruling after review
of their receipts. The R63 deployment feasibility note records the alternatives
and links to Apple session, Automation and entitlement documentation and Adobe
licensing guidance. Those references describe platform mechanisms and terms.
They do not qualify this particular installed host or license. Record the
actual versions, relevant documentation and Owner licensing decision at review.
