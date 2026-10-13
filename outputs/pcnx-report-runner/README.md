# PCNX Report Runner

Version 0.5.2 isolates report exports and patient reads in their own authenticated pages, preserving the patient tools, durable queue, private evidence, and original source hashes.

## Version 0.5.2 document access repair

Report exports now acquire an owned page and restore the original anchor after success or failure. A report form or return dialog left by cleanup cannot strand the next patient read on that report page. Downloads are accepted only from the report viewer and its popup chain. Original report filters and unrelated pages are preserved.

Document preflight permits a uniquely recognized report on the anchor because the read uses a fresh owned Home page. Unrecognized clinical forms, ambiguous report controls and unapproved origins remain blocked before login or navigation. Nothing is automatically discarded on the anchor.

`pcnx_status` includes `session_surface` with browser visibility, Home state and a Discard-control indicator. The runner's dedicated Chrome session may be invisible and is separate from the in-app browser. A valid signed-in session does not require signing into the in-app browser. Connect preserves open forms and only needs normal Microsoft/SAGE verification when the provider requires it.

An individual image-only Console preview can now retain up to eight PNG images at their native decoded resolution, with patient/source selection and read-only state rechecked around every capture. Captures must have stable image references and identical pixels on two reads; detached canvas capture avoids widget scaling and toolbar overlays. Saved reads verify each image path, size, PNG dimensions and SHA-256 before paging the references. `pcnx_document_detail` includes PNG content for visual reading, up to three images per tool response. Text is explicitly unavailable; no OCR text is invented, and the preview is not claimed to be a complete original document. Image-only forms in a batch should be requested individually. Unloaded or changing images still stop with a controlled source error.

## Version 0.5.1 session retention

Connect and background work reuse a valid authenticated browser even when their preferred visibility differs. Patient reads use a fresh owned page in that browser context and close only that page afterward. An existing user form remains protected by the Home/form guard. A visible verification prompt remains open when background work is requested.

Fresh task pages may follow the existing Enterprise/DIVI single-sign-on session, scoped to their own page and popups. They do not decrypt or submit credentials. A credential or MFA challenge stops the task for explicit Connect recovery; a stale-looking Home page cannot silently clear that requirement.

Authenticated checkpoints retain cookies, local storage, IndexedDB and session storage from the dedicated PCNX session. Session storage is restricted to the PCNX, Netsmart authentication and Microsoft login origins and verified owned pages; unrelated tabs cannot supply a task's session seed. The encrypted cache accepts the older storage-state format and uses atomic replacement to preserve the last good file on a failed save. Credentials are loaded only when restored authentication is insufficient; session-only restoration also works with automatic password sign-in disabled.

`POST /api/session/open` accepts `{}` for ordinary Connect or `{ "interactive": false }` for a background connection check. Connection infrastructure errors restore the prior queue pause state. Status exposes aggregate session outcomes and counters; it does not return cookies or tokens. These changes reuse authentication while the provider permits it. Microsoft or SAGE can still require normal verification after expiry, revocation, or a policy change.

The hidden Windows launcher waits for the launcher's exit with a bounded timeout and ignored stdio, avoiding inherited pipes held open by the background service. Reconnect an existing MCP process to load its updated client; the local service and MCP client have separate lifetimes.

## Version 0.5.0 patient workflow

There are 28 MCP tools. Reconnect the MCP or reopen Codex to load the new catalog. Let existing work finish before restarting the local service. Fresh chart captures use the same serialized queue and ordinary Microsoft/SAGE session; saved queries do not open PCNX.

Use `pcnx_patient_chart` for profile, document index and LOC together. It opens/searches once and captures in that order. Poll its job, then page its three component references or read each component with its existing tool. Optional `loc_episode` applies only to LOC; profile/index retain All Episodes. Components have separate hashes, capture times and source states. All three captures and files must succeed before child jobs are published together. The bundle is not an atomic EHR transaction and does not capture document bodies.

1. Use `pcnx_patients` to find the patient, then `pcnx_patient_profile` with exact `patid` and optional `expected_name`. Poll `pcnx_job`, then read the same tool with only `snapshot_id` and paging. The profile retains explicitly labeled demographics and every visible episode option. Unlabeled header values, conflicting demographics, and unknown current enrollment remain explicit.
2. Use `pcnx_patient_ids` to find exact report PATIDs that differ by numeric padding. Inspect the independently retained source names before choosing an ID. Candidates are not verified aliases and are never merged. `pcnx_patient_data` and `pcnx_patient_overview` continue to match exact strings, including leading zeros.
3. Query `pcnx_patient_overview` for compact, independently dated domains, or `pcnx_patient_data` for one domain. Domains are `admissions`, `authorizations`, `coverage`, `financial-eligibility`, `services-closed`, `services-submitted`, `discharges`, `medications`, `diagnoses`, and `progress-notes`. These return saved source rows, field mappings, source row numbers, dates, hashes, freshness, and paging. Date filters require an explicit supported recorded field. Missing, unvalidated, failed, and empty sources remain distinct.
4. Use `pcnx_patient_loc` for live recorded ASAM evidence. Its default is verified All Episodes; `episode` can be one exact observed label or option value. It never selects the first open episode or labels assessment LOC as current placement. A missing table returns unknown counts; an explicit empty marker remains separate.
5. Use `pcnx_patient_documents` for the eight-category index. Saved reads accept exact `category`, `document_type`, or `status` filters. Use `pcnx_document_detail` with `index_snapshot_id` and its exact `document_id` for a read-only Console preview. The parent hash, patient, scope, unique source metadata, and preview are verified. Identical metadata rows remain ambiguous; index ordinals are not stable EHR record identifiers.
6. Use `pcnx_document_coverage` to page the index's read-status manifest. It distinguishes unread, ambiguous, pending, failed, and captured previews. Preview capture is not an original-document or complete-chart claim. `pcnx_patient_snapshots` finds prior completed patient captures for reuse.

