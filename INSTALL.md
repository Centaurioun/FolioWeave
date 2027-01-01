# Installing FolioWeave Studio on macOS (`INSTALL.md`)

This guide is designed for both **human magazine editors** and **AI coding assistants (Claude Code, Claude Desktop, Codex)** so a clean Mac user can share this repository URL and ask:

> *"Install FolioWeave on my Mac and help me prepare my next magazine issue."*

---

## 1. AI-Readable Deterministic Installation Contract (Claude / Codex)

When asked to install FolioWeave on a Mac, execute these steps in order without inventing manual pairing secrets or skipping diagnostics:

1. **Verify the toolchain first.** Install Node 22.23.3 or a later Node 22 release, Bun 1.4.0 and Poppler using the prerequisites below. Make sure `node`, `npm` and `bun` are on PATH. Stop any writer for this workspace before running setup or repair.
   ```bash
   git clone https://github.com/Centaurioun/FolioWeave.git
   cd FolioWeave
   node --version
   bun --version
   bun install --frozen-lockfile
   bun run folioweave-setup -- doctor --client claude-code,codex --json
   ```
2. **Read the JSON even when the command exits with status 1.** On a new checkout the build, workspace and requested client registrations can be missing. Resolve prerequisite errors first. If an existing config or manifest is invalid, inspect it locally before continuing. Keep diagnostics local because they include machine paths.
   - `node.ok`: Requires Node `>=22.23.3 <23` (matching `.node-version`). If missing on macOS:
     ```bash
     brew install node@22
     # or: nvm install 22.23.3
     ```
     FolioWeave automatically discovers Node 22 across Homebrew (`node@22`), nvm, fnm, mise, asdf, Volta, `FOLIOWEAVE_NODE_BIN`, and paths containing spaces (such as `Application Support`).
   - `bun.ok`: Requires Bun `1.4.0` (matching `.bun-version`):
     ```bash
     curl -fsSL https://bun.sh/install | bash -s "bun-v1.4.0"
     ```
   - `poppler.ok`: Requires all four Poppler tools (`pdftotext`, `pdffonts`, `pdfinfo`, `pdftoppm`):
     ```bash
     brew install poppler
     ```
   - `indesign`: Discovers **all** installed Adobe InDesign versions under `/Applications/Adobe InDesign*` and `~/Applications/Adobe InDesign*` (`2026`, `2027`, etc.) without hardcoding a single year, selecting the newest eligible (`>= 18.5.0`) version by default.
3. **Choose the clients you use.** The example registers Claude Code and Codex. Use `--client claude-desktop` for Desktop or `--client all` for all three. The first command previews the changes and reports the current state. A missing workspace still produces a nonzero exit on a preview.
   ```bash
   bun run folioweave-setup -- setup --client claude-code,codex --dry-run --json
   bun run folioweave-setup -- setup \
     --client claude-code,codex \
     --mode auto \
     --install-skills \
     --with-sample \
     --json
   ```
   - For incoming manuscripts, use a separate private folder outside the repository and workspace. Avoid `--with-sample` when specifying a real inbox. That flag adds synthetic IDML and DOCX files to an explicitly selected inbox, leaving existing names untouched.
     ```bash
     mkdir -m 700 "$HOME/Documents/Magazine-Inbox"  # for a new inbox only
     bun run folioweave-setup -- setup --client claude-code,codex --inbox "$HOME/Documents/Magazine-Inbox" --install-skills --json
     ```
4. **Check registration, then verify each client separately.**
   ```bash
   bun run folioweave-setup -- doctor --client claude-code,codex --json
   npm run --silent fw -- doctor
   ```
   - In `mcpClients`, check `configured`, `dataDirMatches`, `commandValid`, `inboxValid` and the expected `mode`. The command check compares the exact launch arguments or the generated wrapper contents to the selected Node and built MCP entry. It does not launch either client.
   - Restart each selected client, open its MCP tool list and request `production_doctor` and `list_project_page`. Verify the workspace and sample in each response. Record each client result independently.
   - Start the local workbench UI when needed:
     ```bash
     npm run start
     # Canonical URL: http://127.0.0.1:3000
     ```
5. **Proceed to editorial preparation**:
   - Use the installed skills (`folioweave-issue-production`, `folioweave-design-dna`, `folioweave-editorial-qc`) and MCP tools (`production_doctor`, `next_issue_step`).
   - A first native run may require macOS Automation permission. The Mac owner must decide whether to grant it.

---

## 2. Manual / Human Step-by-Step Mac Setup

### Prerequisites
- **macOS** (Apple Silicon or Intel) for native Adobe InDesign automation.
- **Node.js `22.23.3`** (`>=22.23.3 <23`)
- **Bun `1.4.0`**
- **Poppler** (`brew install poppler` — provides `pdftotext`, `pdffonts`, `pdfinfo`, `pdftoppm`)
- **Adobe InDesign `2026` or `2027`** (or newer, signed in via Adobe Creative Cloud)

### One-Command Setup & Repair
```bash
bun install --frozen-lockfile
bun run folioweave-setup -- setup --client detected --install-skills --with-sample
```

If an existing setup needs repair (for example after moving Node 22 or upgrading FolioWeave):
```bash
bun run folioweave-setup -- doctor --fix
```

### Try an isolated installation

Run the following in a checkout with the prerequisites installed. This builds the runtime and writes the workspace, inbox samples, client settings and skills under a fresh temporary home. Keep using the same `--home` argument for its diagnostics and removal. Normal Claude and Codex sessions continue to use their own settings.

