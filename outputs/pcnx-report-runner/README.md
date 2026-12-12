# PCNX Report Runner

The optional `verified_pdf_cleanup` setting defaults to off. Keep it off until attended validation confirms the preview structure.
With explicit boolean true, a fully verified multi-page read can distinguish its own page counter from a user edit.
Both cleanup reviews recheck the preview, selection, identity and input ownership. Missing evidence or a changed page retains the window for review.

A local Windows service and MCP connector for Divine. It drives the PCNX (Sage) web application in a dedicated Chrome session through Playwright, downloads read-only reports and patient chart evidence, validates and saves them in a local SQLite store, and serves saved data to agents over MCP (stdio) and to local scripts over a loopback HTTP API.

Installing, updating, rolling back and pruning releases are covered in the package README at the repository root. Release history is in git; past fixes are pinned by the property tests (`prop-*.test.mjs`) and invariant proofs (`proof-*.test.mjs`).

## What it never does

- It has no PCNX clinical or billing write path, no arbitrary SQL tool and no monday.com write.
- It never answers a verification (MFA) prompt and never types a password during unattended routing. It never answers Yes/No, OK/Cancel or native browser prompts, except the two exact report-date warnings under "Report forms".
- It never clicks Submit, Save, Sign, Finalize, New Record, Open Record, Post Inquiry or a clinical Submit. The only form it may discard is one it opened and verified in the same run.
- It never closes, clicks or edits a window, tab, form or dialog it did not open. Such a surface is held for a person.
- It never replays a billing job that may have clicked Process. A read-only report job runs again only under the two rules in "Queue": once after a restart, and once after `PCNX_TIMEOUT` or `PCNX_ERROR` when it ran outside the parallel browser workers, which can be after its Process click.
- A missing row in saved data means unknown, never absent. No tool decides clinical status, enrollment, discharge, housing, eligibility or billing.

## Start and sign-in

- Chrome is required. Start the service with `Start PCNX Reports.cmd` (opens the local page) or `.\Start.ps1 -NoOpen`. The MCP client (`node mcp.mjs`, registered as `divine-pcnx`) and the export scripts start it on demand. It runs until stopped or shutdown. New exports need this computer awake and online; saved data stays readable when PCNX is down.
- Restart the idle service after changing `config.json` or the saved login. Reconnect the MCP client after changing its code or `PCNX_TOOLSET`; an open MCP process keeps the code it started with.
- The dedicated session is separate from any in-app browser and runs headless unless `headless` is `false`.
- The saved login and the session checkpoint are DPAPI-encrypted for the current Windows user (`login.dpapi`, `session.dpapi`). `Configure-Login.ps1` replaces the saved login. The connector never reads or types the saved login: with `auto_sign_in`, its presence only lets unattended routing start. The checkpoint keeps cookies, local storage, IndexedDB and session storage of the PCNX, Netsmart and Microsoft sign-in origins only, is written by atomic replacement, and is not rewritten when unchanged.
- Unattended sign-in is routing only. On PCNX's Locked page it clicks **Login with Enterprise Credentials**, follows its own sign-in popups, chooses the Divine system, and clicks **Next** on the Netsmart ID step only when the prefilled ID's SHA-256 (trimmed, lower-cased) equals `session_identifier_sha256` in `config.json`. Without that key unattended routing is refused (`SESSION_IDENTIFIER_REQUIRED`).
- When a prompt needs a person: click **Connect PCNX** on the local page (or run `Connect-PCNX.ps1`), finish the prompt in the PCNX window, and click Connect PCNX again. Waiting jobs resume with the same IDs. Never put passwords or codes in chat.
- PCNX's "Enterprise authentication in progress..." overlay is part of sign-in. "Logging you in..." is left alone for 2 minutes.
- PCNX's exact "Enterprise Login Error" / "Login session has expired." (or a cancelled sign-in) message with one OK button on the connector's own signed-out page is cleared by reloading that page, at most once every 5 minutes, never by clicking OK (`auth_session.signin_error_resets`). Other messages under that title are left for a person (`signin_error_held`).
- Before a retry the connector closes its own sign-in popups that show no prompt, and reloads its own main page only when it is exactly PCNX Home, signed out, with no form, Discard, Enterprise button or system chooser, and nothing but PCNX's waiting dialog.
- A sign-in page that offers nothing to act on (Dec 8 2026: the page rendered without its stylesheet, so Enterprise is disabled, the system chooser heading shows and its dropdown has no size) is recognised at the end of a main-window pass that timed out: no own popup or other page, no dialog the routing fence refuses (the chooser's own dialog and PCNX's Enterprise waiting overlay are accepted; a "Logging you in..." overlay keeps its own two-minute rule), no form, Discard or prompt, and no action in the last 15 s (`auth_session.last_task.inert`, `inert_why`, `inert_facts`). Before the next try the connector reloads that page (same 5-minute limit and re-checks, never a click; `last_restart.kind: "inert"`, `auth_session.signin_inert_resets`), and that next try may start 30 s after the failure instead of after the backoff, once; a second such failure in a row follows the normal backoff. Switch: `signin_inert_recovery`.

## How requests flow

### Queue

- Every live request becomes a durable SQLite job. Jobs and data survive restarts. Identical pending requests share one job; field order does not matter and program order is normalized, while ID padding, date basis, dates and document order keep their meaning.
- `priority`: `interactive` (default), `operational` or `backfill`. Interactive goes ahead of recent backfill; a job waiting over 5 minutes gets first-in-first-out preference. A running capture is never preempted.
- Read jobs (catalog exports, patient searches, chart captures, document previews and batches, printouts) run in parallel browser workers, each in its own browser context. `PCNX_BROWSER_WORKERS` is 1 to 4 (default 4; 1 is serial). A worker window whose job completed at proved clean signed-in Home is kept ("warm") and handed to the next read, which then starts with no new window and no sign-in (see Worker windows). Billing, the billing auth probe, report discovery, eligibility inquiries, connection recovery and shutdown run exclusively; later reads cannot pass a queued exclusive job. Admission Client Search (Sage lookup) is a parallel read while warm windows are on, at most `sage_lookup_parallel` (default 1) at a time, and exclusive (as before) when they are off. While warm windows are on, a patient search (`lookup`) and an Admission Client Search run on their worker window's own page instead of a new tab with its own sign-in: the page must be the window's only page, signed in and at clean Home first; afterwards it must be back at clean Home (a patient search first clears the search text it typed), or the window is kept for review. Chart jobs keep their own tab.
- A saved patient-documents job whose action this version does not support (any action outside `DOCUMENT_ACTIONS` in `documents.mjs`, the list the submit check uses) fails `INVALID_REQUEST` when its turn comes, before any browser work.
- Each job records `requested_by`: the `X-PCNX-Requested-By` header, a body `requested_by`, the tool argument `requested_by`, `PCNX_REQUESTED_BY`, or the MCP client name, else `unknown`. It is a label only.
- Each job's `performance` holds step times in whole milliseconds (numbers only, never page text or patient data), for example `report_connect_ms`, `report_filters_ms` (itself split into `report_search_ms` for the catalog search, `report_form_ms` for opening the form and `report_entry_ms` for filling the filters), `report_render_ms`, `report_download_ms`, `task_page_ms` and `local_ingest_ms`. A job run in a parallel browser worker also records `worker_acquire_ms` (new browser context, Home load, session restore and Home proof; for a kept window only its Home proof) and `worker_release_ms` (closing or keeping it), and, while warm windows are on, `worker_reused` (true when the job ran in a kept window). `task_own_page` (true) marks a patient search or Admission Client Search that ran on its worker window's own page.
- Automatic retry after a failure: a job that is not billing and does not run in a parallel browser worker (an exclusive job, or every job when `PCNX_BROWSER_WORKERS` is 1) runs once more after `PCNX_TIMEOUT` or `PCNX_ERROR`, before or after Process, and after a `FILTER_MISMATCH` raised while its form is still being filtered (before Process). A `PCNX_TIMEOUT` on `medication-history` or `diagnosis-history` is not repeated. That is two runs at most; a wait for the main PCNX window does not count as a run. A read in a parallel browser worker and a billing job are never repeated after a failure.
- After a restart, a job that was running is re-queued once only if it is a catalog export or report discovery. Everything else, and any job already re-queued, ends `INTERRUPTED`; previous data is kept. A billing job ends `INTERRUPTED` under a review hold and is never replayed.