Use `pcnx_document_batch` for 1–5 distinct exact `document_ids` from one `index_snapshot_id`. Every source reference is checked before opening PCNX; successful previews are saved immediately as ordinary detail snapshots. The batch closes only its verified preview between documents and stops on the first capture or cleanup failure. Read the saved manifest's `batch_status`, counts and each item: a completed queue job can contain a partial batch. Earlier child snapshots remain readable, and unattempted items remain explicit. Retry selected remaining documents explicitly; a new batch is a fresh capture.

For all document tools, a saved read uses `snapshot_id` plus paging/filter options. Mixing saved IDs with live patient/document selectors is rejected rather than silently ignoring a selector. PDF reads include only metadata overlapping the requested pages, including continuation references. Preview reads page text lines and return field labels without repeating full narratives outside the requested page. Raw source evidence remains in its private hashed file.

Native PDF previews bind each page to its unique numbered, loaded text layer; the viewer may keep several pages rendered simultaneously. Page counters, source selection, patient identity, loaded elements and stable text are rechecked. Live verification captured a four-page Problem List/Treatment Plan and a three-page Progress Note. These are verified preview pages, not independently verified original files or attachments. Empty or unbound pages remain unavailable. Batch cleanup rechecks the captured final PDF page before closing its owned preview; a mismatch preserves the child capture and stops the batch.

Financial fields include service billed amounts, expected disbursements, checks, voids, adjustments, eligibility audit changes, and posted coverage details when present in the selected source. They do not establish an account ledger, patient balance, payable claim, or current insurance. Program admission rows, authorization LOC, episode provider labels, and recorded assessment LOC are separate evidence; no cross-source episode join is fabricated when identifiers are absent.

Saved admissions rows also expose original `Patient Name`, `Date of Birth`, `Age`, and `Gender` columns. Financial eligibility audit rows expose `Client`, `DOB`, `Gender`, `Address`, and `Episode Number`; these are historical audit values, not confirmed current contact information. Posted coverage retains its combined `Patid-Ep`. All original source columns remain available through patient data/overview rows. No saved report schema currently supplies phone or email.

New HTTP routes are `POST /api/patient/data`, `/api/patient/overview`, `/api/patient/ids`, `/api/patient/snapshots`, and `/api/patient/document-coverage`. Existing `/api/patient/documents` additionally accepts `profile`, `loc`, `chart`, `document`, and `documents` (a bounded batch); `/api/patient/documents/read` checks the expected snapshot type and source hashes. Fresh printout job results provide `document_count`; page-linked metadata is read through `pcnx_document`.

All eight category indexes and supported previews are available within the source's verified scope. Two printout request types are supported; populated patient-specific medication printout acceptance remains unverified. Complete original documents/attachments, ambiguous rows without stable identifiers, a full account ledger, and inferred current enrollment remain outside confirmed coverage. The coverage manifest exposes these limits instead of counting them as captured.

Run the full regression suite with `node --test --test-concurrency=1 test.mjs *.test.mjs`.

## Version 0.4.1

- Indexed queue, pending-request, freshness, and latest ALL-sites lookups avoid repeatedly reading the entire job history. Existing database tables and source records are retained; indexes are added on startup.
- MCP calls use one local HTTP request instead of a health check followed by the request. Connection recovery handles credential rotation and refused connections; an ambiguous submitted request is never automatically replayed.
- `pcnx_export` reads its exact snapshot through `GET /api/jobs/:id/export`, including exports older than the latest 100 snapshots.
- Document indexing captures each rendered grid in one browser call, verifies patient identity after page changes, and checks page ranges as well as row metadata. Loading waits remain bounded, with conservative settling when the page supplies no loading signal.
- Reports stop before discarding or closing an unrecognized open form. The standard test command includes every `*.test.mjs`, including browser-session lifecycle tests.

When installing an update, let active work finish and restart the local service while idle. Reconnect the MCP (or reopen the chat/app) to load changes to its stdio client. Existing MCP processes keep the code loaded when they started. This release retains all 18 tool names and input schemas.