```bash
TRIAL="$(mktemp -d)"
bun run folioweave-setup -- setup --home "$TRIAL" --client claude-code,codex --inbox "$TRIAL/Inbox" --with-sample --install-skills --json
bun run folioweave-setup -- doctor --home "$TRIAL" --client claude-code,codex --inbox "$TRIAL/Inbox" --json
```

An explicit `--home` ignores inherited workspace and inbox directories. Explicit `--data-dir`, `--inbox` and client config paths still take precedence. Use `--client detected` for clients with an existing config or client directory. A newly created empty home has none.

### What `folioweave-setup` Does Safely
- **Non-destructive MCP config merge**: Updates only the `folioweave` entry in:
  - Claude Desktop: `~/Library/Application Support/Claude/claude_desktop_config.json`
  - Claude Code: `~/.claude.json`
  - Codex CLI: `~/.codex/config.toml`
  Changes create owner-only `.bak.<timestamp>-<id>` backups. Keep them private. Codex settings are validated locally with Bun's TOML parser before changes. If the FolioWeave table cannot be separated from the rest of the document, setup stops. Matching generated registrations are left in place.
- **Space-in-path Node 22 safety**: When Node 22 lives under a path with spaces (such as `Application Support`), `folioweave-setup` generates a `0700` POSIX launcher (`$FOLIOWEAVE_DATA_DIR/bin/folioweave-mcp`) or `/bin/sh` positional `exec` launch spec so Claude and Codex start reliably.
- **Private local workspace (`0700`)**: Initializes `$FOLIOWEAVE_DATA_DIR` (default `~/.local/share/folioweave`) with owner-only permissions (`0700`), `auto` mode execution authority, and an optional synthetic sample project (`--with-sample`).
- **Auto local mode by default**: Single-user Mac execution runs with `FOLIOWEAVE_LOCAL_MODE=auto` (zero PINs, zero manual browser pairing). Final publication sign-off (`publicationApproved`, `printReady`) remains strictly human-controlled. Pass `--mode manual` or `--mode read-only` for gated approvals or read-only MCP access. A repeat setup without `--mode` preserves each registered client's mode. Repair preserves individual modes and previously assigned inboxes for the same workspace. To change modes deliberately, run `setup --client <client> --mode <mode>`.

---

## 3. Upgrades, Backup, Restore & Portable Packages

See [docs/workflows/clean-mac-onboarding.md](docs/workflows/clean-mac-onboarding.md) for detailed procedures:
- **Backup before upgrading**:
  ```bash
  # Stop the FolioWeave server first, then back up your workspace:
  DATA_DIR="${FOLIOWEAVE_DATA_DIR:-$HOME/.local/share/folioweave}"
  npm run --silent backup:local -- create-application "$DATA_DIR" "$HOME/Backups/folioweave-$(date +%Y%m%d-%H%M%S)"
  ```
- **Upgrade FolioWeave**:
  ```bash
  git pull --ff-only origin main
  bun install --frozen-lockfile
  bun run build
  bun run folioweave-setup -- doctor --fix
  bun run folioweave-setup -- doctor --client claude-code,codex --json
  ```
- **Restore to a clean Mac or new directory**:
  ```bash
  RESTORED="$HOME/.local/share/folioweave-restored"
  npm run --silent backup:local -- restore-application "/path/to/folioweave-backup" "$RESTORED"
  bun run folioweave-setup -- doctor --data-dir "$RESTORED" --json
  ```
  Choose an unused destination. Review its manifest and project counts before explicitly registering clients against it. Stop writers and keep the old workspace intact for rollback.
- **Portable Issue Delivery Packages** require a separate integrity check against the trusted digest and a native reopen with links and fonts verified on the destination Mac.

---

## 4. Troubleshooting & Uninstall

### Common Issues
- **`Node 22.23.3+ required`**: Install `node@22` via Homebrew (`brew install node@22`) or `nvm install 22.23.3`, or pass `--node "/path/to/node"`.
- **`WORKSPACE_NOT_INITIALIZED` or permission errors**: Run `bun run folioweave-setup -- doctor --fix` (never use symlinks for `FOLIOWEAVE_DATA_DIR`).
- **`FOLIOWEAVE_INBOX_DIR` overlap error**: Keep your incoming manuscripts folder outside `~/.local/share/folioweave` and outside the Git repository.
- **Poppler missing (`pdffonts` / `pdftoppm`)**: Run `brew install poppler` and verify with `bun run folioweave-setup -- doctor`.

### Uninstall
```bash
# Preview removal of MCP configs and FolioWeave skills (preserves your workspace & manuscripts):
bun run folioweave-setup -- uninstall --dry-run

# Execute removal while preserving ~/.local/share/folioweave:
bun run folioweave-setup -- uninstall
```
Use `--client codex` or `--client claude-code` to limit removal. Locally modified skill files, backups and extra files remain in place. To permanently delete workspace data as well, pass both `--purge-workspace` and `--confirm-delete-workspace` explicitly.

---

## 5. Second-Mac Verification Boundary (`V15`)

Automated clean-directory installation, `doctor` diagnostics, space-in-path Node 22 execution, MCP configuration merging, and sample workspace initialization are verified in isolated local environments on the development Mac. The following checks genuinely require a **second physical Mac** at final acceptance:
1. First-time macOS Privacy & Security / Automation (`osascript` → Adobe InDesign) approval prompt on an unseen OS account.
2. Fresh Adobe Creative Cloud sign-in, license activation, and local font availability on target hardware.
3. Clean Homebrew / Xcode Command Line Tools bootstrap on a previously unconfigured Mac.
