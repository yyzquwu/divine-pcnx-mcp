# Divine PCNX MCP — Windows download

Source candidate: **0.17.15**, based on the installed 0.17.14 release, fixes false Home-verification timeouts and distinguishes browser-review holds from genuine report-date warnings. Home proof remains bounded and verifies authentication, dialogs/forms, page/context ownership and retained-page inventories. Existing intake, billing, privacy and date-entry safeguards are preserved. Release validation and activation receipts identify the exact installed package.

## Other machine

1. Download the latest release ZIP from this private GitHub repository while signed in to the same GitHub account. Extract to a permanent folder, such as `Documents\Divine-PCNX`.
2. Install Google Chrome. Node.js and Python can use Codex's bundled runtimes when present; otherwise install Node 24 LTS and Python 3.12 or later from their official sites.
3. Double-click **Install PCNX.cmd**. It installs pinned Node dependencies and a separate PDF Python environment, backs up the Codex configuration, and registers `divine-pcnx`. It preserves other MCP entries. Setup downloads npm from the official registry if npm is missing.
4. Reopen Codex. Open **Start PCNX.cmd**, click **Connect PCNX**, and finish the normal PCNX/Microsoft/SAGE sign-in on this machine. Connect again to resume waiting jobs.
5. Ask Codex to check `pcnx_status`; confirm the version you installed, then request a fresh report to verify your second-machine session.

Installation affects this Windows user. `Install-PCNX.ps1 -NoRegister` prepares dependencies and generates `mcp-config.toml` without changing the Codex configuration. Do not run setup from a temporary Downloads folder that you plan to remove.

The Codex `divine-pcnx` entry must keep the layout setup writes: a `[mcp_servers.divine-pcnx]` table with `command` and `args`, and `env` either inline or in a following `[mcp_servers.divine-pcnx.env]` table. Install, Update, Rollback and Prune check both registrations before they change anything. If the entry is in any other form (quoted or inline-table headers, dotted keys, a comment that mentions `divine-pcnx` outside the entry, or a duplicate), they stop with a message and change nothing. Edit that entry by hand to the layout above, or remove it, and run again. The Codex config must be saved as UTF-8 (with or without a byte order mark), the only encoding Codex reads; a file in another encoding (UTF-16, or a character saved in another code page) is refused the same way, unchanged. Install and Rollback change the Claude Code and Codex registrations together: if the second write fails, the first file is put back exactly as it was, and if that is not possible the message says which release each client is on.

## Removing old releases

`Prune-PCNXReleases.ps1` is a dry run until you add `-Apply`. Prune only removes self-contained, code-only, unregistered releases; releases that link to shared data are always kept. It always keeps the newest three releases (`-Keep` changes that number), the release it runs from, and any release a Claude Code or Codex registration uses. A release is also kept when it contains a junction or symlink, a `work` or `private` folder, a `downloads` folder with files, or a database, WAL, DPAPI, CSV or XLSX file. If a registration cannot be read with certainty, the run is refused before any further release is removed.

## Updates

Install GitHub CLI from https://cli.github.com and run `gh auth login` once on the other machine. Double-click **Update PCNX.cmd** to fetch the latest release, check it with `Verify-PCNXPackage.ps1` (its SHA-256, only allowed file names and no private data, every file listed once in the manifest with a matching hash, the required helpers, matching versions and the generic `config.json`), and replace only manifest-listed software files. A release that fails this check is refused before anything is backed up or replaced, the download is removed, and the message gives the reason. Each manifest path must be a plain relative path inside the release, and the local `config.json` is never replaced. Every file is backed up before any is replaced; if a file cannot be replaced or setup then fails, the previous files are put back, and every outcome names the backup folder. The updater refuses to run while the local service or MCP is running. Close Codex and stop the local PCNX service while idle, then update and reopen Codex.

Saved data stays under `work\pcnx-runner\private`; exports stay under `outputs\pcnx-report-runner\downloads`. Updates preserve both. GitHub contains software only: no patient database, exports, documents, passwords, browser profiles, sign-in sessions, or connection tokens. You must sign in separately on each machine. GitHub distributes this Windows application; the MCP and PCNX browser still run locally.

New development on the source machine must be published as a new release before the other machine can download it. This package does not add a scheduled publisher.

The complete application documentation is in `outputs/pcnx-report-runner/README.md`.

References: [GitHub release downloads](https://cli.github.com/manual/gh_release_download), [Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

Version 0.14.7 includes fresh report access, saved-data retrieval, optional database archive integration, faster encrypted checkpoints, unattended report-search recovery, and the latest PDF reader recovery. Database archiving requires the separately configured Divine database worker; its private configuration is not distributed in this package.