## Everyday use

- Open **Start PCNX Reports.cmd** and click **Refresh census from PCNX**. The default covers all available Divine sites and admission history from January 1, 2000 through the current local date. It is a PCNX admission-record snapshot, not a confirmed housing roster.
- **Download saved census** reuses the validated file without accessing PCNX again. The page shows when the source was downloaded and whether a refresh is needed.
- In a Codex session with the `divine-pcnx` MCP loaded, ask for the latest saved census, a filtered census query, or a fresh report. The MCP starts the local service on demand. Reopen the task/app if the new tool connection has not loaded.
- When Microsoft requires verification, use **Connect PCNX**, finish verification in the dedicated window, then click **Connect PCNX** again. Waiting jobs resume with the same IDs. Do not enter passwords or verification codes in chat.
- This release refreshes on demand. It does not install a daily scheduler. This Windows computer must be awake and connected for new exports; saved queries remain available when PCNX itself is unavailable.

## MCP tools and saved data

The original 18 tools remain available: `pcnx_status`, `pcnx_reports`, `pcnx_snapshots`, `pcnx_refresh`, `pcnx_job`, `pcnx_census`, `pcnx_authorizations`, `pcnx_eligibility`, `pcnx_inquire_month`, `pcnx_financial_eligibility`, `pcnx_medications`, `pcnx_diagnoses`, `pcnx_patients`, `pcnx_patient_documents`, `pcnx_document`, `pcnx_discover_report`, `pcnx_export`, and `pcnx_connect`.

Version 0.5 adds `pcnx_patient_chart`, `pcnx_patient_profile`, `pcnx_patient_loc`, `pcnx_patient_ids`, `pcnx_patient_data`, `pcnx_patient_overview`, `pcnx_patient_snapshots`, `pcnx_document_detail`, `pcnx_document_batch`, and `pcnx_document_coverage`. All 28 use local stdio. There is no arbitrary SQL tool and no PCNX clinical/billing write tool.

Refresh returns a durable job ID. Poll `pcnx_job` until `complete`, `failed`, or `waiting_sign_in`. By default, an identical validated CSV request less than 60 minutes old may be reused; `max_age_minutes: 0` forces a source refresh. Queries show source time, request coverage/date basis, warnings, counts, and pagination. Default census/authorization queries select the latest ALL-sites snapshot; narrower snapshots require an explicit snapshot ID. Authorization source coverage may be incomplete outside its selected date range/basis.

The SQLite database is in the existing Windows-user-restricted `work/pcnx-runner/private` directory. Login/session vault entries remain DPAPI encrypted. Report data in SQLite and CSV files is not application-encrypted. Do not publish the working folder or downloads.

Jobs are queued one at a time, duplicate pending requests share one job, and a failed refresh preserves previous validated data. Jobs interrupted by a service restart are marked `INTERRUPTED` for explicit retry; queued jobs resume. Transient export errors receive at most one retry. CSV downloads are captured from both the report viewer and separate export windows. Verification failures pause the queue without repeated login attempts. Saved job results and data survive service restarts.

Source CSVs are preserved byte-for-byte. Imports verify the report structure, required columns, metadata/record counts and identifier widths before committing a snapshot and its rows in one SQLite transaction. Each snapshot records the original file's SHA-256 hash. Record counts are distinct from unique-client counts. Every response must retain source coverage and stale/error warnings.

Census downloads allow up to ten minutes after export is submitted; other reports allow two minutes. A longer wait does not confirm that an export succeeded: a validated file and completed snapshot are still required.

Download PCNX reports as CSV from a local API or a PowerShell command, without opening the app. Excel Record (.xlsx) remains optional. The service uses your encrypted login and runs Chrome invisibly on this PC.

## Reports

| Report ID | Use | Date filter |
|---|---|---|
| `progress-note-status` | Latest documented service and note status | Date of Service |
| `provider-services-closed` | Service/billing activity in closed batches | Date of Service |
| `provider-services-submitted` | Service/billing activity in submitted batches | Date of Service |
| `census` | Admission, program, discharge and last billed service context | Provider Site Admission Date |
| `discharge-reason` | Discharge reason and form status | PCNX Discharge Reason start/end date controls |
| `authorization-status` | Authorization status and dates by service/location | Required choice: authorization end, start or entry date |
| `county-aid-code` | Posted 271 eligibility responses, agency-wide | Export parameters; use each returned Eligibility Period for coverage |
| `financial-eligibility-change` | Add/Edit/Delete/Review financial eligibility audit history, agency-wide | Data Entry Date of change |
| `medication-history` | Patient Medication forms, all six slots | Begin/End Date; underlying field unconfirmed |
| `diagnosis-history` | Agency-level diagnosis history | Required diagnosis-date or diagnosis-entry |

Financial Eligibility audit rows include prior values and can refer to changes outside the selected range. Keep all source rows. Open-ended setup dates are not proof of eligibility for a particular month. The saved query supports exact PATID and audit-action filters, with pagination and source provenance. Use `pcnx_refresh` followed by `pcnx_financial_eligibility` for this workflow.

