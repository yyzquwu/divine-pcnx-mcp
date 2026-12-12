# AGENTS.md: divine-pcnx-mcp

Read this first. The full guide to how Divine uses this connector is `docs/WORKFLOWS.md`. The connector reference is `outputs/pcnx-report-runner/README.md`.

## Routine coding decisions for Devin

For routine, reversible choices within the assigned task, take the approach you
recommend and continue without asking me to choose. Follow existing conventions,
run the relevant checks and briefly explain any meaningful tradeoff in the PR.
This includes naming, small refactors, test cases and documentation.

If a decision would change the requested outcome or needs authority you don't
have, ask one focused question and continue any independent work. Keep all
existing approvals for merges, deployments, live operations, access and data
changes. This instruction never overrides a stop condition or a required check.

## What this is

A local Windows service and MCP connector (`outputs/pcnx-report-runner`) for Divine Healthcare Services, an outpatient and recovery-housing substance use treatment provider that reports to SAPC (Los Angeles County). It drives the PCNX (Netsmart / Sage) web application in a dedicated Chrome through Playwright, downloads read-only reports and chart evidence, validates them into a local SQLite store, and serves saved data over MCP (stdio, 32 compact tools in `mcp-compact.mjs`) and a loopback HTTP API. Validated captures are archived to Divine's internal PostgreSQL database.

