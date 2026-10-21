# Divine PCNX MCP — Windows download

Latest packaged application: **0.14.7**, with all 39 MCP tools.

## Other machine

1. Download the latest release ZIP from this private GitHub repository while signed in to the same GitHub account. Extract to a permanent folder, such as `Documents\Divine-PCNX`.
2. Install Google Chrome. Node.js and Python can use Codex's bundled runtimes when present; otherwise install Node 24 LTS and Python 3.12 or later from their official sites.
3. Double-click **Install PCNX.cmd**. It installs pinned Node dependencies and a separate PDF Python environment, backs up the Codex configuration, and registers `divine-pcnx`. It preserves other MCP entries. Setup downloads npm from the official registry if npm is missing.
4. Reopen Codex. Open **Start PCNX.cmd**, click **Connect PCNX**, and finish the normal PCNX/Microsoft/SAGE sign-in on this machine. Connect again to resume waiting jobs.
5. Ask Codex to check `pcnx_status`; confirm version 0.14.7, then request a fresh report to verify your second-machine session.

Installation affects this Windows user. `Install-PCNX.ps1 -NoRegister` prepares dependencies and generates `mcp-config.toml` without changing the Codex configuration. Do not run setup from a temporary Downloads folder that you plan to remove.

## Updates

Install GitHub CLI from https://cli.github.com and run `gh auth login` once on the other machine. Double-click **Update PCNX.cmd** to fetch the latest release, verify its SHA-256, and replace only manifest-listed software files. The updater refuses to run while the local service or MCP is running. Close Codex and stop the local PCNX service while idle, then update and reopen Codex.

Saved data stays under `work\pcnx-runner\private`; exports stay under `outputs\pcnx-report-runner\downloads`. Updates preserve both. GitHub contains software only: no patient database, exports, documents, passwords, browser profiles, sign-in sessions, or connection tokens. You must sign in separately on each machine. GitHub distributes this Windows application; the MCP and PCNX browser still run locally.

New development on the source machine must be published as a new release before the other machine can download it. This package does not add a scheduled publisher.

The complete application documentation is in `outputs/pcnx-report-runner/README.md`.

References: [GitHub release downloads](https://cli.github.com/manual/gh_release_download), [Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

Version 0.14.7 includes fresh report access, saved-data retrieval, optional database archive integration, faster encrypted checkpoints, unattended report-search recovery, and the latest PDF reader recovery. Database archiving requires the separately configured Divine database worker; its private configuration is not distributed in this package.