Provider Services uses the source label `Open` for the UI's still-active `Submitted` batches (PCNX Guide, July 2026, page 94). The original label is retained as `source_batch_status`; mismatches fail validation. A complete report with its required columns and an explicit `Services: 0` total is a valid empty result. Missing totals or contradictory patient rows still fail validation.

Run both billing statuses when reconciling service activity. The live Census test returned older admissions despite displaying the requested August 2026 range. The exporter preserves every returned record and flags dates outside the requested range in `date_scope` and `warnings`; do not interpret the requested range as a guarantee that all rows were admitted within it. Use an explicit history range and reconcile episode status. PCNX Active status is not proof of current occupancy. Discharge Reason excludes Recovery Bridge Housing discharge forms. Match patient ID, program/service, location and episode before deciding on a board update. Keep unmatched records and conflicting admissions/discharges for review.

Authorization `authorization-end` is useful for expiration review. `authorization-entry` tracks the report's data-entry/last-submission date; it is not an approval date. `authorization-start` filters authorization begin dates. Keep overlapping, replacement and future authorizations distinct.

## Download without opening the app

Run commands from this folder:

```powershell
.\Export-PCNX.ps1 -StartDate 2026-09-01 -EndDate 2026-09-21
.\Export-PCNX.ps1 -Report provider-services-closed -StartDate 2026-09-01 -EndDate 2026-09-21
.\Export-PCNX.ps1 -Report provider-services-submitted -StartDate 2026-09-01 -EndDate 2026-09-21
.\Export-PCNX.ps1 -Report census -StartDate 2000-01-01 -EndDate 2026-09-21
.\Export-PCNX.ps1 -Report discharge-reason -StartDate 2026-09-01 -EndDate 2026-09-21
.\Export-PCNX.ps1 -Report authorization-status -DateBasis authorization-end -StartDate 2026-09-01 -EndDate 2026-09-30
```

Dates above are examples. Choose the actual reporting cutoff and admission-history range. Programs default to all available Divine sites. To select sites, add:

```powershell
-Programs 'DIVI 405 West Manchester Blvd, Ste A+4','DIVI 1200 Walnut Ave'
```

CSV is the default. Add `-Format xlsx` for Excel. Add `-OutputPath 'C:\your-folder\report.csv'` to save an extra copy to a new filename. The command starts the service if needed and returns the output path. Keep this computer awake and connected during exports.

To run the six CSV exports together, use `Export-Reconciliation.ps1`. It requires a separate census start date and an explicit authorization date basis:

```powershell
.\Export-Reconciliation.ps1 -StartDate 2026-09-01 -EndDate 2026-09-21 -CensusStartDate 2000-01-01 -AuthorizationDateBasis authorization-entry
```

This bundle uses the ordinary range for notes, billed services, discharges and authorization changes, plus the wider census admission range. It is not a complete historical authorization register. The script stops if an export fails; already completed files remain in downloads. It does not change monday.com records.

## CSV contents

These are original PCNX Separated Values exports, with comma separators, double-quote delimiters, isolated report/page and group sections, and preserved date formatting. Report metadata precedes the column-header row; some fields contain quoted line breaks and commas. Use a real CSV parser, not line splitting. Preserve patient IDs as text when importing.

Every download has a neighboring `.json` metadata file containing the requested filters, actual selected programs, report/date basis and generation time. CSV metadata also records the one-based logical `header_row`, numeric-patient-ID `records` count, encoding and empty-result status. Where a corresponding row date is available, `date_scope` counts dates within/before/after the range and missing/unreadable values. Counts are report records, not unique clients. A metadata-only empty export has no data-header row. Original report metadata, summaries and footers remain in the CSV.

## API

Start the service without opening a page:

```powershell
.\Start.ps1 -NoOpen
```

Base address: `http://127.0.0.1:4127`. All API calls require `X-PCNX-Token` from `../../work/pcnx-runner/private/connection.json`. The token rotates on server restart; read the file after starting the service. This is a local application token, not a PCNX/vendor API key.

| Method | Path | Result |
|---|---|---|
| GET | `/api/reports` | Report IDs, formats, date bases, purposes and program names |
| GET | `/api/status` | Connection/readiness status |
| POST | `/api/session/open` | Reuses a valid session or opens PCNX for sign-in; optional boolean `interactive` defaults to true |
| POST | `/api/reports/export` | Starts a job; returns HTTP 202 and job ID |
| POST | `/api/reports/download` | Waits for generation and returns CSV or XLSX directly |
| GET | `/api/jobs/{id}` | Status, actual filters, file details and CSV row counts |
| GET | `/api/jobs/{id}/download` | Completed file |
| GET | `/api/health` | Local service version and queue state, without accessing PCNX |
| GET | `/api/data/snapshots` | Validated snapshots and freshness |
| POST | `/api/data/refresh` | Queue/import CSV; optional `max_age_minutes` (0–1440) |
| POST | `/api/data/census` | Saved census query with exact named filters and pagination |
| POST | `/api/data/authorizations` | Saved authorization query, including optional inclusive end-date range |
| POST | `/api/data/medications` | Saved medication-slot history with explicit date fields |
| POST | `/api/data/diagnoses` | Saved diagnosis history with explicit date fields |
| POST | `/api/reports/discover` | Queue live medication/diagnosis report-control inspection |

