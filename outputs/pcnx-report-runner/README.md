# PCNX Report Runner

## Version 0.14.6: embedded signed-plan PDF and Netsmart image previews

`pcnx_document_detail` also reads the exact Netsmart ContentAppsNX frame used by scanned signed plans. It waits for viewer initialization, scrolls each page image into view to finish loading, and captures all 1–8 stable native page images. The selected patient, unique document row, frame element/source/origin and image pixels are rechecked. No Save, annotation, clinical record, print dialog or hidden download control is used.

These previews return private hashed PNG images through MCP, with text explicitly unavailable. Base page images exclude separate annotation overlays and are not represented as an original PDF download. Every saved image is verified by canonical private path, size, dimensions and hash, including reads after a release-directory junction changes. Unsupported, unloaded, changing or oversized images stop capture; full-chart completeness is never implied.

`pcnx_document_detail` now accepts one embedded PDF data URL or a same-origin PDF blob inside the exact selected Console Widget Viewer preview. The existing patient, All Episodes, unique document metadata, selection, readiness and read-only checks still apply. It does not open a clinical record, use a print dialog, fetch arbitrary URLs, or depend on desktop mouse control.

The tool saves the exact PDF privately as `<snapshot_id>.preview.pdf` and returns `source.document.preview_pdf` with its local path, SHA-256, byte size, page count and capture method. Saved reads recheck the canonical private path and file hash. Extracted lines include PDF page numbers. Image-only or partly scanned PDFs remain available for visual review; `text_available` and `all_pdf_pages_have_text` state the limitation. A saved preview does not prove original-chart completeness or establish a clinical discharge.

Batch cleanup rechecks patient, selected document, read-only state and exact PDF bytes before closing its owned preview. Changed frames, unsupported remote/HTML frames, malformed PDFs, extraction failures and size limits stop acceptance. Existing text, paginated PDF and image-preview paths remain supported. No new MCP tool or input schema is required. The server must be updated while idle; a retained report-review hold must be resolved normally before live capture.

## Version 0.14.7: submission transitions and MCP review diagnostics

Version 0.14.7 lets the submission monitor observe a partly rendered dialog within the existing report-popup deadline without clicking it. An observed unknown dialog must disappear or pass the exact existing warning/completion checks before an early viewer can proceed; a persistent unknown still stops for review. Date-entry checks, retained dates, patient/provider/site scope, ownership, header and export validation remain mandatory. The race is reproduced with isolated synthetic pages; this is not a claim of live authorization acceptance. During a review hold, pcnx_status returns bounded read-only surface and strict Home verification metadata. Failures retain interrupted_stage separately from the review classification, using fixed values only. A fixed confirmation_reason distinguishes unknown dialogs, repeated warnings, ownership changes, verification failures, native prompts and probe timeouts without exposing page content.

## Version 0.14.4: committed report dates and preserved document aliases

Version 0.14.4 uses keyboard events for report dates, acknowledges the exact known future-authorization-end warning when its retained fields and ownership verify, and rechecks requested dates after program selection before Process. Date controls hidden from accessibility by the modal are read explicitly while CSS visibility, uniqueness, requested values and atomic ownership checks remain mandatory. All-patient reports require a unique blank patient field; date and patient controls are reselected and verified in the same browser turn as acknowledgement. A changed or unknown warning remains held. Saved document reads and cache reuse accept release-directory aliases only when both paths resolve to the same exact UUID file directly under the trusted canonical private evidence directory; hash, type, identity and size checks remain.

## Version 0.14.3: exact future-date dialog layout

Version 0.14.3 adds the observed future-date dialog layout: one isolated question mark followed by the exact warning, nested dialog/alertdialog roles and the exact enabled OK/Cancel control IDs. The same structure is checked again immediately before a single acknowledgement. Plain exact warnings retain their existing behavior; changed text, controls, scope, dates or ownership still stop for review. This is a correctness fix verified with isolated synthetic fixtures; a rendered report remains distinct from a validated export and PostgreSQL publication.

## Version 0.14.2: delayed report viewer recovery