It runs on one Windows laptop owned by the operator (the person who runs Divine's data work; the same person `.devin/blueprint.yaml` names for sign-in). Codex automations, Claude Code sessions, T3 scheduled tasks and local scripts all call the same service and share one PCNX sign-in. A watchdog task starts the service when absent; a preflight task connects before scheduled pulls. The connector does about 40 minutes of PCNX work a day and is idle 98% of the time, so stalls and repeated exports matter far more than raw job speed.

## Hard rules

1. **Read-only to PCNX.** No clinical or billing write path. Never click Submit, Save, Sign, Finalize, New Record, Open Record or Post Inquiry. Discard only a form the connector opened and verified in the same run.
2. **Never touch a surface the connector did not open.** It is held for a person. You never click, type or close anything in a PCNX, Netsmart or Microsoft sign-in window with computer use.
3. **Never answer MFA, never type or store a password, code or TOTP seed.** Sign-in is routing only. A verification prompt means stop and message the operator.
4. **No PHI in GitHub.** No names, initials, birth dates, PATIDs, client addresses, rows, screenshots or exported files in commits, PR bodies, comments, issues or fixtures. Synthetic data only. Logs, alerts and errors carry codes, counts and masked shapes, never values.
5. **Live checks are attended, Windows only, connector only, read only.** Tools: `pcnx_status`, `pcnx_reports`, `pcnx_connect`, `pcnx_report`, `pcnx_job`, saved-data reads. Never `pcnx_billing_export`, `pcnx_billing_auth_probe` or `pcnx_inquire_month`. One export at a time, one day or one week. On a hold, a form it did not open or anything unexpected: stop and report state and code. No retry loops.
6. **A missing row means unknown, never absent.** No tool decides clinical status, enrollment, discharge, housing, eligibility or billing.
7. **Never replay a billing job that may have clicked Process.**
8. Keep existing safeguards (identity checks, date and header checks, hold rules, privacy filters). A speed-up that weakens one is a regression.

## Business rules callers depend on (details in docs/WORKFLOWS.md section 3)

- Identity = name + DOB, confirmed by the chart header. Duplicates show only in Admission (Outpatient) Client Search (`pcnx_sage_client_lookup`), not Home search. Return `near_candidates`; never merge leading-zero IDs.
- Census lists Divine site admissions only: "not on the census" is not "not in PCNX". Census Active is not proof of enrollment or occupancy (PCNX changed how discharge dates land on Oct 23 2026).
- A Final discharge form for the current main-office admission means discharged. An LOC referral is still active.
- Outpatient records live under "DIVI 405 West Manchester Blvd, Ste A+4". Other DIVI sites are housing; zero rows there prove nothing.
- Treatment-plan clocks start at signing (review 30 days, update 90; staff target about day 84). Notes are due 3 business days after service.
- RBH authorization = level of care starting "RBH"; DMC = ASAM or RSS. A positive 271 covers that month only.

## Workflows (full detail in docs/WORKFLOWS.md section 5)

| # | Workflow | When (Pacific) | Main connector use |
|---|---|---|---|
| 5.1 | Morning caseload and reminder sync | 07:30 Mon-Sat, done by 08:45 | ~12 exports, chart evidence, identity lookups |
| 5.2 | RBH / DMC authorization list emails | 08:15 / 08:25 weekdays | authorization-status (entry basis), census |
| 5.3 | Daily pulls and internal-DB capture | 06:45, 10:00, 10:45 | ~15 report windows; census, auth, notes |
| 5.4 | monday dashboards and auth date sync | 09:30 Mon-Sat, monthly | saved-data reads only |
| 5.5 | RBH roster cross-check (read-only) | 12:15 (retry 14:15) | census reuse, Admission Client Search |
| 5.6 | RBH leadership site and billing panel | Site paused, billing operator-only | census, discharge-reason, billing exports |
| 5.7 | Monthly active Medi-Cal list | monthly | county-aid-code, census, `pcnx_inquire_month` |
| 5.8 | CalOMS data-quality reconciliation | monthly | 6 CSVs, chart and document reads |
| 5.9 | Quarterly MAT report | quarterly | diagnosis and medication history |
| 5.10 | Transitional-housing discharge list | first week of month | census, discharge-reason |
| 5.11 | House contact lists | on request | census, lookups, chart header |
| 5.12 | Discharge and close-out reconciliations | ad hoc | multi-window notes/services, activity, changes |
| 5.13 | Identity checks and intake ID lookups | inside other jobs | sage lookup, patient search, match |
| 5.14 | Plan and draft worklists (new) | planned | problem-list-reminder, documents-in-draft, worklist |
| 5.15 | Billing exports for finance | operator-only | `pcnx_billing_export` (never in live checks) |

Typical windows: census 2000-01-01 to today, ALL; authorization-status `authorization-entry` 2020-01-01 to today, ALL; notes and services the last 30 days (31-day maximum per export). The `authorization-end` basis with future dates is unreliable; callers filter entry-basis rows by end date.

## Optimization priorities (targets and measures in docs/WORKFLOWS.md section 7)

1. **Fewer, shorter holds; never stall the whole queue for a local problem.** Held time was larger than work time (504 vs 433 min over 14 days). Target: held time under 10% of work time; no global hold from the connector's own windows over 15 minutes; closed-page holds release unattended; prove `signin_cluster_recovery`.
2. **Ready at Home every morning without a person.** Target: ready by 07:00 on 95% of mornings with no MFA; recoverable sign-out back to Home within 10 minutes.
3. **Export each window once; everyone reuses it.** About half of exports repeated a same-day window; census (about 4 minutes, PCNX's own time) ran 4 to 12 times a day. Target: no window more than twice a day; 60%+ of morning requests answered from saved data.
4. **Cheap window starts.** Warm windows start in 0.34 s vs 9 to 12 s. Target: two thirds of pool jobs warm; chart jobs without their own tab sign-in once a safe chart exit is observed.
5. **Lookups and inquiries that do not serialize everything.** Admission Client Search 11 s each, one at a time; inquiries exclusive. Target: 2 lookups in parallel proven safe; 190 inquiries in under 60 minutes with no per-inquiry sign-in.
6. **Cancel and expiry for queued read jobs** (none exists today).
7. **Wait instead of failing on transient states** (reads failed while disconnected; check/EFT 60%, EOB 33% failure in Nov).
8. **Batch-friendly saved-data reads** (50 patients or 500 rows in under 2 s).

Not priorities: census download time (PCNX's own), tabs instead of windows, keeping charts open between jobs.

## Testing offline

- From `outputs/pcnx-report-runner`: `npm ci`, then `npm test` (Ubuntu: `xvfb-run -a npm test`). Needs full git history for lifecycle guards.
- Set `PCNX_PYTHON`, `PCNX_PDF_PYTHON`, `PCNX_PROOF_PYTHON` to local python3 and `PCNX_POWERSHELL` to pwsh when present. See the `offline-tests` knowledge entry in `.devin/blueprint.yaml`.
- Eight test files and Windows process handling run only on Windows. Say so in the PR when touching `server.mjs`, `client.mjs`, `vault-worker.mjs`, `billing-export.mjs`, `billing-kernel.mjs`, `workflow-bridge.mjs`, `archive-bridge.mjs`, `document-pdf.mjs`, `document-printout.mjs` or `proof-scripts-support.mjs`. GitHub Actions ("Tests") runs Ubuntu and Windows on every PR.
- Pin every bug fix with a property test (`prop-*.test.mjs`) or proof (`proof-*.test.mjs`) that fails when the fix is reverted. `mcp-compact-tools.snapshot.mjs` pins the tool surface.
- Avoid full suites from 00:00 to 00:30 Pacific (wall-clock fixtures). Browser fixtures cannot prove PCNX server behaviour; list what needs a live look.
- Update `manifest.json` (Build-PCNX.ps1) when packaged files change. Before building in a Devin Windows session, run `.devin/setup-live.ps1 -Restore`.

## Testing live (Windows session, attended)

Follow the `live-pcnx-rules` and `live-check` knowledge entries in `.devin/blueprint.yaml`.

1. `pwsh -NoProfile -File .devin/setup-live.ps1` (maintenance does this; no PCNX contact).
2. `pwsh outputs/pcnx-report-runner/Connect-PCNX.ps1`, then message the operator to finish sign-in and MFA in the Desktop tab. Do not touch that window.
3. `node .devin/live-check.mjs` (readiness only), then if needed `node .devin/live-check.mjs --census-days 1`.
4. Paste only what `live-check.mjs` prints (states, codes, counts, timings). Use the main-office site or ALL.

## PR expectations

- State which workflow(s) in docs/WORKFLOWS.md the change helps and the before/after metric (offline replay or counts-only live numbers).
- Keep behaviour changes behind a config switch when they rely on unobserved real-page behaviour; default off until evidence exists.
- Update `outputs/pcnx-report-runner/README.md` and docs/WORKFLOWS.md when behaviour or facts change.
- Activation of a new release on the operator's PC is attended and done by the operator, not by a PR.