Example direct CSV download:

```powershell
$null = .\Start.ps1 -NoOpen
$c = Get-Content ..\..\work\pcnx-runner\private\connection.json -Raw | ConvertFrom-Json
$body = @{report='provider-services-closed';start_date='2026-09-01';end_date='2026-09-21';programs=@('ALL');format='csv'} | ConvertTo-Json
Invoke-WebRequest "$($c.base)/api/reports/download" -Method Post -Headers @{'X-PCNX-Token'=$c.token} -ContentType 'application/json' -Body $body -OutFile .\billing-closed.csv -TimeoutSec 900 -UseBasicParsing
```

Use a new output filename. Authorization requests additionally require `date_basis`: `authorization-end`, `authorization-start` or `authorization-entry`. Diagnosis history requires diagnosis-date or diagnosis-entry. Other reports reject that extra parameter. Exact site names come from `/api/reports`; unavailable sites fail instead of silently broadening the request. ALL selects the sites available in that report at run time.

Only one export runs at a time; distinct requests queue and duplicate pending requests share a job. Connecting interactively while an export is running returns HTTP 409. Failures return JSON, never a mislabeled file. Direct downloads include `X-PCNX-Job`; use it to retrieve job metadata. `X-PCNX-Date-Scope-Review: required` flags a source date-scope warning. `/api/status` includes the running job ID and current step. Report requests support up to 3,660 inclusive days, or 36,525 for census, medication and diagnosis history. These are application bounds, not PCNX rules. Allow several minutes for longer ranges. A disconnected client does not cancel a report already running; check the durable job before retrying. Jobs and validated snapshots persist after restarts.

## Sign-in and local setup

If Microsoft needs verification, run `Connect-PCNX.ps1`, complete the prompt in PCNX, then run it again and retry the export. No unattended MFA bypass is implemented. To use the optional control page, double-click `Start PCNX Reports.cmd`.

Credentials and reusable sessions are encrypted with Windows DPAPI for the current Windows account. `config.json` stores settings only. `Configure-Login.ps1` replaces the saved login locally. Restart the service after changing login/settings. `auto_sign_in`, `reuse_session` and `headless` control those features.

The service binds only to IPv4 loopback and checks Host, Origin and token. Connection details and the encrypted vault are restricted to the Windows user and SYSTEM. Public HTML contains no token. Software already running as your account can access the local service. Do not publish this folder with downloads or expose the endpoint through a public tunnel.

Chrome is required. The launcher uses this PC's bundled Node.js and Playwright; another PC needs Node.js and the package dependencies installed. The service remains running until stopped or the computer shuts down, and the export command starts it on demand.

## Verification and limits

Run `node --test test.mjs pipeline.test.mjs ui.test.mjs download.test.mjs` for source-filter validation, CSV parsing, login-origin restrictions, DPAPI storage, API access checks, queue/deduplication, restart persistence, stale-data preservation, sign-in recovery, MCP protocol calls, and browser refresh/download checks. Tests use fictional records in separate temporary directories.

This is browser automation behind a local API. PCNX UI/report changes may require adapter updates. CSV and XLSX report content comes from PCNX; the exporter does not decide clinical status, renewal eligibility, discharge outcome or occupancy, and does not write to monday.com. The July 2026 local Sage-PCNX guide informed report purposes; current form controls were inspected September 21, 2026. The guide describes discharge Start Date as program discharge date but describes End Date with form completion wording; exported episode dates must be checked before using a discharge range as a definitive roster.

The original PCNX XLSX font-family style is rejected by openpyxl. Prior XLSX checks used worksheet XML without changing the source file. CSV avoids that stylesheet issue.

### Live checks completed September 21, 2026

All six report choices downloaded successfully as CSV. Selected-program samples: Progress Note Status 252 records (September 17–18); Closed billing 3,235 records, Submitted billing 0, Census 372 and Discharge Reason 31 (August 1–30); authorization end-date 8, begin-date 51 and entry-date 43 (August 1–30). These are bounded test samples, not agency-wide totals.

Census had 30 admission dates within the requested range and 342 earlier dates. All records remain in the source CSV, with the broader scope recorded in metadata. Program selection and available corresponding row dates were checked. A separate CSV parser confirmed note, closed-billing and authorization-end record counts and date ranges. Direct CSV download returned HTTP 200 and `text/csv`; all 12 automated checks passed. The optional page was checked for report choices, authorization date controls and the CSV default.

The Submitted samples were empty; populated Submitted billing remains unverified. Full-agency reconciliation and automatic monday.com updates are outside these export checks.

### Live upgrade acceptance September 24, 2026