During submission, PCNX can show its normal Form Return completion dialog before the report viewer's initial response arrives. The connector now recognizes that exact catalog completion only while waiting for the owned popup. It rechecks the same form, requested dates and basis, provider and program selection, leaves Yes/No untouched, and retains the existing viewer URL, header and downloaded-file validation. Completion during date entry, changed scope, extra or unknown dialogs and native browser prompts still retain a review hold. This fix does not change requested dates or make a rendered viewer a validated export.

## Version 0.14.1: report confirmation and failure diagnosis

Failed report attempts retain the original stage/code separately from any cleanup error. A cleanup sign-in requirement still pauses the queue. Timeout diagnostics inspect the owned page before cleanup for at most 500 ms and retain only fixed origin/route classes, booleans and capped counts. Page text, URLs, patient identifiers and authentication values are excluded. This improves diagnosis; it does not establish why a provider report failed or make an unverified session usable.

The known future authorization-end date confirmation is accepted once only when the owned authorization report, requested date values, date basis and exact Okay/Cancel dialog all match. Unknown, native or repeated prompts retain a durable report-review hold, separately from sign-in. Restart and Connect preserve that hold until the owned authenticated Home page is verified with no open forms or prompts. Requested dates and source-header validation remain mandatory.

## Version 0.14.0: saved-source and durable workflow optimization

Activity and authorization calculations share source selection/freshness metadata without generating unused cohort previews or counts. Fully validated snapshot comparisons and filtered report summaries reuse bounded calculations. Comparison hashing runs on one worker with a read-only SQLite connection so HTTP and the owned PCNX session stay responsive. Unknown external database mutations invalidate retained calculations; a detected mutation during a response fails closed. Atomic migration markers avoid rescanning already-canonicalized history and already-backfilled archive receipts on every startup.

`pcnx_source_set` preflights an entire multi-window request in one call, keeping each export, pending job, validated-empty state and archive acknowledgement distinct. It does not submit exports or combine overlapping clinical rows. `pcnx_workflow_status` and `pcnx_workflow` connect to the separate Divine database's existing leased Job/checkpoint engine. Workflow start requires a stable key; use that same key after a lost acknowledgement. Read/resume require the returned run ID. Database integration requires a separately staged, hash-verified workflow release and privately configured actor with current clinical/source permissions. The Windows MCP package contains no database credentials or patient data.

Refreshes accept optional `priority`: `interactive` (default), `operational`, or `backfill`. Interactive work passes recent backfills; work waiting five minutes receives FIFO preference. Active browser captures are never preempted, and one owned session still has at most one active task.

See the package's `OPTIMIZATION.md` for exact measurements, source limitations, verification, migration and rollback. Existing tool names, offset pagination, text/structured representations and clinical review boundaries remain compatible.

## PDF text dependency recovery

The printout reader uses PyMuPDF when installed and falls back to the bundled `pypdf` reader when the `pymupdf` package is absent. Runtime updates can replace optional Python packages; printouts must not depend solely on a previously installed PyMuPDF. The fallback retains page order, the 200-page limit and the existing patient, provider, parameter and clinical-date acceptance checks. Malformed PDFs and unrelated dependency failures still fail explicitly. Regression coverage is in `pdf-text.test.mjs`.

Install the pinned primary reader into the same Python interpreter used by the runner: `python -m pip install -r requirements-pdf.txt`. The interpreter is `PCNX_PYTHON` when configured, otherwise the bundled Codex Python at `%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe`. PyMuPDF 1.28.2 was installed and verified against all four retained printouts on October 17, 2026; retain the fallback for future runtime changes.

## Version 0.13.1: faster checkpoints and unattended search recovery

Every vault save verifies that the private directory is owned by the Windows user, inheritance is disabled, and only that user plus SYSTEM have full inheritable access. The permissions are rewritten only if those checks fail, avoiding repeated permission propagation across existing evidence files. Encryption, atomic replacement and durable writes remain unchanged.

Report search clears any retained query before searching. A stalled exact report search can refresh the owned authenticated Home page once and complete normal Enterprise/DIVI routing automatically. It checks the page, context, query and absence of open forms before recovery, preserving user-changed work. Genuine verification pauses the job. Successful exports still return Home before completion.

