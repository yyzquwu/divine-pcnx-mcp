# How Divine uses the PCNX connector

This guide is for engineers and coding agents who change the connector in this repository. It describes the real work the connector does every day at Divine Healthcare Services (an outpatient and recovery-housing substance use treatment provider in Los Angeles County, reporting to SAPC), what each job needs from the connector, what has gone wrong, and what "faster" or "better" means for each job.

The connector itself is documented in `outputs/pcnx-report-runner/README.md`. This file does not repeat that reference. It explains why the features exist and which ones matter most.

Facts below come from the operator's job records and incident notes, October to December 2026. Numbers are aggregates. Where a number is old, the date is given. When this file and the code disagree, the code wins; please fix this file in the same PR.

Contents:

1. Where the connector runs today
2. Hard rules
3. Shared business rules
4. Daily schedule at a glance
5. Workflows (one section each)
6. Known failure patterns across workflows
7. Optimization priorities
8. How to measure

---

## 1. Where the connector runs today

| Item | Today |
|---|---|
| Machine | One Windows laptop that belongs to the operator (the person who runs Divine's data and automation work). It is also the server for Divine's internal database. |
| Process | `node mcp.mjs` (MCP over stdio) starts the local HTTP service (`server.mjs`, loopback port 4127) on demand. The service drives one dedicated Chrome: one main window plus up to 4 worker windows. |
| Callers | Codex automations (scheduled agent threads), Claude Code sessions, T3 scheduled tasks, and local scripts that call the loopback HTTP API. All of them use the same service and the same PCNX sign-in. |
| Release | Installed releases live side by side; `Rollback-PCNX.ps1 -To <release>` is the standard handover (graceful stop, re-point both client registrations, verified start). Version at the time of writing: 0.19.1. |
| Scheduled helpers | A watchdog task every 5 minutes starts the service when it is absent (it never kills anything) and then does one non-interactive connect. A preflight task does a non-interactive connect several times a day before the scheduled pulls. A health watch reads status and `alerts.jsonl` and raises notices. |
| Sign-in | The operator's own PCNX account. Unattended sign-in is routing only (Enterprise button, Netsmart ID step when the prefilled ID matches a stored hash, Divine system chooser). Microsoft MFA always needs the operator. |
| Keep-alive | Enabled on the operator's install by config (`keep_alive_minutes`). It only moves the pointer while idle at clean Home. SAPC permitted this for this connector. |
| Downstream | Every validated CSV capture and verified billing file is archived into Divine's internal PostgreSQL database by a background worker. |
| Power | It is a laptop. Lid-close standby on battery has caused many missed mornings. Jobs must survive sleep, network loss and wake. |

Devin sessions run the same code on a cloud Windows VM for attended live checks only (see `.devin/blueprint.yaml`). A concurrent sign-in from the Devin VM did not sign out the operator's PC session (checked Dec 9 2026).

## 2. Hard rules

These are not negotiable. A PR that weakens one will be rejected.

1. **Read-only to PCNX.** No clinical or billing write path. Never click Submit, Save, Sign, Finalize, New Record, Open Record or Post Inquiry. The only form the connector may discard is one it opened and verified in the same run.
2. **Never touch a surface the connector did not open.** A form, dialog, tab or window that may hold a person's work is held for a person. Agents (including Devin) never click, type or close anything in the PCNX window with computer use.
3. **Never answer MFA or type a password.** Sign-in is routing only. A verification prompt means stop and tell the operator.
4. **No PHI in GitHub.** No names, initials, birth dates, PATIDs, client addresses, rows, screenshots or exported files in commits, PR bodies, comments, issues or test fixtures. Synthetic data only. Logs, alerts and errors carry codes, counts and masked shapes, never values.
5. **Live checks are attended and go through the connector only.** The operator signs in himself. Use only read tools (`pcnx_status`, `pcnx_reports`, `pcnx_connect`, `pcnx_report`, `pcnx_job`, saved-data reads). Never `pcnx_billing_export`, `pcnx_billing_auth_probe` or `pcnx_inquire_month` in a live check. One small export at a time (one day or one week). Report counts, states and timings only. On any hold or surprise, stop and report; do not retry in a loop.
6. **A missing row means unknown, never absent.** No tool decides clinical status, enrollment, discharge, housing, eligibility or billing. Tools return evidence; callers apply the rules in section 3.
7. **Never replay a job that may have clicked Process on a billing form.**

## 3. Shared business rules

Callers apply these rules, not the connector. They explain which reports and fields matter, and why a wrong or missing value is costly.

| Rule | What it means for the connector |
|---|---|
| **Identity = name + date of birth.** A PATID is written anywhere only after name + DOB match and the chart header shows the same name and DOB. | `pcnx_sage_client_lookup`, `pcnx_patient_chart` (header) and `pcnx_match` must never merge, guess or drop candidates. |
| **Duplicates show only in Admission (Outpatient) Client Search.** Home search can return one record when two exist. A duplicate is the same name and the same DOB under two PATIDs. Same name with a different DOB is a different person. Always use the PATID the admission is on. | `pcnx_patient_search` (Home search) is not enough for "does this person exist". `near_candidates` (middle initial, middle name, two-part surname, same DOB) must be returned; 22 of 37 saved "no exact match" lookups had one. A first/last name swap in PCNX has also caused misses. |
| **Census lists Divine site admissions only.** "Not on the census" never means "not in PCNX". Report three states: admitted, client record only (admission pending), no record found (with the searches named). | Absence claims need the Admission Client Search and a named scope. |
| **A Final discharge form means discharged.** A Final form in Discharge Reason for the client's current main-office admission, with no later admission, means the client is out, even if the census still says Active. Do not ask staff. | Discharge Reason rows (PATID, program, form date, form status) are load-bearing. |
| **Census "Active" is not proof of enrollment or occupancy.** Since Oct 23 2026 the PCNX Census report puts every discharge date on the client's most recently started admission; when that row is a housing stay, the date disappears. About 80 outpatient clients showed as open though they have a Final discharge form. Open RBH housing stays on the census far outnumber real residents (about 480 open stays vs about 87 residents in December). | Never build a "still active" decision on census status alone. Callers cross-check Discharge Reason and later admissions; the housing roster decides who lives in a house. |
| **An LOC referral is still active.** A Higher or Lower Level-of-Care referral is not a discharge while PCNX shows an open main-office episode. | Do not treat referral reasons as discharge signals. |
| **Main-office program.** Nearly all outpatient records are under the site "DIVI 405 West Manchester Blvd, Ste A+4". Other DIVI sites are recovery-housing (RBH/RH) locations; one has no records at all. | A zero-row result from a housing site is expected and proves nothing. Live tests use the main-office site or ALL. |
| **Treatment-plan clock starts at signing.** SAPC: outpatient plan review every 30 days and update every 90; residential 15 and 30. Staff aim for the 90-day update around day 84 to 85. | Prefer PCNX's own Next Review / Next Update dates (Problem List Reminder). Count from the signed date only when the source has one. |
| **Progress notes are due 3 business days after service (crisis: 1 day).** | `pcnx_worklist drafts-aging` default. |
| **Authorizations.** RBH authorization = level of care starts with "RBH", use the latest Approved End Date. DMC (outpatient) authorization = level of care starts with ASAM or RSS; contingency-management (RI) approvals do not count. An active authorization does not mean enrolled. `authorization-entry` is a data-entry date, not an approval date. | Authorization Status rows must keep overlapping, replacement and future authorizations distinct. |
| **Medi-Cal eligibility.** A positive 271 response proves coverage for that month only. No response means unknown, not ineligible. A billing gap with ongoing progress notes usually means a Medi-Cal lapse, not a stale record. | County Aid Code coverage comes from each row's Eligibility Period, not the posted date. |
| **Stale record.** An open outpatient admission is stale only if there is no billing since about three months ago AND no progress notes in the latest capture. | Needs both the services and the notes reports. |
| **Counselor of record.** Taken from the latest progress-note / provider-services rows (who runs individual sessions), not from a few covering notes. Intake staff are never the treating counselor. | Notes and services exports need the staff column intact. |
| **Holds go to PCNX first.** Agents dig into PCNX (episodes, documents, notes, identity search) before holding a case for a person. A case stays held only for a real contradiction inside PCNX. | Chart, document and lookup tools must be fast and reliable enough to answer most questions without staff. |

## 4. Daily schedule at a glance

> This table is the historical `--day weekday` benchmark. For the Dec 11, 2026 PC schedule and exclusions, see [current replay](../outputs/pcnx-report-runner/README.md#current-operations-replay).

Times are Pacific. Each job is a caller of the same connector. Several overlap in the morning, which is when holds and sign-in problems hurt most.

| Time | Job | Main PCNX use |
|---|---|---|
| Every 5 min | Watchdog | Starts the service if absent; one non-interactive connect |
| 06:35 to 17:50, several times | Preflight | `GET /api/status`, non-interactive session open |
| 06:40 | Internal DB daily build | Saved data only |
| 06:45, 10:45, 16:30 | Daily pulls | About 15 report windows per run |
| 07:30 (Mon to Sat) | Caseload and reminder sync | About 12 exports + chart evidence + identity lookups |
| 08:15 / 08:25 (Mon to Fri) | RBH / DMC authorization list emails | Authorization Status + Census (shared export) |
| 09:00 | monday native reminder emails fire | None (depends on the 07:30 job finishing by 08:45) |
| 09:15 | Dashboard census | Census |
| 09:30 (Mon to Sat) | monday dashboards daily check | Reuses morning captures; no new exports |
| 10:00 | Internal DB capture | Census, Authorization Status, Progress Note Status |
| 11:00, 17:00 | RBH leadership site refresh | Census, Discharge Reason, services, billing files |
| 11:15 (weekdays) | Projection shadow | Saved data |
| 12:15 (retry 14:15) (Mon to Sat) | RBH roster cross-check | Census (reuses 11:00 if under 3 h), Admission Client Search |
| 13:00 | RBH billing worker | Billing exports (outside blocked hours) |
| Monthly / quarterly | Eligibility list, CalOMS reconciliation, housing discharge list, MAT report, dashboards monthly refresh | See section 5 |

---

## 5. Workflows

Each workflow lists: purpose, who uses the result, when it runs, connector tools and reports with typical date ranges, outputs, rules it depends on, failures seen, and what "better" means.

### 5.1 Morning caseload and reminder sync

- **Purpose.** Keep each counselor's caseload on monday.com correct (who is active, who was discharged, who is assigned to whom) and arm the reminder emails for authorizations, plan reviews and plan updates that are due.
- **Who uses it.** Counselors (their caseload dashboards and reminder emails), the clinical operations lead, authorization coordinators.
- **When.** 07:30 Monday to Saturday (a Codex automation). Exports and chart capture must finish by about 08:40 so markers are released by 08:45; monday's native email rules fire at 09:00. There is no catch-up by design: a missed morning means missed reminders.
- **Connector use.**
  - About 12 catalog exports per run: census (2000-01-01 to today, ALL), discharge-reason, authorization-status (`authorization-entry`, 2020-01-01 to today, ALL), progress-note-status and both provider-services reports (last 30 days, 31-day maximum), and others.
  - Chart evidence for due cases: `pcnx_patient_chart`, `pcnx_document_detail` / `pcnx_document_batch`. Printouts were dropped from the critical path after a date-dialog hold.
  - Identity: `pcnx_sage_client_lookup`, `pcnx_match`.
  - Gates: `pcnx_status` before and during the run; its own jobs are tracked by id so chart capture can run in parallel with its exports.
- **Outputs.** monday caseload fields, counselor assignments (unattended writes allowed since Dec 8 2026 for verified name + DOB + chart header + admission PATID), reminder markers, a run folder with `summary.json`, a daily exceptions note to the operator.
- **Rules.** Identity, Final discharge form, LOC referral, census flip, counselor of record, treatment-plan timing, the caseload resolution rules (duplicate PATIDs: most recent activity wins; PCNX DOB wins over monday).
- **Failures seen.**
  - Sign-in or review holds on almost every scheduled run Nov 3 to Nov 12 2026: 0 writes. 0 counselor writes from Nov 21 to Dec 8.
  - A review hold left by an attended late-night session blocked the next morning (Oct 30).
  - Laptop asleep with the lid closed until 08:26 (Oct 30).
  - `REPORT_DATE_REVIEW_REQUIRED` window from 03:12 blocked all 12 exports (Dec 8).
  - A stuck shared lease from another job blocked writes for 3.5 days (Nov 9 to 12).
  - Its 12 exports stayed queued after a failed run because there is no cancel; they ran later when nobody needed them (Dec 8).
  - The 12 exports were sequential (11 to 13 minutes) before parallel workers.
- **Better means.** Ready at clean Home by 07:00 without a person. The 12 exports answered from a shared morning pull, not re-exported. Exports plus chart evidence done by 07:50. Zero holds created by the connector's own windows. A queued job the caller no longer needs can be cancelled.

### 5.2 RBH and DMC authorization list emails

- **Purpose.** One weekday list of clients whose authorization is past due, ending within 10 days, or missing, so renewals are submitted on time. RBH is recovery bridge housing; DMC is outpatient treatment. A client stays on the list until PCNX shows the approved renewal.
- **Who uses it.** Authorization and billing coordinators (two recipients).
- **When.** RBH 08:15, DMC 08:25, Monday to Friday. They run 10 minutes apart so they share one export.
- **Connector use.** `pcnx_report` authorization-status (`authorization-entry`, 2020-01-01 to today, ALL); census for discharges; `pcnx_authorization_review` as an independent cross-check (31 of 31 agreed on the first run).
- **Outputs.** A one-page PDF and a short cover note, sent from the operator's mailbox.
- **Rules.** Who lives in housing comes from the housing roster, never from census Active RBH rows (415 open vs 84 real on Dec 1). RBH and DMC authorization definitions (section 3). Census-discharged clients drop off.
- **Failures seen.** The old per-client reminders never fired once (Oct 16 to Dec 1) because they depended on the 07:30 job's PCNX gate. A review hold on Dec 1 left the newest export a day old (the list tool refuses an export older than 4 days).
- **Better means.** A same-day validated capture is always there by 08:00. The `authorization-end` basis with future dates is unreliable (2 of 16 requests ever completed); callers use the entry basis and filter by end date, so that path must stay fast.

### 5.3 Scheduled daily pulls and internal-database capture

- **Purpose.** Keep a fresh, validated copy of the core reports so other jobs read saved data instead of exporting again. Feed the internal database (the long-term record and the base for future reports).
- **Who uses it.** Every other workflow; leadership reports built from the database.
- **When.** Daily pulls 06:45, 10:45, 16:30 (about 15 report windows per run). Internal DB capture 10:00 (one try a day, start cutoff about 10:35). Preflight connects before them.
- **Connector use.** `pcnx_report` mode `auto`/`refresh` (or HTTP `/api/data/fetch`, `/api/data/live`) for census (2000-01-01 to today, ALL), authorization-status (entry basis, 2020-01-01 to today, ALL), progress-note-status (last 30 days), provider-services closed and submitted (31-day windows), discharge-reason, county-aid-code, financial-eligibility-change, medication-history, diagnosis-history. `pcnx_source_set` for saved, pending and missing windows. `pcnx_workflow` / `pcnx_workflow_status` for the database workflow engine.
- **Outputs.** Connector snapshots (SQLite) and archive rows in PostgreSQL.
- **Failures seen.** Pulls at 06:45 and 10:45 failed with `report_review_hold` (Dec 7). The 10:00 capture never ran when the connector was held. Census and authorization workers that hit a dialog at start-up turned a sign-in problem into a global review hold (Dec 1, Dec 5). Before December, about half of report exports repeated a window already pulled the same day, and census was pulled 4 to 12 times a day with the same window.
- **Better means.** Each core window exported about once per Pacific day (or per freshness window) and reused by everyone. No pull lost to a hold the connector could have cleared itself.

### 5.4 monday dashboards and authorization date sync

- **Purpose.** Keep the monday.com dashboards (10 counselor dashboards, housing, client tracking, data aggregation) correct, and fill the authorization end-date columns that drive reminders.
- **Who uses it.** Counselors, housing and authorization coordinators, leadership.
- **When.** 09:30 Monday to Saturday; monthly refresh on the second business day; dashboard census at 09:15.
- **Connector use.** Reuses the morning captures (no new exports in the daily check). The sync reads authorization-status and census through saved-data tools (`pcnx_query`, `pcnx_patient_cohort`) in batches of 8 patients (25 exceeded the MCP client timeout).
- **Outputs.** monday columns (latest Approved End Date for DMC and RBH, a flag OK / Lapsed / No auth / Discharged with auth active), a freshness board, receipts.
- **Rules.** PCNX wins over hand-typed dates; never blank a date; conflicts hold. An active authorization does not mean enrolled.
- **Failures seen.** Morning snapshots missing because the 07:30 job was blocked. Saved-data reads that returned too much for one MCP call.
- **Better means.** Saved-data reads fast and small (fields, paging with `next_query`) so batches can grow. Freshness visible per report.

### 5.5 RBH roster cross-check and housing presence

- **Purpose.** Compare the housing roster (who actually lives in each house) with PCNX admissions and the intake board. Catch new residents nobody added and people who left. Add clear-cut new admissions automatically (at most 3 a day).
- **Who uses it.** Housing managers, the case manager, the program director.
- **When.** 12:15 Monday to Saturday, retry at 14:15 only if incomplete.
- **Connector use.** Census (reuses the 11:00 capture when under 3 hours old), discharge-reason. For census-missing people: `pcnx_sage_client_lookup` (last name, first name, exact DOB; at most 8 people per run; double surnames get an extra search). `pcnx_match` for saved IDs.
- **Outputs.** Tiered lists to the operator; up to 3 roster additions a day.
- **Rules.** Identity; three-state presence (admitted / record only / no record); a new PCNX housing admission that an intake confirms for the same house goes on staff lists the same day.
- **Failures seen.** Blocked by PCNX holds and by failed roster/monday reads (Dec 7). Admission Client Searches run one at a time, about 11 s each. 28 queued lookups failed in 2 s with `UNEXPECTED_OPEN_FORM` (Dec 7) before 0.19.1 made them wait.
- **Better means.** Lookups that never fail because of a surface they did not open. Two lookups at a time if proven safe. A lookup result that always carries `near_candidates`.

### 5.6 RBH leadership site refresh and billing panel

- **Purpose.** A leadership website with housing occupancy, service tiles and RBH billing figures.
- **Who uses it.** The program director and leadership.
- **When.** 11:00 and 17:00 for the site; a billing worker at 13:00 daily (weekly backfill). The billing worker is blocked from 09:30 to 12:30 and 15:00 to 19:30 so it never competes with morning work. A housing PDF used to be produced here; it was retired on Dec 8 2026 because the live roster replaced it.
- **Connector use.**
  - Census (2025-01-01 to today, ALL), discharge-reason (about the last week), provider-services.
  - Billing: `pcnx_billing_export` for `contract-performance-2023` (month windows), `check-eft` (one file per check, groups of 25), `eob-summary`. Operator-run only; never in a Devin live check.
- **Outputs.** Site data files; billing files archived to the database; an 8-day billing freshness line on the page.
- **Rules.** Billing data older than 8 Pacific days is labeled. Services are billed later than delivered; low early-month service tiles are billing lag.
- **Failures seen.** The site runner requires zero active and zero set-aside workers, so one set-aside worker blocks the site stage. Check/EFT failed 60% of the time and EOB summary 33% (Oct 21 to Nov 11); the 20th check of one week opens a dialog every time; 4 of 7 files of one week were quarantined (`REPORT_MISMATCH`, needs a person). Sign-out during a check/EFT pass. Lid-close sleep made scheduled installs miss.
- **Better means.** Billing jobs that fail cleanly and early (before Process) and never leave a hold that blocks the next morning. A set-aside window that does not stop unrelated reads.

### 5.7 Monthly active Medi-Cal list (the "medical necessity" list)

- **Purpose.** In this organization, "medical necessity list" means clients whose Medi-Cal is active, so they are eligible for outpatient treatment. It is not SAPC's six-month medical-necessity deadline. Since Dec 2026 the eligibility lead runs the monthly 270 eligibility checks herself; the job became "all active outpatient clients as of month end, including new intakes".
- **Who uses it.** The eligibility lead (copied: intake, clinical operations, authorization coordinators).
- **When.** Monthly, first days of the month.
- **Connector use.** `county-aid-code` (posted 271 responses, agency-wide, export dates covering the month), census, discharge-reason, provider-services and progress-note-status (stale rule). Historical checks: `pcnx_inquire_month` (about 40 s each, at most 3 in flight; about 190 a month when used; operator approval needed for bulk runs).
- **Outputs.** A one-page PDF to staff.
- **Rules.** Medi-Cal and stale-record rules; Final discharge form at the main office only (a housing-site form is a housing exit); RBH residents must be included (they were missed once because they had no 271 that month).
- **Failures seen.**
  - Dec 4 2026: every historical inquiry hit `SIGN_IN_REQUIRED` seconds after a verified Home. Each inquiry opened a new runner whose restored session landed on the login page, and the reconnect gate (5-minute gap) refused the routing; the held job re-ran after each sign-in and kept PCNX signed out. Clearing it needed a kill and a manual store edit because there is no cancel. Fixed in 0.18.56 to 0.18.58 (inquiry on an owned task page in the main context).
  - The cleanup left the 270 form open once (the pinned Discard handle went stale after PCNX re-rendered the form), causing a worker review hold.
  - Some inquiries end `INQUIRY_REVIEW_REQUIRED` (no coverage lines, or a guarantor list timeout).
  - Eligibility inquiries are exclusive: on a bulk day (153 inquiries) the median wait was 7 minutes.
- **Better means.** No sign-in per inquiry; a bulk run of about 190 inquiries in under an hour without blocking other reads; a clean, verifiable form close every time.

### 5.8 Monthly CalOMS data-quality reconciliation

- **Purpose.** SAPC sends a monthly CalOMS data-quality workbook. Divine fills one comment column per flagged row with the client's current CalOMS treatment status and level of care, backed by PCNX.
- **Who uses it.** The clinical operations lead, who returns it to SAPC.
- **When.** Monthly, when the workbook arrives.
- **Connector use.** Six CSVs: census, discharge-reason, progress-note-status (two 31-day windows), provider-services closed and submitted. Chart reads for exceptions: `pcnx_patient_chart` (index, LOC), `pcnx_document_detail` / `pcnx_document_batch` on CalOMS admission and discharge forms, `pcnx_document_coverage`.
- **Outputs.** The workbook (only the comment column changes) and a follow-up email.
- **Rules.** Latest contact date = latest Final, client-present, billable note or non-voided closed or submitted claim at the main office. Read the CalOMS form preview (admit date and LOC inside the form) before writing a comment; the chart list alone misled rows once.
- **Failures seen.** Chart reads ran into an `UNEXPECTED_OPEN_FORM` review hold that only the operator could clear. Identical duplicate site-admission forms cannot be told apart (`DOCUMENT_AMBIGUOUS`). CalOMS previews have no Draft/Final field.
- **Better means.** Chart and document reads that do not leave holds; batches of document reads per patient; clear evidence fields (form type, form date, LOC) so fewer rows need a person.

### 5.9 Quarterly MAT progress report

- **Purpose.** A quarterly report to the state's MAT program contractor (patients, practitioners, software).
- **Who uses it.** The clinical operations lead submits it.
- **When.** Quarterly (next due late January 2027).
- **Connector use.** Diagnosis history (`diagnosis-history`, `diagnosis-date` basis, quarter window, ALL) and medication history; census for the active population. Most counts come from the monday MAT board and the CalOMS workbook.
- **Rules.** Same-date diagnosis ties change counts by one; settle by rule, not by guess.
- **Better means.** Reliable history exports (they time out more and are not retried on timeout).

### 5.10 Monthly transitional-housing discharge list

- **Purpose.** A list of housing clients and their expected discharge dates for selected houses.
- **Who uses it.** The case manager.
- **When.** First week of each month (Monday and Wednesday 09:30, does nothing after day 7). Leaves an Outlook draft; never sends.
- **Connector use.** Census (open housing stays), discharge-reason; roster and intake from monday.
- **Rules.** The census alone overcounts: open RBH stays for people who left are a backlog. The roster decides who lives there. PCNX + roster agreeing beats a different monday date. The RBH discharge form is due the day the client leaves.
- **Better means.** Fresh census on demand without a second export the same day.

### 5.11 House contact lists and on-demand housing questions

- **Purpose.** One-page lists of current residents at given houses, and ad hoc "who is at house X" questions.
- **Who uses it.** The case manager and housing managers.
- **When.** On request.
- **Connector use.** Census with recent admissions (last 30 days), `pcnx_sage_client_lookup` for new names, `pcnx_patient_chart` (header) for identity.
- **Rules.** A new PCNX housing admission confirmed by an intake for the same house goes on the list, marked new. A roster-only list is wrong on move-in day (missed a resident once).
- **Better means.** Quick live census or saved reuse within minutes; fast identity lookups.

### 5.12 Discharge and close-out reconciliations

- **Purpose.** Find records that should be closed in PCNX (open outpatient admissions with no services, open housing stays for people who left) and records wrongly shown as active.
- **Who uses it.** The clinical operations lead and housing coordinators, who finish discharges in PCNX.
- **When.** Ad hoc; several times a month.
- **Connector use.** Census (full history), discharge-reason (wide windows), provider-services and progress-note-status (several 31-day windows via `pcnx_source_set`), `pcnx_patient_activity` (latest service per source), `pcnx_changes` / `pcnx_snapshot_changes`, chart reads for contradictions.
- **Rules.** Final discharge form; LOC referral; census flip; stale-record rule; never ask staff what PCNX already answers.
- **Failures seen.** `pcnx_changes` could answer "0 changed" when the two captures' windows did not overlap (about a third of services and notes capture pairs); fixed in 0.19.0 but worth guarding. Chart reads cannot show whether a site admission record is open (the admission form has no status or end date).
- **Better means.** Multi-window note and service reads that are cheap (saved windows reused, only missing windows exported).

### 5.13 Identity checks and intake ID lookups

- **Purpose.** Find the right PATID for a person, detect duplicates, and answer "is this person in PCNX".
- **Who uses it.** Intake, housing, the caseload job, every reconciliation.
- **When.** Inside other jobs and on demand. About 360 Admission Client Searches in two weeks (Nov 24 to Dec 8).
- **Connector use.** `pcnx_sage_client_lookup` (Admission Outpatient Client Search; name, Patient ID and DOB only; never opens or creates a client), `pcnx_patient_search` (Home search), `pcnx_patient_chart` (header check), `pcnx_patient_ids` (leading-zero variants), `pcnx_match` (up to 200 rows).
- **Rules.** Identity, duplicates, three-state presence, near candidates.
- **Failures seen.** A name-only match once put a wrong ID on a monday record. Home search missed 13 of 15 existing clients in one check. Sage grid names are "FIRST [MIDDLE] LAST" in capitals with no comma; an earlier fix assumed a comma. Lookups failed in a burst when the main window showed a form.
- **Better means.** Each lookup a few seconds on a warm window; never a false "no match" when a near candidate exists; leading-zero IDs never merged silently.

### 5.14 Treatment-plan and draft-document worklists (new)

- **Purpose.** Lists of plans due for review or update and documents stuck in draft, so counselors finish them on time.
- **Who uses it.** Counselors and the clinical operations lead.
- **When.** Planned for the morning job and dashboards.
- **Connector use.** `problem-list-reminder` (`next-review` or `next-update` basis, future dates allowed), `documents-in-draft`, `pcnx_worklist` (`plans-due`, `drafts-aging`, `authorizations-ending`, `no-recent-service`, with `rules: true` for SAPC windows).
- **Status.** As of Dec 3 2026 no Problem List Reminder snapshot had ever been saved on the live install; both reports stay `deferred` in the archive until the database accepts them. Report titles may need `report_title_overrides`.
- **Better means.** A first proven live capture of each, counts only, and stable column checks.

### 5.15 Billing exports for finance

- **Purpose.** Contract performance, check/EFT and EOB files for monthly finance figures (all programs, and RBH on the site).
- **Who uses it.** The billing lead and leadership.
- **When.** The RBH billing worker (section 5.6) and month-end backfills.
- **Connector use.** `pcnx_billing_export` only (exclusive, never replayed after Process). Never part of a Devin live check.
- **Failures seen.** See 5.6. Billing is the most failure-prone path; its holds have blocked morning work.
- **Better means.** Lower failure rate, failures before Process, no lingering holds.

---

## 6. Known failure patterns across workflows

| Pattern | What happened | Impact |
|---|---|---|
| Overnight session expiry | After an overnight expiry the Netsmart ID step needs Next under PCNX's waiting overlay; the fence refused it (fixed 0.18.49). Worker tabs that hit the ID prompt first imposed a 60-minute person-wait. | Morning jobs blocked until a person signed in. |
| Half-loaded sign-in page | After wake, the sign-in page rendered without its stylesheet (Enterprise disabled, chooser with no size); the router waited forever. Fixed in 0.19.1 by reloading an inert page. | Hours of sign-out. |
| One worker failure becomes a global hold | A second retained worker within 30 minutes turns a local problem into a global review hold; under a review hold the connector never signs in. A hold whose page is already closed had no release path (Dec 1). | Whole queue stopped for 12 to 17 hours (Dec 1, Dec 5). `signin_cluster_recovery` exists but is unproven on real pages. |
| Review hold left by an attended session | A person's late-night chart or document job left a form or dialog open. | Next morning's 07:30 run blocked. |
| Holds persist across restarts | A stored review hold survived a kill and restart and needed a person to close a popup and sign in (Dec 7). | Needs the operator. |
| Per-window sign-ins | Before 0.19.1, every pool job opened a new window and signed in again: 1,094 per-window sign-ins vs 64 main-window sign-ins in 14 days; 28 of 34 stuck episodes (about 18 hours) started with a per-window sign-in failure. | Slow jobs and most stalls. |
| Report-date dialog after Process | A post-Process date check that times out ends `REPORT_DATE_REVIEW_REQUIRED` with the window kept (PCNX may have run the report). Forced refreshes hit this more. | Blocks the morning exports. |
| Laptop standby | Lid closed on battery drops the network; scheduled tasks fire late; PCNX idle-locks. | Missed mornings; sign-in failures after wake. |
| No cancel | Queued jobs from a failed caller run later anyway; the only way to stop a held job was to kill the service and edit the store. | Wasted PCNX time; risky manual fixes. |
| Repeat exports | The same report window exported many times a day by different callers (census about 230 to 270 s each, almost all PCNX's own download time). | Queue time, more chances to hit a hold. |
| Service died with its launcher | Instances started by an MCP shim died when the launching agent thread ended. The watchdog refused to start for 5 days because of a stale instance lock (fixed Nov 30). | Days of downtime. |

Measured totals worth remembering:

- Oct 21 to Nov 11: about 4,700 jobs, 9% failed; 79% were per-patient chart jobs. Nine stalls over 3 hours, about 105 hours in total.
- Nov 24 to Dec 8: jobs waited with nothing running for 504 minutes against 433 minutes of completed work. Only one job was running 93% of the time anything ran; four at once 2%.
- The connector does about 40 minutes of PCNX work a day and is idle 98% of the time. Speed of a single job matters less than not stalling and not repeating.
- Step medians: report filters 7 to 9 s, render 2.5 to 37 s, download about 1 s (census 230+ s), Admission Client Search about 11 s, new window + sign-in about 12 s, new tab + sign-in about 9 s, kept (warm) window 0.34 s.

---

## 7. Optimization priorities

Ranked by impact on the workflows above. Each item has a measurable target and how to measure it offline (tests, replay over synthetic data) and live (attended, counts only, via `.devin/live-check.mjs` or saved-data reads such as `pcnx_status` and `pcnx_usage`).

### P1. Fewer and shorter holds; never stall the whole queue for a local problem

- **Why.** Holds, not job speed, are why the morning caseload job, the authorization lists, the daily pulls and the database capture miss. Stuck time exceeded work time (504 vs 433 minutes in 14 days).
- **Targets.**
  - Held or waiting-with-nothing-running time under 10% of completed work time over 14 days.
  - No global hold caused only by the connector's own windows (own form, own popup, own viewer, own sign-in page) lasting over 15 minutes without a person.
  - A hold whose pages are gone always has an unattended release path once main Home is verified.
  - `signin_cluster_recovery` proven on a real page, then on by default.
- **Offline.** Extend `stall-1205.test.mjs`, `reliability-hold.test.mjs`, `proof-queue-holds` / `prop-queue-holds` tests with the Dec 1 and Dec 5 sequences (worker start-up dialog + popup, second retained worker, closed page). Property: for any sequence of own-surface events, the queue resumes after clean Home is proved twice.
- **Live.** `pcnx_status` `hold`, `browser_workers`, `auto_reconnect` (counts and codes); `pcnx_usage` `queue_wait_seconds` p90 and `long_running`. Never induce a hold on purpose in a live session.

### P2. Ready at Home every morning without a person

- **Why.** Every morning job assumes PCNX is ready by 07:00. Expired sessions, inert sign-in pages, worker ID prompts and standby wake-ups have each cost whole mornings.
- **Targets.**
  - Ready at clean Home by 07:00 on at least 95% of mornings where no MFA prompt appeared.
  - From a recoverable sign-out to Home within 10 minutes (median), within the reconnect budget.
  - A worker's ID prompt never delays the main window's own sign-in.
- **Offline.** `signin-inert-*`, `auto-reconnect-*`, `prop-reconnect-*`, `login-transition` tests with real-markup fixtures (the Material waiting overlay, the unstyled chooser). Add fixtures for any new real page shape, structure only.
- **Live.** `node .devin/live-check.mjs` (readiness only) at session start; `auth_session.last_task`, `auth_session.last_restart.kind`, `auto_reconnect.consecutive_failures`. Do not sign out on purpose to test recovery.

### P3. Export each window once; everyone reuses it

- **Why.** About half of report exports repeated a window already pulled the same day (Nov 2026). Census was pulled 4 to 12 times a day at about 4 minutes each; 127 needless re-pulls in 21 days. `live_reuse: "policy"` (default since 0.19.0) and job joining address this, but callers still force fresh exports with `max_age_minutes: 0` and the morning jobs each ask for their own windows.
- **Targets.**
  - `pcnx_usage` `most_repeated_windows`: no catalog window exported more than twice on one Pacific day, census at most once per 6-hour window.
  - At least 60% of morning catalog requests answered from saved data (`reused` + `reused_by_policy` + `joined` over requests).
  - Zero cases where a reused answer was older than the report's policy window.
- **Offline.** `freshness.test.mjs`, `request-keys.test.mjs`, `source-set.test.mjs`, `mcp-compact-*` tests: identical requests (any field order) share one job; policy windows respected; a failed or sign-in-waiting attempt is never hidden by reuse.
- **Live.** `pcnx_usage` for the day (counts per caller and kind). Two identical small `live` requests in a row should show `reused: true` on the second.

### P4. Cheap window starts: warm workers and no per-job sign-in

- **Why.** Before 0.19.1, 9 to 12 s of each 25 to 35 s report job was window start and sign-in, and per-window sign-in failures started most stalls. Warm windows cut a start to 0.34 s. Chart jobs still sign in their own tab (about 9 s each), and chart jobs are the bulk of all jobs.
- **Targets.**
  - At least two thirds of pool jobs start on a warm window (`worker_reused: true`).
  - Median `worker_acquire_ms` under 1 s for warm starts; under 12 s otherwise.
  - Chart jobs without their own tab sign-in, once a safe way to leave a real chart is observed (attended).
  - Zero warm windows discarded as `unusable` that were in fact at clean Home.
- **Offline.** `warm-pool.test.mjs`, `proof-workers-*`, `prop-workers-*`, `worker-lifecycle.test.mjs`, `own-page.test.mjs`. Replay real job timings (synthetic) to estimate the warm share.
- **Live.** Job `performance` fields (`worker_acquire_ms`, `worker_reused`, `task_own_page`) and `browser_workers.warm` counts after two small census or lookup requests.

### P5. Identity lookups and eligibility inquiries that do not serialize everything

- **Why.** Admission Client Searches run one at a time (about 11 s each; 73 minutes of queue waiting in 14 days). Eligibility inquiries are exclusive (median wait 7 minutes on a bulk day; about 190 a month when used) and once caused a sign-in loop.
- **Targets.**
  - `sage_lookup_parallel` 2 proven safe (two Admission forms at once never seen yet), then measured; 8 lookups finish in under 60 s.
  - A bulk run of 190 inquiries in under 60 minutes with no sign-in per inquiry and no hold.
  - `near_candidates` always present when a same-DOB variant exists.
- **Offline.** `sage-client-search.test.mjs`, `inquiry-*` tests, `identity-match.test.mjs`, `parallel-queue.test.mjs`. Never use real names; Sage grid shape is "FIRST [MIDDLE] LAST", capitals, no comma.
- **Live.** Not in Devin live checks for inquiries (they are a real Medi-Cal query). Lookups only with the operator's say-so, counts and timings only.

### P6. Cancel and expiry for queued read jobs

- **Why.** A caller that gives up leaves its queued exports to run later; a held job could only be stopped by killing the service and editing the store (Dec 4, Dec 8).
- **Targets.** A read-only, never-started job can be cancelled by its caller (by id, or all jobs for one `requested_by`). Started jobs and billing jobs keep today's rules. Optional per-request `expires_at`.
- **Offline.** Queue tests: cancel of queued, joined and started jobs; no billing job cancellable after Process; usage records the cancel.
- **Live.** None needed beyond a no-op status check.

### P7. Fail less on transient states; wait instead

- **Why.** Failure rates Oct 21 to Nov 11: check/EFT 60%, EOB summary 33%, printouts 18%, document index 10% (137 failed one by one at "Connecting to PCNX" while disconnected).
- **Targets.** No read job fails because the service is disconnected or signing in; it waits under the sign-in hold. Failure rate for non-billing reads under 3% excluding PCNX-side refusals. Each failure carries a code and `failed_step`.
- **Offline.** `reliability-*`, `queue-retry-rule.test.mjs`, `proof-queue-*`.
- **Live.** `pcnx_usage` `failed_by_code` per day.

### P8. Batch-friendly saved-data reads

- **Why.** Dashboards, reconciliations and the caseload job read many patients. Batches above 8 patients once tripped the MCP client timeout.
- **Targets.** `pcnx_patient_cohort` and `pcnx_query` answer 50 patients or 500 rows in under 2 s on a store the size of production (millions of rows); responses stay under the MCP client limit with `fields`.
- **Offline.** `store-perf.test.mjs` with a synthetic store of production size; `snapshot-compact`, `jobs-read` tests.
- **Live.** Timings of saved reads only.

Not priorities: the census download itself (about 230 s is PCNX's own and does not depend on the date window); fixed pauses in job code (a handful of 0.1 to 0.3 s); keeping a chart open between jobs (back-to-back jobs on the same patient were 1 of 115); tabs instead of windows (a new tab still signs in, about 9 s, and one bad tab would hold every worker).

## 8. How to measure

**Offline (any session).**

- The offline simulator covers all 12 catalog reports and three billing exports (FY2023+ Contract Performance, EOB Summary by Date, and Check/EFT Number). Smoke tests use fixed records by default. With `PCNX_SIM_DATA_SEED` set, the catalog and client search use a repeatable weekday-sized cohort: 190 open outpatient admissions, 480 open housing stays, and linked evidence for the report and identity workflows.
- Run the [compressed weekday replay](../outputs/pcnx-report-runner/README.md#weekday-replay) to drive the schedule above through MCP without external integrations. Compare with the [Ubuntu scorecard](../outputs/pcnx-report-runner/sim/weekday-baseline.json) on the same profile and machine. Work and hold minutes are mutually exclusive wall-time estimates sampled every 200 ms; they are not summed across jobs, and holds shorter than a sample can be missed. Readiness measures the first verified Home at startup. Job latency runs from submission to finish, and queue wait ends at first start. Catalog repeats count completed exports of identical windows; window counts are sorted per report without the window values. Worker start timings separate kept, new and unclassified starts; a `null` percentile has no samples.
- It exercises Home patient search, read-only Admission Client Search with duplicate and near-match candidates, and verified chart profile and episode-scoped ASAM reads.
- PR CI runs the short synthetic replay on Ubuntu and Windows with loopback-only networking. It gates crashes and incomplete or failed work, not timing or reuse regressions. Compare full weekday runs separately.
- From the repo root, with Node 24, the runner's npm dependencies and Chrome installed, run `node .devin/sim-contract.mjs --simulator`. It checks Home, Census and Authorization Request Status form and viewer structure, including accessible labels, selectors, URL patterns, ordered CSV headers and a 15-second fixture readiness window. It starts with a fabricated browser session in a fresh offline context, never presses Process and reports only counts and fixed mismatch probe names. The readiness window is a local probe deadline, not a CI regression threshold.
- Add `--mismatch` to deliberately replace the synthetic Census CSV and verify that only `census.csv-columns` is reported (exit 1; match exits 0; usage or setup failure exits 2). Run `node --test .devin/sim-contract.test.mjs` to verify both cases and rejection of non-simulator invocations. The checker has no live mode; it does not establish parity with an attended PCNX run.
- Document coverage includes paged All Doc indexes, exact read-only text and WebNow image previews, and synthetic Progress Note and Patient Medications PDF printouts. These fixtures do not prove live viewer behavior, chart completeness, or OCR.
- The opt-in idle-expiry fixture uses simulated server time. An expired session leaves an open Home unchanged until a Home request, but shows an expiry dialog and a synthetic sign-in popup when a new context loads Home from the old session. It does not change connector dispatch or recovery.
- The opt-in `PCNX_SIM_FAULT` fixtures model sign-in interruptions, open forms, report warnings and stalls, interrupted or corrupt catalog downloads, a disconnected viewer request, and WebNow delays. Use them to exercise the interruption paths in morning reports and chart-document reads without live traffic, real sign-in actions, or real browser crashes.
- Run `npm test` in `outputs/pcnx-report-runner` (on Ubuntu under `xvfb-run -a`). See the `offline-tests` knowledge entry in `.devin/blueprint.yaml` for the Python and PowerShell environment variables and the Windows-only files.
- Add property tests (`prop-*.test.mjs`) and proofs (`proof-*.test.mjs`) for each fix; pin the bug so reverting the fix fails a test.
- Tests that depend on the wall clock can fail just after midnight Pacific; avoid running full suites from 00:00 to 00:30 Pacific.
- Browser fixtures cannot prove PCNX server behaviour. Say in the PR which parts need a live look.

**Live (Windows Devin session, attended, counts only).**

- Follow the `live-pcnx-rules` knowledge entry in `.devin/blueprint.yaml`.
- `node .devin/live-check.mjs` for readiness; `node .devin/live-check.mjs --census-days 1` for one small census export.
- Use the main-office site or ALL. A housing site returning zero rows proves nothing.
- Report only what `live-check.mjs` prints: states, codes, counts, timings.

**Numbers to quote in a PR** (before and after, same conditions):

| Metric | Source |
|---|---|
| Held / waiting minutes vs work minutes | `pcnx_usage`, `pcnx_status` hold history (offline: replay) |
| Repeat exports per day | `pcnx_usage` `most_repeated_windows` |
| Reuse share | `pcnx_usage` `reused`, `reused_by_policy`, `joined` |
| Warm start share and acquire time | job `performance.worker_reused`, `worker_acquire_ms` |
| Sign-in recovery time | `auto_reconnect`, `auth_session` in `pcnx_status` |
| Failure rate by code | `pcnx_usage` `failed_by_code` |
| Suite result | pass / fail / pending counts, and the Windows-only files touched |