Twenty fictional-data automated checks passed. Two fresh all-sites census exports passed (1,373 admission records; 768 unique clients), including an export after the MCP restarted the service without further user sign-in. All-sites authorization-end coverage September 1–24 passed (30 records; 29 unique clients). Full paginated MCP rows, original hashes, and independently parsed CSV rows matched the database exactly. Cached requests reused saved files; duplicate pending requests shared one job. The live page showed the latest census, and its saved-download button returned the identical source file without page errors.

A requested September 30 authorization end date produced a PCNX header ending September 24. The connector rejected that mismatch; the explicitly September 24 rerun passed. Future-date coverage is not established by this check. Source download times were 5:45:42 PM Pacific for census and 5:46:41 PM for authorizations. These are download times, not guarantees of upstream clinical entry freshness. Other report types were not all freshly tested in this upgrade. No daily scheduler was installed.
## County and Aid Code eligibility export

`county-aid-code` adds the agency-wide County and Aid Code Report (all Divine patients). Use `programs: ["ALL"]`. The API, report picker, PowerShell exporter and MCP refresh support it. `pcnx_eligibility` and `POST /api/data/eligibility` query saved responses by snapshot, PATID and status.

The posted 271 date and Eligibility Period are separate. Always reconcile coverage using the returned period; absent responses mean unknown eligibility. Patient-episode IDs are preserved in source rows while unique-client counts deduplicate the PATID. Do not equate active coverage with enrollment or authorization. Reload the MCP connection after upgrading to expose the new report enum and query tool.

Example: `Export-PCNX.ps1 -Report county-aid-code -StartDate 2026-01-01 -EndDate 2026-07-31`. No site filter is supported.

## Historical month coverage inquiries

`pcnx_inquire_month` and `POST /api/eligibility/inquire` accept `patid` and `month` (`YYYY-MM`). They queue a fresh read-only historical Medicaid inquiry through the same serialized, durable queue as exports. Poll `pcnx_job` for completion. Both request dates are set inside the selected month; the patient, date transport and response identity are checked. Only a unique Divine agency episode and DMC Medi-Cal guarantor are accepted. Ambiguous or unverified results fail for review. No Post Inquiry or patient-chart Submit action is used.

Completed jobs retain coverage, source time, a SHA-256 and a private evidence path. The raw response is kept under the private state directory rather than returned by default. A positive response proves coverage for the requested month; outpatient enrollment, discharge dates, county/aid-code fields and other-payer coordination remain separate checks. Queries are limited to the supported historical year. Later corrections may change a prior month's response. Reload the MCP connection to expose the new tool.

Run `npm test` to include the historical-inquiry parser and API/MCP tests alongside existing checks. Synthetic tests cover request validation, unique agency selection, patient DOB checks, Medicaid versus Medicare, active/inactive/conflicting results, both date transport events, queue serialization, duplicate pending requests, restart persistence, MCP calls and failure handling. Live verification is recorded separately in the reconciliation task artifacts.

## Medication and diagnosis history (0.3, October 6, 2026)

`pcnx_reports` now discovers `medication-history` and `diagnosis-history`. `pcnx_discover_report` queues a read-only inspection of their live filter forms, without pressing Process; poll `pcnx_job`. Refresh, source downloads and imports use the existing single-job durable queue. There is no arbitrary SQL or patient-chart update capability.

### Source controls and meanings

- **Patient Medication History Export** (`USER_Report103`): Provider, Begin Date, End Date, Patient Name, Program. ALL deliberately leaves Program blank, as the SAPC guide specifies for all provider data, including history outside the currently selectable site list. Narrow site filters remain exact. The live picker lists 13 sites and does not list Silva. PCNX labels the date parameters only Begin/End Date; the guide does not identify the underlying date field. That basis remains unconfirmed. `date_scope` checks recorded Medication Review Date for visibility; it does not certify the report's filter semantics.
- **Diagnosis History Report** (`USER_Report169`): Provider, Start Date, End Date, Client Name (PATID), Date Selector, Diagnosing Practitioner. Diagnoses belong to the agency, not a site. Use ALL. Required `date_basis` is `diagnosis-date` (UI Date of Diagnosis, output Diagnosis Date) or `diagnosis-entry` (UI Data Entry Date; export parameter Submission Date: form submission). Diagnosis Entry Date is a separate per-diagnosis added/edited date; Dx Form Submission Date is retained separately. Diagnosing Practitioner is cleared to include all.
- CSV is the validated-import format. XLSX remains available as an original export; XLSX is not imported. Every original file is retained with metadata; each validated snapshot hashes the unchanged CSV bytes. Headers, identity, widths, requested dates/basis and selected site/provider are checked before one transaction saves source rows and query entries.

Medication schema: 66 columns, including all six slots' names, unlisted names, start/end, status, dosage, frequency, route and additional notes. Symptoms being treated is shared by all medications on the form; it is not a drug-specific indication. Null/blank fields remain unknown. The original form is included in each normalized slot result. Forms with no medication slots remain in the raw snapshot and are counted in quality metadata.

