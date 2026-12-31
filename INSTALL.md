# Installing FolioWeave Studio on macOS (`INSTALL.md`)

This guide is designed for both **human magazine editors** and **AI coding assistants (Claude Code, Claude Desktop, Codex)** so a clean Mac user can share this repository URL and ask:

> *"Install FolioWeave on my Mac and help me prepare my next magazine issue."*

---

## 1. AI-Readable Deterministic Installation Contract (Claude / Codex)

When asked to install FolioWeave on a Mac, execute these steps in order without inventing manual pairing secrets or skipping diagnostics:

1. **Inspect prerequisites before changing user files**:
   ```bash
   git clone https://github.com/Centaurioun/FolioWeave.git
   cd FolioWeave
   bun install --frozen-lockfile
   bun run folioweave-setup -- doctor --json
   ```
2. **Check the JSON `doctor` output**:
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
3. **Run automated onboarding (`auto` local mode, zero PIN/pairing friction)**:
   ```bash
   # Configure your preferred client(s): claude-desktop, claude-code, codex, detected, or all
   bun run folioweave-setup -- setup \
     --client all \
     --mode auto \
     --install-skills \
     --with-sample \
     --json
   ```
   - Optionally attach a separate editorial inbox folder (MUST NOT be inside `FOLIOWEAVE_DATA_DIR` or the Git checkout):
     ```bash
     bun run folioweave-setup -- setup --client all --mode auto --inbox "$HOME/Documents/Magazine-Inbox" --install-skills --json
     ```
4. **Verify end-to-end readiness**:
   ```bash
   bun run folioweave-setup -- doctor --json
   npm run --silent fw -- doctor
   ```
   - Start the local workbench UI when needed:
     ```bash
     npm run start
     # Canonical URL: http://127.0.0.1:3000
     ```
5. **Proceed to editorial preparation**:
   - Use the installed skills (`folioweave-issue-production`, `folioweave-design-dna`, `folioweave-editorial-qc`) and MCP tools (`production_doctor`, `next_issue_step`).
   - On the first native Adobe InDesign run on a new Mac, macOS displays a system Automation permission dialog (`osascript` → Adobe InDesign). Prompt the user once to click **Allow**, then continue.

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

### What `folioweave-setup` Does Safely
- **Non-destructive MCP config merge**: Updates only the `folioweave` entry in:
  - Claude Desktop: `~/Library/Application Support/Claude/claude_desktop_config.json`
  - Claude Code: `~/.claude.json`
  - Codex CLI: `~/.codex/config.toml`
  Creates a timestamped `.bak.<timestamp>` backup before modifying existing files and never overwrites unrelated MCP servers.
- **Space-in-path Node 22 safety**: When Node 22 lives under a path with spaces (such as `Application Support`), `folioweave-setup` generates a `0700` POSIX launcher (`$FOLIOWEAVE_DATA_DIR/bin/folioweave-mcp`) or `/bin/sh` positional `exec` launch spec so Claude and Codex start reliably.
- **Private local workspace (`0700`)**: Initializes `$FOLIOWEAVE_DATA_DIR` (default `~/.local/share/folioweave`) with owner-only permissions (`0700`), `auto` mode execution authority, and an optional synthetic sample project (`--with-sample`).
- **Auto local mode by default**: Single-user Mac execution runs with `FOLIOWEAVE_LOCAL_MODE=auto` (zero PINs, zero manual browser pairing). Final publication sign-off (`publicationApproved`, `printReady`) remains strictly human-controlled. Pass `--mode manual` or `--mode read-only` if you explicitly want gated approvals or read-only MCP access.

---

## 3. Upgrades, Backup, Restore & Portable Packages

See [docs/workflows/clean-mac-onboarding.md](docs/workflows/clean-mac-onboarding.md) for detailed procedures:
- **Backup before upgrading**:
  ```bash
  # Stop the FolioWeave server first, then back up your workspace:
  npm run --silent backup:local -- create-application "$FOLIOWEAVE_DATA_DIR" "$HOME/Backups/folioweave-$(date +%Y%m%d)"
  ```
- **Upgrade FolioWeave**:
  ```bash
  git pull --ff-only origin main
  bun install --frozen-lockfile
  bun run folioweave-setup -- doctor --fix
  ```
- **Restore to a clean Mac or new directory**:
  ```bash
  npm run --silent backup:local -- restore-application "/path/to/folioweave-backup" "$HOME/.local/share/folioweave"
  ```
- **Portable Issue Delivery Packages**: Exported issue ZIP packages bundle the composed `.indd`/`.idml`, linked assets (`Links/`), and SHA-256 manifest so they can be reopened offline on another Mac with the same fonts installed.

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
To permanently delete workspace data as well, pass both `--purge-workspace` and `--confirm-delete-workspace` explicitly.

---

## 5. Second-Mac Verification Boundary (`V15`)

Automated clean-directory installation, `doctor` diagnostics, space-in-path Node 22 execution, MCP configuration merging, and sample workspace initialization are verified in isolated local environments on the development Mac. The following checks genuinely require a **second physical Mac** at final acceptance:
1. First-time macOS Privacy & Security / Automation (`osascript` → Adobe InDesign) approval prompt on an unseen OS account.
2. Fresh Adobe Creative Cloud sign-in, license activation, and local font availability on target hardware.
3. Clean Homebrew / Xcode Command Line Tools bootstrap on a previously unconfigured Mac.