### Saved versus live

- `pcnx_report` mode `auto` (`POST /api/data/fetch`) reuses an exact saved export up to `max_age_minutes` old (default 60), else exports. `refresh` (`POST /api/data/refresh`) only queues. `live` (`POST /api/data/live`) returns the newest exact capture when it is inside the report's own freshness window below, flagged as a reuse, and otherwise exports (`live_reuse`, below; `"off"` makes live always export). `max_age_minutes: 0` on `auto` or `refresh` never reuses a saved capture: it joins an identical export that is still pending, or starts a new one.
- A live request shares a job only with an identical job (from any request) that is still queued and has never started; the second caller gets the first job's id and the join is counted in usage. A job that has started, waits for sign-in or review after a start, or has finished is never joined by a live request, so a live answer that is not a reuse is always exported after the request.
- `live_reuse` in `config.json`: since 0.19.0 a missing key means `"policy"`, `"off"` turns reuse off, and any other value means `"off"` (fail safe). The installed `config.json` has no such key, so `"policy"` applies. With `"policy"`, a live request (`POST /api/data/live`, `pcnx_report` mode `live`) is answered like `auto` within the report's own policy window below: from the newest exact, validated saved CSV capture inside that window (same report, window, programs and date basis, no later failed or sign-in-waiting attempt, no identical job pending), else by exporting. The answer then says so exactly as an `auto` reuse does (`reused: true`, `read_mode: "saved_snapshot"`, `live_refresh_performed: false`, `reuse` with capture time, age and `allowed_by: "report_policy"`). So a scheduled live pull can return data up to the report's window old: 3 hours for notes and services, 6 hours for census, authorization status and discharge reason (census and authorization status only from the same Pacific day), 12 hours (same day) for other catalog reports, or whatever `freshness_policy` sets. Fresh data then needs `max_age_minutes: 0` on `auto`/`refresh` (`/api/data/fetch`, `/api/data/refresh`). `/api/reports/export` and `/api/reports/download` are not affected. With `"off"` (or any value other than `"policy"`) live always exports, as before 0.19.0. `GET /api/freshness` shows the mode in effect as `live_reuse`.
- Reuse needs the same report, window, programs and date basis and a validated capture. A capture is also reused within the report's own policy (changeable with `freshness_policy`):

| Report | Policy |
|---|---|
| `census`, `authorization-status` | 360 minutes, same Pacific day |
| `discharge-reason` | 360 minutes |
| `progress-note-status`, `provider-services-closed`, `provider-services-submitted` | 180 minutes |
| every other catalog report | 720 minutes, same Pacific day |

- Every reuse is stated in `reuse` (capture time, age, rule). `GET /api/freshness` lists the latest capture per report and the `live_reuse` mode.
- New note and service exports (`progress-note-status`, both provider-services reports) span at most 31 inclusive days (`EXPORT_WINDOW_TOO_LARGE`). For longer periods, auto mode and `pcnx_source_set` return non-overlapping saved, pending and missing windows; export only the missing ones. Other reports allow 3,660 days, census and diagnosis history 36,525.
- Pending, failed and sign-in-waiting jobs have unknown rows and never fall back to older data. A failed refresh keeps the previous validated data.
- Default census and authorization queries read the latest ALL-sites snapshot; narrower ones need `snapshot_id`. Queries never union snapshots.
- A saved-data page with a next page (`pcnx_query`, `/api/data/*` queries and history) carries `next_query`, the next page's request pinned to the snapshot just read; continue with it. An unpinned later page is refused (`SOURCE_READ_FAILED`) when this service answered the same listing's earlier page from a snapshot that has since been replaced; repeat with the named `snapshot_id` or start again at offset 0.
- `wait_ms` is 0 to 50,000 (server request timeout 70 s). Compact tools default to 8,000 for submissions, 0 for `pcnx_job`. Page a finished job with `pcnx_job` (`output: "rows"`, `offset`); never export again for page 2.
- Viewer and download bounds: census 3 minutes and 10 minutes, history reports 10 and 10 (not retried on timeout), other reports 3 and 2.

## Reports

| Report ID | Use | Date filter |
|---|---|---|
| `progress-note-status` | Latest documented service and note status | Date of Service |
| `provider-services-closed` | Service and billing activity, closed batches | Date of Service |
| `provider-services-submitted` | Service and billing activity, submitted batches | Date of Service |
| `census` | Admission, program, discharge, last billed service | Provider Site Admission Date |
| `discharge-reason` | Discharge reason and form status | Discharge Reason start/end dates |
| `authorization-status` | Authorization status and dates | `date_basis` `authorization-end`, `-start` or `-entry` |
| `county-aid-code` | Posted 271 eligibility responses, agency-wide | Export dates; use each row's Eligibility Period |
| `financial-eligibility-change` | Financial eligibility audit, agency-wide | Data Entry Date of change |
| `medication-history` | Patient Medication forms, six slots | Begin/End Date (field unconfirmed) |
| `diagnosis-history` | Agency diagnosis history | `date_basis` `diagnosis-date` or `diagnosis-entry` |
| `problem-list-reminder` | Finalized treatment-plan deadlines | `date_basis` `next-review` or `next-update`; future dates allowed |
| `documents-in-draft` | Documents in Draft, Ready to Submit, Routed for Approval, Routed and Rejected | Start and end date, end not in the future |

`pcnx_reports` (`GET /api/reports`) lists IDs, formats, date bases, purposes, exact site names and the billing exports.

### Scope rules

- `programs` defaults to `["ALL"]`, the sites available at run time. Named sites must match exactly; an unavailable site fails instead of broadening. A census (like the history reports) requested for named sites is refused `IMPORT_INVALID` when a row's Program names another site.
- `programs: ["BLANK"]` (authorization-status only) selects the provider and leaves Program empty; the Sage guide says provider authorizations (PAuths) appear only then. A BLANK capture never reuses or replaces an ALL capture; saved-data defaults keep reading ALL. `POST /api/data/authorization-scope` compares the newest BLANK and ALL captures of the same window and basis, counts only.
- Agency-wide reports (`county-aid-code`, `financial-eligibility-change`, `diagnosis-history`) take `ALL`. Medication history ALL leaves Program blank, as the SAPC guide specifies.
- Requested dates are parameters, not proof of coverage. Census can return earlier admissions; all records are kept and `date_scope`/`warnings` flag out-of-range dates (header `X-PCNX-Date-Scope-Review: required`).
- PCNX Active is not proof of occupancy. Discharge Reason excludes Recovery Bridge Housing forms. Provider Services labels the UI's Submitted batches `Open` (kept as `source_batch_status`); run both statuses when reconciling.
- `authorization-entry` is the data-entry date, not an approval date. Keep overlapping, replacement and future authorizations distinct. County Aid Code coverage comes from the Eligibility Period, not the posted date; absent responses mean unknown. Financial audit rows can refer to changes outside the range.
- Diagnosis history exports 17 of 18 columns; a null Diagnosing Practitioner is inserted and `source_layout`/`omitted_fields` say so. Header-only output without PCNX's empty marker is rejected. Medication history counts slots, not drugs or patients; No Data Found is a valid empty result, not proof of no treatment.
- `report_title_overrides` corrects the search title of `problem-list-reminder` or `documents-in-draft` without a new build; the file must still name the catalogued report and match its Process control and columns. `documents-in-draft` leaves Document Status at the form default and records it in `result.form_defaults`.

### Report forms

- The connector opens the form through Home search, verifies it by exact phrases and its single pinned Process control, fills only provider, report options, programs and dates (by keyboard), rechecks the dates, and clicks Process once.
- The header must match the request: the requested stand-alone M/D/YYYY dates (read only above the column headings) and basis (Problem List Reminder shows "Report Type: Review" or "Update"). It is refused when it states another range, or the requested dates reversed, under Date Range, Provider Site Admission Dates, From, or Begin/Start Date with End Date (a Print or Run date never stands in for the range); when "Date Selector:" names another basis; when a line is another report's title; or when "Patient:" or "PATID:" names one patient. Site and provider are not read from the header; they are verified on the form before Process. A failure records `report_failure.header` as structure only.
- The exact future-authorization-end warning and the exact "Future date entered." prompt (reports meant for future dates) are acknowledged once each, only when form, dates, basis and the dialog's exact layout match. Any other, changed, repeated or native prompt starts a report-date hold. A date check that times out after Process ends `REPORT_DATE_REVIEW_REQUIRED` with the window kept, because PCNX may have run the report.
- The Form Return dialog is observed, never answered. A blank viewer records `report_failure.viewer`. The viewer is taken only from a popup that opens after the job's own Process click, and the file only from a download that starts after its own OK click; an earlier one is ignored. Downloads are accepted only from the viewer's popup chain; the connector then closes its own popups and returns to clean Home.