Diagnosis schema: 18 headers. Current Crystal CSV exports 17 fields because the Diagnosing Practitioner subreport is omitted. The recognized adapter inserts a **null**, preserves Submitted By and all later columns, and reports `source_layout` and `omitted_fields`. All 54 September rows and 17 non-practitioner fields were independently matched to the original XLSX cell positions. The XLSX contains thousands of separate practitioner subreport lines; these are not assigned to diagnoses. Unexpected/mixed layouts fail validation. Source CSV bytes are never edited.

### Saved queries

- `pcnx_medications` / `POST /api/data/medications`: exact `snapshot_id`, `patid`, `site`, `name` (listed or unlisted), `route`, medication `status`, and `form_status`; `date_field` = `review_date`, `start_date`, or `end_date`, with inclusive `date_from`/`date_to`. Count unit is a recorded medication slot, not a distinct drug, treatment exposure or patient.
- `pcnx_diagnoses` / `POST /api/data/diagnoses`: exact `snapshot_id`, `patid`, `code`, `record_id`, `status`; `date_field` = `diagnosis_date`, `entry_date`, `submission_date`, or `resolved_date`, with inclusive bounds.
- Both support `limit` 1–500 and `offset`, returning `next_offset`, records, unique clients, matching source rows, source time/hash/path, scope, quality, missing values and warnings. Omitting snapshot selects the latest validated ALL snapshot, which may be a narrower date window; always inspect coverage or pin an ID. Queries do not union snapshots automatically. Missing dates are excluded from date filters; these filters do not calculate active-during-quarter status.

Example MCP calls (poll returned job IDs):

```json
{"name":"pcnx_refresh","arguments":{"report":"medication-history","start_date":"2000-01-01","end_date":"2026-10-06","programs":["ALL"],"max_age_minutes":0}}
{"name":"pcnx_refresh","arguments":{"report":"diagnosis-history","date_basis":"diagnosis-date","start_date":"2000-01-01","end_date":"2026-09-30","programs":["ALL"],"max_age_minutes":0}}
{"name":"pcnx_medications","arguments":{"snapshot_id":"<completed medication job ID>","limit":100}}
{"name":"pcnx_diagnoses","arguments":{"snapshot_id":"<completed diagnosis job ID>","limit":100}}
```

PowerShell: `Export-PCNX.ps1 -Report diagnosis-history -DateBasis diagnosis-date -StartDate 2000-01-01 -EndDate 2026-09-30`. Medication uses `-Report medication-history` and no DateBasis. The app's Report date basis selector supports both report families.

For the July 1–September 30 draft MAT quarter, a July-only start excludes potentially relevant prior diagnoses/medications. Use an explicit historical lower bound, diagnosis-date through September 30, and medication Begin/End history through the extraction date pending clarification of its date basis. These are October 6 observations, not frozen September 30 chart states. Reconcile repeated forms, onset/resolution, and independent quarter service/enrollment evidence before counting. The 2000 lower bound does not establish pre-2000 completeness. SAPC cautions that agency diagnosis exports over one month may be slow; split ranges and retain every snapshot if necessary.

October 6 live medication ALL exports, including 2000 through extraction day and blank Program, returned explicit No Data Found with the expected schema. This is not proof of no MAT treatment. Populated medication parsing is tested with fictional data only until a real populated export exists. The medication underlying date basis and source completeness remain unresolved.

### Upgrade and verification

Reload/reconnect the `divine-pcnx` MCP (or reopen Codex) to load the new tools and refresh enum. Existing MCP processes retain their old tool list; the local API is upgraded immediately. Only stop the service via `POST /api/service/stop` after checking status; it rejects an active operation. The next API call starts the service and reuses the DPAPI session when permitted; normal Microsoft/SAGE verification may still be required. Do not run a second exporter.

`node --test test.mjs pipeline.test.mjs inquiry.test.mjs inquiry-pipeline.test.mjs ui.test.mjs download.test.mjs history.test.mjs` runs all regression checks. History tests cover normal and omitted-column schemas, six slots, early starts, missing fields, explicit date bases, query validation, SQL-injection strings as literal values, pagination, API/MCP refresh/query, serialized jobs, atomic failed import and persisted hashes/rows after restart. Live evidence is recorded in the companion implementation report; synthetic success alone is not live readiness.

History reports allow ten minutes for viewer generation and ten minutes for the download. A history timeout is not automatically retried, to avoid repeating an expensive request; previous validated data is retained. Other reports keep their existing timeout/retry behavior. Header-only diagnosis output without an explicit empty marker is rejected as unverified completeness, not imported as zero.

## Patient lookup, All Doc/Chart and source printouts (0.4, October 6, 2026)

Three additional MCP tools use the existing durable queue, encrypted session and local API protections. Reload/reconnect `divine-pcnx` to load all 18 tools; an already-running MCP client can retain its older schema.