This patch preserves the 0.13.0 fetch, bounded-export and database-archive features. For data newly retrieved from PCNX on every call, use pcnx_live_report or POST /api/data/live. Paging uses the same completed job and does not submit another export.

Version 0.12.0 adds a local fresh-data JSON API and 35 MCP tools. CSV refreshes default to fresh data. Background login and Enterprise/DIVI routing remain automatic. Reconnect the MCP client to discover the new tool and updated parameters.

## Version 0.12.0: fresh JSON report access

`pcnx_live_report` submits a distinct new PCNX export every call and returns validated original rows, source metadata, hash, dates and warnings. It waits up to eight seconds; if still pending, use `pcnx_job` with the returned ID, `rows: true` and `wait_ms: 8000`. Page that exact job with `limit` and `offset`. Pending, failed and sign-in-required jobs have unknown rows/counts and never fall back to an earlier snapshot. A retrieval of an existing job is labeled `pinned_job_result`; it is not another fresh request.

Local HTTP clients use `POST /api/data/live` with report/start_date/end_date/programs and optional wait_ms (0–8000, default 0), limit (1–500) and offset. Use `GET /api/jobs/{id}/data?wait_ms=8000&limit=100&offset=0` for completion and paging. The existing loopback address, X-PCNX-Token authentication, origin checks and no-store response policy apply. No remote listener or database credentials are exposed. HTTP 200 means complete, 202 pending, 409 sign-in required and 502 failed. Failed-job responses retain the job ID, including MCP errors.

`pcnx_refresh` and `/api/data/refresh` now default max_age_minutes to zero. They still share identical pending work; positive max_age_minutes explicitly permits saved reuse. Use the new live endpoint when every request must start its own export. Queue completion uses notifications after validated import instead of repeated SQLite polling. Bounded waits and disconnected callers release their listeners while preserving submitted jobs. JSON decoding now preserves multibyte text split across network chunks.

This is a Divine-owned local API over the authorized headless PCNX report connection. It does not provision County/Netsmart credentials or bypass their approval. PCNX generation still determines fresh-data latency; completed fresh retrieval under 100 ms has not been achieved. Export timestamps do not establish the last-update time of each source record.

## Version 0.11.1: faster encrypted session checkpoints

The Windows DPAPI helper stays warm over a private pipe for each vault directory. Operations remain serialized, encrypted for the current Windows user, and published by atomic replacement with the same restricted directory permissions and encrypted-file format. Request data never enters command arguments or diagnostic logs. Operation failures remain generic; timeout or process loss terminates the helper and the next request starts a new one. Idle helpers do not keep the service alive and exit when the parent's pipe closes. The existing one-shot PowerShell interface remains compatible.

Fresh retrieval still runs PCNX on every refresh with `max_age_minutes: 0`. This release does not replace fresh requests with saved data or treat a queued acknowledgment as a completed extraction. Live profiling on October 16 measured 1,101 ms and 10,138 ms before PCNX began returning the progress-note and discharge report pages. Those server waits alone exceed 100 ms. Direct Netsmart API access requires separate application/tenant authorization and has not been configured or benchmarked here; sub-100 ms fresh report retrieval is not an achieved or guaranteed capability.

