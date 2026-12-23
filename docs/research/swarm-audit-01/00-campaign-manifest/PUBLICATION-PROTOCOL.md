# Publication Protocol

## Permitted publication

This protocol PR is documentation-only. Future research PRs must contain campaign Markdown/JSON artifacts only beneath `docs/research/swarm-audit-01/`, must be Draft, and must be independently reviewable. New files may be added; refinements are allowed only to files first introduced within the same candidate branch and absent from the pinned baseline. No pinned-baseline file may be modified, deleted, renamed, or copied over. A research recommendation is not implementation authority.

## Custody boundary

Research agents may prepare reports only in the Owner-authorized research output workspace. They must not access the separate publisher clone's `.git`, hooks, remote configuration, or credentials. A trusted Owner/Co-Owner/Codex publisher transfers only reviewed `.md`/`.json` additions into the publisher clone. Never transfer secrets, personal data, private manuscripts, licensed assets, binaries, or original publication files.

Runtime isolation remains **UNVERIFIED — OWNER_CONTROLLED**. Local hooks and Git config are bypassable and do not constitute GitHub server-side enforcement. Do not claim that the publication gate prevents an agent from publishing. The gate is an operator check inside the trusted publisher workflow.

## Required candidate validation

1. Start a dedicated topic branch at pinned baseline `843dcdb4798126bd9f04c006ac994943386138be`; verify exact HEAD and clean status before adding files.
2. Review the entire staged candidate. Permit only regular non-executable `100644` Markdown/JSON additions, plus refinements to a file added earlier on this same candidate branch, under the campaign path. Reject delete, rename/copy, symlink, executable or other mode, unauthorized extension, out-of-scope path, any pinned-baseline-existing path, unexpected ancestry, merge commit, non-fast-forward update, or `main` destination.
3. Run the local pre-commit and pre-push gates as configured in the trusted publisher clone. Independently inspect the full pinned-baseline-to-head file/status/mode diff and every commit in the candidate history. Hooks can be bypassed; independent diff/history validation is mandatory even if hooks pass.
4. Confirm branch is based on exact baseline and that no unrelated/local Owner work entered it. Record branch, base/head/tree SHAs, complete file inventory, hook result, independent review result, and unresolved limitations.
5. Obtain Owner/Co-Owner review before external publication. Use the authenticated GitHub connector as trusted publisher to create a Draft PR only. Confirm it remains Draft, open, unmerged, and has exactly the expected base/head/file set. Never enable auto-merge or merge.

This local gate is not a server-side ruleset. GitHub-hosted PR contents and metadata are externally visible; publish only approved, safe material. If GitHub connector publication is unavailable or repository permission is insufficient, stop and report the exact blocker; do not bypass with credentials, raw Git push, or another account.

## This protocol PR

The current authorized publication covers only the eight files in `00-campaign-manifest/`. It does not authorize research launch, other campaign packages, implementation, merge, or changes to canonical `main`. Draft status is required and does not equal approval or acceptance.
