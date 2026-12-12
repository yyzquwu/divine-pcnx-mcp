# Divine PCNX MCP

I built this local Model Context Protocol (MCP) server for the reports I pull at Divine. When two requests need the same census, I want to know whether the first export still covers the right dates and sites before I ask PCNX for another one.

The connector runs on Windows. It uses a dedicated Chrome session to read PCNX (Sage), checks each export against the request, and saves validated results in SQLite. Codex, Claude Code and local scripts can then work from the same capture, even when PCNX is offline.

[Windows releases](https://github.com/yyzquwu/divine-pcnx-mcp/releases) · [Runner guide](outputs/pcnx-report-runner/README.md) · [MCP tools](outputs/pcnx-report-runner/README.md#mcp-tools) · [Troubleshooting](outputs/pcnx-report-runner/README.md#troubleshooting)

## Start with a read-only check

After setup, I use this prompt to check the connection without opening a chart or starting a report.

> Run `pcnx_status`. Tell me the installed version, whether the service is ready and whether anything needs my attention. If it’s ready, use `pcnx_reports` to list the available reports. Don’t start an export.

For a census request, I check the sites, date range and capture time before using the result. Two requests for the same dates can cover different sites. **A missing row means the answer is unknown.** A census alone can’t establish enrollment, discharge or occupancy.

| When I need… | How I request it |
| --- | --- |
| A recent report | `pcnx_report` in `auto` mode reuses an exact, validated match up to 60 minutes old by default. Otherwise it requests an export. |
| A report under its own freshness rules | `live` can reuse a capture when policy allows it. Check `reused` and the capture time. |
| A new export | Set `max_age_minutes` to `0` in `auto` or `refresh`. This skips saved captures and can join an identical pending export. |

See [saved versus live](outputs/pcnx-report-runner/README.md#saved-versus-live) for the matching rules and exceptions.

## Install on Windows

You’ll need authorized PCNX access, Google Chrome, Node.js 24 LTS (22.13 minimum) and Python 3.12 or newer. Setup can use the runtimes bundled with Codex when available.

1. Download **pcnx-mcp-windows.zip** from [Releases](https://github.com/yyzquwu/divine-pcnx-mcp/releases). Extract it to a permanent folder such as `Documents\Divine-PCNX`.
2. Run **Install PCNX.cmd**. It installs pinned dependencies, creates the Python environment for PDFs and registers `divine-pcnx` for the current Windows user in Codex and Claude Code.
3. Reopen your MCP client. Run **Start PCNX.cmd**, select **Connect PCNX** and complete sign-in and verification in the dedicated browser. Select **Connect PCNX** again to resume waiting jobs.
4. Run the status check above. Compare the installed version with the release you downloaded. A branch can contain changes that haven’t shipped yet.

<details>
<summary>Client registration and configuration</summary>

Run `.\Install-PCNX.ps1 -NoRegister` from the extracted folder to install dependencies and write `mcp-config.toml` without editing client registrations. Use `-SkipClaude` or `-SkipCodex` to skip one client.

Keep Codex’s config in UTF-8. The installer expects one `[mcp_servers.divine-pcnx]` table with `command` and `args`. Keep `env` inline or in a following `[mcp_servers.divine-pcnx.env]` table. Duplicate entries, quoted headers, dotted keys and references outside the entry can stop setup. If preflight fails, correct the entry before trying again.

Install and rollback check both registrations. If the second write fails, the script attempts to restore the first file and reports any mismatch.

</details>

## Data and access

PCNX access is read-only. The connector doesn’t enter passwords, answer MFA prompts or change clinical or billing records. If a job is on hold, check the reason and next step in `pcnx_status`. Never retry a billing job that may already have clicked **Process**.

| Local data | Default location |
| --- | --- |
| Saved data and private session state | `work\pcnx-runner\private` |
| Downloaded reports | `outputs\pcnx-report-runner\downloads` |

Sign in separately on each machine. Keep records, exports, screenshots, credentials and session files out of GitHub. Use synthetic examples in issues and tests. Optional database archiving requires a separately configured worker.

## Maintain an installation

- **Update.** Install [GitHub CLI](https://cli.github.com/) and run `gh auth login` once. When the queue is idle, close MCP clients and stop the service. Run **Update PCNX.cmd** and reopen the client. The updater verifies the ZIP and manifest, backs up software files, and preserves local configuration and data. Check the reported backup path if recovery is needed.
- **Roll back.** Run `.\Rollback-PCNX.ps1` to list installed releases. Preview the registration change with `.\Rollback-PCNX.ps1 -To '<release>' -WhatIf`.
- **Clean up.** Run `.\Prune-PCNXReleases.ps1` to review candidates. Only `-Apply` removes eligible releases. By default it keeps the newest three, the current folder, registered releases and folders containing links or private data.

For offline development, see the [test instructions](outputs/pcnx-report-runner/README.md#development) and the [simulator guide on `devin/integration`](https://github.com/yyzquwu/divine-pcnx-mcp/blob/devin/integration/outputs/pcnx-report-runner/README.md#offline-simulator-source-checkout).