References: [Netsmart API registration and tenant authorization](https://careconnect.netsmartcloud.com/docs/getting-started/registration/index.html), [Playwright network timing](https://playwright.dev/docs/api/class-request#request-timing).

## Version 0.11.0: background operation and extraction efficiency

Connect first restores or signs into headless Chrome. A separate window opens only when explicit Connect cannot finish normal authentication in the background. Enterprise Login is retried once if its first click leaves the same screen without a popup; Microsoft/Netsmart routing observes only the owned login page and its popup chain. Divine selection also works on the Netsmart chooser. Missing saved credentials and MFA remain genuine verification requirements; passwords are never retried by the verification watcher.

After a visible verification completes, a watcher finishes ordinary Enterprise/DIVI routing, verifies a headless replacement, closes the sign-in browser and resumes the same waiting jobs. The original browser remains intact if the replacement cannot be verified or the user opened a form or another page. Background captures also require this handoff before using a formerly visible browser. Explicit `headless: false` remains a diagnostic override; the installed configuration uses true. Background jobs do not open visible verification windows themselves.

An invalidated task's Home anchor is reloaded and authenticated automatically; navigating to the identical hash address alone could retain stale page contents. An existing clinical form remains protected. Session restoration no longer spends five seconds waiting on an Enterprise button before attempting normal routing. Authentication polling is 100 ms, and unchanged verified session checkpoints skip redundant encrypted disk writes. Changed checkpoints and failed writes are still saved/retried normally; credentials remain in Windows DPAPI storage.

Report download validation parses the CSV once and reuses that inspection for counts, dates and metadata. SQLite ingestion still independently reads and hashes the original file. Reports expose bounded per-attempt timings for connection, filters, remote rendering, export options, download, validation and Home cleanup. Remote PCNX report generation and genuine MFA can still dominate elapsed time. Existing source hashes, exact patient IDs, snapshot scope and clinical boundaries are unchanged.

Implementation references: [Playwright Chrome headless support](https://playwright.dev/docs/browsers#google-chrome--microsoft-edge) and [authenticated session state](https://playwright.dev/docs/auth#session-storage). Authentication tests use synthetic pages and credentials; live acceptance is separately recorded.

## Version 0.10.3: retain the report session

CSV/XLSX reports reuse the authenticated Home page instead of creating and closing a task tab for every export. Cleanup closes only the report's owned popup chain, verifies its exact Form Return dialog and report form, then returns to authenticated Home on success or failure. Pre-existing or unexpectedly changed forms are preserved. Status exposes `report_page_reused`, `report_home_returns` and `report_cleanup_failed` counters.

The bounded queue retry no longer closes Chrome for `PCNX_TIMEOUT` or `PCNX_ERROR`. Export options receive the same two-attempt dialog handling as document printouts, avoiding a whole report rerun when the first Export click does not open the controls. Verified downloads remain accepted if cleanup or session-cache writing fails. Actual authentication expiry still pauses for verification; report-server outages and slow report generation remain separate failures. Patient chart task isolation and the separate historical-eligibility inquiry lifecycle are unchanged.

## Version 0.10.2: cohort counts without unnecessary row examples

Set `rows_per_domain: 0` on `pcnx_patient_cohort` when the first workflow step needs counts, source availability and review flags. It retains pinned provenance, exact PATIDs, normalized-entry versus source-form counts, freshness, warnings and coverage distinctions. Nonempty cells include `next_offset: 0` and an explicit `pcnx_patient_data` query for the first two original rows. Unavailable evidence retains null counts/rows; an available empty selection retains zero counts and empty arrays.

Counts-only mode skips cohort row ranking and the collection of row examples. Source metadata is still obtained through the existing bounded patient-data read. Normal previews remain the default and are unchanged. Use counts-only for triage, not as a substitute for inspecting required source rows, latest-service calculations or clinical interpretation. Following every continuation can cost more calls than requesting previews initially, so choose the mode according to the task.

## Version 0.10.1: compact snapshot coverage

Supply `compact: true` to `pcnx_patient_snapshots` in single or bulk mode to share repeated coverage descriptions. Each snapshot's `coverage_ref` points to its exact original coverage value in the response's `coverage_profiles` map. References are local to that response; do not carry a reference into another page or treat it as a source identifier. Resolve each reference before interpreting scope or limitations. Missing coverage remains missing, null remains null and different coverage values remain distinct.

All source IDs, hashes, identities, timestamps, counts, paging and optional preflight information are preserved. Ordinary responses retain inline coverage when compact is omitted or false. Bulk continuation queries retain compact mode and the age threshold. This format adds no database query, browser work or file read; it reduces repeated response text without asserting new coverage or freshness.

## Version 0.10.0: saved-chart preflight

Supply `max_age_minutes` (0–1440) with either single or bulk snapshot discovery to inspect the latest completed snapshot per action alongside direct-patient-ID attempts. Omit it to retain ordinary inventory behavior and cost. Bulk preflight adds one indexed query; it creates no job and reads no source file.

Source time is classified separately as within/older than the requested age, unknown, future, missing, or requiring a fresh capture when the threshold is zero. These are metadata observations, never verified readiness, clinical-event freshness or a promise that the source file still exists. Continue through saved readers for hash, identity, scope and coverage verification.

Each action exposes its latest direct-ID attempt, whether it was inserted after the selected saved snapshot, whether the recorded request filters are identical, the count of pending attempts and the latest pending attempt. Episode, LOC episode, form and date selectors remain visible in the request. Attempts with different scopes are not interchangeable and cannot invalidate each other's saved evidence automatically. Name-only and parent-index-only requests are excluded from direct-ID attempt tracking. A completed `needs_selection` search has no saved patient identity and remains an attempt rather than a patient capture.

Single-patient paging retains its existing rows and offset; its preflight always refers to the latest capture per action, even when paging older entries. Bulk continuation queries carry the requested age threshold. Numeric chart padding is normalized for attempt matching, while report PATIDs remain exact. A new expression index accelerates valid direct chart-ID requests without rewriting source JSON, IDs, row order or evidence files.

The optional response is larger and uses additional local processing. It is intended for workflow preflight, not every inventory page. The chart navigation improvement from 0.9.1 remains in place.

## Version 0.9.1: chart navigation readiness

After opening All Doc/Chart, the runner checks all eight observed category tabs, one selected category and its matching panel, the visible row range, and the absence of visible loading indicators or an editable form. The existing profile reader verifies patient identity, Selected Client when present and All Episodes. Visible grid, episode and demographic evidence must remain unchanged for at least 500 ms, with a minimum one-second navigation observation. Background connections do not delay a ready chart. Missing, ambiguous or continuously loading controls produce `CHART_NOT_READY` at the bounded deadline instead of accepting incomplete evidence. Identity, scope and form changes fail explicitly.

Per-attempt timings now include `chart_ready`, `chart_readiness_polls` and `chart_busy_observed`. `chart_network_idle` remains readable on older jobs and is not fabricated for the new readiness path. The readiness check establishes only that the observed interface settled; downstream category paging, document-preview checks, source hashes and coverage limits still apply. Printout navigation, session restoration and owned-page cleanup are unchanged.

## Version 0.9.0: focused document reconciliation

- `pcnx_patient_snapshots` accepts either the existing `patid`, `action`, `limit`, `offset`, or bulk `patids` (1–50), `actions` (default chart/index/profile/loc), and `snapshots_per_action` (1–3, default one, at most 400 requested snapshots). It uses one indexed query and preserves every requested ID, including separate padding-equivalent inputs. Discovery reads completion metadata, not source files; hashes are explicitly unchecked until the saved reader verifies them. Newest means job insertion order, not newest clinical event. Continuation queries preserve the action, but inventory ordering can change after another job completes.
- `pcnx_document_coverage` accepts exact `categories`, `document_types`, and `states` filters. Original full-index coverage/counts remain available; `records`, `matched_states`, and returned rows describe the filtered selection. Duplicate ambiguity is computed across the full parent index before filtering. Filters never convert duplicate source metadata into a unique document.
- For bulk coverage, supply `indexes: [{index_snapshot_id, expected_patid}, ...]` for 1–25 distinct saved indexes. The expected chart ID is mandatory for every bulk item and optional for a single index. `rows_per_index` is 0–10 (default two); zero returns a verified summary with a continuation query beginning at offset zero. Each parent is rehashed and its verified identity checked. Missing, corrupt, unsupported and mismatched indexes return separate unavailable results with null counts, while valid patients still return usable evidence. Every continuation pins the original index and exact filters.
- For TXP reviews, filter the exact recorded `Problem List/Treatment Plan` title. Use the document IDs to read the actual plan before assessing review dates, signatures or completion. A recorded title or index date does not establish a current plan, medical justification, due date or compliance status. A zero match does not prove a document is absent from PCNX. Medical-justification titles must be discovered in the actual source rather than invented or substituted.
- Preview state comes from matching job completion metadata; the coverage manifest does not open or rehash subsequent detail files and does not verify original/full-document completeness. Use the saved detail reader for that evidence. Pending or failed detail attempts retain their existing job IDs and previous completed preview references.
- New document attempts record bounded operational timings for preflight, owned-page setup, search, chart selection and chart navigation. Timings contain no arbitrary diagnostic/source text, are labeled with the attempt number and reset on retry/resume. First and last attempt start times remain separate. Compact `pcnx_jobs` includes these metrics. The existing network-idle wait and all identity, scope, readiness and cleanup guards remain unchanged in this release.

No new dependencies, database migration, clinical writes or monday.com writes are required. Bulk discovery alone can use slightly more local processing and response bytes than individual lookups; its measured benefit is fewer MCP round trips. Focused coverage saves both paging and repeated parent-file reads while retaining a hash check per request.


Version 0.8.0 adds bulk ID discovery, saved snapshot comparison, authorization review and direct retrieval of cited source rows. The catalog contains 34 tools. Existing single-patient reads remain compatible. Restart the idle service and reconnect the MCP to load the new catalog.

## Version 0.8.0: efficient Divine and monday.com reconciliation

1. Read the necessary monday.com item IDs, exact patient-ID strings and relevant columns. Retain every board row, including repeated IDs, historical episodes, supporting rows and housing records. Deduplicate only the list of IDs sent for lookup; retain the mapping back to all original item IDs. Missing or invalid board IDs require review.
2. Pin the required source snapshots with source readiness. Call `pcnx_patient_ids` with either one `patid` (existing behavior) or 1–50 distinct `patids`. Bulk results share source metadata but retain separate candidates, observed names, counts and failures for each requested ID and domain. Padding overlaps between input IDs are flagged; no candidate is a verified alias and identities are never merged.
3. After verifying identity, use `pcnx_patient_cohort` for bounded evidence and `pcnx_patient_activity` for complete-row latest recorded service dates. For repeated audits, `pcnx_snapshot_changes` compares two explicit snapshots of one domain. It ignores row/property order, preserves duplicate counts, and returns changed exact IDs with added/removed content counts and bounded source-row examples. It requires matching export parameters and source schema unless the caller explicitly acknowledges differences with `allow_scope_difference`. Optional `fields` compares only named source columns. Different date windows can change report inclusion without a clinical change. Only-before/only-after never implies discharge, deletion or housing exit.
4. Use `pcnx_authorization_review` for 1–50 exact source IDs, an explicit `as_of` date and optional `days_ahead` (0–365, default 30). It scans all selected authorization rows, separately grouping patient, program, LOC and recorded request status. It reports recorded end dates within the inclusive review window, dates already ended, missing/invalid/reversed dates, future starts, and distinct authorization numbers whose recorded date intervals cover the review date. Optional `statuses` matches exact labels; no approval mapping or replacement decision is assumed. Latest recorded end dates include parseable dates on questionable records, so inspect date-quality flags and examples before choosing anything for a board.
5. Follow returned example queries to `pcnx_patient_data`. Its optional `source_row_numbers` accepts 1–50 distinct one-based source rows and requires an explicit snapshot ID. It still enforces the exact PATID and any additional filters. Source order and normal pagination are retained. Medication reads return populated normalized slots from selected forms; a form without a populated medication slot returns no slot rows. Snapshot comparisons use original forms for medications/diagnoses and do not emit misleading normalized-entry example queries.
6. Keep source dates, scope, hash, quality warnings and failed-refresh state with results. Review current-case flags, supporting exclusions, counselor assignments, treatment/authorization dates and housing context independently. PCNX evidence does not authorize changing a monday.com field. Each proposed field change needs the applicable case and business rule; reread the exact destination after any separately authorized write.

The new read-only routes are `POST /api/data/changes` and `POST /api/patient/authorization-review`. Bulk IDs use the existing `/api/patient/ids` route. They create no browser jobs and add no dependencies or database migration. Paging pins source IDs; no refresh is performed implicitly. Failures remain unknown rather than becoming zero or an absence conclusion.

Version 0.7.1 improved document readiness and image-only children inside bounded batches.

## Version 0.7.1: browser and image preview efficiency

Document grids now recognize the exact PrimeNG loading overlay/icon observed in live PCNX, including grids with no `aria-busy` attribute. An observed loading cycle must finish and the grid must settle before capture. The existing fallback waits remain when no reliable loading cycle is observed. Patient identity, episode scope, grid totals, pagination and unique metadata selection are still checked.

Image-only previews can be captured after their loaded image set settles, instead of waiting for the 15-second timeout. Every native PNG is still checked against stable pixels and source context. Image enumeration and pixel reads use the same locator order across open shadow roots; hidden/aria-hidden hosts are excluded.

`pcnx_document_batch` now supports text, supported paged PDFs and image-only previews in the same 1–5-document batch. Every child retains its own private source files, SHA-256 hashes, capture time and correct record unit. Before moving past an image child, the tool rechecks its live pixels, text hash, selected row, patient, scope and viewer readiness, then closes only that owned read-only preview. Changed/unloaded images, unexpected controls or identity/scope changes stop the batch while preserving completed children. Read image children with `pcnx_document_detail` for image paging and visual review; no OCR or original-document completeness is inferred.

The MCP client can recover once from a disconnected saved-data read, including a dropped response body. Only an explicit set of read-only POST routes is eligible. Timeouts, invalid JSON and validation errors are not retried; an ambiguously accepted refresh, document capture, inquiry or connection request is never replayed. Reconnect the MCP to load this client change; restarting the local report service is unnecessary for the client alone.

Version 0.7.0 adds latest recorded service activity and optional verified reuse of recent chart evidence. There are 32 MCP tools. Existing report and chart capture defaults remain fresh unless the caller explicitly permits reuse.

## Version 0.7.0: reduce repeated reconciliation work

- `pcnx_patient_activity` scans all matching saved rows for 1–50 exact report PATIDs and an explicit `as_of` date. It returns latest recorded Date of Service separately for each source, program and recorded status. It exposes unreadable/missing dates, rows after the review date, populated void dates and latest-date tie counts. The first three source-row references are retained per tie; retrieve the original rows for interpretation. Group paging returns pinned continuation arguments. It does not classify clients Active/Inactive or infer housing, discharge, billing or episode status.
- `pcnx_patient_chart`, `pcnx_patient_profile`, `pcnx_patient_documents` and `pcnx_patient_loc` accept optional `max_age_minutes` from 0–1440. Omit it or use zero for a fresh capture. A positive value permits saved evidence for an exact PATID, after source-file hashes and patient/scope checks pass. Chart reuse verifies the manifest and all three child files, and every child must be within the age limit. Verified chart components can also satisfy profile/index/LOC requests. Responses retain original capture dates and explicitly state `saved_not_live`, `cache_age_minutes` and `cache_hashes_verified`. Name-only requests still resolve against PCNX; failures, pending requests, mismatched names/episodes, stale children or changed evidence are not silently reused.
- Request matching now treats JSON field order as irrelevant. Program order is normalized; patient-ID padding, date basis, date bounds and document-batch order retain their meaning. Existing internal lookup keys are migrated atomically on startup. Source filters, saved evidence JSON, patient rows, IDs, rowids and original file hashes are retained.
- New document indexes include bounded per-category timing and observed loading-signal metadata. These measurements help identify safe browser improvements while retaining the existing patient, scope, pagination and readiness checks.

For CalOMS, use exact report IDs and source-ready snapshots, then request activity for `services-closed`, `services-submitted` and `progress-notes`. Inspect each program/status and any void or date-quality exceptions before applying a human-approved rule. A recorded date is evidence, not a qualified or payable service decision.

Version 0.6.0 adds bounded group reconciliation, exact-scope source readiness and compact job polling. The existing 28 tools remain compatible; 31 tools are now available. Restart the idle service and reconnect the MCP or reopen Codex to load the new catalog.

## Version 0.6.0: Divine reconciliation workflow

1. Call `pcnx_source_readiness` with the actual report requests needed for the audit and `max_age_minutes` (default 60; zero requires a new export). Each request has the same report, dates, programs and date basis as `pcnx_refresh`. This is read-only: it identifies exact saved sources and gives `reuse`, `refresh`, `wait` or `connect` guidance. One request per report, up to ten. It never substitutes a newer site-only or differently dated export. Requested dates describe source parameters, not guaranteed clinical coverage.
2. Submit only needed `refresh_request` objects to `pcnx_refresh`. Reuse pending job IDs; `pcnx_jobs` reads up to 50 jobs together without resubmitting or waiting. A missing job is explicit. `all_terminal` includes failed and cancelled attempts, and complete document batches can still be partial; inspect outcomes and saved manifests. After forcing a refresh with age zero, recheck readiness with a positive age or use the completed snapshot IDs; zero always asks for another export.
3. Once sources are ready, pass the readiness result's `patient_snapshot_ids` as `snapshot_ids` to `pcnx_patient_cohort`, selecting those same domains. This pins a consistent saved source for the entire group. Use up to 50 unique exact string PATIDs and 1–10 preview rows per patient/domain (default two, at most 1,000 requested rows). Source metadata is shared once per domain; every cell retains source-row references and counts. Leading zeros remain significant. No identities or episodes are merged.
4. Follow each `next_query` with `pcnx_patient_data` for remaining rows, preserving the returned snapshot. Preview rows use source order, not latest-service order. Keep `sources`, including source time, date basis, scope, hash, warnings and last refresh, with any extracted patient results. Missing/unvalidated/error counts are null; an empty match means zero rows in this exact saved source, not absence of care. Cohort staleness uses exact export parameters and a 24-hour threshold; readiness can require a shorter age. The separate `report_scope_last_refresh` is broader historical context and may concern other export dates.

For caseload and housing-context review, defaults are `admissions`, `authorizations`, `discharges` and `progress-notes`. Housing occupancy and RBH/RH departures still require case-specific housing evidence; outpatient discharge is not housing departure. For CalOMS/service review, explicitly include `services-closed`, `services-submitted` and `progress-notes`; read all relevant rows before determining latest activity. Authorization review needs service/site/LOC and admission context; approval does not prove current participation. Coverage uses its own eligibility periods. These tools organize evidence and flag review needs without deciding current clinical status or changing external records.

HTTP routes: `POST /api/data/readiness`, `POST /api/patient/cohort`, `POST /api/jobs/read`. All use the existing local authentication and read-only data path. They create no jobs, change no source rows and require no new dependencies or database schema. The full suite remains `npm test`.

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

## Automatic database archive and efficient retrieval (0.13.0)

Every validated CSV report capture now commits a durable SQLite outbox entry. When private `archive.json` is installed, a persistent hidden worker imports the exact capture into Divine PostgreSQL and records an acknowledgement. `pcnx_status.database_archive` shows pending/published/held/retry counts; `pcnx_job.database.state` distinguishes PCNX completion from database publication. Interrupted imports resume and database outages retry with backoff. Original content is hash-deduplicated in PostgreSQL; capture scope/time history stays separate. Schema, hash and count failures remain held for review. Patient chart PDF/JSON jobs and manually downloaded files are outside this CSV bridge.

Use `pcnx_fetch` (`POST /api/data/fetch`) to reuse exact matching saved data up to 60 minutes old and return bounded rows, or start a needed export. Subsequent pages use the same job ID. `pcnx_refresh` also defaults to 60-minute reuse; explicit zero still forces fresh data. New progress-note/service exports are capped at 31 inclusive days across all export endpoints. Longer fetches return nonoverlapping saved/pending/missing windows without a large download; fetch only missing windows. Census/history date meanings are preserved. The source file, hash, date basis and snapshot ID accompany results.

`GET /api/archive/status` exposes compact import health. The bridge configuration is installed by the existing database project's `scripts/pcnx-archive-release.py --connector-private <private directory>`, using an isolated verified release and `divine_app` credentials loaded privately. Restart the idle connector once after installing/changing this configuration. No web application deployment or PostgreSQL migration is involved. Existing open MCP processes need reconnecting for the new tool/default; they can explicitly pass `max_age_minutes:60` meanwhile. Automatic saves and export bounds take effect at the local server immediately.

Run the complete isolated regression suite with `npm test`. New checks cover atomic enqueue, backlog recovery, worker interruption, database retry, held sources, repeated import receipts, cache scope/freshness, 31-day window boundaries and MCP/API paging.