### Files and validation

- Source CSVs are kept byte-for-byte. Structure, required columns, counts and ID widths are checked before the snapshot and rows commit in one transaction with the file's SHA-256.
- The rows below the column headings are checked when the file is read, so a job never reports a valid export for a file whose rows contradict the layout: a client ID on a row of another width, or an empty-result marker ("No data found", "No records found", anywhere, even inside a client's cell) in a file that has client rows; and, for the eight reports whose real layout was measured (all but Problem List Reminder and Documents in Draft), a non-blank row of the header's width that is not a record (blank, shifted or unreadable ID; the Provider Services totals row with a blank ID and at most three filled cells is allowed), or client rows that continue below a row that is not a record (a second table). The job fails with `INVALID_DOWNLOAD`; ingest gives `IMPORT_INVALID`. Before, such rows were left out or counted silently. Each check is one switch in `csv.mjs` `CSV_ROW_CHECKS`.
- A CSV whose parameter lines above the column headings print a date range (`Provider Site Admission Dates:`, `Date Range:` or `From:`, M/D/YYYY to M/D/YYYY) other than the requested one, or a `PATID:` or `Patient:` value with a digit (one patient; `N/A`, `All Patients` or nothing means all), is refused as `REPORT_MISMATCH` (`report_failure.mismatch` names a differing date) and nothing is imported. A report that prints none of these is accepted as before; printed provider, program and `Client ID:` lines are not compared.
- Each download has a `.json` sidecar: filters, actual programs, basis, generation time, `header_row`, `records` (report records, not clients), encoding, empty status, `date_scope`, and `sha256` of the saved file (also in the job result).
- Use a real CSV parser (metadata above the header, quoted line breaks) and keep IDs as text. XLSX is an original export only, never imported; a download is accepted as XLSX only when it is a ZIP whose central directory lists `[Content_Types].xml` and `xl/workbook.xml`. A report download over 512 MiB is refused without being read.
- Progress Note Status and Discharge Reason store `status` from "Form Status"; Provider Services stores `status` from "Status" and `site` from "Contracting Provider Program".

### Report discovery

`pcnx_discover_report` (`POST /api/reports/discover`) inspects one form read-only. Send exactly one of `report` (`medication-history`, `diagnosis-history`, `batch-status`, `check-eft`, `eob-summary`, `eob-remittance`, `provider-services-summary`, `billing-by-procedure`, `billing-by-license-loc`, `contract-performance-2023`, `contract-performance-2020`, `cost-of-service-by-client`, `services-denied`) or `title` (exact, 3 to 80 letters, digits, spaces and `_ / & ( ) + - .`). It must match one search result (`REPORT_NOT_FOUND`, `REPORT_TITLE_AMBIGUOUS`), never clicks Process, Submit or Export, returns only fixed expected phrases, never opens check, EOB, procedure-code or client pickers, discards only its own form and polls up to 15 s for clean Home. HTTP-only `diagnose_labels: true` adds normalized label text (12 x 60 characters at most).

## Patient charts and documents

- `pcnx_patient_search`: live ID or name search; returns candidates. `pcnx_sage_client_lookup`: the broader Admission (Outpatient) Client Search (`last_name`, optional `first_name`, exact `dob`); captures name, Patient ID and DOB only and never selects, opens or creates a client. Only a unique exact full-name and DOB match across all pages is `unique_name_dob_match`; duplicate IDs stay uncertain, including IDs that differ only by leading zeros (`exact_source_patids` lists them as printed). Rows with the same date of birth whose name differs only by a middle name or initial, or a two-part surname, are listed in `near_candidates` with a `reason`; read that chart before anyone concludes the client is not in PCNX.
- `pcnx_patient_chart`: profile, All Doc/Chart index and ASAM LOC; one part or all three (default). The chart must match the live header; All Episodes is verified. `loc_episode` (alias `episode`) picks one exact episode. Ambiguous names return `needs_selection`. `max_age_minutes` (0 to 1440) reuses hash-verified evidence for an exact PATID and says `saved_not_live`.
- The index covers eight categories, up to 100 UI pages each, with totals and exhaustion state. Document IDs are index positions, not EHR record IDs.
- `pcnx_document_detail`: one `document_id` from a saved index; text, paged PDF, embedded PDF (saved as `<snapshot_id>.preview.pdf`) or 1 to 8 native page images (including scanned Netsmart plans) returned as private hashed PNGs, `max_images` 1 to 3 per response. No OCR text; a preview is not the complete original.
- `pcnx_document_batch`: 1 to 5 documents from one index in order; stops at the first failure and keeps completed children. Each preview is re-read before it is closed; the last one is left open but re-read the same way (`final_preview_verified`), and if it changed after capture the batch is `partial` with a cleanup failure on that item, its capture kept. Read `batch_status` and every item.
- `pcnx_document_coverage`: read-status manifest for one index or up to 25 (each with `expected_patid`), filters `categories`, `document_types`, `states`. A zero match does not prove absence.
- `pcnx_printout`: Progress Note or Patient Medications PDF for one patient, at most 366 inclusive days. Printed identity, provider and dates must agree: every `Patient Name (PATID):` heading must show the requested chart number (and name, where printed beside it), except that a heading whose name line the form cut off (`DOB:`, then `LAST, FIRST (digits` with no closing bracket, then the birth date alone on the next line) counts as the requested patient when the name is the requested name, the printed digits (at least 2) begin the requested number, and every `Parameters Selected:` line names the requested patient and whole number (the result and the saved review record give the count as `clipped_headings_accepted`; any other clipped heading is refused as before), and a page that designates another patient in a recognised form (for example `Patient: LAST, FIRST (number)`, `MRN: number LAST, FIRST`, or a line that is only `LAST, FIRST (number)` and not under a staff label) sends the printout to review. Every `Date of Service:` (`Medication Review Date:` on medications) date must lie in the requested range; the label is also read in other capitalisation or spacing and with an ISO or dashed date where it starts a line or follows another field, and such a date outside the range sends the printout to review (`Service Date:` and an all-lowercase label are built but off); at most 20 MiB and 1,500 pages (a longer printout is refused as `PRINTOUT_PAGE_LIMIT`, with its page count and the advice to narrow the date range; when the PDF text reader fails otherwise the job ends as `PDF_TEXT_UNAVAILABLE`, with the exit status and error class; the PDF is kept either way). Page count is not note count; `Final` needs a dated final signature. Note fields (program, service type, note type, times, provider) are read after their whole label (at the start of a line, or after another field on the same line, as when two form columns share a line), in the exact letter case or, when the note has none, in another case that starts with a capital; a note with no whole label reads the field as before; a blank field stays empty and never takes the next label or the signature line. A note normally starts at the top of a page; a second service date on a page, or a service date below a signature line that the note before it lacks, starts another note part-way down that page, which then carries `first_page_note` (2 or more) and a reference ending in `:n<position>`.
- Saved reads use `snapshot_id` and paging and recheck path and hash; mixing saved IDs with live selectors is rejected. A chart task whose close cannot be verified, or that shows an edited field the job did not make, is kept for review.
- PCNX origin `https://lasapcpcnx.netsmartcloud.com`; document viewer and downloads `https://lasapcnx.netsmartcloud.com`.

`pcnx_inquire_month` (`POST /api/eligibility/inquire`, `patid`, `month` YYYY-MM within the past year, by Pacific date: a month counts from 00:00 Pacific on its first day) runs a fresh read-only historical Medicaid inquiry. Patient, dates and response identity are checked; only a unique Divine agency episode and DMC Medi-Cal guarantor are accepted; no Post Inquiry or chart Submit. A positive response proves coverage for that month only.

## Billing exports

`contract-performance-2023` (Detail, service dates; CSV, else XLSX), `check-eft` (check dates; one XLSX per check) and `eob-summary` (EOB dates; XLSX). XLS and PDF are never chosen (`UNSUPPORTED_FORMAT`).

- Run `pcnx_billing_export` (`report`, `start_date`, `end_date`; end not in the future, Pacific) or `POST /api/reports/billing-export`; poll `pcnx_job` (`output: "file"`); files at `GET /api/jobs/<id>/download[?name=]`. `pcnx_billing_auth_probe` only opens an owned page at clean Home and closes it (status `billing_auth`).
- Billing jobs are exclusive on the shared session. Each pass uses its own page in the main context and closes it; the main page must be at clean Home with no form or dialog.
- Only agency, the report's options and dates are filled after exact-phrase verification; one Process click with an atomic ownership recheck; no dialog answered. A pass failing before Process discards its own form only when its pinned Process is the single visible submit, no dialog is open and nothing outside the controls it operated changed; otherwise the form stays open for review.
- Check/EFT: one listing pass, then one pass per check. A list not proved complete fails `CHECK_LIST_INCOMPLETE` before Process. One job exports up to `check_eft_max_checks` (default 100) in groups of `check_eft_group_size` (default 25); longer lists are refused `CHECK_LIST_TOO_LARGE`. Each group gets 20 minutes; the job gets 20 minutes per 25 checks of the maximum (80 at the default). A check takes about 22 to 26 seconds. Final messages carry `Check-list coverage: complete.` or `Check-list coverage: UNKNOWN`.
- Files are checked for size (100 B to 100 MB), byte format, and by `billing_file.py` for title, date range and, for Check/EFT, the check's identity. A mismatch is `REPORT_MISMATCH` and goes to `downloads\quarantine`; an empty check is `EMPTY_CHECK_REPORT` (quarantined, job continues). The blank-padded empty layout is accepted only with `check_eft_accept_padded_empty: true`.
- Each verified file becomes one `batches` row (job id, or `<job id>-c<ordinal>`) queued for the archive, with ordinals, counts and hashes only. A failed job's completed checks stay in `partial`; `POST /api/reports/billing-capture {"job_id"}` (HTTP only) captures them after re-hashing, or answers 409 `BILLING_CAPTURE_REFUSED`.
- A job that may have clicked Process is never replayed; it ends `INTERRUPTED` under a review hold, released by `pcnx_connect` at clean Home. `billing_recovery` is accepted and only verifies Home.
- Of the isolated billing browser of 0.15 to 0.17, only what live code still loads remains: `billing-kernel.mjs`/`billing-kernel.ps1` and `billing-lifetime.mjs` (instance lease, recovery of older Job Objects, the lifetime hold), the egress, DNS, WebRTC and CDP modules the kernel imports, and the telemetry sanitizer `billing-protocol-diagnostic.mjs`. Nothing launches an isolated billing browser any more.

## Holds, waits and what needs a person

`pcnx_status` shows `hold: {reason, code, hold_since, job_id, report, blocked_queued, next_step}` (`reason` `sign_in` or `report_review`) or `null`. Each hold start goes to `private\alerts.jsonl` (event, code, time, report) and to `PCNX_ALERT_WEBHOOK` when set.

- **Sign-in hold**: jobs wait in `waiting_sign_in`; automatic reconnect retries; any verified clean authenticated Home resumes them with no click.
- A sign-in failure inside one browser worker's window also pauses the whole queue as a sign-in hold (by design). That hold says so: `hold.origin: "worker"`, `origin_code` and `origin_step` (`worker_startup` or `worker_task`), and the waiting job carries `hold_origin`, `hold_origin_code` and `hold_origin_step` until it resumes. With the main window at clean Home it clears by itself: the next automatic Connect (about 75 seconds at default settings) reloads the main page at Home, verifies it and resumes the queue, with no click and nothing taken from the sign-in budget (it counts once toward the hourly automatic-recovery limit).
- **Review hold**: a request met a dialog, form or page it did not open on the main window. It returns to the queue (up to 3 times) and nothing is clicked. This includes patient document requests and Admission Client Searches that run on the main window and find it not at clean Home before opening anything (before Dec 8 2026 they failed `UNEXPECTED_OPEN_FORM`). The hold releases itself after two consecutive clean-Home checks (`hold.auto_release: "verified_clean_home"`, logged `pcnx_review_cleared`), but never while a job waits for sign-in or a person-only prompt is pending.
- **Report-date hold** and **billing review hold**: kept across restart and Connect until clean Home is verified. Failed billing jobs never resume.
- A signed-in page behind a dialog is `state: "review_required"` with `review.kind` (`start_date_dialog`, `dialog_open`, `login_transition`).
- A request waiting for sign-in, a hold or a retained worker window longer than `hold_wait_max_hours` (default 12) ends `HOLD_WAIT_EXPIRED` (wait counted from the later of creation and the hold's start; alert `pcnx_wait_expired`).

Needs a person: a Microsoft verification prompt (watched only; `AUTO_RECONNECT_VERIFICATION_PENDING`); a password, email, code or account box, or a Netsmart ID box that is empty or holds another ID (retried at most every `auto_reconnect_person_retry_minutes`); `identity_unresolved` (the ID step was passed and sign-in stopped on an unrecognized page; kept across restarts); any form, Discard, unknown dialog, foreign page or unrecognized sign-in wording. Fix the window without discarding or submitting anything and return it to Home; the queue resumes.

## Automatic reconnect and keep-alive

Automatic reconnect is always on and gates all unattended routing (state `private\auto-reconnect.json`, journal `auto-reconnect.jsonl`).

- A failed or uncertain attempt is one failure in a streak; the next waits `auto_reconnect_backoff_minutes` (5, 10, 20, 30, last repeats), indefinitely, across midnight and restarts. Any verified clean authenticated Home ends the streak.
- A wait for a person (verification, password, account or ID prompt) ends only at a verified Home (including after Connect PCNX), a successful attempt, or the result of an attempt started after the prompt was seen. A task tab or attempt that was already running, a clock correction or a restart does not end it.
- In one attempt the first negative or uncertain result stands. Success needs fresh proof of clean Home with no sign-in popup open; a lost click response counts only if clean Home follows within seconds.
- Budget: `auto_reconnect_max_per_day` (60) per Pacific day, at least `auto_reconnect_min_gap_minutes` (5) apart, then one per `auto_reconnect_over_budget_minutes` (60). Refusals: `AUTO_RECONNECT_COOLDOWN`, `AUTO_RECONNECT_BUDGET` (with `next_allowed_at`), `AUTO_RECONNECT_STATE_UNWRITABLE`.
- An attempt is any Enterprise, DIVI or Next routing or a restore probe that may route. Task tabs and workers are not budgeted but reserve before their first action and are refused inside a failure wait. A Netsmart ID prompt seen by them is `session_expired` (retryable; the main window signs in); their failures within 60 s count as one burst.
- Routing refuses a visible form, dialog or extra page (`UNEXPECTED_OPEN_FORM`), rechecked before every click.
- The hold's recovery waits 60 s, then follows the backoff, at most 6 attempts an hour, and checks for clean Home every 15 s. It needs `auto_sign_in` with a saved login, or a saved session (else `no_saved_login`).
- Status: `auto_reconnect` (`retrying`, `consecutive_failures`, `last_failure_code`, `needs_person`, `next_allowed_at`), `hold.auto_recovery`, `auth_session` (`last_outcome`, `mfa_pending`, `credential_outcome_unknown`, `last_task`, `last_restart`). Alerts: `auto_reconnect_failing` (third failure), `auto_reconnect_needs_person`, `auto_reconnect_recovered`.
- Back up `private\auto-reconnect.json` before activating another release; an older release may reject it (one `state_invalid` failure).
- `private\auto-reconnect-anchor.json` holds the system uptime at the last failure, so after a restart in the same boot the backoff is measured in real elapsed time even if the wall clock jumped forward. Older releases ignore it; without it the wall clock is used.

**Keep-alive** (`keep_alive_minutes` 1 to 30; absent = off) moves the pointer inside the dedicated page while the queue is idle and that page is the only owned page, at clean authenticated Home. It never clicks, types, scrolls, reloads, navigates or signs in; anything else skips (`keep_alive.skip_counts`).

**Idle-lock repair** (`lock_repair`, default true, only with keep-alive) reconnects an idle Locked page with no hold, job or retained window through the reconnect gate, in the queue's exclusive slot. It never touches a retained worker window and never relaunches the browser when the main tab is closed.

## Worker windows

- Warm windows (`warm_workers`, default true): a worker window is kept open after its job instead of being closed only when the job completed, the window passed today's own check for closing (one page, clean Home, no form or dialog), it is still signed in, and it is under `warm_worker_max_jobs` jobs and `warm_worker_max_age_minutes` old. The next read takes the most recently kept window after the same Home proof a new window passes (reads only; nothing is clicked or reloaded) and skips the new context and the sign-in. A kept window not used within `warm_worker_idle_seconds`, one that fails that proof, belongs to an earlier main session, or is kept when the main session is invalidated, the service stops or the main window is about to move to a background browser, is closed when it is at clean Home or shows only PCNX's own lock or sign-in screen; anything else in it (a dialog, a form, another tab or page, an unreadable page) is never closed: it is taken out of the pool like any other worker window (reason `warm_surface`, alert `pcnx_hold_started`) and returns once a person puts it back at clean Home. Such a window never counts toward the second-window rule below. Kept, running and set-aside windows together never exceed `PCNX_BROWSER_WORKERS`; when a set-aside window takes the last free worker, the read waits in the queue ("Waiting for a free browser worker."). Status `browser_workers.warm` shows `enabled`, `parked`, `opened`, `reused`, `discarded` (`idle`, `unusable`, `limit`, `invalidated`, `stopping`), `retained` and `last_reuse_at`; each window that leaves without reuse logs `warm_window_discard` (reason, outcome and value-free page facts). Not yet checked against real PCNX pages.
- A worker window that needs review takes only that worker out of the pool (`isolate_worker_holds`, default true). Exclusive work waits. The worker returns once its context is proved empty or its pages are verified at clean Home.
- The global review hold starts when an exclusive request has waited longer than `worker_hold_window_minutes` (30) in all behind set-aside worker windows (time when no window was set aside does not count), no worker remains, or a second worker is retained within that window. It clears once all retained windows are verified gone and the main session is at clean Home twice (one saved-session attempt if the main page closed too).
- `auto_close_harmless_windows` (default true) closes a worker's own window when every page is one the connector opened and is `own_report_form`, `own_report_date_warning`, `own_report_viewer`, `blank_popup` or `own_chart_view`. One attempt via the worker's teardown, never after a sign-in failure; a failed close means the global hold. Logged `pcnx_window_auto_closed`.
- With a headless main session, workers use a separate visible browser. A retained worker window does not block lock repair when it is in that separate browser, or when `headless` is `false`.
- Shutdown stops new starts, gives work 30 s, then records unfinished read jobs `INTERRUPTED`. If cancellation cannot settle, it reports `SHUTDOWN_INCOMPLETE`.

## Saved data, retention and archive

- State directory: `PCNX_STATE_DIR` or `work\pcnx-runner` beside the release. Its `private` folder (user and SYSTEM only; checked on every vault save) holds `reports.sqlite`, the vault, `connection.json`, `alerts.jsonl`, `auto-reconnect.json(l)`, `switch-evidence.jsonl` (and `.1.jsonl`), `archive.json`, `documents\` and `update-backups\`. Downloads: `PCNX_DOWNLOADS_DIR` or `downloads` beside the code. SQLite and CSV data are not application-encrypted; never publish them.
- Retention: `node retention.mjs --state <stateDir> [--downloads <dir>] [--days 30] [--keep-backups 2] [--apply] [--vacuum]`. Dry run by default. `--apply` deletes only archive-published downloads older than `--days` whose bytes match their import hash (with sidecars) and keeps the newest `--keep-backups` update backups. Database records are reported only. Links at the roots are refused; `--apply` refuses while the service runs.
- Archive: every validated CSV capture and verified billing file adds an `archive_outbox` entry. With private `archive.json` installed (by the database project's `scripts/pcnx-archive-release.py --connector-private <private directory>`; restart the idle service after), a hidden worker imports captures into Divine PostgreSQL, retries outages, and holds schema, hash or count failures. `pcnx_job` shows `database.state`; status `database_archive` and `GET /api/archive/status` show counts. `problem-list-reminder`, `documents-in-draft` and every `["BLANK"]` capture stay `deferred` in the connector store until internal-db accepts them. Patient chart jobs are not archived.
- `pcnx_workflow_status` and `pcnx_workflow` (`start` with a stable `key`, `resume`, `read` by `run_id`) use the Divine database's workflow engine when configured. A resume unfinished after 15 minutes returns `WORKFLOW_AMBIGUOUS`; read the run before retrying.

## MCP tools

The MCP server has one tool surface, `compact` (32 tools). `PCNX_TOOLSET` may be unset or `compact`. The 39-tool `legacy` set was removed in 0.19.0: `PCNX_TOOLSET=legacy`, like any other value, stops the MCP server at start with a one-line message to unset the variable or set it to `compact`. Each tool call is one local HTTP request.

| Compact tool | Purpose (pre-0.15 names it replaces, which the service may still mention; they are rewritten) |
|---|---|
| `pcnx_report` | Report rows, `mode` `auto`/`refresh`/`live` (`pcnx_fetch`, `pcnx_refresh`, `pcnx_live_report`) |
| `pcnx_job` | `job_id` with `output` `rows` or `file`, or up to 50 `job_ids` (`pcnx_jobs`, `pcnx_export`) |
| `pcnx_source_set` | Saved-data preflight; `readiness: true` for 1 to 10 requests (`pcnx_source_readiness`) |
| `pcnx_query` | Saved records by `domain`: `census`, `authorizations`, `eligibility`, `financial_eligibility`, `medications`, `diagnoses`, `plan_reviews`, `draft_documents` |
| `pcnx_snapshots` | Saved snapshots; with `patid`/`patids`, patient snapshots (`pcnx_patient_snapshots`) |
| `pcnx_patient_search`, `pcnx_sage_client_lookup` | Patient search (`pcnx_patients`); Admission Client Search |
| `pcnx_patient_chart`, `pcnx_printout` | Chart parts (`pcnx_patient_profile`, `_documents`, `_loc`); printouts (`pcnx_document`) |
| `pcnx_document_detail`, `pcnx_document_batch`, `pcnx_document_coverage` | Document previews and coverage |
| `pcnx_patient_data`, `pcnx_patient_overview` | One patient's saved rows; domains `admissions`, `authorizations`, `coverage`, `financial-eligibility`, `services-closed`, `services-submitted`, `discharges`, `medications`, `diagnoses`, `progress-notes`, `plan-reviews`, `draft-documents`; `source_row_numbers` (1 to 50, needs `snapshot_id`) |
| `pcnx_patient_cohort` | 1 to 50 PATIDs, `rows_per_domain` 0 to 10 (0 = counts) |
| `pcnx_patient_activity` | Latest recorded service date on or before `as_of`, per source, program, status; no Active/Inactive decision |
| `pcnx_patient_ids` | Candidate saved IDs by leading-zero padding; never merged |
| `pcnx_authorization_review` | Authorizations for 1 to 50 PATIDs against `as_of`, `days_ahead` 0 to 365 (30) |
| `pcnx_snapshot_changes` | Two explicit snapshots of one domain; `allow_scope_difference` |
| `pcnx_changes` | Changes since the previous capture per domain; admissions skips Length of Stay and Age unless `compare_all_columns` |
| `pcnx_worklist` | `authorizations-ending`, `no-recent-service`, `plans-due`, `drafts-aging`; `rules` below |
| `pcnx_match` | Up to 200 rows to saved IDs: exact, leading-zero, unique name+DOB, ambiguous, not found |
| `pcnx_usage` | Jobs, reuses, browser time, queue waits by day, caller and kind |
| `pcnx_billing_export`, `pcnx_billing_auth_probe` | Billing |
| `pcnx_status`, `pcnx_reports`, `pcnx_connect`, `pcnx_discover_report`, `pcnx_inquire_month`, `pcnx_workflow_status`, `pcnx_workflow` | Status, reference, live actions |

- Compact results are one JSON copy; rows default to 25 (max 500); `fields` keeps named keys (`fields_not_found`). A parameter that does not fit the `mode`, `domain` or `parts` is `INVALID_REQUEST`. Legacy names in server messages are rewritten. An argument a tool does not define, at any level, is refused before any request is sent; the error names it (never its value) and lists the accepted arguments, and the tool lists publish `additionalProperties: false`. Record arguments keep open keys: the service checks `pins` and `pcnx_match` `snapshot_ids`; workflow window `filters` go to the Divine database unchecked.
- `pcnx_connect` (optional `billing_recovery`) is unattended, like `Connect-PCNX.ps1`; only the local page's Connect button is attended.
- `pcnx_worklist` `rules: true` applies SAPC Provider Manual windows: authorization submission by level of care (non-residential 30 days ahead, latest on time 21 days before the end; residential and RBH 7 days), plan intervals by census level of care (OP/IOP/RS review 30, update 90; residential 15, 30). drafts-aging applies the progress-note rule by default (3 business days after service, Crisis 1 day) unless `days` or `rules: false` is given. Other defaults: `days` 30/30/14/7. Rule-placed items carry `listed_by`; every authorization item has `sapc_submission_window`.

## Local page and HTTP API

The local page offers Refresh census from PCNX, Download saved census, Run & download report, Connect PCNX and Check connection.

The service listens on `http://127.0.0.1:4127` (loopback only) and checks Host, Origin and `X-PCNX-Token`. Token and address are in `private\connection.json` (or `PCNX_CONNECTION_FILE`) and change on every start. Software running as your Windows account can reach it; never tunnel it.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health`, `/api/status` | Health without PCNX; full status (`browser_workers`, `current_jobs`, `hold`, `auto_reconnect`, `keep_alive`, `hold_policy`, `lock_repair`, `freshness`, `database_archive`) |
| GET | `/api/reports`, `/api/freshness`, `/api/archive/status`, `/api/data/snapshots` | Reference and inventory |
| POST | `/api/session/open`, `/api/session/reuse` | Connect (`interactive`, default true); reuse a saved session |
| POST | `/api/reports/export`, `/api/reports/download` | Start an export (202); wait and return the file (`X-PCNX-Job`) |
| POST | `/api/data/fetch`, `/refresh`, `/live`, `/source-set`, `/readiness` | Report data and preflight |
| POST | `/api/data/census`, `/authorizations`, `/eligibility`, `/financial-eligibility`, `/medications`, `/diagnoses`, `/plan-reviews`, `/draft-documents` | Saved queries |
| POST | `/api/data/changes`, `/changes-since`, `/worklist`, `/authorization-scope` | Comparisons and lists |
| POST | `/api/patient/documents` | `action` `lookup`, `sage_lookup`, `index`, `profile`, `loc`, `chart`, `printout`, `document`, `documents` |
| POST | `/api/patient/documents/read`, `/data`, `/overview`, `/ids`, `/snapshots`, `/cohort`, `/activity`, `/authorization-review`, `/document-coverage`, `/match` | Saved patient evidence |
| POST | `/api/eligibility/inquire`, `/api/reports/discover`, `/api/reports/billing-export`, `/billing-auth-probe`, `/billing-capture` | Inquiry, discovery, billing |
| GET/POST | `/api/workflows/status`, `/api/workflows` | Database workflows |
| POST/GET | `/api/jobs/read`; `/api/jobs/{id}`, `/data`, `/download`, `/export` | Jobs |
| POST | `/api/usage`, `/api/service/stop`, `/admin/shutdown` | Usage; graceful stop |

Data reads answer 200 complete, 202 pending, 409 sign-in or conflict, 502 failed. A disconnected caller does not cancel a job. A download whose job recorded a SHA-256 for the file is hashed before sending; if the file changed it answers 409 `SOURCE_CHANGED` and sends none of it. Catalog report and billing exports record one; files of older jobs without a recorded SHA-256 are served as they are. The MCP client retries a dropped connection once, and only for read-only routes; submissions are never replayed.

`/api/service/stop` and `/admin/shutdown` refuse 409 `BUSY` (with `reason`) while a job or connect runs, a hold is active, or the window is not verified at Home. After a person has looked at the window, `{"force_after_review": true}` stops past a hold or unverified surface (never during a running export or connect).

```powershell
.\Export-PCNX.ps1 -Report census -StartDate 2000-01-01 -EndDate 2026-09-21
.\Export-PCNX.ps1 -Report authorization-status -DateBasis authorization-end -StartDate 2026-09-01 -EndDate 2026-09-30
.\Export-PCNX.ps1 -Report provider-services-closed -StartDate 2026-09-01 -EndDate 2026-09-21 -Programs 'DIVI 405 West Manchester Blvd, Ste A+4'
.\Export-Reconciliation.ps1 -StartDate 2026-09-01 -EndDate 2026-09-21 -CensusStartDate 2000-01-01 -AuthorizationDateBasis authorization-entry
```

CSV is the default; `-Format xlsx` for Excel; `-OutputPath` saves an extra copy. `Export-Reconciliation.ps1` runs the six reconciliation CSVs and stops at the first failure. Dates are examples.

## Configuration reference

`config.json` beside the code; restart the idle service after a change. Absent or invalid optional values keep the default and never stop the service.

| Key | Type | Range | Default | Meaning |
|---|---|---|---|---|
| `auto_sign_in` | boolean | | `true` | With a saved login present, allow unattended routing to start (the login is never read or typed) |
| `reuse_session` | boolean | | `true` | Restore and save the session checkpoint |
| `headless` | boolean | | `true` | `false` keeps the window visible |
| `private_directory` | path relative to the code | | `../../work/pcnx-runner/private` | Vault folder |
| `credential_file`, `session_file` | name | | `login.dpapi`, `session.dpapi` | Vault files (`credential_file` used by `Configure-Login.ps1`) |
| `session_identifier_sha256` | 64 hex | | none | SHA-256 of the trimmed, lower-cased Netsmart ID; required for unattended routing |
| `auto_reconnect_backoff_minutes` | integer or list | 1 to 10 values, each 1 to 240 | `[5,10,20,30]` | Wait after each failure, in the order given (not sorted: a later value may be shorter); last repeats |
| `auto_reconnect_max_per_day` | integer | 60 to 144 (lower raised to 60) | 60 | Attempts per Pacific day before slowing |
| `auto_reconnect_min_gap_minutes` | integer | 5 to 60 | 5 | Gap between attempts |
| `auto_reconnect_over_budget_minutes` | integer | 30 to 240 | 60 | Spacing after the budget |
| `auto_reconnect_person_retry_minutes` | integer | 30 to 1440 | 60 | Retry while a password, account or ID prompt shows |
| `keep_alive_minutes` | integer | 1 to 30 | off | Idle pointer nudge |
| `lock_repair` | boolean | | `true` | Idle-lock repair (with keep-alive) |
| `hold_wait_max_hours` | integer | 1 to 72 | 12 | Longest wait for sign-in or review |
| `worker_hold_window_minutes` | integer | 5 to 240 | 30 | Worker-window escalation window |
| `isolate_worker_holds` | boolean | | `true` | `false`: every retained worker window is a global hold |
| `sage_lookup_parallel` | integer | 1 to 8 | 1 | How many Admission Client Searches (Sage lookups) may run at once while warm windows are on; the others wait in the queue ("Waiting for the Admission Client Search in progress.") while other reads pass them. Not used with warm windows off (Sage lookups are then exclusive) |
| `auto_close_harmless_windows` | boolean | | `true` | Close a worker's own harmless window |
| `warm_workers` | boolean | | `true` | Keep a worker window at clean Home for the next read (Worker windows); `false`: one new window and sign-in per read, as before |
| `warm_worker_idle_seconds` | integer | 30 to 540 | 240 | Close a kept window not reused within this time |
| `warm_worker_max_jobs` | integer | 1 to 200 | 40 | Jobs one window serves before it is closed |
| `warm_worker_max_age_minutes` | integer | 1 to 240 | 45 | Age after which a window is closed instead of kept |
| `signin_inert_recovery` | boolean | | `true` | Exactly `false` turns off the recovery from an inert sign-in page (reload of the connector's own signed-out page that a timed-out pass left with nothing to act on, and the one quick retry 30 s later); the diagnostics are still recorded. Any other value, or absent, is on. Not checked against real PCNX pages beyond the Dec 8 2026 record |
| `signin_cluster_recovery` | boolean | | `false` | Exactly `true`: when a second worker window is set aside within `worker_hold_window_minutes` and every such window shows only an unfinished PCNX sign-in at worker startup (no Logout, no form, at most one dialog and one own sign-in popup), start the ordinary sign-in pause (the connector signs itself in and resumes) instead of the global review hold; the windows stay open. Any other value is off (today's review hold). Not checked against real PCNX pages: before turning it on, read switch evidence kind `signin_cluster` (`would_sign_in`). Shown in status `hold_policy.signin_cluster_recovery` |
| `switch_evidence` | boolean | | `true` | Count, in private `switch-evidence.jsonl`, what the switched-off rules (the five stricter rules and the stall rule `SIGNIN_CLUSTER`) would have decided (counts, booleans and fixed words only; at most one line per distinct observation per hour; 512 KB, one previous file); never changes an action or result. Any value other than `true` is off: no record and no extra page read |
| `freshness_policy` | object | minutes 0 to 1440 | table above | `{"enabled", "default": {"minutes","same_day"}, "reports": {"<id>": n or {...}}}`; 0 or `enabled: false` disables policy reuse; errors in status `freshness` |
| `live_reuse` | string | `"off"` or `"policy"` | `"policy"` (key missing) | `"policy"`: live requests reuse a saved capture inside the report's `freshness_policy` window (see Saved versus live); `"off"` or any other value: live always exports |
| `report_title_overrides` | object | 3 to 80 characters | none | Search title for `problem-list-reminder`, `documents-in-draft` |
| `check_eft_max_checks` | integer | 1 to 150 | 100 | Checks per job (above 100 the job may run 120 minutes) |
| `check_eft_group_size` | integer | 1 to 25 | 25 | Checks per group |
| `check_eft_accept_padded_empty` | boolean | | `false` | Accept the blank-padded empty Check/EFT layout; only after a person checked samples against an independent source |

| Environment variable | Meaning |
|---|---|
| `PCNX_TOOLSET` | Unset or `compact`; any other value, including the removed `legacy`, stops the MCP server at start |
| `PCNX_BROWSER_WORKERS` | Worker pool 1 to 4 (default 4) |
| `PCNX_STATE_DIR`, `PCNX_DOWNLOADS_DIR` | State and downloads folders; must be fully qualified (drive, UNC or device path) or are refused |
| `PCNX_CONNECTION_FILE` | Explicit `connection.json` for the MCP client, which then never starts the service |
| `PCNX_ALERT_WEBHOOK` | URL for hold events (5 s bound, no patient data) |
| `PCNX_REQUESTED_BY` | Fixed caller label |
| `PCNX_NODE`, `PCNX_PYTHON`, `DIVINE_RUNTIME`, `PCNX_NODE_MODULES` | Interpreters (checked first; a relative `PCNX_PYTHON` is ignored), runtime root (default `%USERPROFILE%\DivineTools\runtime`), Playwright fallback set by `Start.ps1` |

Runtime order: Node `PCNX_NODE`, `$DIVINE_RUNTIME\node\bin\node.exe`, PATH, Codex bundled. Python `PCNX_PYTHON`, release venv, `$DIVINE_RUNTIME\pcnx-venv`, `$DIVINE_RUNTIME\python`, PATH, Codex bundled. The printout reader uses PyMuPDF (`requirements-pdf.txt`) and falls back to `pypdf`. With PyMuPDF the document readers also count, per page, what the text layer does not show faithfully (`pdf-inspection.mjs`, forms in `PDF_PAGE_FORMS`): an image covering at least a quarter of the page, or white, covered, invisible or transparent text. Such a page sends a printout to review (`verification.page_inspection`) and is listed in an embedded PDF's `source_extraction.page_inspection`; a small image of text is not recognised. Under `pypdf`, or when the count fails or runs out of time, `page_inspection.inspected` is false and the text checks decide as before. Billing reads the text only.

## Files

| Files | Role |
|---|---|
| `server.mjs`, `queue.mjs`, `store.mjs` | HTTP service, durable queue, SQLite store |
| `mcp*.mjs`, `client.mjs` | MCP entry, tool surfaces, local client |
| `report.mjs`, `auth.mjs`, `session.mjs`, `browser-workers.mjs`, `documents.mjs` | Browser runner, sign-in routing, workers, patient documents |
| `auto-reconnect.mjs`, `hold-policy.mjs`, `harmless-close.mjs`, `lock-repair.mjs`, `keep-alive.mjs` | Reconnect gate, holds, window rules |
| `catalog*.mjs`, `freshness.mjs`, `export-policy.mjs` | Report catalog and reuse rules |
| `archive-bridge.mjs`, `archive-scope.mjs`, `retention.mjs` | Archive outbox, retention |
| `billing-*.mjs`, `billing_file.py` | Billing exports and file checks |
| `vault.mjs`, `vault-worker.mjs`, `Vault.ps1`, `pdf_text.py` | DPAPI vault, PDF text |
| `index.html`, `app.js`, `style.css` | Local page |
| `Start.ps1`, `*.cmd`, `Connect-PCNX.ps1`, `Configure-Login.ps1`, `Export-*.ps1`, `PCNX-Common.ps1` | Scripts |

## Privacy and safety

- No patient data in logs, alerts, status diagnostics, MCP errors or webhooks: fixed codes, counts, booleans and masked templates (letters A, digits 9) only; never names, IDs, birth dates, page text, URLs, cookies or tokens.
- Check labels stay in memory; billing metadata uses ordinals, counts and hashes.
- Every saved file is bound to its SHA-256 and rechecked on read; path aliases are accepted only when they resolve to the same file in the canonical private folder.
- The browser works only with the PCNX, PCNX viewer, Netsmart and Microsoft sign-in origins.

## Troubleshooting

| Symptom | What to do |
|---|---|
| Jobs stay `waiting_sign_in` | Read `auto_reconnect` and `hold.auto_recovery`. If `needs_person` or `waiting` is set, finish the prompt and return to Home, or click Connect PCNX; otherwise it retries at `next_allowed_at`. |
| `SESSION_IDENTIFIER_REQUIRED` | Set `session_identifier_sha256` and restart the idle service, or sign in by hand and click Connect PCNX. |
| `review_required` or a review hold | Look at the PCNX window; close only what you opened; do not discard or submit; return to Home. |
| `HOLD_WAIT_EXPIRED` | Resolve the hold and submit again. |
| `WORKER_REVIEW_REQUIRED` | Return the retained worker window to Home or close it (`browser_workers.review_required`). |
| `REPORT_DATE_REVIEW_REQUIRED` | Check the window; PCNX may have run the report. |
| `EXPORT_WINDOW_TOO_LARGE` | Use windows of 31 days or fewer; auto mode reads saved windows. |
| `INTERRUPTED` | Retry explicitly; for billing, review PCNX first. |
| `CHECK_LIST_INCOMPLETE`, `CHECK_LIST_TOO_LARGE` | Split the date range. |
| `REPORT_MISMATCH` | Review the file in `downloads\quarantine` before a new request. |
| `BUSY` on stop | Wait, or use `force_after_review` after looking at the window. |
| Data looks old | Check `reuse` and `freshness`; use `mode: live` or `max_age_minutes: 0`. |
| New tool or parameter missing | Reconnect the MCP client. |

## Development

- `npm test` runs `node --test --test-concurrency=1 test.mjs *.test.mjs` serially with synthetic data. `prop.mjs` with `fast-check` supports property tests.
- `mcp-compact-tools.snapshot.mjs` pins the tool surface (`mcp-compact-schema.test.mjs`).

### Offline simulator (source checkout)

Set `PCNX_SIMULATOR=1` and set `PCNX_STATE_DIR` to the absolute path of a dedicated
scratch directory before running `npm start`. Start the MCP client with the same
variables if you use it. Start the service directly from the checkout. Simulator
mode uses its own connection file, keeps downloads under the simulator state
directory, and refuses directories containing `login.dpapi` or `session.dpapi`.

The local page shows a simulator banner and `pcnx_status` returns `simulator: true`.
Call `pcnx_connect` to run the synthetic sign-in flow and reach Home without
entering credentials. The simulator reuses the browser session for new windows
while the service is running. Sessions expire after 12 hours by default. Set
`PCNX_SIM_SESSION_TTL_SECONDS` to use a shorter lifetime in tests.

For the offline idle-expiry scenario, set `PCNX_SIM_SESSION_MODE=idle` before
starting the simulator. The same TTL setting now controls idle time and defaults
to 120 minutes. An in-process harness advances only the fake site's clock with
`app.runner.simulator.advanceTime(ms)`; no real wait is needed. Accepted
authenticated fixture requests refresh the session. Pointer movement does not. An open Home
stays signed in visually until its next Home request; a new context seeded from
the expired session sees the expired-session dialog and a synthetic sign-in
popup. This models the server behavior, not a connector recovery fix.

Home search supports all 12 catalog reports. The forms use fixed synthetic
records, honor each report's date and site choices (including the blank
authorization scope), and download CSV or XLSX through the report viewer.

To use weekday-sized data instead of the small catalog and client-search
fixtures, set `PCNX_SIM_DATA_SEED=42` (any unsigned 32-bit decimal integer).
The same seed recreates the same linked records without reading local data
or the current clock. The dataset is anchored to December 11, 2026: it has
190 open outpatient admissions and 480 open housing stays, plus discharged
episodes and linked authorizations, notes, 271 responses, diagnoses,
medications, plans and drafts. Search includes an Admission-only duplicate
with a leading-zero ID variant, plus same-DOB near matches. For census
windows ending October 23, 2026 or later, an outpatient discharge can
disappear when the latest episode is a housing stay; earlier admissions
can still appear outside the requested date range. Use a separate
`PCNX_STATE_DIR` for each seed and for unseeded runs so saved reports
never mix cohorts. Keep the seed unset to use the small smoke-test
fixtures, including the fixed WebNow previews.

#### Weekday replay

Run from this directory in a source checkout with Node 24, the installed npm
dependencies, Chrome, and Python 3 on PATH for billing verification. Bash:

```sh
PCNX_SIMULATOR=1 npm run --silent sim:replay -- --day weekday
```

PowerShell:

```powershell
$env:PCNX_SIMULATOR = '1'
npm run --silent sim:replay -- --day weekday
```

The command requires the simulator switch. It ignores other inherited PCNX
environment variables except an optional absolute `PCNX_PYTHON` executable
path, starts its own loopback service in a new temporary
directory and removes that directory after shutdown. The browser stays offline.
It runs seed 42 through the real MCP tools, queue, browser workers and saved
store. Weekday request waves from [WORKFLOWS §4](../../docs/WORKFLOWS.md#4-daily-schedule-at-a-glance)
start on a clock that begins at verified Home and advances one simulated
minute per 200 ms, regardless of whether prior jobs have finished. Times in
the scorecard are actual elapsed times, not scaled times.
The replay covers catalog pulls and reuse, saved reads, identity and chart
reads, and fixture-only billing exports. It does not run external staff
automations, mail, database publishing, live inquiries, or monthly jobs.

Stdout is a JSON scorecard with counts and timings only. Replay exits nonzero
if startup fails, a request is skipped, an MCP call errors, or a queue job fails
or does not finish. Compare with the [Ubuntu baseline](sim/weekday-baseline.json)
under the same profile, browser and machine conditions. Browser fixtures cannot
prove live export durations, selector behavior, or session recovery.

Use `--day short` for the same seeded replay driver with just four jobs:
census, authorization status, chart documents, and EOB summary. On pull
requests the Ubuntu and Windows short simulator jobs run with loopback-only
networking. They fail on crashes or incomplete or failed work and log the
scorecard; no performance limits are enforced yet. This is not the full
weekday replay.

To request a hosted Windows weekday run, push an already-reviewed, green
commit from `devin/integration` to `devin/manual-windows-weekday` without
force. Only a push to that exact branch selects the historical `--day weekday`
profile. Find the loopback verification, scorecard and replay exit code in the
**Weekday simulator (windows-latest)** job of the **Tests** workflow.

#### Current operations replay

With the same simulator switch and dependencies, run
`npm run --silent sim:replay -- --day current`. This opt-in snapshot models
Friday, Dec 11, 2026 Pacific. It reads no PC configuration at runtime.
Compare only like profiles. The original weekday and short inputs stay fixed.

- Enabled Windows triggers supply preflight status reads at 06:35, 07:05,
  09:05 and 10:35, build at 06:40, pulls at 06:45 and 10:45, dashboard
  census at 09:15 and projection at 11:15. Startup connects once.
- The installed daily set supplies 15 morning and 14 midday windows.
  Both include census, authorization entry, month-to-date closed and submitted
  services, three 31-day slices each of notes and both service reports, and
  discharge reasons. County aid is morning only. Pulls request fresh reports
  to exercise the queue. The compressed clock does not simulate the scheduler's
  60-minute skip, concurrency cap, retry policy or real elapsed cache age.
- Active Codex rules supply caseload at 07:30, dashboards at 09:30 and the
  read-only roster cross-check at 12:15. The operations plan supplies RBH and
  DMC authorization reads at 08:15 and 08:25 and DB capture at 10:00.
  These are representative seeded requests, including saved queries, source
  set, identity lookups and a chart document index. No staff action runs.
- Excludes the paused 11:00 and 17:00 site refreshes, removed 16:30 pull,
  retired housing PDF, disabled billing tasks and obsolete preflights.
  Assumes a healthy day without the conditional 10:30 authorization recovery
  or 14:15 roster retry. Watchdogs, receipt checks, board-only syncs, periodic
  drafts and unscheduled work add no waves.

#### Fault fixtures

Set `PCNX_SIM_FAULT` before startup to select one offline fault. Leave it
unset for normal simulator behavior. Use a fresh simulator state directory
when exercising a fault so a cached export cannot skip the affected request.

| `PCNX_SIM_FAULT` | Synthetic behavior |
|---|---|
| `mfa-push`, `mfa-code` | Locked Home shows an inert verification marker. An intercepted popup can show the same marker so the connector stops with `mfa_required`, without any input or action. |
| `login-expired`, `enterprise-overlay`, `login-stall` | Locked Home shows the expiry dialog, Enterprise authentication overlay, or “Logging you in...” stall. These are static and do not complete sign-in. |
| `signin-unstyled` | Locked Home renders an unstyled sign-in marker with a disabled button. |
| `popup-left-open` | The Enterprise button opens an inert same-origin popup that stays open. |
| `discard-form` | A fresh authenticated Home document opens a census form with Discard visible. |
| `report-date-warning` | The first complete end date entered on each open catalog form shows the future-date warning, even for a past date. |
| `slow-report` | Valid catalog viewer requests cycle through delays of 250, 500, and 1000 ms. |
| `stuck-processing` | The catalog viewer shows “Processing Report” without export controls. |
| `interrupted-download`, `corrupt-download` | The catalog export request resets, or returns a short invalid file. |
| `browser-disconnect` | The catalog viewer request aborts mid-job; Chrome remains connected and is not crashed or closed. |
| `webnow-delay` | The synthetic two-page WebNow preview waits 250 ms before loading. |

With `slow-report` or `webnow-delay`, set `PCNX_SIM_FAULT_DELAYS_MS` to
a comma-separated schedule such as `100,500,0`. Supply 1 to 16 integers
from 0 to 10000 ms. Matching requests consume the schedule in sequence.
It repeats and resets on restart. Unknown names or invalid schedules fail startup.
Sign-in markers replace the synthetic sign-in route for unauthenticated pages;
they do not let the browser submit credentials, codes or a sign-in callback.

Home search also supports the three billing exports. FY2023+ Contract
Performance offers CSV and XLSX, and the connector prefers CSV. EOB Summary
by Date is XLSX-only, and Check/EFT Number is XLSX-only with one workbook per
check.

Home also finds fixed synthetic clients by name or patient ID. Admission
(Outpatient) Client Search runs read-only and includes leading-zero variants
and same-DOB near matches that Home does not show. From Home results, the
connector can verify the chart header, capture the profile across All Episodes,
and read synthetic ASAM records for an exact episode. The All Doc index
includes a two-page synthetic category. The connector verifies exact indexed
rows and reads either a text preview or two image pages from the simulated
WebNow frame. Image previews are not original documents and have no OCR.
Progress Note and Patient Medications printouts use the verified patient and
date range and export a synthetic PDF through the read-only report viewer.
To run the simulator tests, set `PCNX_PYTHON` to the absolute path of a
Python interpreter with `requirements-pdf.txt` installed.

The simulator fulfills its own browser routes and aborts other requests.
- `Build-PCNX.ps1` packages the code with `README.md`, `package.json`, `package-lock.json`, `config.json` and `requirements-pdf.txt`; `Verify-PCNXPackage.ps1` checks each file against `manifest.json` (SHA-256); it runs under Windows PowerShell 5.1 and PowerShell 7, and `Update-PCNX.ps1` runs it on every download before changing anything. Update `manifest.json` when this file changes.
- Browser fixtures cannot prove PCNX server behaviour; confirm it at rollout.
