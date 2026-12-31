# Clean-Mac Onboarding, Portability, Backup & Upgrade Playbook

This playbook complements [INSTALL.md](../../INSTALL.md) with operational procedures for upgrades, cold backups, portable issue packages, troubleshooting, uninstall, and the `V15` physical second-Mac boundary.

---

## 1. Automated Onboarding & Diagnostics (`folioweave-setup`)

`tools/setup-cli.ts` (`bun run folioweave-setup`) and `tools/client-setup.mjs` (`npm run setup:client`) share canonical Node 22 resolution and space-safe launcher generation:

```bash
# Inspect environment in machine-readable JSON
bun run folioweave-setup -- doctor --json

# Full clean setup with sample project, skills, and MCP client merge
bun run folioweave-setup -- setup --client all --mode auto --install-skills --with-sample

# Repair missing build artifacts, workspace permissions, or stale MCP configs
bun run folioweave-setup -- doctor --fix
```

### Multi-Version Adobe InDesign Discovery
- FolioWeave scans `/Applications` and `~/Applications` for every `Adobe InDesign*` installation (`2026`, `2027`, and future releases) and inspects `Contents/Info.plist` without hardcoding a single product year.
- When multiple InDesign versions exist side by side, `doctor` reports all detected installations and selects the newest installation meeting the `>= 18.5.0` minimum.

### Space-in-Path Node 22 Handling
- If Node `22.23.3` resides in a directory containing spaces (for example `~/Library/Application Support/.../node`), `folioweave-setup` writes an owner-only (`0700`) POSIX launcher script under `$FOLIOWEAVE_DATA_DIR/bin/folioweave-mcp` when the workspace path is space-free, or uses `/bin/sh -c 'n="$1"; e="$2"; shift 2; exec "$n" "$e" "$@"'` positional execution when needed.
- Direct `setup:client` fragment output also handles spaces cleanly without word-splitting errors.

---

## 2. Safe Upgrades & Migrations

1. **Stop any running FolioWeave server** so its exclusive data-root lease is released cleanly.
2. **Create a cold verified backup** before pulling updates:
   ```bash
   DATA_DIR="${FOLIOWEAVE_DATA_DIR:-$HOME/.local/share/folioweave}"
   npm run --silent backup:local -- create-application "$DATA_DIR" "$HOME/Backups/folioweave-pre-upgrade-$(date +%Y%m%d-%H%M%S)"
   ```
3. **Update repository and rebuild**:
   ```bash
   git pull --ff-only origin main
   bun install --frozen-lockfile
   bun run folioweave-setup -- doctor --fix
   ```
4. **Verify workspace health**:
   ```bash
   bun run folioweave-setup -- doctor --json
   npm run --silent fw -- doctor
   ```

---

## 3. Backup, Restore & Portable Project Packages

- **Cold application backup & restore**: Uses `tools/local-backup.ts` (`create-application` / `restore-application`), verifying SHA-256 manifests for `projects-v1`, `artifacts-v1`, and `native-jobs-v1` while refusing symlinks, traversal paths, and existing destination directories.
- **Volume encryption reminder**: FolioWeave does not encrypt workspace or backup files at the application layer. Keep macOS **FileVault** enabled and store off-machine backups on encrypted volumes.
- **Portable issue delivery packages**: Use `issue restore -` (`tools/folioweave.ts`) or `issue restore-reference -` with the independently recorded SHA-256 digest to unpack an issue bundle (`INDD`, `PDF`, `Links/`, `manifest.json`) into a private local directory for offline InDesign reopening. Resolve commercial font licensing on the destination Mac before final print output.

---

## 4. Troubleshooting Checklist

| Symptom | Cause | Fix |
|---|---|---|
| `Node 22.23.3+ required` | System `node` is v20/v24/v26 | `brew install node@22` or pass `--node <path-to-node22>` |
| `ENOENT` launching Node from `Application Support` | Unquoted space in shebang or shell command | Use `folioweave-setup` wrapper or `setup:client` `--wrapper` |
| `WORKSPACE_NOT_INITIALIZED` | MCP started before workspace creation | Run `bun run folioweave-setup -- setup` or `doctor --fix` |
| `DATA_DIR_SYMLINK` or `DATA_DIR_NOT_WRITABLE` | Symlinked workspace or loose permissions | Use a real directory with `chmod 700` |
| `FOLIOWEAVE_INBOX_DIR` rejected | Inbox overlaps `FOLIOWEAVE_DATA_DIR` | Move inbox to a separate folder (e.g. `~/Documents/Magazine-Inbox`) |
| `pdffonts` or `pdftoppm` missing | Poppler not installed | `brew install poppler` |
| InDesign AppleEvent denied | macOS Automation permission not granted | Approve **System Settings → Privacy & Security → Automation** |

---

## 5. Uninstallation

```bash
# Dry-run first to inspect what will be removed
bun run folioweave-setup -- uninstall --dry-run

# Remove FolioWeave MCP entries and managed skills (keeps your projects/manuscripts safe)
bun run folioweave-setup -- uninstall
```

To permanently delete `$FOLIOWEAVE_DATA_DIR` as well, pass both `--purge-workspace` and `--confirm-delete-workspace` explicitly.

---

## 6. Second Physical Mac Boundary (`V15`)

Isolated clean-directory smoke tests on a single Mac prove CLI/MCP installation, runtime build, workspace creation, sample seeding, `doctor` diagnostics, and config merging without touching existing user workspaces. Only a **second physical Mac** can verify:
- Fresh macOS TCC Automation consent flow for Adobe InDesign.
- Independent Adobe Creative Cloud license state and machine-specific font installation.
- Initial Xcode Command Line Tools / Homebrew / Bun installation from zero on blank hardware.