- `pcnx_patients`: `query` is a patient ID or name. It queues a live search and returns candidates; poll `pcnx_job`. Use `snapshot_id`, `limit` (1–100) and `offset` to page a saved result. Search completeness is not asserted. PCNX's padded source ID is retained alongside its numeric equivalent; 00123 and 124 remain different IDs.
- `pcnx_patient_documents`: supply either `patid` or full `name`, optionally `expected_name`, to queue an All Doc/Chart index. A unique exact identity is required. Partial/ambiguous/mismatched names return candidates with `needs_selection`, without opening a chart. Every selected chart is checked against the live header. All Episodes is explicitly selected and verified. Saved results page by `snapshot_id`, `limit` and `offset`.
- `pcnx_document`: supply `patid`, optional `expected_name`, `kind` (`progress-note` or `medications`), `start_date` and `end_date` to request the corresponding source PDF. Ranges are at most 366 inclusive days. Use `snapshot_id`, `limit` and `offset` to read saved text pages. Original PDF and extracted-evidence hashes are checked. Printed patient/name/provider, parameter dates and clinical dates must agree before the document is accepted. Responses include page references and derived note metadata when available.

Examples (each fresh request returns a job ID, not a completed result):

```json
{"name":"pcnx_patients","arguments":{"query":"EXAMPLE,ALPHA"}}
{"name":"pcnx_patient_documents","arguments":{"name":"EXAMPLE,ALPHA"}}
{"name":"pcnx_patient_documents","arguments":{"patid":"999001","expected_name":"EXAMPLE,ALPHA"}}
{"name":"pcnx_job","arguments":{"id":"<returned job ID>"}}
{"name":"pcnx_patient_documents","arguments":{"snapshot_id":"<completed index job ID>","limit":25,"offset":0}}
{"name":"pcnx_document","arguments":{"patid":"999001","expected_name":"EXAMPLE,ALPHA","kind":"progress-note","start_date":"2026-07-08","end_date":"2026-07-08"}}
{"name":"pcnx_document","arguments":{"snapshot_id":"<completed printout job ID>","limit":2,"offset":0}}
```

HTTP equivalents are `POST /api/patient/documents` with `action: lookup|index|printout` (`query` corresponds to MCP `name`; `form` is the exact supported printout title), and `POST /api/patient/documents/read` with saved snapshot ID and paging. Both require the existing local token. The original report export tool remains unchanged; patient-document files/provenance are returned by the document tools, not `pcnx_export`.

The index retains source document type, grid date/time, author, workflow status and episode. Site and stable clinical record IDs are not exposed in this grid and remain null. Its Date column is not assumed to be a service date. `historical` means the source Historical Forms category, not a clinical judgment about current treatment. Snapshot document IDs are positional references; metadata fingerprints do not prove clinical uniqueness. Each category records its reported total, captured pages/rows, rejected layouts and exhaustion state. Up to 100 UI pages per category are traversed. Incomplete capture is explicit and never becomes an empty/complete longitudinal-chart claim. API result pagination is separate from PCNX UI pagination.

Printouts can contain several notes for one service date. Page count is not note count or visit count. Note boundaries, program/site, service type, dates and final signatures are extracted where printed; stable source record IDs and episodes remain null when absent. Older immutable snapshots can expose this newer parsing as `derived_documents`. A source document's finalization date can be later than its service date or reporting quarter. `Final` is assigned only from a dated final signature, not a generic electronic-signature heading. Text clipping in PCNX's original PDF is not reconstructed.

The document path checks the exact `https://lasapcpcnx.netsmartcloud.com` origin and authenticated Divine context. Source viewer/downloads must use `https://lasapcnx.netsmartcloud.com`. Unexpected existing forms stop the operation without discard/navigation/closing. Only a report opened by the current job may be discarded. Document jobs close their own task page afterward and retain the authenticated browser for subsequent work. A service restart reuses the protected session when permitted. No clinical Submit, New Record, Open Record, external message or chart mutation is used.

Evidence lives under the existing private state directory's `documents` folder. PDF parsing uses the installed bundled Python/PyMuPDF runtime; `PCNX_PYTHON` can point to another compatible Python executable. It does not install software. Source PDFs are limited to 20 MiB and 200 pages. Failed validation preserves private evidence but does not produce an accepted clinical document.

Live acceptance verified lookup/index by exact ID and full name, all 54 visible rows across eight categories for the same patient, nine patient/date printouts (72 pages, 22 note records), original-file hashes, saved MCP pagination, restart persistence, and preservation of all 64 existing report snapshots checked. The Patient Medications Printout returned an empty template with blank printed patient/provider identity and was not accepted as a confirmed patient-specific negative. Populated medication printout acceptance remains unverified. No broad diagnosis export was repeated.

The final 0.4 regression suite passed all 38 tests, including synthetic multi-page accessible-grid traversal and explicit incomplete-layout handling. `npm test` runs test files serially to avoid competing Chrome startup in this Windows environment. Browser fixtures use fictional data and the document fixture keeps Chromium's sandbox enabled.
