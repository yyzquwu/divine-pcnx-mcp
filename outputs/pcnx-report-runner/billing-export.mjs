import { createHash } from 'node:crypto';
import { writeFile, mkdir, rename, readFile, unlink, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { ReportError, origin, provider, dateText, headerMatches, DIALOG_SELECTOR } from './report.mjs';
import { authTrace, authTelemetry } from './billing-auth.mjs';
import { watchDownload } from './download.mjs';
import { rejectedReportDates } from './report-dates.mjs';
import { reportFailure, reportCode, DIALOG_BUTTONS, DIALOG_PHRASES, listEvidenceDetail, listSourceShape } from './report-diagnostics.mjs';
import { parseCsv, decodeCsv } from './csv.mjs';
import { BUTTONS, normalize } from './discovery-expected.mjs';
import { readForm, readDropdownNames, openForm, bindForm, settleHome, INPUT_TYPES, MAX_FIELDS, MAX_LABELS, MAX_SCAN } from './discovery.mjs';
import { BILLING_EXPORTS, FORMAT_LABELS, EXCEL_SETTINGS, MAX_CHECKS, billingReportIds, exportExpectation, offeredFormats, chooseFormat } from './billing-expected.mjs';
import { MAX_CHECKS_CEILING, jobCheckLimits, checkGroups, groupsPartial, groupStopNote, acceptPaddedEmpty, jobDeadline, groupDeadline } from './billing-check-groups.mjs';

// Read-only billing report exports (Contract Performance FY2023+, Check/EFT, EOB Summary). Each job opens the report's own form
// from PCNX search, verifies its controls against exact-phrase allowlists (billing-expected.mjs, discovery-expected.mjs) BEFORE
// filling anything, fills only the agency, the report's own options and its dates, and clicks only that form's Process and the
// viewer's Export > Ok. 0.18.0: every pass runs on the connector's shared PCNX session, like catalog and document jobs: verified
// Home, then a new owned page in the main context (Runner.acquireTaskPage). Teardown closes that page and its viewer; the main
// page stays at Home. Any form, dialog or list that is not exactly what is approved stops the job before anything is submitted.
const fail = (code, message, status) => { throw new ReportError(code, message, status); };
const obj = v => v && typeof v === 'object' && !Array.isArray(v);
const sleepMs = ms => new Promise(resolve => setTimeout(resolve, ms));
export const pacificToday = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
export const viewerUrl = 'https://lasapcnx.netsmartcloud.com/AvatarNX-ReportViewer/View.aspx?**';
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
// A check list entry is short printable ASCII (a structural gate only: the text is never stored or returned, see ordinals below).
// "DENIED" entries are the guide's placeholder checks (p. 70) and are never exported.
const dropFile = file => unlink(file).catch(() => {});
const CHECK_LABEL = /^[\x20-\x7E]{1,60}$/;

// Validates a billing export request and returns the durable job filters. Exactly report, start_date and end_date; 0.18.5: an
// optional diagnose_dialogs boolean (HTTP only), recorded only when true, adds dialog text and heading to a dialog refusal.
export function billingFilters(v, today = pacificToday()) {
  if (obj(v) && 'diagnose_dialogs' in v && typeof v.diagnose_dialogs !== 'boolean') fail('INVALID_REQUEST', 'diagnose_dialogs must be true or false.');
  // 0.18.22 (Sol R2-2): accept_unknown_coverage (HTTP only, Check/EFT only, recorded only when true) lets an operator run the exports of
  // a list whose completeness has no authoritative evidence; every capture, the result and the message then say list_coverage unknown.
  if (obj(v) && 'accept_unknown_coverage' in v && (typeof v.accept_unknown_coverage !== 'boolean' || (v.accept_unknown_coverage && !BILLING_EXPORTS[v.report]?.per_check))) fail('INVALID_REQUEST', 'accept_unknown_coverage must be true or false, and applies to Check/EFT only.');
  // 0.18.27: diagnose_list_source (HTTP only, Check/EFT only, recorded only when true) adds the value-free structure of the bound NX
  // component list field (checks.list_source) to the result, also on success, so the live list contract can be confirmed once.
  if (obj(v) && 'diagnose_list_source' in v && (typeof v.diagnose_list_source !== 'boolean' || (v.diagnose_list_source && !BILLING_EXPORTS[v.report]?.per_check))) fail('INVALID_REQUEST', 'diagnose_list_source must be true or false, and applies to Check/EFT only.');
  if (!obj(v) || Object.keys(v).filter(k => k !== 'diagnose_dialogs' && k !== 'accept_unknown_coverage' && k !== 'diagnose_list_source').sort().join() !== 'end_date,report,start_date') fail('INVALID_REQUEST', `Supply exactly report, start_date and end_date. Choose a report: ${billingReportIds.join(', ')}.`);
  if (typeof v.report !== 'string' || !Object.hasOwn(BILLING_EXPORTS, v.report)) fail('UNSUPPORTED_REPORT', `Choose one of: ${billingReportIds.join(', ')}.`);
  const def = BILLING_EXPORTS[v.report];
  for (const k of ['start_date', 'end_date']) {
    const d = v[k];
    if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d) || !Number.isFinite(Date.parse(d)) || new Date(d).toISOString().slice(0, 10) !== d) fail('INVALID_DATE', 'Use valid dates in YYYY-MM-DD format.');
  }
  if (v.start_date > v.end_date) fail('INVALID_RANGE', 'Start date must be on or before end date.');
  if ((Date.parse(v.end_date) - Date.parse(v.start_date)) / 86400000 >= def.max_days) fail('RANGE_TOO_LARGE', `This report supports at most ${def.max_days} inclusive days per request.`);
  // PCNX warns "Future date entered" for a future date. The connector never answers that dialog, so it never asks for one.
  if (v.end_date > today) fail('INVALID_DATE', 'End date cannot be in the future (Pacific time).');
  return { report: v.report, start_date: v.start_date, end_date: v.end_date, programs: ['ALL'], format: 'file', ...(v.diagnose_dialogs === true ? { diagnose_dialogs: true } : {}), ...(v.accept_unknown_coverage === true ? { accept_unknown_coverage: true } : {}), ...(v.diagnose_list_source === true ? { diagnose_list_source: true } : {}) };
}

// ---- Downloaded file checks ---------------------------------------------------------------------------------------------
// The format is read from the bytes, never from the name or the choice made in the viewer.
export function detectFormat(data) {
  const head = (n, ...bytes) => bytes.every((b, i) => data[n + i] === b);
  if (data.length >= 5 && data.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (data.length >= 8 && head(0, 0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1)) return data.includes(Buffer.from('Workbook', 'utf16le')) || data.includes(Buffer.from('Book', 'utf16le')) ? 'xls' : 'other';
  if (data.length >= 4 && head(0, 0x50, 0x4B)) return data.includes(Buffer.from('[Content_Types].xml')) && data.includes(Buffer.from('xl/workbook.xml')) ? 'xlsx' : 'other';
  if (data.subarray(0, 8192).includes(0) && !(data[0] === 0xFF && data[1] === 0xFE)) return 'other';
  try {
    const text = decodeCsv(data);
    if (/<!doctype\s+html|<html\b|<body\b/i.test(text)) return 'html';
    const rows = parseCsv(text);
    return rows.length > 1 && rows.some(r => r.length > 1) ? 'csv' : 'other';
  } catch { return 'other'; }
}
export function inspectDownload(data, selected) {
  if (data.length < 100) fail('INVALID_DOWNLOAD', 'PCNX returned an empty or incomplete file.', 502);
  if (data.length > MAX_DOWNLOAD_BYTES) fail('INVALID_DOWNLOAD', 'The downloaded report is larger than the 100 MB limit.', 502);
  const detected = detectFormat(data);
  if (selected !== detected) fail('INVALID_DOWNLOAD', 'The download is not in the format that was selected. It may be an error or login page.', 502);
  return detected;
}

// PDF text per page through the release's bundled PyMuPDF script (pdf_text.py). It is the only PDF reader the release has: there is
// no table reader, so a PDF export keeps the exact file plus its page text for a later parser.
async function pdfPageText(file) {
  const { pdfPython } = await import('./document-pdf.mjs');
  const { stdout } = await promisify(execFile)(pdfPython(), [fileURLToPath(new URL('./pdf_text.py', import.meta.url)), file], { windowsHide: true, timeout: 30000, maxBuffer: 24 * 1024 * 1024 });
  const pages = JSON.parse(stdout.split('\n').find(s => s.startsWith('PCNX_PDF_JSON='))?.slice(14) || 'null');
  if (!Array.isArray(pages) || !pages.length || pages.length > 200 || pages.some((p, i) => p?.page !== i + 1 || typeof p.text !== 'string')) throw new Error('unsupported');
  return pages;
}

// 0.18.8: the title is any of the report's file_titles (billing-expected.mjs); the receipt names the matched title constant and the
// date / check rule (fixed enums from billing_file.py), never file text.
const DATE_RULES = ['date_range', 'from_to', 'start_from_to', 'dash', 'to', 'first_two_dates'], CHECK_RULES = ['labelled'];
const MISMATCH_KINDS = ['absent_field', 'empty_file_value', 'shared_component', 'component_mismatch', 'length_mismatch', 'other'], TEMPLATE_ALPHABET = /^[A9 \x21-\x2F\x3A-\x40\x5B-\x60\x7B-\x7E]{0,60}$/;
// acceptPadded (workstream I, review item 6): config.json check_eft_accept_padded_empty, default false; passed to the parser explicitly.
export async function verifyFile(file, format, def, filters, check = null, { acceptPadded = acceptPaddedEmpty() } = {}) {
  const { pdfPython } = await import('./document-pdf.mjs');
  let proof;
  try {
    const parsed = promisify(execFile)(pdfPython(), ['-B', fileURLToPath(new URL('./billing_file.py', import.meta.url)), file, format, JSON.stringify(def.file_titles), dateText(filters.start_date), dateText(filters.end_date), acceptPadded === true ? '1' : '0'], { windowsHide: true, timeout: 30000, maxBuffer: 4096 });
    parsed.child.stdin.end(JSON.stringify(check)); // identity stays off process command lines and out of metadata
    const { stdout } = await parsed;
    proof = JSON.parse(stdout);
  } catch { /* No parser text or exception crosses the metadata boundary. */ }
  // 0.18.14: title and dates verified, the check line blank and no data rows: an empty report for that check, not a mismatch.
  if (def.per_check && proof?.empty_report === true && proof.title_verified && proof.date_range_verified) fail('EMPTY_CHECK_REPORT', 'PCNX returned an empty report for this check (blank check line, no data rows). The file is retained in quarantine; the other checks continue.', 502);
  // 0.18.19: a failed check identity carries identity {mismatch_kind, file_value_template} (fixed enum and structure only, revalidated).
  // 0.18.22: check {bind: true} (backfill) re-verifies title and dates from the bytes and returns the bound identity_digest instead.
  const bindMode = !!check && typeof check === 'object' && check.bind === true;
  if (!proof?.verified || (def.per_check && !bindMode && !proof.check_identity_verified)) {
    const identity = def.per_check && proof?.title_verified && proof.date_range_verified && !proof.check_identity_verified ? { mismatch_kind: MISMATCH_KINDS.includes(proof.mismatch_kind) ? proof.mismatch_kind : 'other', file_value_template: typeof proof.file_value_template === 'string' && TEMPLATE_ALPHABET.test(proof.file_value_template) ? proof.file_value_template : null } : null;
    throw Object.assign(new ReportError('REPORT_MISMATCH', 'The downloaded file did not verify its report title, date range or selected Check/EFT identity. The export is retained in quarantine as unverified; review it before any new request.', 502), identity ? { identity } : {});
  }
  const title = Number.isSafeInteger(proof.title_rule) ? def.file_titles[proof.title_rule] : undefined;
  // 0.18.19: check_match is added only when a composite identifier was matched by one component (SAPC <A>/<B> rule).
  return { title_verified: true, date_range_verified: true, ...(def.per_check ? { check_identity_verified: true } : {}),
    ...(title ? { title_rule: title } : {}), ...(DATE_RULES.includes(proof.date_rule) ? { date_rule: proof.date_rule } : {}), ...(def.per_check && CHECK_RULES.includes(proof.check_rule) ? { check_rule: proof.check_rule } : {}),
    ...(def.per_check && ['component_a', 'component_b'].includes(proof.check_match) ? { check_match: proof.check_match } : {}),
    ...(def.per_check && /^[a-f0-9]{64}$/.test(proof.identity_digest ?? '') ? { identity_digest: proof.identity_digest } : {}) };
}

export async function receiveBillingFile(dl,file,selected,def,filters,check,health,dir,base) {
  try{await dl.saveAs(file);}catch(e){await dropFile(file);throw e;}
  let data,format,fileProof;
  try{
    if((await stat(file)).size>MAX_DOWNLOAD_BYTES)fail('INVALID_DOWNLOAD','The received export exceeds 100 MB. It is retained unverified for private review; no export will be replayed.',502);
    data=await readFile(file);format=inspectDownload(data,selected);
    // 0.18.20: a composite identifier's shared components (check.shared, 'a'/'b') cannot prove identity (billing_file.py).
    fileProof=await verifyFile(file,format,def,filters,check?(check.id&&check.shared?.length?{id:check.id,shared:check.shared}:(check.id??null)):null);await health();
    return{data,format,fileProof};
  }catch(e){
    e.quarantine=await retainUnverified(file,dir,base,{format,code:reportCode(e.code),ordinal:check?.ordinal??null,data});
    if(e.quarantine.storage_warning)e.message='The unverified export was retained, but quarantine storage could not be completed. Review its retained-file metadata and storage permissions. No export will be replayed.';
    throw e;
  }
}

// Completed files are never read merely to quarantine them. Oversize metadata remains bounded.
export async function retainUnverified(file, dir, base, {format, code, ordinal, data} = {}) {
  const q={name:path.basename(file),location:'downloads',verified:false};
  try{q.bytes=(await stat(file)).size;}catch{q.storage_warning=true;}
  if(data)q.sha256=createHash('sha256').update(data).digest('hex');
  else q.hash_status='not_computed';
  const target=path.join(dir,'quarantine'),name=`${base}.unverified.${format||'bin'}`;
  try{
    await mkdir(target,{recursive:true});await rename(file,path.join(target,name));
    Object.assign(q,{name,location:'quarantine'});
    await writeFile(path.join(target,name+'.json'),JSON.stringify({...q,code,check_ordinal:ordinal}));
  }catch{q.storage_warning=true;}
  return q;
}

// ---- Live form -------------------------------------------------------------------------------------------------------------
const mismatchError = (def, detail) => new ReportError('BILLING_FORM_MISMATCH', `The live PCNX ${def.label} form does not match the approved parameters (${detail}). Unverified parameters were not submitted; the owned page is closed and review is required.`, 409);
const mismatch = mismatchError;
// Group names whose control was bound to a standalone <label> by DOM proximity (readForm / readDropdownNames, 0.18.2).
export const proximityGroups = (live, exp, kind = 'proximity') => [...new Set([...live.form.fields, ...live.dds].filter(x => x.binding === kind && x.phrase >= 0).map(x => exp.groups[exp.groupOf[x.phrase]]?.name).filter(Boolean))];
// 0.18.4: groupOf lets the page treat a control named for the same group as unnamed for binding; agency marks the agency checklist row.
const maxFor = (exp, owner) => ({ fields: MAX_FIELDS, labels: MAX_LABELS, dropdowns: 30, scan: MAX_SCAN, phrases: exp.phrases, groupOf: exp.groupOf, agency: normalize(provider), buttons: BUTTONS.map(normalize), types: INPUT_TYPES, state: true, owner });
// Every browser READ in a billing pass is bounded: by the step limit and, before Process, by what is left of the job's time budget.
// A mutating action (click, press, fill) is never abandoned by a timeout: it is left to Playwright's own action timeout, so nothing
// can keep clicking after the queue has moved on.
export const STEP_MS = 20000;
export const JOB_BUDGET_MS = 20 * 60 * 1000;
export const within = (promise, ms = STEP_MS) => { let timer; return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('Step timed out.'), { name: 'TimeoutError' })), ms); })]).finally(() => clearTimeout(timer)); };
const makeRead = clock => promise => {
  const left = clock.hard ? clock.deadline - Date.now() : Infinity;
  if (left <= 0) { Promise.resolve(promise).catch(() => {}); throw new ReportError('JOB_TIME_BUDGET', 'This export used its time budget before it could continue. Nothing further was clicked; request a narrower date range.', 504); }
  return within(promise, Math.min(clock.stepMs, left)).catch(e => {
    if (e.name === 'TimeoutError' && clock.hard && Date.now() >= clock.deadline) throw new ReportError('JOB_TIME_BUDGET', 'This export used its time budget before it could continue. Nothing further was clicked; request a narrower date range.', 504);
    throw e;
  });
};
// The page answers with indexes into our own phrase list; no label or value text comes back.
async function readLive(p, exp, rd, owner) {
  const max = maxFor(exp, owner);
  const [form, dds, ddCount] = await rd(Promise.all([p.locator('main').evaluate(readForm, max), p.locator('.p-dropdown').evaluateAll(readDropdownNames, max), p.locator('.p-dropdown').count()]));
  return { form, dds, ddCount };
}
const groupHits = (live, exp, name) => {
  const gi = exp.index(name);
  // 0.18.3: approved interior members of a bound container (f.member) belong to the group but are not its control.
  return { fields: live.form.fields.filter(f => f.kind !== 'submit' && f.phrase >= 0 && exp.groupOf[f.phrase] === gi && !f.member), dropdowns: live.dds.filter(v => v.phrase >= 0 && exp.groupOf[v.phrase] === gi) };
};
// The approved form, exactly: the scan must cover every control the Process control submits (the root plus a native <form> that owns
// it), that Process control must be inside the scanned root, there is exactly one Process, each approved parameter has exactly one
// control of an approved kind and type, and no unknown control is required, checked, selected or holding a hidden value. This runs
// before anything is filled, after each step that rebuilds the form, and again immediately before Process.
export function verifyForm(live, exp, def) {
  const f = live.form, prox = proximityGroups(live, exp), named = proximityGroups(live, exp, 'aria_labelledby');
  // 0.18.2: a mismatch names the groups bound by label proximity (0.18.4: and by aria-labelledby), so a live failure shows the binding.
  const mismatch = (d, detail) => mismatchError(d, detail + (prox.length ? `; proximity-bound: ${prox.join(', ')}` : '') + (named.length ? `; labelledby-bound: ${named.join(', ')}` : ''));
  if (f.total > MAX_FIELDS || live.ddCount > 30) throw mismatch(def, `the form has more controls than the validated scan covers (${Math.max(f.total ?? 0, live.ddCount ?? 0)})`);
  if (f.owner && (!f.owner.found || !f.owner.in_root)) throw mismatch(def, 'the Process control is not inside the scanned form, so its submission scope cannot be established');
  const submits = f.fields.filter(x => x.kind === 'submit');
  if (submits.length !== 1 || BUTTONS[submits[0].button] !== 'Process') throw mismatch(def, 'one Process button was not found');
  const seen = new Set(f.seen), missing = [], noControl = [], badKind = [], count = [];
  exp.groups.forEach((grp, gi) => {
    if (![...seen].some(k => exp.groupOf[k] === gi)) { missing.push(grp.name); return; }
    const h = groupHits(live, exp, grp.name);
    if (!h.fields.length && !h.dropdowns.length) { noControl.push(grp.name); return; }
    if (h.fields.length > 1 || h.dropdowns.length > 1) count.push(grp.name);
    if (h.fields.some(x => !['input', 'combobox'].includes(x.kind) || !['text', 'date', 'search'].includes(x.type))) badKind.push(grp.name);
  });
  if (missing.length) throw mismatch(def, `not on the form: ${missing.join(', ')}`);
  if (noControl.length) throw mismatch(def, `no control found for: ${noControl.join(', ')}`);
  if (count.length) throw mismatch(def, `more than one control matches: ${count.join(', ')}`);
  if (badKind.length) throw mismatch(def, `a control of the wrong kind or type for: ${badKind.join(', ')}`);
  const unknown = f.fields.filter(x => x.kind !== 'submit' && x.phrase < 0);
  const stray = unknown.filter(x => x.required && x.type !== 'hidden').length;
  if (stray) throw mismatch(def, `${stray} required control(s) are not on the approved list`);
  // 0.18.4: the checked checkbox of the agency's own checklist row is the agency pick; any other checked unknown control still fails.
  if (unknown.some(x => !x.agency_row && (x.active || (['checkbox', 'radio'].includes(x.type) && x.checked)))) throw mismatch(def, 'a control that is not on the approved list is checked, selected or holds a value');
  if (live.dds.some(x => x.phrase < 0 && x.active)) throw mismatch(def, 'an unapproved dropdown has a selected value');
  // 0.18.15: a bound member is approved only in its recognized widget role; an option-row box may be checked only as the exact agency
  // row, and nothing but a filter, hidden or date input may hold a value.
  const ROLES = ['filter', 'hidden', 'date_input', 'select_all', 'option'];
  if (f.fields.some(x => x.member && (!ROLES.includes(x.member_role) || (x.member_role === 'option' && x.checked && !x.agency_row) || (x.member_role === 'option' && x.active && !x.checked)))) throw mismatch(def, 'a control inside a bound picker is not one of its recognized parts, or is checked or holds a value');
}

// Every dialog-like element, judged by what is on the page rather than by its wrapper: independent dialogs inside one mask are counted
// separately, a wrapper that holds anything besides its dialog (text, a control) is reported, and a visible mask with no dialog
// in it is reported. Only a single "Form Return" completion dialog, alone, is ever expected, and only after Process.
export const DIALOG_CSS ='[role="dialog"],[role="alertdialog"],dialog[open],.p-dialog,.p-dialog-mask,.p-confirm-dialog,.modal.show,[aria-modal="true"]';
// Only submission-relevant state is pinned. CSS, focus, animation and ancestors' bookkeeping attributes are irrelevant.
// No post-Process ownership or cleanup authority exists: the owned page is closed, never answered or discarded. Liveness of the
// page itself (identity, not closed, job not aborted) is checked in Node before every call; nothing is injected into the context.
export function bindBilling(root, { process, origin, css, actionMs }) {
  const form = process.form, url = location.href;
  const controls = 'input,select,textarea,button,[contenteditable]:not([contenteditable="false"]),[role="textbox"],.p-dropdown-label,.prov';
  const fields = () => Array.from(new Set([...root.querySelectorAll(controls), ...Array.from(form?.elements || [])]));
  const attrs = e => ['id','name','type','role','aria-label','aria-labelledby','required','form','contenteditable'].map(k => e.getAttribute(k));
  const state = e => JSON.stringify([attrs(e), e.value, e.checked, e.disabled, e.tagName === 'SELECT' ? Array.from(e.options, o => [o.value,o.selected,o.disabled]) : null, e.matches('.p-dropdown-label,button,.prov') ? e.textContent : null, e.matches('.prov') ? e.classList.contains('ui-state-highlight') : null]);
  const editable = () => root.isContentEditable || root.matches('[role="textbox"]') || !!root.querySelector('[contenteditable]:not([contenteditable="false"]),[role="textbox"]:not(input):not(textarea)');
  const owned = () => location.href === url && location.origin === origin && root.isConnected && process.isConnected && process.form === form && root.contains(process) && document.querySelectorAll('main').length === 1 && document.querySelector('main') === root && document.querySelectorAll('[id^="nxSubmitButton_"]').length === 1 && document.getElementById(process.id) === process;
  let approved, expires = 0, submitted = false;
  return {
    owned: () => owned() && !editable(),
    capture: () => { if (!owned() || editable()) return false; approved = fields().map(e => [e,state(e)]); expires = Date.now() + actionMs; return true; },
    submit: () => {
      const es = fields(), visible = e => !!e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
      if (submitted || Date.now() >= expires || !owned() || editable() || !approved || es.length !== approved.length || !es.every((e,i) => e === approved[i][0] && state(e) === approved[i][1]) || Array.from(document.querySelectorAll(css)).some(visible) || process.disabled || process.getAttribute('aria-disabled') === 'true' || !visible(process)) return false;
      process.click(); submitted = true; return true;
    }
  };
}
export function surveyDialogs(_body, contract) {
  const { css, form } = typeof contract === 'string' ? { css: contract } : contract;
  const visible = e => !!e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
  const all = Array.from(document.querySelectorAll(css)).filter(visible);
  const leaves = all.filter(e => !all.some(o => o !== e && e.contains(o))), wrappers = all.filter(e => !leaves.includes(e));
  const inLeaf = n => leaves.some(l => l.contains(n));
  const INTERACTIVE = 'button,input,select,textarea,a[href],[role="button"],[role="checkbox"],[role="radio"],[role="switch"],[role="combobox"],[role="listbox"],[tabindex],[contenteditable]:not([contenteditable="false"])';
  let extras = false;
  for (const w of wrappers) {
    if (Array.from(w.querySelectorAll(INTERACTIVE)).some(x => !inLeaf(x))) extras = true;
    const walk = document.createTreeWalker(w, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) { const t = walk.currentNode.textContent.replace(/\s+/g, ' ').trim(); if (t && !inLeaf(walk.currentNode.parentNode)) extras = true; }
  }
  const refName = l => (l.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(id => document.getElementById(id)?.textContent.trim() || '').join(' ');
  const hasName = l => l.getAttribute('aria-label') === 'Form Return' || refName(l) === 'Form Return';
  const headingOf = l => l.querySelector('h1,h2,h3,h4,h5,h6,[role="heading"],.p-dialog-title');
  const hasHeading = l => Array.from(l.querySelectorAll('[id],h1,h2,h3,h4,h5,h6,[role="heading"]')).some(n => n.textContent.trim() === 'Form Return');
  const isCompletion = l => hasName(l) || hasHeading(l);
  const textOf = l => { const copy = l.cloneNode(true); copy.querySelectorAll('button').forEach(e => e.remove()); return copy.textContent.replace(/\s+/g, ' ').trim(); };
  // 0.18.5: the completion is recognised by shape, and the "Form Return" name is only a signal. Role alertdialog or dialog, exactly two
  // enabled, visible buttons labelled Yes and No (no other control), and the text (buttons removed) "[Form Return] [<form>] has completed.
  // [Do you wish to return to (the) form?]", where <form> is the form label with or without a bracketed prefix such as [MSO].
  const bare = x => String(x).replace(/^\[[A-Za-z]+\]\s*/, '');
  const exact = l => {
    if (!['alertdialog', 'dialog'].includes(l.getAttribute('role'))) return false;
    const controls = Array.from(l.querySelectorAll(INTERACTIVE));
    const names = controls.map(e => e.textContent.trim());
    if (controls.length !== 2 || names.filter(n => n === 'Yes').length !== 1 || names.filter(n => n === 'No').length !== 1) return false;
    if (controls.some(e => e.tagName !== 'BUTTON' || e.disabled || e.getAttribute('aria-disabled') === 'true' || !visible(e) || e.hasAttribute('aria-labelledby') || (e.hasAttribute('aria-label') && e.getAttribute('aria-label') !== e.textContent.trim()))) return false;
    const m = textOf(l).match(/^(form return\s*)?(.+?\s+)?has completed\.?\s*(do you wish to return to (the )?form\?)?$/i);
    return !!m && (!m[2] || bare(m[2].trim()) === bare(form));
  };
  // 0.18.6: PCNX's non-interactive waiting overlay (role dialog, or app-waiting-dialog in mat-dialog-container[aria-label="Waiting"])
  // with no control at all. 0.18.7: by shape, not exact text: its heading (heading element, else its accessible name), if any, is
  // "Waiting", and its text without the heading is a progress phrase with optional dots ("Processing Report ...", "Loading…").
  const WAIT_TEXT = /^(processing( report)?|loading|please wait|logging you in|enterprise authentication in progress)\s*(\.{3}|…|\.)?$/i;
  const HEADINGS = 'h1,h2,h3,h4,h5,h6,[role="heading"],.p-dialog-title';
  const isWaiting = l => {
    if (!(l.getAttribute('role') === 'dialog' || (!l.hasAttribute('role') && l.matches('mat-dialog-container[aria-label="Waiting"]') && !!l.querySelector('app-waiting-dialog'))) || l.querySelector(INTERACTIVE)) return false;
    const h = headingOf(l), name = (h ? h.textContent : l.getAttribute('aria-label') || refName(l) || '').replace(/\s+/g, ' ').trim();
    if (name && name !== 'Waiting') return false;
    const copy = l.cloneNode(true); copy.querySelectorAll(HEADINGS).forEach(e => e.remove());
    return WAIT_TEXT.test(copy.textContent.replace(/\s+/g, ' ').trim().replace(/^Waiting\s*(?=\S)/, ''));
  };
  const waiting = leaves.filter(isWaiting);
  const good = leaves.filter(l => !waiting.includes(l) && (form ? exact(l) : isCompletion(l)));
  const out = { leaves: leaves.length, waiting: waiting.length, completion: good.length, extras, bare: leaves.length === 0 && wrappers.length > 0 };
  // Text-free diagnostic: counts, fixed roles, button labels from a fixed vocabulary and fixed phrase hits. Page text only on opt-in.
  const { buttons = [], phrases = [], diagnose = false } = typeof contract === 'string' ? {} : contract;
  const src = leaves.length ? leaves : wrappers, btns = src.flatMap(l => Array.from(l.querySelectorAll('button,[role="button"]')));
  const texts = src.map(textOf), low = texts.join(' ').toLowerCase();
  out.diag = { leaves: leaves.length, waiting: waiting.length, wrappers: wrappers.length, extras, bare: out.bare,
    roles: leaves.slice(0, 8).map(l => ['alertdialog', 'dialog'].includes(l.getAttribute('role')) ? l.getAttribute('role') : 'other'),
    buttons: btns.length, controls: src.reduce((n, l) => n + l.querySelectorAll(INTERACTIVE).length, 0),
    button_labels: btns.slice(0, 8).map(b => { const t = b.textContent.trim(); return buttons.includes(t) ? t : 'other'; }),
    has_form_return_name: leaves.some(hasName), heading_matches_form_return: leaves.some(l => headingOf(l)?.textContent.trim() === 'Form Return'),
    text_has: phrases.filter(x => low.includes(x)),
    ...(diagnose ? { text: texts.join(' | ').slice(0, 240), heading: src.map(l => headingOf(l)?.textContent.replace(/\s+/g, ' ').trim() || l.getAttribute('aria-label') || refName(l)).filter(Boolean).join(' | ').slice(0, 80) } : {}) };
  return out;
}
async function dialogState(p, rd, form, diagnose = false) {
  const s = await rd(p.locator('body').evaluate(surveyDialogs, { css: DIALOG_CSS, form, buttons: DIALOG_BUTTONS, phrases: DIALOG_PHRASES, diagnose }));
  const named = s.leaves ? await rd(p.getByRole('alertdialog', { name: 'Form Return', exact: true }).count()) + await rd(p.getByRole('dialog', { name: 'Form Return', exact: true }).count()) : 0;
  return { ...s, named, diag: { ...s.diag, named } };
}
// "Form Return" is a positive signal (named), not a requirement: the completion's shape decides (surveyDialogs).
// 0.18.6: 'ok' (nothing open, or the single completion where allowed), 'wait' (a waiting overlay, alone or beside completions where
// they are allowed: the completion is judged only once no overlay is visible) or 'refuse' (anything else).
export const dialogVerdict = (s, completionAllowed) => {
  if (s.extras || s.bare) return 'refuse';
  const waiting = s.waiting ?? 0, others = s.leaves - waiting;
  if (waiting) return others === 0 || (completionAllowed && others === s.completion) ? 'wait' : 'refuse';
  return s.leaves === 0 || (completionAllowed && s.leaves === 1 && s.completion === 1) ? 'ok' : 'refuse';
};
export const dialogsAllowed = (s, completionAllowed) => dialogVerdict(s, completionAllowed) !== 'refuse';

// 0.18.9: PCNX may show or enable a date box late (after a mode pick's server round-trip). An absent or disabled box is polled until
// waitMs (pace() between polls stops on any dialog other than the waiting overlay); more than one match fails at once.
async function textboxFor(p, def, grp, rd, enabled = true, { waitMs = 0, pace = async () => {}, pollMs = 250 } = {}) {
  for (const until = Date.now() + waitMs; ;) {
    const hits = [];
    for (const name of new Set(grp.variants.flatMap(v => [`${v} date`, v]))) {
      const box = p.getByRole('textbox', { name, exact: true });
      if (await rd(box.count()) === 1 && await rd(box.isVisible())) hits.push(box);
    }
    if (hits.length > 1) throw mismatch(def, `${grp.name}: ${hits.length} matching date boxes`);
    if (hits.length === 1 && (!enabled || await rd(hits[0].isEnabled()))) return hits[0];
    if (Date.now() >= until) throw mismatch(def, hits.length ? `${grp.name} is not enabled` : `${grp.name}: 0 matching date boxes`);
    await pace(); await p.waitForTimeout(pollMs);
  }
}
// 0.18.35 (Sol R5-2): returns false when the box already held the requested date (nothing written), true after writing it; mark()
// stamps the pass's last filter mutation right before the committing Tab (Sol R5-1).
async function typeDate(p, box, key, text, rd, mark = null) {
  if (await rd(box.inputValue()) === text) return false; // 0.18.11: a box PCNX pre-filled with the requested date is verified, never re-typed
  await box.click(); await p.waitForTimeout(150);
  await box.press('ControlOrMeta+A'); await box.press('Backspace');
  await box.pressSequentially(text, { delay: 75 }); await p.waitForTimeout(300);
  mark?.(); await box.press('Tab'); await p.waitForTimeout(300);
  const observed = await rd(box.inputValue());
  if (observed !== text) throw Object.assign(new ReportError('FILTER_MISMATCH', 'PCNX did not retain the requested dates.', 502), { mismatch: { field: key, expected: text, observed } });
  return true;
}
// The agency picker. Its "<label> Clear" button is found by the label variants (the PCNX label text), never by the control's own
// name, so an unnamed control works. 0.18.2: with no such button, a group whose single control is a dropdown (named or bound by
// label proximity) is picked like any fixed choice; the agency name is the only option ever clicked and is read back from its label.
// 0.18.11: idempotent. PCNX may pre-fill the agency from an earlier pass in the session, and clicking a selected checklist row turns
// it off, so the current selection is read first: the agency alone means no click at all; another provider (or several) fails
// FILTER_MISMATCH without touching it; nothing selected means one pick. Returns { kind, diag } (diag: fixed values, no text).
const PLACEHOLDER = /^(select\b.*|choose\b.*|-+|)$/i;
async function providerState(p, rd, kind, live, exp, def) {
  if (kind === 'dropdown') {
    const [t, ph] = await rd(dropdownFor(p, live, exp, def, def.provider).locator('.p-dropdown-label').evaluate(e => [e.textContent.replace(/\s+/g, ' ').trim(), e.classList.contains('p-placeholder')]));
    return { widget: 'dropdown', names: ph || PLACEHOLDER.test(t) ? [] : [t], kinds: ph || PLACEHOLDER.test(t) ? [] : ['label'] };
  }
  return rd(p.locator('body').evaluate(optionRows));
}
// 0.18.12: only visible option rows count (li/[role=option], .p-multiselect-item, the checklist's main ul > li), outermost first so a row
// and its inner checkbox count once. Never counted: the multiselect header and Select All toggles, tokens and labels that echo the
// selection, and rows of single-select dropdown panels (mode, checks: their own read-back covers them). kinds lists, as fixed enums,
// every selected-looking thing seen; names (row text) stay in Node and are compared only with the agency constant.
export function optionRows(body) {
  const vis = e => !!e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
  const norm = e => e.textContent.replace(/\s+/g, ' ').trim();
  const ROW = 'li[role="option"],[role="option"],.p-multiselect-item,main ul > li', HEADER = '.p-multiselect-header,.p-multiselect-select-all,.p-checkbox-all';
  const ECHO = '.p-multiselect-token,.p-multiselect-label,.p-dropdown-label', PANEL = '.p-dropdown-panel,.p-dropdown';
  const selectAll = e => e.matches(HEADER) || !!e.closest(HEADER) || /^(select all|toggle all)$/i.test(norm(e)) || /select all/i.test(e.getAttribute('aria-label') || '') || !!e.querySelector('[aria-label*="select all" i],.p-multiselect-select-all,.p-checkbox-all');
  const marked = e => e.getAttribute('aria-selected') === 'true' || e.getAttribute('aria-checked') === 'true' || e.classList.contains('p-highlight') || e.classList.contains('ui-state-highlight') || !!e.querySelector('input[type="checkbox"]:checked,input[type="radio"]:checked,.p-checkbox-box.p-highlight');
  const cand = Array.from(body.querySelectorAll(ROW)).slice(0, 2000).filter(e => vis(e) && !e.closest(ECHO) && !e.closest(PANEL) && !selectAll(e));
  const rows = cand.filter(e => !cand.some(o => o !== e && o.contains(e)));
  const sel = rows.filter(marked), kinds = new Set(sel.length ? ['option_row'] : []);
  const checked = x => x.checked || x.getAttribute('aria-checked') === 'true' || x.classList.contains('p-highlight');
  for (const x of body.querySelectorAll(`${HEADER},[aria-label*="select all" i]`)) if (vis(x) && (checked(x) || !!x.querySelector('input:checked,.p-checkbox-box.p-highlight'))) kinds.add('header_select_all');
  for (const x of body.querySelectorAll('main input[type="checkbox"]:checked')) if (vis(x) && !rows.some(r => r.contains(x)) && !x.closest(HEADER) && !/select all/i.test(x.getAttribute('aria-label') || '')) kinds.add('checkbox');
  if (Array.from(body.querySelectorAll('.p-multiselect-token')).some(vis)) kinds.add('token');
  if (Array.from(body.querySelectorAll('.p-multiselect-label')).some(x => vis(x) && norm(x) && !x.classList.contains('p-placeholder'))) kinds.add('label');
  for (const x of body.querySelectorAll('[role="option"],main ul > li')) if (!rows.includes(x) && !x.closest(HEADER) && !x.closest(ECHO) && marked(x) && !x.closest(PANEL)) { kinds.add('other'); break; }
  const multi = Array.from(body.querySelectorAll('main .p-multiselect, main .p-multiselect-item')).some(vis);
  const checklist = rows.some(r => r.matches('ul > li') && !!r.querySelector('input[type="checkbox"]'));
  return { widget: multi ? 'multiselect' : checklist ? 'checklist' : 'unknown', names: sel.map(norm), kinds: [...kinds] };
}
const selection = names => (!names.length ? 'none' : names.length > 1 ? 'multiple' : names[0] === provider ? 'agency' : 'other');
const providerMismatch = (diag, state) => Object.assign(new ReportError('FILTER_MISMATCH', 'The selected provider could not be verified. Nothing was exported.', 502), { provider: { ...diag, selected_after: state.names.length, selected_kinds: state.kinds ?? [] } });
async function pickProvider(p, def, exp, rd, live, touch = async () => {}) {
  const grp = exp.groups[exp.index(def.provider)], hits = [];
  for (const v of grp.variants) { const b = p.getByRole('button', { name: `${v} Clear`, exact: true }); if (await rd(b.count()) === 1) hits.push(b); }
  const kind = hits.length === 0 && groupHits(live, exp, grp.name).dropdowns.length === 1 ? 'dropdown' : 'list';
  if (kind === 'list' && hits.length !== 1) throw mismatch(def, `${grp.name}: ${hits.length} matching Clear buttons`);
  const before = await providerState(p, rd, kind, live, exp, def), diag = { preselected: selection(before.names), clicked: false, widget: before.widget };
  if (diag.preselected === 'agency') return { kind, diag };
  if (diag.preselected !== 'none') throw providerMismatch(diag, before);
  diag.clicked = true;
  if (kind === 'dropdown') { const dd = dropdownFor(p, live, exp, def, grp.name); await touch(dd); await pickFromList(p, dd, provider, rd, null, touch.mark ?? null); return { kind, diag }; }
  await touch(hits[0]); await hits[0].click();
  // 0.18.4: the agency is an option, or a row of the picker's checklist (<ul> item); exactly one item must equal the agency name.
  const option = p.getByRole('option', { name: provider, exact: true });
  if (await rd(option.count()) === 1) { await touch(option); await option.click(); return { kind, diag }; }
  const rows = p.locator('main ul > li'), names = await rd(rows.evaluateAll(es => es.slice(0, 500).map(e => e.textContent.replace(/\s+/g, ' ').trim())));
  const at = names.flatMap((n, i) => (n === provider ? [i] : []));
  if (at.length !== 1) throw mismatch(def, `${grp.name}: ${at.length} agency entries in the picker`);
  await touch(rows.nth(at[0])); await rows.nth(at[0]).click();
  return { kind, diag };
}
// Agency read-back: exactly one selected option row (optionRows) and it is the agency, or for a dropdown picker its shown label.
// Item names are compared in Node only against the agency constant.
async function verifyProvider(p, rd, pick, live, exp, def) {
  const s = await providerState(p, rd, pick.kind, live, exp, def);
  if (s.names.length !== 1 || s.names[0] !== provider) throw providerMismatch(pick.diag, s);
}
function dropdownFor(p, live, exp, def, name) {
  const h = groupHits(live, exp, name).dropdowns;
  if (h.length !== 1) throw mismatch(def, `${name}: ${h.length} matching lists`);
  return p.locator('.p-dropdown').nth(h[0].index);
}
// alreadyOpen: the list locator readChecks resolved (0.18.10: by ARIA ownership or as the single PrimeNG panel). In a virtual scroller
// the option is revealed by scrolling the viewport from the top in bounded steps; only the exact option is ever clicked.
async function pickFromList(p, dd, value, rd, alreadyOpen = null, mark = null) {
  if (!alreadyOpen) await dd.getByRole('button', { name: 'dropdown trigger', exact: true }).click();
  const option = (alreadyOpen ?? p).getByRole('option', { name: value, exact: true });
  if (alreadyOpen && await rd(option.count()) === 0) {
    const scroll = (top, step) => rd(alreadyOpen.evaluate((e, [top, step]) => { const v = e.closest('.p-scroller,cdk-virtual-scroll-viewport') || (e.closest('.p-dropdown-panel') || e).querySelector('.p-scroller,cdk-virtual-scroll-viewport'); if (!v) return true; if (top) v.scrollTop = 0; else if (step) v.scrollTop += Math.max(1, Math.floor(v.clientHeight * 0.8)); return v.scrollTop + v.clientHeight >= v.scrollHeight - 1; }, [top, step]));
    await scroll(true, false);
    for (let i = 0; i < 400 && await rd(option.count()) === 0; i++) { if (await scroll(false, false)) break; await scroll(false, true); await p.waitForTimeout(100); }
    if (await rd(option.count()) !== 1) fail('CHECK_LIST_CHANGED', 'The listed check is no longer in the picker. Nothing further was exported.', 409);
  }
  mark?.(); await option.click();
  if ((await rd(dd.locator('.p-dropdown-label').innerText())).trim() !== value) fail('FILTER_MISMATCH', 'PCNX did not retain the selected option.', 502);
}
// Option entries on the page now: text (only ever held in memory), the list size the page declares, and the total count.
// 0.18.10: PrimeNG's empty-message row is never an entry; aria-posinset is kept for virtual lists.
const optionEntries = (p, rd) => rd(p.getByRole('option').evaluateAll(es => { es = es.filter(e => !e.classList.contains('p-dropdown-empty-message')); return { total: es.length, items: es.slice(0, 1500).map(e => ({ t: e.textContent.replace(/\s+/g, ' ').trim(), s: e.hasAttribute('aria-setsize') ? Number(e.getAttribute('aria-setsize')) : null, n: e.hasAttribute('aria-posinset') ? Number(e.getAttribute('aria-posinset')) : null })) }; }));
const EMPTY_TEXT = /^(no results found|no available options|no records found|no data found|no items found)\.?$/i;
const sameEntries = (a, b) => a.length === b.length && a.every((x, i) => x.t === b[i].t);
// The Check/EFT entries on offer, read from the options that appear when the list opens. The text stays in memory: callers get ordinals,
// a count and a hash. The list must SETTLE (unchanged over consecutive polls) before it is believed; an empty list is only an empty
// range when the picker itself shows a "no results" message, otherwise it is unknown. A list that may be incomplete (more than the scan,
// a declared size that differs, one that changes when scrolled to its end) also fails closed. Unknown is never reported as empty.
// 0.18.9: a mismatch or incomplete-list failure carries fixed list diagnostics (report_failure.check_list): the declared total, the
// consecutive stable polls, the poll count and whether the list is paged (0.18.17: only a paginator, a load-more control or aria-setsize
// above the DOM count; see listEnd). Never entry text.
// 0.18.10: such a failure also carries report_failure.picker, the fixed shape of the trigger and of whatever panel is open (pickerShape).
// 0.18.17: a JOB_TIME_BUDGET that ends the listing also carries check_list (no page read: the budget is spent).
async function readChecks(...args) {
  const diag = { declared: null, settled: 0, polls: 0, paged: false, attempts: 0 };
  try { return await readChecksIn(diag, ...args); }
  catch (e) {
    if (e && ['BILLING_FORM_MISMATCH', 'CHECK_LIST_INCOMPLETE', 'JOB_TIME_BUDGET'].includes(e.code)) {
      const { attempts, ...list } = diag; e.check_list = list;
      const [p, dd, , rd] = args;
      if (e.code !== 'JOB_TIME_BUDGET') e.picker = await rd(dd.evaluate(pickerShape, attempts)).catch(() => null);
    }
    throw e;
  }
}
// In-page, fixed values only: attribute presence and fixed enums, which known selectors match, counts and numbers. Never text.
export function pickerShape(wrapper, attempts) {
  const vis = e => !!e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
  const c = wrapper.querySelector('[role="combobox"]') || wrapper.querySelector('input') || wrapper;
  const has = k => c.hasAttribute(k) || wrapper.hasAttribute(k), val = k => c.getAttribute(k) ?? wrapper.getAttribute(k);
  const panels = Array.from(document.querySelectorAll('.p-dropdown-panel')).filter(vis), found = panels.length === 1;
  const scope = found ? panels[0] : null, outside = sel => Array.from(document.querySelectorAll(sel)).filter(e => vis(e) && !e.closest('main'));
  const q = sel => scope ? Array.from(scope.querySelectorAll(sel)).concat(scope.matches(sel) ? [scope] : []).filter(vis) : outside(sel);
  const SEL = ['.p-dropdown-panel', '.p-dropdown-items', '[role=listbox]', 'ul', '.p-scroller', 'cdk-virtual-scroll-viewport', '.p-dropdown-items-wrapper'];
  const opts = q('[role="option"]').filter(e => !e.classList.contains('p-dropdown-empty-message'));
  const num = (es, k) => { const v = es.map(e => e.getAttribute(k)).filter(x => x !== null).map(Number).filter(Number.isSafeInteger); return v.length ? v : null; };
  const sizes = num([...q('[role="listbox"]'), ...opts], 'aria-setsize'), pos = num(opts, 'aria-posinset');
  return {
    trigger: { aria_owns: has('aria-owns'), aria_controls: has('aria-controls'), aria_expanded: ['true', 'false'].includes(val('aria-expanded')) ? val('aria-expanded') : 'none',
      aria_haspopup: ['listbox', 'true'].includes(val('aria-haspopup')) ? val('aria-haspopup') : 'none', role: c.getAttribute('role') === 'combobox' ? 'combobox' : 'none' },
    panel: { found, selectors: SEL.filter(s => q(s).length), role_listbox: q('[role="listbox"]').length > 0, options: Math.min(100000, opts.length),
      option_role: opts.length ? 'option' : 'none', option_selector: q('.p-dropdown-item').length ? '.p-dropdown-item' : q('li').length ? 'li' : 'none',
      virtual: q('.p-scroller,cdk-virtual-scroll-viewport').length > 0, setsize: sizes ? sizes[0] : null, posinset_max: pos ? Math.max(...pos) : null,
      loading_marker: q('[aria-busy="true"],.p-dropdown-loading-icon,.p-scroller-loader,.p-scroller-loading').length > 0, empty_message: q('.p-dropdown-empty-message').length > 0,
      // 0.18.17: the panel's own scroll box (.p-dropdown-items-wrapper, else the list's overflow ancestor inside the panel), scrolled
      // to its end first (scrolling is not a click), as numbers, one flag and the fixed paged_reason enum; null when no single panel.
      wrapper: (() => {
        if (!scope) return null;
        const ul = scope.querySelector('[role="listbox"]'); let box = scope.querySelector('.p-dropdown-items-wrapper');
        if (!box && ul) for (let a = ul.parentElement; a && a !== document.body; a = a.parentElement) { if (/(auto|scroll)/.test(getComputedStyle(a).overflowY)) { box = a; break; } if (a === scope) break; }
        if (box) box.scrollTop = box.scrollHeight;
        const last = opts.length ? opts[opts.length - 1].getBoundingClientRect() : null, c = box ? box.getBoundingClientRect() : null;
        const reason = q('.p-paginator').length ? 'paginator' : q('[aria-label*="load more" i],[aria-label*="next page" i]').length || q('button,a,[role="button"]').some(b => /^(load more|show more|next page)$/i.test(b.textContent.trim())) ? 'load_more' : sizes && sizes.some(s => s > opts.length) ? 'setsize_above_dom' : 'none';
        return { scroll_height: box ? box.scrollHeight : null, client_height: box ? box.clientHeight : null, scroll_top: box ? Math.round(box.scrollTop) : null, last_option_in_view: !!last && last.height > 0 && (!c || (last.top >= c.top - 1 && last.bottom <= c.bottom + 1)), paged_reason: reason }; })() },
    attempts };
}
const PANEL_CSS = '.p-dropdown-panel', SCROLLER_CSS = '.p-scroller,cdk-virtual-scroll-viewport', LOADING_CSS = '[aria-busy="true"],.p-dropdown-loading-icon,.p-scroller-loader,.p-scroller-loading';
// 0.18.15 list evidence (job result checks.list_evidence and each capture's list_evidence): the only accepted proofs of completeness.
// 0.18.22 (Sol R2-2): 'end_of_list' (the end of the rendered list) is no longer one of them; it is upgraded to 'network_total' by an
// authoritative network total, or the coverage is 'unknown' (list_evidence 'none'), which only accept_unknown_coverage lets run.
// 0.18.25: 'socket_total' is the same total carried by a WebSocket frame of the owned page (networkEvidence).
// 0.18.27: 'component_list' (componentListEvidence) is the only network evidence a listing produces; 'network_total' and 'socket_total'
// are kept only so jobs recorded by 0.18.22-0.18.26 stay readable (backfill).
export const LIST_EVIDENCE = ['declared_total', 'component_list', 'network_total', 'socket_total', 'virtual_declared_total', 'empty_message'];
// In page (0.18.17): the end of a fully rendered list. The list's own scroll container is the panel's .p-dropdown-items-wrapper (a
// fixed max-height, overflow:auto box; PrimeNG dropdowns do not page), else the nearest overflow auto/scroll ancestor of the list
// inside the panel; with scroll true it (and any scrollable descendant) is scrolled to scrollTop = scrollHeight first. ok: the box is
// at its end (scrollHeight - scrollTop - clientHeight <= 1), the last option's rect lies within the box, and no loader, aria-busy,
// skeleton or loading row is shown, and the list is not paged. paged is strict (paged_reason): a paginator ('paginator'), a "load
// more"/"show more"/"next page" control ('load_more'), or aria-setsize above the DOM option count ('setsize_above_dom'); a scrollable
// wrapper is never paging. The listing loop below polls this with every wait bounded (listing deadline and job budget).
export function listEnd(el, scroll) {
  const panel = el.closest('.p-dropdown-panel');
  let box = el.closest('.p-dropdown-items-wrapper');
  if (!box) for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) { if (/(auto|scroll)/.test(getComputedStyle(a).overflowY)) { box = a; break; } if (a === panel) break; }
  if (scroll) { for (const n of [el, ...el.querySelectorAll('*')]) if (n.scrollHeight > n.clientHeight + 1) n.scrollTop = n.scrollHeight; if (box) box.scrollTop = box.scrollHeight; }
  const opts = Array.from(el.querySelectorAll('[role="option"]')).filter(o => !o.classList.contains('p-dropdown-empty-message'));
  const last = opts.length ? opts[opts.length - 1].getBoundingClientRect() : null, c = box ? box.getBoundingClientRect() : null;
  const inView = !!last && last.height > 0 && (!c || (last.top >= c.top - 1 && last.bottom <= c.bottom + 1));
  const atEnd = !box || box.scrollHeight - box.scrollTop - box.clientHeight <= 1, scope = panel || el;
  const loading = opts.some(o => /^(loading|please wait|processing)\b/i.test(o.textContent.trim())) || !!scope.querySelector('.p-skeleton,.p-dropdown-item-loading,[aria-busy="true"],.p-dropdown-loading-icon,.p-scroller-loader,.p-scroller-loading');
  const sizes = [el, ...opts].map(x => x.getAttribute('aria-setsize')).filter(x => x !== null).map(Number).filter(Number.isSafeInteger);
  const pagedReason = scope.querySelector('.p-paginator') ? 'paginator'
    : scope.querySelector('[aria-label*="load more" i],[aria-label*="next page" i]') || Array.from(scope.querySelectorAll('button,a,[role="button"]')).some(b => /^(load more|show more|next page)$/i.test(b.textContent.trim())) ? 'load_more'
    : sizes.some(s => s > opts.length) ? 'setsize_above_dom' : 'none';
  const paged = pagedReason !== 'none';
  return { ok: opts.length > 0 && atEnd && inView && !loading && !paged, options: opts.length, scrollable: !!box && box.scrollHeight > box.clientHeight + 1, scroll_height: box ? box.scrollHeight : null, client_height: box ? box.clientHeight : null, scroll_top: box ? Math.round(box.scrollTop) : null, last_option_in_view: inView, at_end: atEnd, loading, paged, paged_reason: pagedReason };
}
export const LIST_DEADLINE_MS = 30000;
// 0.18.22 (Sol R2-3): one in-page step that first proves the PINNED list is still the check picker's own, and only then reads, scrolls
// or clicks. The listbox element and the check picker's .p-dropdown are pinned (element handles) when the panel is accepted after the
// single trigger click. Ownership, re-proved in every step: the pinned listbox is connected and visible; if the check combobox or its
// .p-dropdown names its list (aria-controls / aria-owns), the named element is the pinned listbox or contains it; and, without that
// linkage, the pinned listbox sits in the single visible picker panel and the check picker's .p-dropdown is the ONLY one with
// p-dropdown-open. Any failure returns { owner } ('closed', 'replaced', 'owner_changed', 'aria_mismatch') and nothing else happens.
// act.scroll ('top' | 'step' | 'none') moves a virtual viewport; act.pick clicks, in the same step, the single visible option whose
// text is exactly act.pick (so a handoff between the proof and the click is impossible).
// 0.18.27 (Sol R3-5: the linked path returned ok on a stale ARIA relation and skipped the owner checks; the panel shell was not
// pinned): the same proof on both paths, in the same in-page step as the read or the click. shell is the pinned panel shell (the
// list's .p-dropdown-panel ancestor when the panel was accepted, else the list itself): it must still be connected, visible and the
// list's own panel ancestor (or the list); the check picker's .p-dropdown must be the ONLY .p-dropdown with p-dropdown-open; on the
// linked path the relation named by the check combobox / .p-dropdown must be the pinned list or contain it, and no element outside
// the check picker may name the same relation; on the unlinked path the shell must be the single visible picker panel.
export function pickerStep(el, [d, css, act, shell]) {
  const vis = e => !!e && e.isConnected && !!e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
  const owner = (() => {
    if (!vis(el)) return 'closed';
    if (!d || !d.isConnected) return 'owner_changed';
    if (!shell || !shell.isConnected || !(shell === el || shell.contains(el))) return 'replaced';
    const panel = el.closest(css.panel);
    if (panel ? panel !== shell : shell !== el) return 'replaced';
    if (!vis(shell)) return 'closed';
    const open = Array.from(document.querySelectorAll('.p-dropdown')).filter(x => x.classList.contains('p-dropdown-open'));
    if (open.length !== 1 || open[0] !== d) return 'owner_changed';
    const c = d.querySelector('[role="combobox"]');
    const ref = [c && c.getAttribute('aria-controls'), c && c.getAttribute('aria-owns'), d.getAttribute('aria-controls'), d.getAttribute('aria-owns')].find(Boolean);
    if (css.linked) {
      if (!ref) return 'aria_mismatch';
      const r = document.getElementById(ref);
      if (!(r === el || (r && r.contains(el)))) return 'aria_mismatch';
      const q = `[aria-controls="${CSS.escape(ref)}"],[aria-owns="${CSS.escape(ref)}"]`;
      if (Array.from(document.querySelectorAll(q)).some(x => x !== d && !d.contains(x))) return 'aria_mismatch';
      return 'ok';
    }
    if (ref) { const r = document.getElementById(ref); if (!(r === el || (r && r.contains(el)))) return 'aria_mismatch'; }
    const panels = Array.from(document.querySelectorAll(css.panel)).filter(vis);
    if (!panel) return 'closed';
    if (panels.length !== 1 || panels[0] !== shell) return 'replaced';
    return 'ok';
  })();
  if (owner !== 'ok') return { owner };
  const v = el.closest(css.scroller) || (el.closest(css.panel) || el).querySelector(css.scroller);
  if (v && act.scroll === 'top') v.scrollTop = 0; else if (v && act.scroll === 'step') v.scrollTop += Math.max(1, Math.floor(v.clientHeight * 0.8));
  const atEnd = !v || v.scrollTop + v.clientHeight >= v.scrollHeight - 1;
  const opts = Array.from(el.querySelectorAll('[role="option"]')).filter(e => vis(e) && !e.classList.contains('p-dropdown-empty-message'));
  if (act.pick !== undefined) {
    const norm = s => s.replace(/\s+/g, ' ').trim(), hits = opts.filter(e => norm(e.textContent) === act.pick);
    if (hits.length === 1) { hits[0].click(); return { owner, clicked: true }; }
    return { owner, clicked: false, hits: hits.length, atEnd };
  }
  const s = el.closest(css.panel) || el, empty = Array.from(el.querySelectorAll('.p-dropdown-empty-message')).filter(vis);
  return {
    owner, atEnd, primeng: !!el.closest(css.panel), virtual: !!v,
    entries: { total: opts.length, items: opts.slice(0, 1500).map(e => ({ t: e.textContent.replace(/\s+/g, ' ').trim(), s: e.hasAttribute('aria-setsize') ? Number(e.getAttribute('aria-setsize')) : null, n: e.hasAttribute('aria-posinset') ? Number(e.getAttribute('aria-posinset')) : null })) },
    status: { ready: !el.closest('[aria-busy="true"]') && !el.querySelector('[aria-busy="true"],.p-dropdown-loading-icon') && !s.querySelector(css.loading), total: el.hasAttribute('aria-setsize') ? Number(el.getAttribute('aria-setsize')) : null },
    empty: empty.length === 1 && /^(no results found|no available options|no records found|no data found|no items found)\.?$/i.test(empty[0].textContent.trim())
  };
}
// 0.18.17: one listing (open, settle, end-of-list proof, final read) never outlasts LIST_DEADLINE_MS, and never the job budget. Every
// read below is bounded by the step limit, the job budget and the listing deadline, every pause through nap, and the budget is checked
// first between polls, so an expired budget is JOB_TIME_BUDGET and a spent listing deadline CHECK_LIST_INCOMPLETE. 0.18.22 (Sol R2-8):
// every ACTION (Escape, scroll into view, the trigger click) gets the remaining listing / job time as its own Playwright timeout and is
// awaited to completion or rejection, so no action can fire after the deadline; its expiry is classified the same way.
async function readChecksIn(diag, p, dd, def, rdStep, { pollMs = 250, listMs = 10000, keepOpen = false, endMs = 4000, deadline = Infinity, hardMs = LIST_DEADLINE_MS, settleMs = 3000, maxChecks = MAX_CHECKS } = {}) {
  const hard = Date.now() + hardMs;
  const tick = () => {
    if (Date.now() >= deadline) fail('JOB_TIME_BUDGET', 'This export used its time budget before it could continue. Nothing further was clicked; request a narrower date range.', 504);
    if (Date.now() >= hard) fail('CHECK_LIST_INCOMPLETE', 'The check list did not settle within the listing deadline. Nothing was exported.', 502);
  };
  const rd = x => { tick(); return rdStep(within(Promise.resolve(x), Math.max(1, hard - Date.now()))).catch(e => { if (e?.name === 'TimeoutError' && Date.now() >= hard - 50) { tick(); fail('CHECK_LIST_INCOMPLETE', 'The check list did not settle within the listing deadline. Nothing was exported.', 502); } throw e; }); };
  const nap = ms => { tick(); return p.waitForTimeout(Math.max(0, Math.min(ms, hard - Date.now(), deadline - Date.now()))); };
  const act = async (what, fn) => {
    tick();
    try { return await fn(Math.max(1, Math.min(hard, deadline) - Date.now())); }
    catch (e) { if (e?.name === 'TimeoutError') { tick(); fail('CHECK_LIST_INCOMPLETE', `The check picker did not complete the ${what} before the listing deadline. Nothing was exported.`, 502); } throw e; }
  };
  const combo = dd.getByRole('combobox', { includeHidden: true });
  // The list: by aria-controls/aria-owns on the combobox or its wrapper, else (0.18.10, PrimeNG appends to body) the single visible
  // .p-dropdown-panel that opened with the trigger click and holds a [role=listbox]. A panel already open before the click, or two
  // panels, is never guessed between.
  const id = await rd(combo.getAttribute('aria-controls')) || await rd(combo.getAttribute('aria-owns')) || await rd(dd.getAttribute('aria-controls')) || await rd(dd.getAttribute('aria-owns'));
  if (id && !/^[A-Za-z][\w:-]*$/.test(id)) fail('CHECK_LIST_INCOMPLETE', 'The check picker does not identify its list. Nothing was exported.', 502);
  const panels = p.locator(`${PANEL_CSS}:visible`);
  // 0.18.21 open sequence (live 0.18.20, jobs b3c5539a / 7cd7bb49: a panel was visible before the click, and a panel that had opened
  // closed after the first poll). Whether a picker is open is read from its own state: PrimeNG's p-dropdown-open class on its
  // .p-dropdown (the live combobox's aria-expanded stays "false" even while its panel is open: 0.18.15 job 0f621680, 0.18.20 job
  // b3c5539a, so it is never used). Before the click, a visible panel is waited out (another picker's leave animation, bounded by
  // panelSettleMs). If the check picker itself is open, that panel is used and the trigger is not clicked (a click would toggle it
  // closed). If exactly one other picker says it is open, it is closed once with Escape on its own combobox and the wait restarts.
  // A panel nobody claims still fails closed. Then the trigger is scrolled into view and settled first (so the click itself scrolls
  // nothing: PrimeNG closes an open panel when the page scrolls) and clicked exactly once; the panel accepted is the one that became
  // visible after the click (none was visible before it).
  const openStates = () => rd(dd.evaluate(d => Array.from(document.querySelectorAll('.p-dropdown')).map(x => ({ mine: x === d, open: x.classList.contains('p-dropdown-open') }))));
  let ownOpen = false, closedOther = false;
  if (!id) for (let settleUntil = Date.now() + settleMs; ;) {
    const states = await openStates();
    if (states.some(x => x.mine && x.open)) { ownOpen = true; diag.open_state = 'already_open_own'; break; }
    if (!await rd(panels.count())) break;
    if (Date.now() >= settleUntil) {
      const others = states.map((x, i) => ({ ...x, i })).filter(x => !x.mine && x.open);
      if (!closedOther && others.length === 1) {
        closedOther = true; diag.open_state = 'closed_other';
        await act('Escape on the other picker', ms => p.locator('.p-dropdown').nth(others[0].i).getByRole('combobox', { includeHidden: true }).press('Escape', { timeout: ms }));
        settleUntil = Date.now() + settleMs; continue;
      }
      diag.open_state = others.length ? 'other_open' : 'unowned_panel';
      fail('CHECK_LIST_INCOMPLETE', 'A picker panel was already open before the check picker was opened, and no single picker it belongs to could close it. Nothing was exported.', 502);
    }
    await nap(100);
  }
  const trigger = dd.getByRole('button', { name: 'dropdown trigger', exact: true });
  // The picker's own state is read again right before the click: a picker that opened itself meanwhile (its panel may render later)
  // is used as is, since clicking its trigger would toggle it closed.
  if (!ownOpen) { await act('scroll into view', ms => trigger.scrollIntoViewIfNeeded({ timeout: ms })); await nap(250); if ((await openStates()).some(x => x.mine && x.open)) { ownOpen = true; diag.open_state = 'already_open_own'; } }
  if (!ownOpen) await act('trigger click', ms => trigger.click({ timeout: ms }));
  const list = id ? p.locator(`[id="${id}"][role="listbox"], [id="${id}"] [role="listbox"]`) : panels.locator('[role="listbox"]');
  // 0.18.21: once the panel was read, its disappearance is reported at once (not as "did not finish loading" at listMs), with where
  // the focus was and whether the check picker still says it is open (fixed enums, no text).
  const closedWhileReading = async () => {
    diag.closed_while_reading = true;
    diag.focus_at_close = await rd(dd.evaluate(d => { const a = document.activeElement; return !a || a === document.body ? 'body' : d.contains(a) ? 'check_dropdown' : a.closest('.p-dropdown-panel') ? 'panel' : a.closest('.p-dropdown') ? 'other_dropdown' : a.closest('main') ? 'form' : 'other'; })).catch(() => 'unknown');
    diag.own_open_at_close = (await openStates().catch(() => [])).some(x => x.mine && x.open);
    fail('CHECK_LIST_INCOMPLETE', 'The check picker closed while its list was being read. It was opened once and not reopened; nothing was exported.', 502);
  };
  const oversized = () => { throw Object.assign(new ReportError('CHECK_LIST_TOO_LARGE', 'The check list is longer than this connector can enumerate. Nothing was exported; use a shorter range.', 413), { review_required: true }); };
  let prev = null, stable = 0, declared = null, endEvidence = false, changedAt = Date.now(), evidence = null, ends = null;
  const countOf = (status, items) => {
    const counts = [status.total, ...items.map(x => x.s)].filter(n => n !== null);
    if (counts.some(n => !Number.isSafeInteger(n) || n < 0 || n !== counts[0])) fail('CHECK_LIST_INCOMPLETE', 'The check list declares conflicting or invalid totals. Nothing was exported.', 502);
    return counts[0] ?? null;
  };
  const until = Date.now() + listMs, late = () => { tick(); if (Date.now() >= until) fail('CHECK_LIST_INCOMPLETE', 'The check list did not finish loading. Nothing was exported.', 502); };
  for (;;) {
    diag.attempts++;
    if (!id && await rd(panels.count()) > 1) fail('CHECK_LIST_INCOMPLETE', 'More than one picker panel is open; the check list is not identified. Nothing was exported.', 502);
    if (await rd(list.count()) === 1 && await rd(list.isVisible())) break;
    late(); await nap(pollMs);
  }
  // 0.18.22 (Sol R2-3): the accepted listbox and the check picker are pinned now; every later read and the per-check pick go through
  // pickerStep on these handles (never through the global locator again), which re-proves ownership in the same in-page step.
  const pinned = await rd(list.elementHandle({ timeout: 2000 })), ddh = await rd(dd.elementHandle({ timeout: 2000 }));
  // 0.18.27 (Sol R3-5): the panel shell is pinned too (the list's .p-dropdown-panel ancestor, else the list itself).
  const shellh = await rd(pinned.evaluateHandle((e, s) => e.closest(s) || e, PANEL_CSS));
  const openedAt = Date.now(), css = { panel: PANEL_CSS, scroller: SCROLLER_CSS, loading: LOADING_CSS, linked: !!id };
  const ownerLost = o => { diag.owner_state = o; fail('CHECK_LIST_INCOMPLETE', `The check picker's own list could not be proved (${o === 'replaced' ? 'its panel was replaced' : o === 'aria_mismatch' ? 'its ARIA list relation names another element' : 'another picker owns the open panel'}). Nothing was exported.`, 502); };
  const step = async (scroll = 'none') => { const r = await rd(pinned.evaluate(pickerStep, [ddh, css, { scroll }, shellh])); if (r.owner === 'closed') await closedWhileReading(); if (r.owner !== 'ok') ownerLost(r.owner); return r; };
  const first = await step();
  // A PrimeNG option row that alone carries the empty text is the empty message, not an entry.
  // 0.18.18: the first entry's structure (labelTemplate, token count) rides in check_list, so a failed listing shows the live label shape.
  const noteFirst = r => { if (r.items.length) { diag.first_label_template = labelTemplate(r.items[0].t); diag.first_label_token_count = labelTokens(r.items[0].t).length; } return r; };
  const shaped = r => { const e = noteFirst(r.entries); return first.primeng && e.items.length === 1 && e.items[0].n === null && EMPTY_TEXT.test(e.items[0].t) ? { total: 0, items: [], emptyRow: true } : e; };
  const posOk = items => { const ns = items.map(x => x.n).filter(n => n !== null); return !ns.length || (ns.length === items.length && Math.max(...ns) === items.length); };
  const contradicts = () => fail('CHECK_LIST_INCOMPLETE', 'The check list contradicts its declared total or empty state. Nothing was exported.', 502);
  let b, empty, completeness;
  if (first.primeng && first.virtual) {
    // PrimeNG virtual scroller: scroll the viewport to its end in bounded steps, collecting entries by position. 0.18.15: every entry must
    // carry aria-posinset (entries are keyed by position, never by text, so equal labels at two positions are two checks) and the list
    // must declare aria-setsize; the read ends at the end with no loading marker, nothing new for four polls and the count equal to it.
    const seen = new Map(); let size = -1, total = null, keyed = null;
    await step('top');
    for (;;) {
      const r = await step('none'), rows = shaped(r), st = r.status;
      if (rows.total > 1500) oversized();
      const t = countOf(st, rows.items);
      if (t !== null) { if (total !== null && t !== total) fail('CHECK_LIST_INCOMPLETE', 'The check list declares conflicting or invalid totals. Nothing was exported.', 502); total = t; }
      for (const x of rows.items) {
        if (x.n === null || !Number.isSafeInteger(x.n) || x.n < 1) fail('CHECK_LIST_INCOMPLETE', 'The virtual check list does not number every entry (aria-posinset), so it cannot be enumerated by position. Nothing was exported.', 502);
        keyed = 'n'; const key = x.n, old = seen.get(key);
        if (old !== undefined && old !== x.t) fail('CHECK_LIST_INCOMPLETE', 'The check list changed while it was being read (a scrolling list). Nothing was exported.', 502);
        seen.set(key, x.t);
      }
      if (seen.size > 1500) oversized();
      stable = seen.size === size ? stable + 1 : 0; size = seen.size;
      diag.polls++; diag.settled = stable; diag.declared = total;
      const atEnd = r.atEnd; empty = !!rows.emptyRow || r.empty;
      if ((empty && (seen.size || (total ?? 0) > 0)) || (total !== null && seen.size > total)) contradicts();
      if (st.ready && atEnd && stable >= 4 && total !== null && total === seen.size && (seen.size || empty)) {
        const items = [...seen.entries()];
        if (keyed === 'n') { items.sort((x, y) => x[0] - y[0]); if (items.some(([n], i) => n !== i + 1)) contradicts(); }
        b = items.map(([, t]) => ({ t })); declared = total; completeness = evidence = 'virtual_declared_total';
        break;
      }
      if (!atEnd) await step('step');
      late(); await nap(pollMs);
    }
  } else {
    for (;;) {
      const r = await step('none'), now = shaped(r);
      if (now.total > 1500) oversized();
      const fresh = now.items;
      stable = prev && sameEntries(fresh, prev) ? stable + 1 : 0; if (!stable) changedAt = Date.now();
      prev = fresh;
      diag.polls++; diag.settled = stable;
      const st = r.status;
      declared = countOf(st, fresh); empty = !!now.emptyRow || r.empty;
      // 0.18.15, PrimeNG panel without a virtual scroller or declared total: positive end-of-list evidence of the RENDERED list. Every
      // option is in the DOM, the list was scrolled to its end, its last option is visible, no loader or loading row is shown, and the
      // entries stayed the same for at least 8 polls and endMs (default 4 s). An empty message declares zero. 0.18.22 (Sol R2-2): this
      // proves the end of what is rendered, not that every check arrived; the listing pass (cycle) only accepts it together with an
      // authoritative network total, else coverage is unknown.
      endEvidence = declared === null && first.primeng && st.ready && (empty ? stable >= 4 : stable >= 8 && Date.now() - changedAt >= endMs && (await rd(pinned.evaluate(listEnd, false))).ok);
      if (endEvidence) declared = empty ? 0 : fresh.length;
      diag.declared = declared;
      if ((empty && (fresh.length || declared > 0)) || (declared !== null && declared < fresh.length)) contradicts();
      if (st.ready && declared !== null && declared === fresh.length && stable >= 4 && (fresh.length || empty) && posOk(fresh)) break;
      ends = await rd(pinned.evaluate(listEnd, true)); if (ends.paged) diag.paged = true;
      late(); await nap(pollMs);
    }
    const before = prev;
    ends = await rd(pinned.evaluate(listEnd, true)); if (ends.paged) diag.paged = true;
    await nap(300);
    const r2 = await step('none'), second = shaped(r2);
    if (second.total > 1500) oversized();
    b = second.items;
    if (!sameEntries(before, b)) fail('CHECK_LIST_INCOMPLETE', 'The check list changed while it was being read (a scrolling list). Nothing was exported.', 502);
    const final = r2.status; empty = !!second.emptyRow || r2.empty;
    const finalDeclared = countOf(final, b) ?? (endEvidence && (empty || (await rd(pinned.evaluate(listEnd, false))).ok) ? (empty ? 0 : b.length) : null);
    if (!final.ready || declared === null || finalDeclared !== declared || !posOk(b)) fail('CHECK_LIST_INCOMPLETE', 'The check list has no verified final loaded state. Nothing was exported.', 502);
    completeness = endEvidence ? 'end_of_list' : 'declared_size_matches'; evidence = endEvidence ? (empty ? 'empty_message' : 'end_of_list') : 'declared_total';
  }
  if ((declared !== null && declared !== b.length) || (empty !== (b.length === 0))) fail('CHECK_LIST_INCOMPLETE', 'The check list contradicts its final size or empty state. Nothing was exported.', 502);
  if (!keepOpen) await act('closing Escape', ms => combo.press('Escape', { timeout: ms }));
  // Non-enumerable: the pinned handles for the per-check pick (pickPinned), and the rendered texts and open time for the network
  // evidence (cycle); none of these ever reaches a result or a log.
  const hidden = o => Object.defineProperties(o, { pinned: { value: pinned }, ddh: { value: ddh }, shell: { value: shellh }, css: { value: css }, virtual: { value: !!first.virtual }, texts: { value: b.map(x => x.t) }, opened_at: { value: openedAt } });
  const out = !b.length ? { labels: [], skipped_denied: 0, list_sha256: createHash('sha256').update('').digest('hex'), declared_count: declared, completeness: 'confirmed_empty', list_evidence: evidence } : null;
  if (out) return hidden(out);
  if (b.some(x => !CHECK_LABEL.test(x.t))) throw mismatch(def, 'the check list has an entry that is not short printable text');
  // 0.18.15: entries are positions; equal labels are distinct checks (their identifiers are ambiguous, so their passes never run).
  const real = b.map(x => x.t).filter(t => !/denied/i.test(t));
  // Workstream I: the bound is the job's max_checks (billing-check-groups.mjs, default 100); the listed count is recorded (a count only).
  if (real.length > maxChecks) throw Object.assign(new ReportError('CHECK_LIST_TOO_LARGE', `The date range lists ${real.length} checks, more than the ${maxChecks} one job exports. Nothing was exported; use a shorter range.`, 413), { checks_listed: real.length, max_checks: maxChecks });
  return hidden({ labels: real, skipped_denied: b.length - real.length, list_sha256: createHash('sha256').update(JSON.stringify({ total: declared, entries: b.map(x => x.t) })).digest('hex'), declared_count: declared, completeness, list_evidence: evidence, ...(evidence === 'end_of_list' ? { list_evidence_detail: { options: b.length, wrapper_scrollable: !!ends?.scrollable } } : {}) });
}
// 0.18.22 (Sol R2-3): the per-check pick on the pinned list of that pass's listing, through pickerStep: ownership is re-proved and the
// exact option clicked in one in-page step. A virtual list is scrolled from the top in bounded steps until the option is rendered.
async function pickPinned(p, dd, value, rd, read) {
  const step = act => rd(read.pinned.evaluate(pickerStep, [read.ddh, read.css, act, read.shell]));
  let r = await step({ scroll: read.virtual ? 'top' : 'none', pick: value });
  for (let i = 0; read.virtual && r.owner === 'ok' && !r.clicked && i < 400; i++) {
    await p.waitForTimeout(100);
    r = await step({ scroll: 'none', pick: value });
    if (r.owner !== 'ok' || r.clicked || r.atEnd) break;
    await step({ scroll: 'step' });
  }
  if (r.owner !== 'ok') throw Object.assign(new ReportError('CHECK_LIST_INCOMPLETE', 'The check picker\'s own list could not be proved at the pick; nothing was clicked or exported.', 502), { check_list: { owner_state: r.owner } });
  if (!r.clicked) fail('CHECK_LIST_CHANGED', 'The listed check is no longer in the picker. Nothing further was exported.', 409);
  if ((await rd(dd.locator('.p-dropdown-label').innerText())).trim() !== value) fail('FILTER_MISMATCH', 'PCNX did not retain the selected option.', 502);
}

// The shared session, exactly as catalog and document jobs reach it: the queue's sign-in rules, a background Connect when needed,
// verified Home, then an owned page in the main context (session storage, /#/home, Enterprise/DIVI routing in bootstrapTaskSession).
// Native prompts on the owned page or its popups are never answered: they stop the job. release() closes the popups, then the
// owned page through the runner's own release (review checks, session checkpoint); the main page is never put on a form.
// Dialog-independent auth evidence (Logout present, provider banner): a completion dialog can hide Logout from role queries.
const authEvidence = async p => !p.isClosed() && new URL(p.url()).origin === origin && await p.getByRole('button', { name: 'Logout', exact: true, includeHidden: true }).count() > 0
  && await p.locator('body').evaluate(e => /AVPM\s*\|\s*DIVI\s*\|/.test(e.textContent)) && !await p.getByRole('button', { name: 'Login with Enterprise Credentials', exact: true }).isVisible();
export async function sharedPage(r, update = () => {}) {
  if (r.busy) fail('BUSY', 'An export is already running.', 409);
  update('Connecting to PCNX');
  if (r.page && !r.page.isClosed()) await r.guardReportForm();
  if ((await r.status()).state !== 'ready' && await r.canConnect()) await r.open({ interactive: false });
  if ((await r.status()).state !== 'ready') fail('SIGN_IN_REQUIRED', 'PCNX sign-in is required before a billing export. Nothing was opened or submitted; the request resumes after sign-in.', 409);
  await r.guardReportForm();
  // guardReportForm tolerates one known catalog form; billing starts only beside a main page at clean Home.
  const a = r.page;
  if (a.url() !== `${origin}/#/home` || await a.locator(`${DIALOG_SELECTOR},[id^="nxSubmitButton_"]:visible`).count() || await a.getByRole('button', { name: 'Discard', exact: true }).isVisible()) fail('UNEXPECTED_OPEN_FORM', 'Billing needs the dedicated PCNX page at clean Home. Nothing was opened, discarded or submitted.', 409);
  // The visible-to-headless handoff (a no-op when already headless) runs first, so the listeners below are on the context the
  // owned page opens in. They are context listeners, not init scripts: every page this exclusive job opens is tracked, and a
  // native prompt is left unanswered (Playwright dismisses prompts only when nobody listens) and stops the job, even during load.
  await r.background();
  const context = r.ctx, pages = new Set(), anchor = r.page;
  let prompt = false, aborted = false, released = false, interrupt;
  const interrupted = new Promise((_, reject) => { interrupt = reject; }); interrupted.catch(() => {});
  const promptError = () => Object.assign(new ReportError('REPORT_DATE_REVIEW_REQUIRED', 'A native prompt interrupted the billing page. No prompt was answered; the owned page was closed.', 409), { review_required: true });
  // 0.18.25: every WebSocket a page of this job opens is registered from the page's creation (before it navigates), so the listing
  // pass can observe frames of a socket the PCNX app opened while the owned page loaded Home (listObserver; no frame is read here).
  const sockets = [], socketWatchers = new Set(), onSocket = q => ws => { sockets.push({ page: q, ws }); for (const w of socketWatchers) w(q, ws); };
  const socketHandlers = new Map();
  const onDialog = () => { prompt = true; interrupt(promptError()); }, onPage = q => { pages.add(q); const h = onSocket(q); socketHandlers.set(q, h); q.on('websocket', h); };
  context.on('dialog', onDialog); context.on('page', onPage);
  const off = () => { context.off('dialog', onDialog); context.off('page', onPage); for (const [q, h] of socketHandlers) q.off('websocket', h); socketWatchers.clear(); };
  const acquiring = r.acquireTaskPage();
  let task;
  try { task = await Promise.race([acquiring, interrupted]); }
  catch (e) {
    // A prompt blocks every read of its page: the job's pages are closed (never the prompt answered) so acquisition settles.
    if (prompt) { for (const q of pages) if (q !== anchor) await q.close().catch(() => {}); await (await acquiring.catch(() => null))?.release().catch(() => {}); }
    off(); throw prompt ? promptError() : e;
  }
  const p = task.page;
  return { page: p, context, interrupted, nativePrompt: () => prompt, aborted: () => aborted, abort: () => { aborted = true; },
    sockets: { list: q => sockets.filter(s => s.page === q).map(s => s.ws), watch: fn => { socketWatchers.add(fn); return () => socketWatchers.delete(fn); } },
    live: () => !aborted && !released && r.page === p && r.ctx === context && !p.isClosed(),
    release: async () => {
      if (released) return; released = aborted = true;
      let evidence = false;
      // A page blocked by an unanswered native prompt cannot be read; it is closed first, so release only records lost auth.
      try {
        for (const q of pages) if (q !== p && q !== anchor) await q.close().catch(() => {});
        if (prompt) await p.close().catch(() => {}); else evidence = await within(authEvidence(p), 2000).catch(() => false);
        await task.release();
      } finally { off(); }
      // 0.18.15: teardown is proven, not assumed: the owned page and every page this job opened must now be closed. A failed or
      // unknown close is a fixed cleanup error with review (the verified files of the pass stay partial evidence).
      if (!p.isClosed() || [...pages].some(q => q !== anchor && !q.isClosed())) throw Object.assign(new ReportError('BILLING_SESSION_CLOSE_FAILED', 'An owned billing page could not be verified closed after the export. Review it before a new request; nothing is repeated.', 409), { review_required: true });
      // The runner marks the shared session unverified when the closed page's Logout was hidden (the unanswered completion dialog).
      // With dialog-independent evidence from that page, the mark is lifted only if the main page itself verifies clean Home.
      const mark = r.taskAuthInvalid;
      if (evidence && mark?.context === r.ctx && mark.anchor === r.page) { r.taskAuthInvalid = null; if (await r.reportReviewResolved()) r.authMessage = ''; else r.taskAuthInvalid = mark; }
    } };
}

// 0.18.15, in page: the pinned Discard, re-verified and clicked in one task. submit/discard/root are the element handles retained
// when the form was bound; nothing is clicked unless every identity still holds.
// 0.18.22 (Sol R2-1): the editable surface of the owned form, pinned when the form is bound: every input (except hidden and button
// types), textarea, select and contenteditable element inside <main>, with its current content and (0.18.27) whether it was visible
// then. 0.18.32 (Sol R4-4): also each control's ancestor chain inside the root at bind, so a picker's internal input is approved only
// through the structural relation it had at bind. Returned as a page handle only.
export function pinSurface(root) {
  const editable = Array.from(root.querySelectorAll('input,textarea,select,[contenteditable]')).filter(e => !e.matches('[contenteditable="false"],input[type=hidden],input[type=button],input[type=submit],input[type=reset],input[type=image]'));
  const content = e => e.matches('input[type=checkbox],input[type=radio]') ? String(e.checked) : e.matches('input,textarea,select') ? String(e.value ?? '') : e.textContent;
  const visible = e => {
    if (!e.getClientRects().length) return false;
    const box = e.getBoundingClientRect(), own = getComputedStyle(e);
    if (box.width < 2 || box.height < 2 || own.visibility === 'hidden' || own.opacity === '0') return false;
    for (let x = e; x && x !== root.parentElement; x = x.parentElement) {
      const s = getComputedStyle(x), r = x.getBoundingClientRect();
      if (s.display === 'none' || s.opacity === '0' || ((s.overflow !== 'visible' || s.clip !== 'auto' || s.clipPath !== 'none') && (r.width < 2 || r.height < 2))) return false;
    }
    return true;
  };
  const chain = e => { const a = []; for (let x = e.parentElement; x && x !== root; x = x.parentElement) a.push(x); return a; };
  // 0.18.35 (Sol R5-4): which pinned controls are a picker's internal inputs is decided HERE, at bind (int); a control that acquires a
  // matching role / class / attribute later never becomes one.
  const INTERNAL = '[role="combobox"],[role="searchbox"],.p-dropdown-filter,.p-multiselect-filter,.p-listbox-filter,.p-autocomplete-input,.p-hidden-accessible input,input[aria-label="filter"],input[aria-label="search"],input[required][tabindex="-1"],.p-checkbox input,[role="option"] input[type="checkbox"],li > input[type="checkbox"]';
  return { els: editable, vals: editable.map(content), vis: editable.map(visible), anc: editable.map(chain), int: editable.map(e => e.matches('input') && e.matches(INTERNAL)) };
}
// Discard is clicked only when, in the same in-page step as the click, the surface still matches the pin (returns true, or
// { clicked: true, ... } when changes were all approved), false when an identity check failed, or { refused: 'surface_changed', ... }
// when foreign work is present (the form is left open; report_failure.discard_surface carries the value-free description).
// 0.18.27 (Sol R3-4) / 0.18.32 (Sol R4-4: a pinned input inherited approval from its CURRENT ancestry, so an unrelated input moved
// into or already inside a touched widget was exempt, and checkbox / radio / range / file / color inputs were never counted). Only
// specifically approved controls, identified by element identity, are exempt:
//   'typed_date'   the date inputs this pass typed into (typed), whatever value PCNX reformats them to;
//   'picker_input' a control this pass operated itself (touched, by identity), or an <input> pinned at bind that is one of a picker's
//                  own internal inputs (its combobox, filter / search box, hidden-accessible or non-focusable required input, or an option row's checkbox;
//                  0.18.35: eligibility pinned at bind, re-checked now) inside
//                  the widget of a control this pass operated, where that widget was already its ancestor at bind and still contains
//                  it now (the structural relation is re-verified in this same step). The widget is the touched control's outermost
//                  PrimeNG component inside the root, else its nearest listbox or combobox, else a row's <ul>;
//   'hidden_state' a pinned control that was not visible at bind and is still not visible (PCNX's hidden state inputs; type=hidden
//                  inputs are never in the surface at all).
// Everything else that is editable counts as foreign work: EVERY new control whatever its kind, a pinned control whose value or
// checked state changed, and a pinned control that was hidden at bind and is now visible with content. Every editable kind counts:
// every input type (text, number, search, email, tel, url, date, password, checkbox, radio, range, file, color, ...), textarea, select
// and contenteditable. Each changed, new or shown control is described (change, kind, input type, visible, visible at bind,
// readonly, disabled, inside a touched widget, approval, counted), never its value.
export function pinnedDiscard(submit, [discard, root, id, surface, typed = [], touched = []]) {
  const vis = e => !!e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
  const subs = Array.from(document.querySelectorAll('[id^="nxSubmitButton_"]')).filter(vis);
  const discards = Array.from(document.querySelectorAll('button,[role="button"]')).filter(x => vis(x) && (x.getAttribute('aria-label') || x.textContent).trim() === 'Discard');
  const mains = document.querySelectorAll('main');
  if (!submit.isConnected || !discard.isConnected || !root.isConnected || submit.id !== id || subs.length !== 1 || subs[0] !== submit
    || discards.length !== 1 || discards[0] !== discard || mains.length !== 1 || mains[0] !== root || !root.contains(submit)) return false;
  if (!surface || !Array.isArray(surface.els) || !Array.isArray(surface.vals) || surface.els.length !== surface.vals.length || !Array.isArray(surface.vis) || surface.vis.length !== surface.els.length || !Array.isArray(surface.anc) || surface.anc.length !== surface.els.length || !Array.isArray(surface.int) || surface.int.length !== surface.els.length) return { refused: 'surface_changed', unpinned: true, new_controls: 0, edited_controls: 0, shown_controls: 0, ignored_controls: 0, kinds: [], controls: [] };
  const editable = Array.from(root.querySelectorAll('input,textarea,select,[contenteditable]')).filter(e => !e.matches('[contenteditable="false"],input[type=hidden],input[type=button],input[type=submit],input[type=reset],input[type=image]'));
  const COMPONENT = '.p-dropdown,.p-multiselect,.p-calendar,.p-listbox,.p-autocomplete,.p-inputwrapper,.p-chips';
  const INTERNAL = '[role="combobox"],[role="searchbox"],.p-dropdown-filter,.p-multiselect-filter,.p-listbox-filter,.p-autocomplete-input,.p-hidden-accessible input,input[aria-label="filter"],input[aria-label="search"],input[required][tabindex="-1"],.p-checkbox input,[role="option"] input[type="checkbox"],li > input[type="checkbox"]';
  const widget = t => {
    let w = null;
    for (let x = t; x && x !== root && root.contains(x); x = x.parentElement) if (x.matches(COMPONENT)) w = x;
    w ??= t.closest('[role="listbox"],[role="combobox"]') || (t.matches('li') ? t.closest('ul') : null) || t;
    return w === root || w.contains(root) ? t : w;
  };
  const touchedWidgets = touched.filter(t => t && t.isConnected && root.contains(t)).map(widget);
  const inTouched = e => touched.some(t => t && (t === e || widget(t).contains(e)));
  const internalOf = (e, i) => surface.int[i] === true && e.matches('input') && e.matches(INTERNAL) && touchedWidgets.some(w => w !== e && w.contains(e) && surface.anc[i].includes(w));
  const visible = e => {
    if (!e.getClientRects().length) return false;
    const box = e.getBoundingClientRect(), own = getComputedStyle(e);
    if (box.width < 2 || box.height < 2 || own.visibility === 'hidden' || own.opacity === '0') return false;
    for (let x = e; x && x !== root.parentElement; x = x.parentElement) {
      const s = getComputedStyle(x), r = x.getBoundingClientRect();
      if (s.display === 'none' || s.opacity === '0' || ((s.overflow !== 'visible' || s.clip !== 'auto' || s.clipPath !== 'none') && (r.width < 2 || r.height < 2))) return false;
    }
    return true;
  };
  const inputType = e => e.matches('input') ? (['text', 'number', 'search', 'checkbox', 'radio', 'date', 'email', 'tel', 'url', 'password', 'range', 'file', 'color'].includes(e.type) ? e.type : 'other') : null;
  const readOnly = e => (e.matches('input,textarea') && e.readOnly) || e.getAttribute('aria-readonly') === 'true';
  const disabled = e => (e.matches('input,textarea,select') && e.disabled) || !!e.closest('fieldset[disabled]') || e.getAttribute('aria-disabled') === 'true';
  const content = e => e.matches('input[type=checkbox],input[type=radio]') ? String(e.checked) : e.matches('input,textarea,select') ? String(e.value ?? '') : e.textContent;
  const kindOf = e => e.matches('textarea') ? 'textarea' : e.matches('select') ? 'select' : e.matches('input') ? 'input' : 'contenteditable';
  const describe = (e, change, i) => {
    const pinned = i >= 0, nowVisible = visible(e), atBind = pinned ? surface.vis[i] === true : null;
    const approved = !pinned ? null : typed.includes(e) ? 'typed_date' : touched.includes(e) || internalOf(e, i) ? 'picker_input' : atBind === false && !nowVisible ? 'hidden_state' : null;
    const d = { change, kind: kindOf(e), input_type: inputType(e), visible: nowVisible, visible_at_bind: atBind, readonly: readOnly(e), disabled: disabled(e), own_widget: inTouched(e) || typed.includes(e), approved };
    d.counted = !approved;
    return d;
  };
  const changed = [...editable.filter(e => !surface.els.includes(e)).map(e => describe(e, 'new', -1)),
    ...surface.els.flatMap((e, i) => {
      if (!e.isConnected) return [];
      if (content(e) !== surface.vals[i]) return [describe(e, 'edited', i)];
      if (surface.vis[i] === false && visible(e) && content(e).trim()) return [describe(e, 'shown', i)];
      return [];
    })];
  const counted = changed.filter(d => d.counted), n = k => Math.min(100, counted.filter(d => d.change === k).length);
  const summary = { unpinned: false, new_controls: n('new'), edited_controls: n('edited'), shown_controls: n('shown'), ignored_controls: Math.min(100, changed.length - counted.length), kinds: [...new Set(counted.map(d => d.kind))], controls: changed.slice(0, 20).map(({ input_type, ...d }) => (input_type ? { ...d, input_type } : d)) };
  if (counted.length) return { refused: 'surface_changed', ...summary };
  discard.click();
  return changed.length ? { clicked: true, ...summary } : true;
}

// 0.18.22-0.18.25: the listing pass's network evidence. 0.18.23 (live 0.18.22, job 6ce709f9): the components rule and a structural
// diagnostic; 0.18.24 (live 0.18.23, job bad519f3): placeholders, the delimited-string and embedded-JSON rules, string-field
// diagnostics; 0.18.25 (live 0.18.24, job 7fa99ef2: the one JSON response did not carry the list): every HTTP body and WebSocket text
// frame the owned page receives from the PCNX origin from form open, with its time bucket; socket_total for a WebSocket candidate.
const SAFE_KEY = k => (/^[A-Za-z0-9_$-]{1,40}$/.test(k) ? k : '?');
const MASK = s => String(s).replace(/\p{N}/gu, '9').replace(/\p{L}/gu, 'A').replace(/\s+/g, ' ').trim().slice(0, 60);
const NORM = s => String(s).replace(/\s+/g, ' ').trim();
// 0.18.27 (Sol R3-6): a masked template: letters A, digits 9, '.', '_', '~', '-' kept, anything else '?', a segment over 40 characters '?'.
const MASK_PATH = s => String(s ?? '').split('?')[0].split('/').map(x => (x.length > 40 ? '?' : x.replace(/\p{L}/gu, 'A').replace(/\p{N}/gu, '9').replace(/[^A9._~-]/g, '?'))).join('/').slice(0, 120);
// 0.18.24 (live 0.18.23, job bad519f3): the one JSON response is myAvatar NX's form-component update protocol (status, message,
// focusComponent, components[] with value / text / data / additionalData / drawTypeDefinition ...); the list is not a JSON array.
// The candidate delimiters of a list carried inside one string field, by name (the name is what is recorded, never the text).
export const LIST_DELIMITERS = [['pipe', '|'], ['caret', '^'], ['tilde', '~'], ['semicolon', ';'], ['crlf', '\r\n'], ['lf', '\n'], ['tab', '\t'], ['rs', '\u001e'], ['us', '\u001f'], ['gs', '\u001d'], ['fs', '\u001c']];
const STRING_FIELDS = new Set(['value', 'text', 'data', 'additionalData', 'drawTypeDefinition']);
// One observed body, kept in memory for this pass only (never logged or returned): every array found (depth <= 6) with its items'
// fields as [key, string value or null, type]; key names at depth <= 3 (structure only); and every string field of an object named
// value / text / data / additionalData / drawTypeDefinition, or 32 characters or longer (raw, delimiters intact), with its path (keys
// in the safe charset, arrays as []).
const walkInto = (out, json, prefix) => {
  const walk = (v, depth, p) => {
    if (out.arrays.length > 50 || depth > 6) return;
    if (Array.isArray(v)) {
      if (v.length <= 1500) out.arrays.push({ path: p || '$', items: v.map(x => typeof x === 'string' ? [['', NORM(x), 'string']] : x && typeof x === 'object' && !Array.isArray(x) ? Object.entries(x).map(([k, y]) => [k, typeof y === 'string' ? NORM(y) : typeof y === 'number' ? String(y) : null, Array.isArray(y) ? 'array' : y === null ? 'null' : typeof y]) : [['', null, Array.isArray(x) ? 'array' : typeof x]]) });
      for (const x of v.slice(0, 50)) {
        if (x && typeof x === 'object') walk(x, depth + 1, `${p}[]`);
        else if (typeof x === 'string' && x.length >= 32 && out.strings.length < 200) out.strings.push({ path: `${p || '$'}[]`, raw: x });
      }
    } else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) {
      const q = p ? `${p}.${SAFE_KEY(k)}` : SAFE_KEY(k);
      if (depth < 3 && out.keys.size < 60) out.keys.add(SAFE_KEY(k));
      if (k === 'target' && typeof x === 'string' && depth === 0 && out.targets.size < 5) out.targets.add(SAFE_KEY(x));
      if (typeof x === 'string' && out.strings.length < 200 && (STRING_FIELDS.has(k) || x.length >= 32)) out.strings.push({ path: q, raw: x });
      walk(x, depth + 1, q);
    }
  };
  walk(json, 0, prefix);
};
const topOf = json => (Array.isArray(json) ? 'array' : json === null ? 'null' : typeof json);
export function responseRecord(json, at = 0, path = '', meta = {}) {
  const out = { arrays: [], keys: new Set(), strings: [], targets: new Set() };
  walkInto(out, json, '');
  if (typeof json === 'string') out.strings.push({ path: '$', raw: json });
  return { source: 'http', content: 'json', json: true, size: meta.size ?? JSON.stringify(json)?.length ?? 0, ...meta, at, path, top: topOf(json), parts: 1, keys: [...out.keys], targets: [...out.targets], arrays: out.arrays, strings: out.strings };
}
// 0.18.25: any received body or frame as text. Records separated by 0x1E (SignalR's JSON hub protocol) are parts; each part (an XSSI
// prefix ")]}'" removed) is JSON when it parses, else text (one string, path $text or m<i>). meta: source ('http' / 'socket'), content
// (json / text / html / xml / binary / other / none / frame), size, path (masked), at.
export function bodyRecord(text, at = 0, path = '', meta = {}) {
  const s = String(text), parts = s.includes('\u001e') ? s.split('\u001e').filter(x => x.trim()) : [s];
  const out = { arrays: [], keys: new Set(), strings: [], targets: new Set() }, tops = [];
  let json = false;
  parts.slice(0, 50).forEach((part, i) => {
    const x = part.replace(/^\s*\)\]\}',?\s*/, ''), prefix = parts.length > 1 ? `m${i}` : '';
    let v, parsed = false; if (/^\s*[[{"\d\-tfn]/.test(x)) try { v = JSON.parse(x); parsed = true; } catch { parsed = false; }
    if (!parsed) { tops.push('text'); if (x.trim()) out.strings.push({ path: prefix || '$text', raw: x }); return; }
    json = true; tops.push(topOf(v)); walkInto(out, v, prefix);
    if (typeof v === 'string') out.strings.push({ path: prefix || '$', raw: v });
  });
  return { source: 'http', content: 'other', size: s.length, ...meta, json, at, path, top: tops.length === 1 ? tops[0] : tops.length ? 'multi' : 'none', parts: parts.length, keys: [...out.keys], targets: [...out.targets], arrays: out.arrays, strings: out.strings };
}

// The candidate rules, N = the rendered option count, P = the rendered placeholder entries (placeholderLabel), K = N - P labels:
//  'label_text' (0.18.22): one array of exactly N items, item i carrying the rendered label text i as a string field;
//  'components' (0.18.23, placeholders 0.18.24): one array of exactly N or K items, read as entries (below);
//  'delimited_components' (0.18.24): one string field (see responseRecord) that, split on one candidate delimiter, gives exactly N or
//    K non-blank entries, read as entries; an entry's tokens are the entry itself and its pieces after a second split on any candidate
//    delimiter (trimmed, case-insensitive), and a token equal to a rendered label stands for that label's components;
//  'embedded_json' (0.18.24): a string field that is itself JSON, whose arrays meet 'label_text' or 'components'.
// Entries prove the list when every non-placeholder label has identifier components (A and B of <A>/<B>, else the whole
// identifier) and: the components that label alone carries (else, when it shares all of them, all of its components) are tokens of
// exactly one entry; that is a different entry for every label (one-to-one); a component unique to one label is a token of no other
// entry; and an entry left over (only when there are N entries) carries no component of any label. A component the labels share
// (live: A, job 30708e49 distinct_a 1) is never required and never proves anything on its own.
//  'embedded_labels' (0.18.26, live 0.18.25 job 60687f90: the one after-dates update carried an 834-character text that no candidate
//    delimiter split): delimiter-free. A string of 200 or more characters, of a record received after the dates were set (or nested
//    in a JSON string of any record, like getFormData's tabs[].nxjsonLayer), read as it is, HTML-unescaped, JSON-unescaped, both,
//    and each with whitespace collapsed: every rendered non-placeholder label occurs in it exactly once as an exact substring bounded
//    by non-identifier characters (not a letter or digit), a placeholder label at most once, and the generic label pattern (the rendered
//    labels' full templates (letters A, digits 9, no truncation) with each digit run as \d+, each letter run as \p{L}+ and each space as \s+, bounded the same way) matches
//    exactly as many times as there are non-placeholder labels. The field path and the decoding are recorded.
// A record is list-like when an array item or a delimited token carries a rendered label or identifier component, or (0.18.26) a
// string of it, as it is or decoded, contains a rendered label as a bounded substring.
// ok: exactly one candidate record (HTTP body or WebSocket frame) and no other list-like record received after it. 0.18.25: the
// record's time bucket (before_dates / after_dates_before_open / after_open) is recorded, not required (live 0.18.24, job 7fa99ef2:
// PCNX's form-component update arrived after the panel opened); the class is network_total (HTTP) or socket_total (WebSocket).
// when is the panel's opened time (a number, as before) or { openedAt, datesAt }. others (0.18.26): the other-origin responses the
// observer listed (diagnostics only; never a candidate).
const IDCHAR = /[\p{L}\p{N}]/u;
const HTML_ENTITY = /&(#x[0-9a-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos|nbsp);/gi, JSON_ESCAPE = /\\(u[0-9a-fA-F]{4}|["\\/bfnrt])/g;
const decodeHtml = s => s.replace(HTML_ENTITY, (m, e) => { const k = e.toLowerCase(); try { return k === 'amp' ? '&' : k === 'lt' ? '<' : k === 'gt' ? '>' : k === 'quot' ? '"' : k === 'apos' ? "'" : k === 'nbsp' ? ' ' : String.fromCodePoint(k[1] === 'x' ? parseInt(k.slice(2), 16) : Number(k.slice(1))); } catch { return m; } });
const decodeJson = s => s.replace(JSON_ESCAPE, (m, e) => (e[0] === 'u' ? String.fromCharCode(parseInt(e.slice(1), 16)) : { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[e]));
// The readings of a string: as it is, HTML-unescaped, JSON-unescaped, both orders, and each with whitespace collapsed.
export const stringReadings = raw => {
  const html = new RegExp(HTML_ENTITY.source, 'i').test(raw), json = new RegExp(JSON_ESCAPE.source).test(raw), out = [['raw', raw]];
  if (html) out.push(['html', decodeHtml(raw)]);
  if (json) out.push(['json', decodeJson(raw)]);
  if (html && json) out.push(['json_html', decodeHtml(decodeJson(raw))], ['html_json', decodeJson(decodeHtml(raw))]);
  return [...out, ...out.map(([k, x]) => [`${k}_ws`, x.replace(/\s+/g, ' ')]).filter(([, x], i) => x !== out[i][1])];
};
const bounded = (s, l) => { let n = 0; if (!l) return 0; for (let i = s.indexOf(l); i >= 0; i = s.indexOf(l, i + 1)) { const a = s[i - 1], b = s[i + l.length]; if ((a === undefined || !IDCHAR.test(a)) && (b === undefined || !IDCHAR.test(b))) n++; } return n; };
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
// The generic label pattern of a set of labels (their templates, loosened), or null when there is no label.
export const labelPattern = labels => {
  const full = l => String(l ?? '').replace(/\p{L}/gu, 'A').replace(/\p{N}/gu, '9').replace(/\s+/g, ' ').trim();
  const alts = [...new Set(labels.map(full).filter(Boolean))].map(t => t.split(/(9+|A+| +)/).filter(Boolean).map(x => (/^9+$/.test(x) ? '\\d+' : /^A+$/.test(x) ? '\\p{L}+' : /^ +$/.test(x) ? '\\s+' : escapeRe(x))).join(''));
  return alts.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${alts.join('|')})(?![\\p{L}\\p{N}])`, 'gu') : null;
};
export function networkEvidence(seen, texts, when, others = []) {
  const { openedAt = Infinity, datesAt = null } = typeof when === 'number' ? { openedAt: when } : (when ?? {});
  const bucket = r => (datesAt !== null && r.at < datesAt ? 'before_dates' : r.at <= openedAt ? 'after_dates_before_open' : 'after_open');
  const lower = s => NORM(s).toLowerCase(), vals = item => item.filter(([, v, t]) => t === 'string' && v !== null).map(([, v]) => v);
  const keysOf = texts.map(t => (placeholderLabel(t) ? 'skip' : (k => (k.length === 3 ? [k[1], k[2]] : k.length === 1 ? [k[0]] : null))(identityKeys(checkId(t)))));
  const real = keysOf.filter(k => k !== 'skip'), usable = real.length > 0 && real.every(Boolean);
  const labelKeys = new Map(texts.map((t, i) => [lower(t), keysOf[i]]).filter(([, k]) => Array.isArray(k)));
  const allComps = new Set(real.filter(Boolean).flat()), count = x => real.filter(k => k && k.includes(x)).length;
  const tokenSet = values => { const s = new Set(); for (const v of values) { const l = lower(v); if (!l) continue; s.add(l); for (const x of labelKeys.get(l) ?? []) s.add(x); } return s; };
  const matchEntries = entries => {
    if (!usable || (entries.length !== texts.length && entries.length !== real.length)) return false;
    const own = real.map(k => { const uniq = k.filter(x => count(x) === 1), need = uniq.length ? uniq : k; return entries.flatMap((e, j) => (need.every(x => e.has(x)) ? [j] : [])); });
    if (own.some(o => o.length !== 1) || new Set(own.map(o => o[0])).size !== real.length) return false;
    for (const x of allComps) if (count(x) === 1 && entries.filter(e => e.has(x)).length !== 1) return false;
    const used = new Set(own.map(o => o[0]));
    return entries.every((e, j) => used.has(j) || ![...e].some(x => allComps.has(x)));
  };
  const byLabel = a => a.items.length === texts.length && a.items.every((item, i) => vals(item).includes(texts[i]));
  const byComponents = a => matchEntries(a.items.map(item => tokenSet(vals(item))));
  const pieces = e => [e, ...LIST_DELIMITERS.flatMap(([, d]) => (e.includes(d) ? e.split(d) : []))];
  const entriesOf = (raw, d) => raw.split(d).map(x => x.trim()).filter(Boolean);
  const byDelimited = s => {
    for (const [name, d] of LIST_DELIMITERS) {
      if (!s.raw.includes(d)) continue;
      const entries = entriesOf(s.raw, d);
      if ((entries.length === texts.length || entries.length === real.length) && matchEntries(entries.map(e => tokenSet(pieces(e))))) return { field: s.path.slice(0, 80), delimiter: name, entries: entries.length };
    }
    return null;
  };
  const embedded = s => { const x = s.raw.trim(); if (!/^[[{]/.test(x) || x.length > 2000000) return null; try { return responseRecord(JSON.parse(x)); } catch { return null; } };
  // 0.18.26 embedded_labels: the rendered real and placeholder labels (exact rendered text) and the generic label pattern.
  const realLabels = texts.filter(t => !placeholderLabel(t)), placeLabels = texts.filter(t => placeholderLabel(t) && NORM(t));
  const generic = labelPattern(realLabels), patternCount = s => (generic ? [...s.matchAll(generic)].length : 0);
  const byEmbeddedLabels = s => {
    if (s.raw.length < 200 || !realLabels.length || new Set(realLabels).size !== realLabels.length) return null;
    for (const [decoding, x] of stringReadings(s.raw)) if (realLabels.every(l => bounded(x, l) === 1) && placeLabels.every(l => bounded(x, l) <= 1) && patternCount(x) === realLabels.length) return { field: s.path.slice(0, 80), decoding };
    return null;
  };
  // The strings embedded_labels reads: the record's own strings after the dates, and the strings nested in a JSON string of any record.
  const nested = r => (r.strings ?? []).flatMap(s => { const e = s.raw.length >= 200 ? embedded(s) : null; return e ? e.strings.map(x => ({ path: `${s.path}>${x.path}`, raw: x.raw })) : []; });
  const labelStrings = r => [...(bucket(r) === 'before_dates' ? [] : r.strings ?? []), ...nested(r)];
  const ruleOf = r => {
    if (r.arrays.some(byLabel)) return { rule: 'label_text' };
    if (r.arrays.some(byComponents)) return { rule: 'components' };
    for (const s of r.strings ?? []) { const m = byDelimited(s); if (m) return { rule: 'delimited_components', ...m }; }
    for (const s of r.strings ?? []) { const e = embedded(s); if (e && (e.arrays.some(byLabel) || e.arrays.some(byComponents))) return { rule: 'embedded_json', field: s.path.slice(0, 80) }; }
    for (const s of labelStrings(r)) { const m = byEmbeddedLabels(s); if (m) return { rule: 'embedded_labels', ...m }; }
    return null;
  };
  const hit = v => texts.includes(v) || allComps.has(lower(v)) || labelKeys.has(lower(v));
  const contains = s => realLabels.some(l => s.raw.includes(l)) || (s.raw.length >= 32 && stringReadings(s.raw).some(([, x]) => realLabels.some(l => bounded(x, l) > 0)));
  const listLike = r => r.arrays.some(a => a.items.some(item => vals(item).some(hit)))
    || (r.strings ?? []).some(s => s.raw.split(/[|^~;\r\n\t\u001c-\u001f]+/).some(hit))
    || (r.strings ?? []).some(s => { const e = /^\s*[[{]/.test(s.raw) ? embedded(s) : null; return !!e && e.arrays.some(a => a.items.some(item => vals(item).some(hit))); })
    || (r.strings ?? []).some(contains);
  const rules = new Map(seen.map(r => [r, ruleOf(r)]));
  const cands = seen.filter(r => rules.get(r)), like = seen.filter(listLike);
  const c = cands.length === 1 ? cands[0] : null, m = c ? rules.get(c) : null, after = c ? like.filter(r => r !== c && r.at >= c.at).length : 0;
  const ok = !!c && texts.length > 0 && !after;
  const socket = r => r.source === 'socket';
  // Value-free shape of the 12 largest records: source, content class, size, time bucket (and before_open), masked path, SignalR
  // targets, top-level type, key names (depth <= 3), every array (path, length), for arrays of objects the first item's key names
  // with, per key, whether its masked value (digits 9, letters A) equals a template of a rendered label ('A' / 'B' composite
  // components, 'id' a whole non-composite identifier, 'date' MM/DD/YYYY, 'label'), and up to 6 string fields (those under a
  // components path first, then the longest): path, length, whether it is JSON, and per candidate delimiter the entry count and how
  // many entries hold a token (the entry or a piece after a second split) whose masked form equals an A / B / id / label template.
  // 0.18.26: a string of 200 or more characters adds its structure: the masked prefix (the first 160 characters, digits 9, letters
  // A, space / tab / CR / LF kept, other printable ASCII kept, anything else as \uXXXX), the histogram of its non-alphanumeric
  // characters (code point, count), the histogram of its digit-run lengths (length, count), the generic label-pattern matches as it
  // is and the most in any decoded reading, and whether it holds HTML entities or JSON escapes.
  const tpl = { label: new Set(texts.map(MASK)), date: new Set(['99/99/9999', '9/99/9999', '99/9/9999', '9/9/9999']), A: new Set(), B: new Set(), id: new Set() };
  texts.forEach(t => { const id = checkId(t), mm = id && /^([^/]+)\/([^/]+)$/.exec(id); if (mm) { tpl.A.add(MASK(mm[1])); tpl.B.add(MASK(mm[2])); } else if (id) tpl.id.add(MASK(id)); });
  const kindOf = v => (v === null ? null : ['label', 'A', 'B', 'id'].find(k => tpl[k].has(MASK(v))) ?? (tpl.date.has(MASK(v)) ? 'date' : null));
  const maskPrefix = s => [...s.slice(0, 160)].map(ch => (/\p{N}/u.test(ch) ? '9' : /\p{L}/u.test(ch) ? 'A' : /^[ \t\r\n\x21-\x7e]$/.test(ch) ? ch : `\\u${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`)).join('');
  const histogram = (items, cap) => [...items.reduce((h, k) => h.set(k, (h.get(k) ?? 0) + 1), new Map())].sort((x, y) => y[1] - x[1] || x[0] - y[0]).slice(0, cap);
  const structure = raw => ({ masked_prefix: maskPrefix(raw), punct: histogram([...raw].filter(ch => !IDCHAR.test(ch)).map(ch => ch.codePointAt(0)), 40),
    digit_runs: histogram((raw.match(/\p{N}+/gu) ?? []).map(x => x.length), 30).sort((x, y) => x[0] - y[0]), label_pattern_matches: patternCount(raw),
    decoded_label_pattern_matches: Math.max(0, ...stringReadings(raw).map(([, x]) => patternCount(x))), html_entities: new RegExp(HTML_ENTITY.source, 'i').test(raw), json_escapes: new RegExp(JSON_ESCAPE.source).test(raw) });
  const strShape = s => ({ path: s.path.slice(0, 80), length: Math.min(2000000, s.raw.length), json: !!embedded(s),
    delimiters: LIST_DELIMITERS.map(([name, d]) => { const e = entriesOf(s.raw, d), has = k => e.slice(0, 5000).filter(x => pieces(x).some(y => tpl[k].has(MASK(y)))).length; return { delimiter: name, entries: e.length, with_a: has('A'), with_b: has('B'), with_id: has('id'), with_label: has('label') }; }),
    ...(s.raw.length >= 200 ? { structure: structure(s.raw) } : {}) });
  const pick = r => [...(r.strings ?? [])].sort((x, y) => (/components/i.test(y.path) - /components/i.test(x.path)) || y.raw.length - x.raw.length).slice(0, 6);
  const recShape = r => ({ source: socket(r) ? 'socket' : 'http', content: r.content ?? 'json', size: r.size ?? 0, bucket: bucket(r), before_open: bucket(r) !== 'after_open',
    path: MASK_PATH(r.path ?? ''), ...(r.host ? { host: r.host } : {}), ...(r.targets?.length ? { targets: r.targets } : {}), top: r.top, parts: r.parts ?? 1, keys: r.keys.slice(0, 60), arrays: r.arrays.slice(0, 20).map(a => ({ path: a.path.slice(0, 80), length: a.items.length })),
    objects: r.arrays.filter(a => a.items.length && a.items[0].some(([k]) => k !== '')).slice(0, 5).map(a => ({ path: a.path.slice(0, 80), length: a.items.length,
      first: a.items[0].slice(0, 30).map(([k, v, t]) => ({ key: SAFE_KEY(k), type: t, matches: kindOf(v) })) })),
    strings: pick(r).map(strShape) });
  // 0.18.27 (Sol R3-6: response-controlled key names, SignalR targets, path segments and hostnames survived): every name in the
  // diagnostic is a fixed allowlisted name or a counted placeholder (key_<n>, target_<n>, other_origin_<n>); URL paths are masked
  // templates (letters A, digits 9) beside a fixed operation enum. Applied here, at construction, and again by the durable sanitizer.
  const nm = diagNamer();
  const nameRec = s => ({ ...s, ...(s.targets ? { targets: s.targets.map(nm.target) } : {}), ...(s.host ? { host: nm.host(s.host) } : {}), keys: s.keys.map(nm.key), arrays: s.arrays.map(a => ({ ...a, path: nm.path(a.path) })),
    objects: s.objects.map(o => ({ ...o, path: nm.path(o.path), first: o.first.map(x => ({ ...x, key: nm.key(x.key) })) })), strings: s.strings.map(x => ({ ...x, path: nm.path(x.path) })) });
  const recShapeNamed = r => nameRec({ ...recShape(r), operation: r.op ?? operationOf(r.path ?? '') });
  const largest = [...seen].sort((x, y) => (y.size ?? 0) - (x.size ?? 0)).slice(0, 12);
  const shape = ok || !seen.length ? undefined : largest.map(recShapeNamed);
  // 0.18.26: the other-origin responses (host, masked path, resource type, content class, size, bucket), and the shapes of the JSON
  // ones read after the dates (the 6 largest), the same value-free way. 0.18.27: hosts as other_origin_<n>, content as a class.
  const other = ok || !others.length ? undefined : { other_origin: others.slice(0, 60).map(o => ({ host: nm.host(o.host), path: MASK_PATH(o.path ?? ''), type: o.type, content: contentClass(o.media), size: o.size ?? null, bucket: bucket(o) })),
    ...(others.some(o => o.record) ? { other_origin_shapes: others.filter(o => o.record).sort((x, y) => (y.record.size ?? 0) - (x.record.size ?? 0)).slice(0, 6).map(o => recShapeNamed({ ...o.record, host: o.host })) } : {}) };
  const http = seen.filter(r => !socket(r));
  return { ok, evidence: c ? (socket(c) ? 'socket_total' : 'network_total') : null, rule: m?.rule ?? null, ...(m?.field ? { field: nm.path(m.field) } : {}), ...(m?.delimiter ? { delimiter: m.delimiter, entries: m.entries } : {}), ...(m?.decoding ? { decoding: m.decoding } : {}),
    source: c ? (socket(c) ? 'socket' : 'http') : null, content: c ? (c.content ?? 'json') : null, operation: c ? (c.op ?? operationOf(c.path ?? '')) : null, path: c ? MASK_PATH(c.path ?? '') : null, ...(c?.targets?.length ? { targets: c.targets.map(nm.target) } : {}), bucket: c ? bucket(c) : null, items: texts.length,
    counts: { json_responses: http.filter(r => r.json !== false).length, candidates: cands.length, list_like: like.length, list_like_after: after }, ...(shape ? { shape, unknown_keys: nm.unknown() } : {}), ...(other ?? {}) };
}

// 0.18.27: the fixed names of the diagnostics. Operations are the last URL path segment when it is one of the known NX server
// operations, else 'other'; known structural JSON keys of the NX form-component protocol (and of SignalR's hub messages) are kept,
// every other key becomes key_<n> (numbered in order of first appearance within one diagnostic), every target target_<n> and every
// host other than the PCNX origin other_origin_<n>.
export const OPERATIONS = ['handleComponentEvent', 'initFormData', 'getFormData', 'getFormsAccessibleByUser', 'getRefreshWidgetData', 'getAssignedWidgets', 'getFacilityBannerMessage'];
export const operationOf = pathname => { const last = String(pathname ?? '').split('?')[0].split('/').filter(Boolean).pop() ?? ''; return OPERATIONS.includes(last) ? last : 'other'; };
export const LIST_FIELDS = ['text', 'value', 'data', 'additionalData', 'drawTypeDefinition', 'nxjsonLayer'];
export const KNOWN_KEYS = new Set(['status', 'message', 'focusComponent', 'maximumSize', 'childComponentList', 'required', 'components', 'resultData', 'tabs', 'nxjsonLayer', 'id', 'idkey', 'epidkey', 'ids', 'values', 'value', 'text', 'data', 'additionalData', 'drawTypeDefinition', 'modifiedFieldIndexes', 'serverEventData', 'type', 'target', 'arguments', 'invocationId', 'error', 'result', 'rows', 'items', 'total', 'componentId', 'componentIndex', 'eventType', 'event', 'formId', 'refresh', 'page', 'componentID', 'sourceComponentId', 'targetComponentId', 'eventSource', 'eventTarget', 'source']);
export const diagNamer = () => {
  const keys = new Map(), targets = new Map(), hosts = new Map();
  const key = k => { const s = String(k ?? ''); if (!s || s === '$' || s === '$text' || /^m\d{1,2}$/.test(s) || KNOWN_KEYS.has(s)) return s; if (!keys.has(s)) keys.set(s, `key_${keys.size + 1}`); return keys.get(s); };
  const path = p => String(p ?? '').split('>').map(part => part.split('.').map(seg => { const m = /^(.*?)((?:\[\])*)$/.exec(seg); return key(m[1]) + m[2]; }).join('.')).join('>').slice(0, 120);
  const target = t => { const s = String(t ?? ''); if (!targets.has(s)) targets.set(s, `target_${targets.size + 1}`); return targets.get(s); };
  const host = h => { const s = String(h ?? ''); if (s === 'pcnx_origin' || /^other_origin_\d{1,3}$/.test(s)) return s; if (!hosts.has(s)) hosts.set(s, `other_origin_${hosts.size + 1}`); return hosts.get(s); };
  return { key, path, target, host, unknown: () => keys.size };
};

// 0.18.27 (Sol R3-1 / R3-2 / R3-3) / 0.18.28: the only NETWORK evidence of a complete check list is the NX component-list contract
// (componentListEvidence); every other rule above is a diagnostics-only classifier. 0.18.32: the widget-declared evidence of readChecksIn
// (declared_total, virtual_declared_total, empty_message; pre-existing, reviewed in rounds 1-3) remains accepted alongside component_list;
// the network contract is consulted only for a rendered list that ended without a declaration (end_of_list). 0.18.28 (live 0.18.27, job 6e9b3e31: the list
// source was the expected handleComponentEvent response, but the rendered picker carried no NX component id, so step (a) failed as
// picker_unconfirmed): the component is identified from the list itself, and the chain needs one STRUCTURAL link to the picker:
//  (i)   the component C is the single components[] / childComponentList[] entry (at any depth) of a handleComponentEvent response
//        after the dates whose list-bearing field (text; data / additionalData / drawTypeDefinition only when text is absent and
//        exactly one is a non-empty string) parses into exactly the rendered labels (parseComponentList); its id must be a string;
//  (ii)  the request body of that same exchange references C, its direct parent or a direct child in the initFormData component tree
//        (as a substring of the raw or URL-decoded body, a string value of the JSON body, or a componentIndex whose initFormData
//        component is one of those ids): correlation 'component' / 'tree' / 'component_index';
//  (iii) the rendered picker is structurally linked to C (or its parent / a child): one of them appears in the picker's or its
//        combobox's id, name, aria-controls / aria-owns / aria-labelledby or data-* values, or in an ancestor's id within 4 levels
//        (link 'dom_id' / 'name' / 'aria' / 'data' / 'ancestor'); else the picker's form label (an approved variant of the check
//        field's name) equals C's label / toolTip / caption / text in initFormData (link 'label'). Without (iii): picker_unconfirmed.
//  Any later update for C, any observation gap after the dates, or any parse disagreement: unknown. Every failure carries the
//  value-free correlation diagnostics (masked templates and comparison results, never an id).
// 0.18.32 (Sol R4-3: the walk stopped silently below depth 12 and after 2,000 array entries, so a later or duplicate entry for C could
// hide behind the limits): the whole parsed body is traversed (it is at most 2 MB, MAX_BODY), iteratively, with no depth or width
// limit, so nothing in a body that was read is ever skipped.
const componentsOf = json => {
  const out = [], stack = [json];
  while (stack.length) {
    const v = stack.pop();
    if (!v || typeof v !== 'object') continue;
    if (Array.isArray(v)) { for (let i = v.length - 1; i >= 0; i--) stack.push(v[i]); continue; }
    const entries = Object.entries(v);
    for (const [k, x] of entries) if ((k === 'components' || k === 'childComponentList') && Array.isArray(x)) for (const c of x) if (c && typeof c === 'object' && !Array.isArray(c)) out.push(c);
    for (let i = entries.length - 1; i >= 0; i--) stack.push(entries[i][1]);
  }
  return out;
};
// The component tree: id -> { parent, children }, from components[] / childComponentList[] nesting (whole body, iteratively).
const componentTree = json => {
  const tree = new Map(), node = id => { if (!tree.has(id)) tree.set(id, { parent: null, children: new Set() }); return tree.get(id); };
  const stack = [[json, null]];
  while (stack.length) {
    const [v, parent] = stack.pop();
    if (!v || typeof v !== 'object') continue;
    if (Array.isArray(v)) { for (let i = v.length - 1; i >= 0; i--) stack.push([v[i], parent]); continue; }
    const id = typeof v.id === 'string' && v.id ? v.id : null;
    if (id) { node(id); if (parent && parent !== id) { node(id).parent ??= parent; node(parent).children.add(id); } }
    for (const [k, x] of Object.entries(v)) if (x && typeof x === 'object') stack.push([x, (k === 'components' || k === 'childComponentList') ? (id ?? parent) : parent]);
  }
  return tree;
};
// A masked template for the correlation diagnostics: letters A, digits 9, printable ASCII punctuation kept, anything else '?', at
// most 64 characters. Never the id itself.
const MASK64 = s => String(s ?? '').replace(/\p{L}/gu, 'A').replace(/\p{N}/gu, '9').replace(/[^A9\x20-\x2F\x3A-\x40\x5B-\x60\x7B-\x7E]/g, '?').slice(0, 64);
const REQUEST_KEYS = new Set(['componentID', 'sourceComponentId', 'targetComponentId', 'eventSource', 'eventTarget', 'source', 'componentId', 'componentIndex', 'id', 'eventType', 'event', 'formId', 'refresh', 'page', 'value', 'values', 'ids', 'data', 'text', 'type', 'target', 'arguments', 'components', 'childComponentList', 'modifiedFieldIndexes']);
// The values of a request body: the raw and URL-decoded text, every string / number value of a JSON or form-encoded body (or of a
// multipart part), the componentIndex values and the (allowlisted or key_<n>) key names. 0.18.32 (Sol R4-1): the whole body (at most
// 2 MB) is walked iteratively with no depth or count limit, so a typed reference is never hidden; references are compared as whole
// typed values (refsTo), never as substrings.
const requestFacts = (post, contentType = '') => {
  const raw = typeof post === 'string' ? post : '', facts = { raw, decoded: raw, strings: [], refs: [], indexes: [], keys: [], format: 'none' }, unknown = new Map();
  try { facts.decoded = decodeURIComponent(raw.replace(/\+/g, ' ')); } catch { facts.decoded = raw; }
  const key = k => (REQUEST_KEYS.has(k) ? k : (unknown.has(k) ? unknown.get(k) : (unknown.set(k, `key_${unknown.size + 1}`), unknown.get(k))));
  const addKey = k => { if (facts.keys.length < 40 && !facts.keys.includes(key(k))) facts.keys.push(key(k)); };
  facts.keyName = key; // 0.18.35: allowlisted name or key_<n>, for the value-free envelope diagnostics
  let json; try { json = JSON.parse(raw); } catch { json = undefined; }
  if (json !== undefined && raw.trim()) {
    facts.format = 'json';
    const stack = [[json, '', []]];
    while (stack.length) {
      const [v, k, at] = stack.pop();
      if (typeof v === 'string') { facts.strings.push(v); facts.refs.push({ v, path: at }); }
      else if (typeof v === 'number') { facts.strings.push(String(v)); facts.refs.push({ v: String(v), path: at }); if (k === 'componentIndex') facts.indexes.push(v); }
      else if (Array.isArray(v)) for (const x of v) stack.push([x, k, at]);
      else if (v && typeof v === 'object') for (const [kk, x] of Object.entries(v)) { addKey(kk); stack.push([x, kk, [...at, kk]]); }
    }
  } else if (/multipart\//i.test(contentType) || /^--\S+\r?\n/.test(raw)) { facts.format = 'multipart'; for (const m of raw.matchAll(/name="([^"]{1,80})"[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n([\s\S]*?)\r?\n--/g)) { addKey(m[1]); facts.strings.push(m[2]); facts.refs.push({ v: m[2], path: [m[1]] }); if (m[1] === 'componentIndex' && /^\d+$/.test(m[2])) facts.indexes.push(Number(m[2])); } }
  else if (/^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(raw)) { facts.format = 'form'; for (const [k, v] of new URLSearchParams(raw)) { addKey(k); facts.strings.push(v); facts.refs.push({ v, path: [k] }); if (k === 'componentIndex' && /^\d+$/.test(v)) facts.indexes.push(Number(v)); } }
  else if (raw) facts.format = 'other';
  return facts;
};
const maskText = s => [...String(s)].map(ch => (/\p{N}/u.test(ch) ? '9' : /\p{L}/u.test(ch) ? 'A' : /^[ \x21-\x7e]$/.test(ch) ? ch : `\\u${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`)).join('');
const sepTemplate = s => maskText(String(s).replace(/\p{N}+/gu, '9').replace(/\p{L}+/gu, 'A'));
const fullTemplate = l => String(l ?? '').replace(/\p{L}/gu, 'A').replace(/\p{N}/gu, '9').replace(/\s+/g, ' ').trim();
const loosen = t => t.split(/(9+|A+| +)/).filter(Boolean).map(x => (/^9+$/.test(x) ? '\\d+' : /^A+$/.test(x) ? '\\p{L}+' : /^ +$/.test(x) ? '\\s+' : escapeRe(x))).join('');
// The value-free structure of a list field: masked first 160 characters, the non-alphanumeric code-point histogram, the digit-run
// histogram (length, count).
export const fieldStructure = raw => {
  const s = String(raw ?? ''), histogram = (items, cap) => [...items.reduce((h, k) => h.set(k, (h.get(k) ?? 0) + 1), new Map())].sort((x, y) => y[1] - x[1] || x[0] - y[0]).slice(0, cap);
  return { length: Math.min(2000000, s.length), masked_prefix: maskText(s.slice(0, 160)), punct: histogram([...s].filter(ch => !IDCHAR.test(ch)).map(ch => ch.codePointAt(0)), 40), digit_runs: histogram((s.match(/\p{N}+/gu) ?? []).map(x => x.length), 30).sort((x, y) => x[0] - y[0]) };
};
// (c) Parsing a list field against the rendered labels. Each reading (as it is, HTML-unescaped, JSON-unescaped, both orders; each
// with whitespace collapsed) is parsed into entries: every match of the generic label pattern (the rendered real labels' templates,
// digit runs \d+, letter runs \p{L}+, spaces \s+, longest template first, bounded by non-identifier characters, non-overlapping
// spans). The text between consecutive entries is a separator; every separator must have the same template (letters A, digits 9,
// runs collapsed). Readings that find no entry are ignored; all others must agree exactly (same entries, separators, placeholder
// count), else 'decoding_conflict'. The entries must be exactly the rendered real labels, each exactly once (full-string equality);
// a rendered placeholder may occur at most once (bounded), and no other placeholder.
export function parseComponentList(raw, texts) {
  const real = texts.filter(t => !placeholderLabel(t)), place = texts.filter(t => placeholderLabel(t) && NORM(t));
  if (!real.length || new Set(real).size !== real.length) return { ok: false, reason: real.length ? 'duplicate_rendered' : 'no_labels', entries: 0 };
  const alts = [...new Set(real.map(fullTemplate))].sort((a, b) => b.length - a.length).map(loosen);
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${alts.join('|')})(?![\\p{L}\\p{N}])`, 'gu');
  const parse = x => { const ms = [...x.matchAll(re)]; return { entries: ms.map(m => m[0]), seps: ms.slice(1).map((m, i) => sepTemplate(x.slice(ms[i].index + ms[i][0].length, m.index))), places: place.reduce((n, l) => n + bounded(x, l), 0) }; };
  const s = String(raw ?? ''), html = new RegExp(HTML_ENTITY.source, 'i').test(s), json = new RegExp(JSON_ESCAPE.source).test(s);
  const readings = [['raw', s], ...(html ? [['html', decodeHtml(s)]] : []), ...(json ? [['json', decodeJson(s)]] : []), ...(html && json ? [['json_html', decodeHtml(decodeJson(s))], ['html_json', decodeJson(decodeHtml(s))]] : [])].map(([k, x]) => [k, x.replace(/\s+/g, ' ')]);
  const parsed = readings.map(([k, x]) => [k, parse(x)]).filter(([, r]) => r.entries.length);
  if (!parsed.length) return { ok: false, reason: 'no_entries', entries: 0 };
  const sig = r => JSON.stringify([r.entries, r.seps, r.places]);
  if (new Set(parsed.map(([, r]) => sig(r))).size !== 1) return { ok: false, reason: 'decoding_conflict', entries: Math.max(...parsed.map(([, r]) => r.entries.length)), readings: parsed.length };
  const [decoding, r] = parsed[0], base = { decoding, entries: r.entries.length, separator_templates: new Set(r.seps).size, placeholders_in_source: r.places };
  if (new Set(r.seps).size > 1) return { ok: false, reason: 'separator_mismatch', ...base };
  const counts = new Map(); for (const e of r.entries) counts.set(e, (counts.get(e) ?? 0) + 1);
  if (r.entries.length !== real.length || !real.every(l => counts.get(l) === 1) || !r.entries.every(e => real.includes(e))) return { ok: false, reason: 'entry_mismatch', ...base };
  if (r.places > 1 || place.some(l => bounded(readings.find(([k]) => k === decoding)[1], l) > 1)) return { ok: false, reason: 'placeholder_mismatch', ...base };
  return { ok: true, ...base, separator_template: r.seps.length ? r.seps[0].slice(0, 80) : null };
}
// 0.18.29 (live 0.18.28, job b7dc6865: the component text is a query-string-like list "<code>=<label>&<code>=<label>&...", the code
// being the label's identifier part; the generic entry parse saw 11 labels but each separator held the next entry's code, so it
// ended separator_mismatch). The exact NX list parse: the field is split on '&' into entries; each entry is exactly "<code>=<label>"
// (the first '=' separates; a %XX sequence is decoded once and recorded); the label (whitespace collapsed) must equal a rendered
// option label exactly; the code must equal the label's identifier part (the text before " - MM/DD/YYYY", the whole label when it
// has no date), except for a rendered placeholder label (placeholderLabel), whose code is not constrained. The entry count must equal
// the rendered option count, every rendered label must occur exactly once, a placeholder only if rendered, and nothing may be
// malformed, extra or duplicated. The field is also read HTML-unescaped and JSON-unescaped when it holds entities / escapes; every
// reading must give the same entries, else decoding_conflict. The 0.18.27 generic parse (parseComponentList) stays a diagnostics-only
// classifier.
const identifierPart = l => NORM(l).replace(/\s+-\s+\d{1,2}\/\d{1,2}\/\d{4}$/, '');
export function parseNxList(raw, texts) {
  const rendered = texts.map(NORM);
  if (!rendered.length || new Set(rendered).size !== rendered.length) return { ok: false, reason: rendered.length ? 'duplicate_rendered' : 'no_labels', entries: 0, format: 'nx_query' };
  const s = String(raw ?? ''), html = new RegExp(HTML_ENTITY.source, 'i').test(s), json = new RegExp(JSON_ESCAPE.source).test(s);
  const readings = [['raw', s], ...(html ? [['html', decodeHtml(s)]] : []), ...(json ? [['json', decodeJson(s)]] : []), ...(html && json ? [['json_html', decodeHtml(decodeJson(s))], ['html_json', decodeJson(decodeHtml(s))]] : [])];
  const parse = x => {
    let percent = false, malformed = 0, codeMismatch = 0;
    const entries = x.split('&').map(e => {
      const i = e.indexOf('=');
      if (i <= 0) { malformed++; return null; }
      let code = e.slice(0, i), label = e.slice(i + 1);
      if (/%[0-9A-Fa-f]{2}/.test(e)) { percent = true; try { code = decodeURIComponent(code); label = decodeURIComponent(label); } catch { malformed++; return null; } }
      code = NORM(code); label = NORM(label);
      if (!label) { malformed++; return null; }
      if (!placeholderLabel(label) && code !== identifierPart(label)) codeMismatch++;
      return label;
    });
    return { labels: entries, percent, malformed, codeMismatch };
  };
  const parsed = readings.map(([k, x]) => [k, parse(x)]);
  const sig = r => JSON.stringify([r.labels, r.malformed, r.codeMismatch]);
  const base = r => ({ entries: r.labels.filter(Boolean).length, malformed: r.malformed, code_mismatches: r.codeMismatch, percent_decoded: r.percent, format: 'nx_query' });
  if (new Set(parsed.map(([, r]) => sig(r))).size !== 1) return { ok: false, reason: 'decoding_conflict', ...base(parsed[0][1]), readings: parsed.length };
  const [decoding, r] = parsed[0], b = { decoding, ...base(r) };
  if (!NORM(s)) return { ok: false, reason: 'no_entries', ...b };
  if (r.malformed) return { ok: false, reason: 'malformed_entry', ...b };
  if (r.codeMismatch) return { ok: false, reason: 'code_mismatch', ...b };
  const counts = new Map(); for (const l of r.labels) counts.set(l, (counts.get(l) ?? 0) + 1);
  const places = r.labels.filter(l => placeholderLabel(l)).length;
  if (r.labels.length !== rendered.length || !rendered.every(l => counts.get(l) === 1) || !r.labels.every(l => rendered.includes(l))) return { ok: false, reason: 'entry_mismatch', ...b, placeholders_in_source: places };
  // 0.18.32 (Sol R4-5): at most one (rendered) placeholder entry, and no two real entries with the same code (identifier part).
  if (places > 1) return { ok: false, reason: 'placeholder_mismatch', ...b, placeholders_in_source: places };
  const codes = r.labels.filter(l => !placeholderLabel(l)).map(identifierPart);
  if (new Set(codes).size !== codes.length) return { ok: false, reason: 'duplicate_code', ...b, placeholders_in_source: places };
  return { ok: true, ...b, placeholders_in_source: places, real_entries: r.labels.length - places, separator_template: '&', pair_template: '=' };
}

// 0.18.32 (Sol round 4: R4-1 request / filter authority, R4-2 the id link, R4-3 identity for later updates). The one documented id
// transform: a DOM token (or a typed request value) names the NX component id when it equals it exactly, or when, after stripping
// exactly a leading "label-" and reading every '*' as '.', it equals it exactly (NX writes a field's <label id> as "label-" + the id
// with '.' written '*'). No other prefix, no case folding, no suffix or base collapse, never containment.
export const canonId = s => String(s ?? '').replace(/^label-/, '').replace(/\*/g, '.');
// 0.18.35 (Sol R5-6): the standard WAI-ARIA attribute names; any other aria-* name is reported as 'other'.
export const ARIA_NAMES = new Set(['aria-activedescendant', 'aria-atomic', 'aria-autocomplete', 'aria-braillelabel', 'aria-brailleroledescription', 'aria-busy', 'aria-checked', 'aria-colcount', 'aria-colindex', 'aria-colindextext', 'aria-colspan', 'aria-controls', 'aria-current', 'aria-describedby', 'aria-description', 'aria-details', 'aria-disabled', 'aria-dropeffect', 'aria-errormessage', 'aria-expanded', 'aria-flowto', 'aria-grabbed', 'aria-haspopup', 'aria-hidden', 'aria-invalid', 'aria-keyshortcuts', 'aria-label', 'aria-labelledby', 'aria-level', 'aria-live', 'aria-modal', 'aria-multiline', 'aria-multiselectable', 'aria-orientation', 'aria-owns', 'aria-placeholder', 'aria-posinset', 'aria-pressed', 'aria-readonly', 'aria-relevant', 'aria-required', 'aria-roledescription', 'aria-rowcount', 'aria-rowindex', 'aria-rowindextext', 'aria-rowspan', 'aria-selected', 'aria-setsize', 'aria-sort', 'aria-valuemax', 'aria-valuemin', 'aria-valuenow', 'aria-valuetext']);
const sameId = (token, id) => typeof token === 'string' && token !== '' && typeof id === 'string' && id !== '' && (token === id || canonId(token) === id);
// 0.18.33 (live 0.18.32, job f25eab11: the pre-comma part holds the page and component numbers, different for every component): the
// NX form identity is the token before the first '.' of "<FORM>.<page>~<component>,<FIELD>[,suffix]", compared case-insensitively.
const formRaw = id => { const m = /^([^.,~\s]+)\./.exec(String(id ?? '')); return m ? m[1] : null; };
const formOf = id => { const f = formRaw(id); return f === null ? null : f.toLowerCase(); };
const domTokens = v => String(v ?? '').split(/\s+/).filter(Boolean);
// ctx: { datesAt, picker: { dd, combo, ancestors, label } (the check picker's DOM facts, in memory only), labels (the check field's
// approved name variants), operated: [{ role, labels, from, to, edited }] (the controls this pass operated, in order), lastEditAt (the
// start of the pass's last filter edit; default: the latest `from` of an edited operated control, else datesAt), domIndex ({ entries:
// [{ tokens, owner: 'check' | 'op:<i>' | 'other', label }], truncated } from formDomIndex: every element of the form carrying an id,
// name, for, ARIA reference or data-* value, by the unit it belongs to; null when it could not be read, which never links; omitted
// only by unit tests, then derived from the check picker's facts alone), gaps: [{ at, kind }], timedOut }.
//
// The chain (every step is required; any doubt leaves the coverage unknown):
//  (i)   the component C: the single components[] / childComponentList[] entry of a handleComponentEvent exchange after the dates
//        (exact endpoint path /avatarnx-services/web/server/handleComponentEvent and method POST) whose list field parses exactly
//        (parseNxList) into the rendered labels; no other observed contract response after the dates (any path or method) carries an
//        entry whose canonical id is C or C,<suffix> (later_update), and the source carries it once (ambiguous_component);
//  (ii)  the request of that exchange: its body was captured (no_request_body otherwise; no bodyless or single-response fallback); it
//        started (request issue time) at or after the pass's last filter edit (stale_request / request_time_unknown); and it names,
//        as a whole typed value (a JSON string / number value, a form field or a multipart part equal to the id under the documented
//        transform), C ('component'), else exactly one direct child of C in initFormData that is unique there ('tree'; a parent group
//        or a tree from the response never correlates), else a componentIndex naming C in initFormData ('component_index'), else
//        ('sibling_event', NX's dependent-list contract: the event-source control's change refreshes C) exactly one initFormData id
//        that is not C, in C's form (same "<form>" part), bound structurally to exactly one control this pass edited (its own
//        <label id="label-<id with *>"> or an exact DOM id / ARIA token of that control: match 'sibling_label' / 'sibling_dom'), with
//        that exchange the only handleComponentEvent exchange after the dates. No sibling by timing or by label text;
//  (iii) the rendered check picker names C under the documented transform in its or its combobox's id, name, ARIA reference tokens or
//        data-* value tokens (link 'dom_id' / 'name' / 'aria' / 'data'), else its field <label>'s id or for ('label_attr'); C is named
//        by no element outside the check picker's field, by no second <label>, and the check picker names no other known component
//        (link_collision). An ancestor id, an initFormData label or a field-name match never links (diagnostics only).
// Every comparison is attempted and recorded ('skipped' only when its input is absent); the value-free diagnostics never hold an id.
export function componentListEvidence(seen, texts, ctx = {}) {
  const { datesAt = null, picker = null, labels = [], gaps = [], timedOut = 0 } = ctx;
  const inWindow = g => datesAt === null || g.at >= datesAt;
  const gapCounts = { dropped: 0, oversize: 0, unbounded: 0, unreadable: 0, timed_out: Math.max(0, timedOut | 0) };
  for (const g of gaps.filter(inWindow)) if (g.kind in gapCounts) gapCounts[g.kind]++;
  // Every contract-operation record after the dates (by its last path segment, any method); the exchanges are the exact ones.
  const observed = seen.filter(r => CONTRACT_OPS.has(r.op) && inWindow(r));
  const events = observed.filter(r => r.op === 'handleComponentEvent' && r.contract_exact === true);
  gapCounts.unreadable += observed.filter(r => r.op === 'handleComponentEvent' && r.contract_json === undefined).length;
  const counts = { rendered: texts.length, events: events.length, ...gapCounts };
  const init = seen.filter(r => r.op === 'initFormData' && r.contract_exact === true && r.contract_json !== undefined);
  const initComps = init.flatMap(r => componentsOf(r.contract_json)), initTree = new Map();
  for (const r of init) for (const [id, n] of componentTree(r.contract_json)) { const t = initTree.get(id) ?? { parent: null, children: new Set() }; t.parent ??= n.parent; for (const c of n.children) t.children.add(c); initTree.set(id, t); }
  const comparisons = [], cmp = (check, result) => comparisons.push({ check, result });
  const corr = { init_observed: init.length > 0, candidate_found: false };
  const dom = picker && typeof picker === 'object' ? picker : { dd: null, combo: null, ancestors: [] };
  const domShape = e => (e ? { id: MASK64(e.id), name: MASK64(e.name), aria: (e.aria ?? []).map(([a, v]) => ({ attr: ['aria-controls', 'aria-owns', 'aria-labelledby'].includes(a) ? a : 'other', value: MASK64(v) })), data_names: (e.data ?? []).slice(0, 20).map(([n]) => MASK64(n)) } : null);
  corr.dom = { picker: domShape(dom.dd), combobox: domShape(dom.combo), ancestors: (dom.ancestors ?? []).slice(0, 4).map(MASK64), label: null };
  corr.init_ids = initComps.map(c => c.id).filter(x => typeof x === 'string').slice(0, 60).map(MASK64);
  corr.request = { inexact_exchanges: Math.min(100, observed.filter(r => r.op === 'handleComponentEvent' && r.contract_exact !== true).length) };
  const no = (reason, extra = {}) => ({ ok: false, reason, counts: { ...counts, ...(extra.counts ?? {}) }, correlation: { ...corr, comparisons: comparisons.slice(0, 40) }, ...(extra.structure ? { structure: extra.structure } : {}), ...(extra.field ? { field: extra.field } : {}), confirmed_by_init: extra.confirmed_by_init ?? false });
  if (Object.values(gapCounts).some(n => n > 0)) return no('observation_gap');
  const fieldOf = c => { if (typeof c.text === 'string') return 'text'; const present = ['data', 'additionalData', 'drawTypeDefinition'].filter(k => typeof c[k] === 'string' && c[k]); return present.length === 1 ? present[0] : null; };
  // (i) the component whose list field parses into exactly the rendered labels.
  const found = [], tried = [];
  for (const rec of events) for (const c of componentsOf(rec.contract_json)) {
    const field = fieldOf(c); if (!field) continue;
    const parsed = parseNxList(c[field], texts); tried.push({ rec, c, field, parsed });
    if (parsed.ok) found.push({ rec, c, field, parsed });
  }
  corr.response_ids = [...new Set(events.flatMap(r => componentsOf(r.contract_json)).map(c => c.id).filter(x => typeof x === 'string'))].slice(0, 30).map(MASK64);
  const renderedNorm = texts.map(NORM).filter(Boolean), mentions = t => { const v = NORM(String(t.c[t.field] ?? '')); return renderedNorm.some(l => v.includes(l)) ? 1 : 0; };
  const best = [...tried].sort((x, y) => ((y.parsed.entries ?? 0) - (x.parsed.entries ?? 0)) || (mentions(y) - mentions(x)))[0];
  const structureOf = t => { const g = parseComponentList(t.c[t.field], texts); return { ...fieldStructure(t.c[t.field]), format: 'nx_query', entries: t.parsed.entries ?? 0, malformed: t.parsed.malformed ?? 0, code_mismatches: t.parsed.code_mismatches ?? 0, percent_decoded: t.parsed.percent_decoded === true, separator_template: t.parsed.separator_template ?? null, ...(t.parsed.reason ? { parse: t.parsed.reason } : {}), generic_parse: g.ok ? 'ok' : g.reason }; };
  if (!found.length) { cmp('list_entry_vs_rendered', 'fail'); return no(best && ((best.parsed.entries ?? 0) > 0 || mentions(best)) ? best.parsed.reason : 'no_source', { ...(best ? { structure: structureOf(best), field: best.field } : {}), counts: { entries: best?.parsed.entries ?? 0 } }); }
  cmp('list_entry_vs_rendered', 'pass');
  if (found.length > 1) return no(new Set(found.map(f => f.rec)).size > 1 ? 'later_update' : 'ambiguous_component', { counts: { sources: new Set(found.map(f => f.rec)).size, component_entries: found.length }, structure: structureOf(found[0]), field: found[0].field });
  const src = found[0], C = typeof src.c.id === 'string' && src.c.id ? src.c.id : null, structure = structureOf(src);
  corr.candidate_found = true; corr.component = C ? MASK64(C) : null;
  if (!C) return no('no_component_id', { structure, field: src.field });
  const inInit = initTree.has(C) || initComps.some(c => c.id === C);
  // Canonical identity for later updates: the same transform as the link, plus every C,<suffix> piece (fail closed).
  const isC = id => typeof id === 'string' && (canonId(id) === C || canonId(id).startsWith(C + ','));
  if (observed.some(r => r !== src.rec && r.contract_json !== undefined && componentsOf(r.contract_json).some(c => isC(c.id)))) return no('later_update', { counts: { sources: 2 }, structure, field: src.field, confirmed_by_init: inInit });
  if (componentsOf(src.rec.contract_json).filter(c => isC(c.id)).length !== 1) return no('ambiguous_component', { structure, field: src.field, confirmed_by_init: inInit });
  const node = initTree.get(C) ?? { parent: null, children: new Set() }, children = [...(node.children ?? [])];
  corr.component_parent = node.parent ? MASK64(node.parent) : null; corr.component_children = children.slice(0, 20).map(MASK64);
  // (ii) the request of the same exchange.
  const body = typeof src.rec.post === 'string' ? src.rec.post : '', meta = src.rec.request_meta ?? null;
  const facts = requestFacts(body, src.rec.request_ct ?? ''), refsTo = id => facts.strings.some(s => sameId(s, id)), substringOnly = id => !refsTo(id) && !!body && (facts.raw.includes(id) || facts.decoded.includes(id));
  corr.request = { ...corr.request, ...(meta ? { method: meta.method, content: meta.content, has_post_data: meta.has_post_data, post_data_length: meta.post_data_length, post_data_null: meta.post_data_null, post_data_buffer_null: meta.post_data_buffer_null, post_data_error: meta.post_data_error === true } : { recorded: false }), body_format: facts.format, url_has_query: /\?./.test(String(src.rec.request_url ?? '')) };
  corr.request_keys = facts.keys.slice(0, 40);
  const known = new Set([...initComps, ...componentsOf(src.rec.contract_json)].map(c => c.id).filter(x => typeof x === 'string' && x));
  corr.request_tokens = [...known].filter(refsTo).slice(0, 20).map(MASK64);
  corr.request.substring_only_tokens = [...known].filter(substringOnly).slice(0, 20).map(MASK64);
  cmp('request_exact_endpoint', 'pass'); cmp('request_body_captured', body ? 'pass' : 'fail');
  const operated = (Array.isArray(ctx.operated) ? ctx.operated : []).filter(o => o && typeof o === 'object');
  // 0.18.35 (Sol R5-1: the cutoff was the last operation's START, so an exchange caused by its first click, e.g. the provider's Clear,
  // passed): the cutoff is each edited operation's LAST actual filter mutation (stamped right before the final click / committing Tab),
  // else its start; the request must have been issued at or after the latest one.
  const editedOps = operated.filter(o => o.edited !== false && Number.isFinite(o.from)), markOf = o => (Number.isFinite(o.lastMutationAt) ? o.lastMutationAt : o.from);
  const lastEditAt = Number.isFinite(ctx.lastEditAt) ? ctx.lastEditAt : editedOps.length ? Math.max(...editedOps.map(markOf)) : datesAt;
  const reqAt = Number.isFinite(src.rec.request_at) ? src.rec.request_at : null;
  corr.request.mutation_marks_missing = Math.min(20, editedOps.filter(o => !Number.isFinite(o.lastMutationAt)).length);
  corr.request.vs_operations = operated.slice(0, 8).map(o => ({ role: ['date', 'mode', 'provider', 'choice'].includes(o.role) ? o.role : 'other', edited: o.edited !== false, after_start: reqAt !== null && Number.isFinite(o.from) ? reqAt >= o.from : null, after_last_mutation: reqAt !== null && Number.isFinite(o.lastMutationAt) ? reqAt >= o.lastMutationAt : null }));
  const afterEdit = reqAt !== null && (lastEditAt === null || reqAt >= lastEditAt);
  cmp('request_after_last_edit', reqAt === null ? 'fail' : afterEdit ? 'pass' : 'fail');
  const refC = refsTo(C);
  const initCount = id => initComps.filter(c => c.id === id).length;
  const childRefs = children.filter(ch => initCount(ch) === 1 && initTree.get(ch)?.parent === C && refsTo(ch));
  // 0.18.35 (Sol R5-1: indexes resolved against the flattened union of every initFormData record): a componentIndex resolves in each
  // definition (initFormData record) separately; it is ambiguous unless every definition holding that index gives the same component.
  const defs = init.map(r => componentsOf(r.contract_json).map(c => c.id)), resolveIndex = n => [...new Set(defs.filter(d => Number.isSafeInteger(n) && n >= 0 && n < d.length).map(d => d[n]))];
  const indexTargets = facts.indexes.map(resolveIndex), indexAmbiguous = indexTargets.some(t => t.length !== 1), indexIds = [...new Set(indexTargets.filter(t => t.length === 1).map(t => t[0]))];
  const indexHit = facts.indexes.length > 0 && !indexAmbiguous && indexIds.length === 1 && indexIds[0] === C;
  corr.request.init_definitions = Math.min(20, defs.length);
  cmp('request_reference_vs_component', body ? (refC ? 'pass' : 'fail') : 'skipped'); cmp('request_reference_vs_tree', body && children.length ? (childRefs.length === 1 ? 'pass' : 'fail') : 'skipped'); cmp('request_index_vs_component', facts.indexes.length ? (indexHit ? 'pass' : 'fail') : 'skipped');
  // The DOM index (the elements naming an id, by owner).
  const derived = ctx.domIndex === undefined, index = derived
    ? { entries: [{ tokens: [dom.dd?.id, dom.dd?.name, ...(dom.dd?.aria ?? []).flatMap(([, v]) => domTokens(v)), ...(dom.dd?.data ?? []).flatMap(([, v]) => domTokens(v)), dom.combo?.id, dom.combo?.name, ...(dom.combo?.aria ?? []).flatMap(([, v]) => domTokens(v)), ...(dom.combo?.data ?? []).flatMap(([, v]) => domTokens(v))].filter(Boolean), owner: 'check', label: false }, ...(dom.label ? [{ tokens: [dom.label.id, dom.label.for].filter(Boolean), owner: 'check', label: true }] : [])], truncated: false }
    : ctx.domIndex && Array.isArray(ctx.domIndex.entries) ? ctx.domIndex : null;
  const linkers = id => (index ? index.entries.filter(e => Array.isArray(e.tokens) && e.tokens.some(t => sameId(t, id))) : []);
  corr.dom_index = index ? { elements: Math.min(100000, index.entries.length), truncated: index.truncated === true, derived } : { elements: 0, truncated: false, derived: false, unavailable: true };
  // 0.18.35 (Sol R5-3): any truncation of the index (core, extras, hidden-state or ancestor entries, or an element's attribute tokens)
  // makes it unusable for the sibling binding and the link uniqueness.
  const idxTrunc = !index || index.truncated === true || index.extras_truncated === true;
  // sibling_event: exactly one same-form initFormData id (not C) named by the request, bound to exactly one control this pass edited.
  const sibRefs = [...new Set(initComps.map(c => c.id).filter(id => typeof id === 'string' && id && id !== C && !isC(id) && refsTo(id)))];
  // 0.18.34 (live 0.18.33, job 229e9b08: the sibling's form token differs from C's inside the same initFormData definition, which may
  // embed sub-form tokens): the same-form proof is membership in initFormData's component set (sibRefs are initFormData ids); the form
  // tokens are recorded (sibling_same_form, sibling_form_relation 'same_token' / 'same_definition'), never a refusal.
  const S = sibRefs.length === 1 ? sibRefs[0] : null;
  // 0.18.33 (live 0.18.32, job f25eab11: no element named the sibling): the sibling may be named by any indexed attribute of an
  // operated control (its widget root, descendants, field label, label row): id / name / for / ARIA references / data-* values, and
  // (extras) any other aria-* value or a class token containing a digit, always as an exact token under the one transform. Every
  // element naming it must belong to that one edited control. sibling_attr records which attribute bound it.
  let sibMatch = null, sibRole = null, sibOwners = 0, sibAttr = null;
  const allEntries = index ? [...index.entries, ...(Array.isArray(index.extras) ? index.extras : [])] : [];
  const bindingOf = (e, k) => { const a = String(e.attrs?.[k] ?? ''), r = e.role ?? (e.label ? 'label' : 'widget'); return r === 'label' ? (a === 'for' ? 'label_for' : a === 'id' ? 'label_id' : a.startsWith('data-') ? 'data_attr' : a.startsWith('aria-') ? 'aria_attr' : a === 'class' ? 'class_token' : 'label_attr_other') : a === 'id' ? (r === 'widget' ? 'dom_id' : r === 'box' ? 'row_id' : 'descendant_id') : a === 'name' ? 'name_attr' : a === 'for' ? 'label_for' : a.startsWith('data-') ? 'data_attr' : a.startsWith('aria-') ? 'aria_attr' : a === 'class' ? 'class_token' : 'other'; };
  if (S && index && !idxTrunc) {
    const ls = allEntries.filter(e => Array.isArray(e.tokens) && e.tokens.some(t => sameId(t, S))), owners = new Set(ls.map(e => String(e.owner).replace(/:box$/, ''))); sibOwners = owners.size;
    const only = owners.size === 1 ? [...owners][0] : null, m = /^op:(\d+)$/.exec(only ?? ''), op = m ? operated[Number(m[1])] : null;
    if (op && op.edited !== false) { sibMatch = ls.some(e => e.label) ? 'sibling_label' : 'sibling_dom'; sibRole = ['date', 'mode', 'provider', 'choice'].includes(op.role) ? op.role : null; const e0 = ls.find(e => e.label) ?? ls[0]; sibAttr = bindingOf(e0, e0.tokens.findIndex(t => sameId(t, S))); }
  }
  // 0.18.34: else the hidden state route: exactly one changed hidden state input (with its ancestors up to the NX-id carrier) names
  // the sibling; the hidden state inputs changed in that edit window name no other initFormData component than the sibling; every
  // other indexed element naming the sibling belongs to that group or to the control edited in that window; the edit is a real edit.
  const hiddenEntries = index && Array.isArray(index.hidden) ? index.hidden : [];
  // 0.18.35 (Sol R5-2: a hidden input changing sometime in an operation's window is no evidence that the operation caused the refresh,
  // and initFormData membership is no dependency): this route is DIAGNOSTIC ONLY; it never binds the sibling.
  corr.hidden_route = 'diagnostic_only';
  if (!sibMatch && S && index && !idxTrunc) {
    const named = hiddenEntries.filter(e => Array.isArray(e.tokens) && e.tokens.some(t => sameId(t, S))), groups = new Set(named.map(e => `${e.owner}#${e.group}`));
    if (groups.size === 1) {
      const key = [...groups][0], owner = key.split('#')[0], m = /^op:(\d+)$/.exec(owner), op = m ? operated[Number(m[1])] : null;
      const initIdList = [...new Set(initComps.map(c => c.id).filter(id => typeof id === 'string' && id && id !== C && !isC(id)))];
      const winIds = new Set(hiddenEntries.filter(e => e.owner === owner).flatMap(e => e.tokens ?? []).flatMap(t => initIdList.filter(id => sameId(t, id))));
      const groupNs = new Set(hiddenEntries.filter(e => `${e.owner}#${e.group}` === key).map(e => e.n));
      const outside = allEntries.filter(e => Array.isArray(e.tokens) && e.tokens.some(t => sameId(t, S)) && !groupNs.has(e.n) && String(e.owner).replace(/:box$/, '') !== owner).length;
      corr.hidden_binding = { groups: 1, window_components: Math.min(20, winIds.size), outside: Math.min(100, outside), would_bind: !!(op && op.edited !== false && winIds.size === 1 && winIds.has(S) && outside === 0) };
    } else corr.hidden_binding = { groups: Math.min(20, groups.size), window_components: 0, outside: 0, would_bind: false };
  }
  corr.sibling_match = sibMatch; corr.sibling_role = sibRole;
  corr.sibling_attr = sibAttr; corr.form_template = formRaw(C) !== null ? MASK64(formRaw(C)) : null; corr.sibling_form_template = sibRefs.length === 1 && formRaw(sibRefs[0]) !== null ? MASK64(formRaw(sibRefs[0])) : null;
  // 0.18.33: the value-free attribute inventory of every unit (the check picker and each operated control): attribute names (data-*
  // names masked), masked value templates (letters A, digits 9, at most 64 characters), whether the value is an NX id under the one
  // transform ("<FORM>.<...>,<FIELD>..."), and whether it is the sibling or C. Never a value.
  if (index) {
    // 0.18.35 (Sol R5-6): attribute names are id / for / name / class, a standard ARIA name (ARIA_NAMES), or data- with a masked name;
    // any other name is 'other'.
    const NXID = /^[^.,~\s]+\.[^,\s]*,\S+$/, attrName = n => (/^(id|for|name|class)$/.test(n) ? n : ARIA_NAMES.has(n) ? n : n.startsWith('data-') ? 'data-' + MASK64(n.slice(5)).slice(0, 40) : 'other');
    const units = [['check', 'check'], ...operated.map((o, i) => [`op:${i}`, ['date', 'mode', 'provider', 'choice'].includes(o.role) ? o.role : 'other'])];
    corr.attribute_inventory = units.map(([key, unit]) => {
      const mine = [...allEntries, ...(Array.isArray(index.ancestors) ? index.ancestors : [])].filter(e => String(e.owner).replace(/:box$/, '') === key), items = [];
      for (const e of mine) for (const [k, t] of (e.tokens ?? []).entries()) { const v = canonId(t); items.push({ el: ['label', 'widget', 'descendant', 'box', 'ancestor'].includes(e.role) ? e.role : (e.label ? 'label' : 'widget'), attr: attrName(String(e.attrs?.[k] ?? 'other')), value: MASK64(t), nx: NXID.test(v), sibling: !!S && sameId(t, S), component: sameId(t, C) }); }
      return { unit, elements: Math.min(1000, mine.length), attrs: Math.min(5000, items.length), nx: Math.min(5000, items.filter(x => x.nx).length), items: items.slice(0, 40) };
    }).slice(0, 8);
    corr.dom_index.extras_truncated = index.extras_truncated === true;
    // 0.18.34: the hidden state inventory: per changed hidden state input (with its ancestors up to the NX-id carrier), the role of the
    // edit window it changed in and its attribute names / masked value templates with the NX-id, sibling and C flags.
    const hg = new Map(); for (const e of hiddenEntries) { const k = `${e.owner}#${e.group}`; if (!hg.has(k)) hg.set(k, []); hg.get(k).push(e); }
    corr.hidden_state_inventory = [...hg.entries()].slice(0, 8).map(([k, es]) => { const m = /^op:(\d+)#/.exec(k), op = m ? operated[Number(m[1])] : null, items = [];
      for (const e of es) for (const [j, t] of (e.tokens ?? []).entries()) items.push({ el: e.role === 'hidden_parent' ? 'hidden_parent' : 'hidden_input', attr: attrName(String(e.attrs?.[j] ?? 'other')), value: MASK64(t), nx: NXID.test(canonId(t)), sibling: !!S && sameId(t, S), component: sameId(t, C) });
      return { role: ['date', 'mode', 'provider', 'choice'].includes(op?.role) ? op.role : 'other', elements: Math.min(100, es.length), attrs: Math.min(1000, items.length), nx: Math.min(1000, items.filter(x => x.nx).length), items: items.slice(0, 40) }; });
  }
  const single = events.length === 1;
  corr.sibling = S ? MASK64(S) : null; corr.sibling_refs = Math.min(20, sibRefs.length); corr.sibling_same_form = sibRefs.length === 1 ? formOf(sibRefs[0]) !== null && formOf(sibRefs[0]) === formOf(C) : null; corr.sibling_form_relation = S ? (formOf(S) !== null && formOf(S) === formOf(C) ? 'same_token' : 'same_definition') : null; corr.sibling_owners = Math.min(20, sibOwners); corr.sibling_match = sibMatch; corr.sibling_role = sibRole;
  cmp('request_sibling_in_init', body ? (sibRefs.length === 1 ? 'pass' : 'fail') : 'skipped'); cmp('request_same_form', sibRefs.length === 1 ? 'pass' : 'skipped');
  cmp('sibling_bound_to_operated', S ? (sibMatch ? 'pass' : 'fail') : 'skipped'); cmp('request_timing_single', single ? 'pass' : 'fail');
  // The request must name exactly one known component (initFormData or response ids), and that one decides the correlation; a request
  // naming C and another component (an event source plus a cached / echoed C) never correlates.
  const knownRefs = [...known].filter(refsTo), onlyRef = knownRefs.length === 1 ? knownRefs[0] : null;
  corr.request.known_refs = Math.min(20, knownRefs.length); cmp('request_single_reference', knownRefs.length === 1 ? 'pass' : knownRefs.length || facts.indexes.length ? 'fail' : 'skipped');
  // 0.18.35 (Sol R5-1: any typed value equal to a known id counted as THE reference, so an unregistered event source plus a cached C
  // value approved, and componentIndex values were not checked against the reference): the NX event envelope. A request is decisively
  // contradicted (envelope_contradiction) when a top-level target key (componentId, componentID, sourceComponentId,
  // targetComponentId, eventSource, eventTarget, source, target) names a component other than the single reference (see topTargets); when a componentIndex
  // is ambiguous across the initFormData definitions or names another component; or when the single reference sits only under a
  // cache-named key (cache / stale). Without target keys or indexes the envelope is 'unrecognized': recorded, and the remaining proof
  // decides (0.18.36 makes a recognized envelope mandatory once the live key path is known).
  const TARGET_KEYS = new Set(['componentId', 'componentID', 'sourceComponentId', 'targetComponentId', 'eventSource', 'eventTarget', 'source', 'target']);
  const topTargets = facts.refs.filter(r => r.path.length === 1 && TARGET_KEYS.has(r.path[0]) && ([...known].some(k => sameId(String(r.v), k)) || ((r.path[0] === 'componentId' || r.path[0] === 'target') && /^[^.,~\s]+\.[^,\s]*,\S+$/.test(String(r.v)))));
  // Only component ids count: a known id under any target key, or an NX-id-shaped unknown id under componentId / target (keys the live
  // 0.18.34 exchange does not carry; the other target names were not allowlisted then, so an unknown id under them is recorded only).
  const refEntries = onlyRef ? facts.refs.filter(r => sameId(String(r.v), onlyRef)) : [], cacheOnly = refEntries.length > 0 && refEntries.every(r => r.path.some(k => /cache|stale/i.test(k)));
  const refId = onlyRef ?? (!knownRefs.length && !indexAmbiguous && indexIds.length === 1 ? indexIds[0] : null); // the id the request names (typed, else by index)
  const contradiction = refId && topTargets.some(r => !sameId(String(r.v), refId)) ? 'target_names_other' : facts.indexes.length && (indexAmbiguous || (onlyRef ? indexIds.some(id => id !== onlyRef) : indexIds.length > 1)) ? 'index_conflict' : cacheOnly ? 'cache_only_reference' : null;
  corr.request.envelope = { kind: topTargets.length || facts.indexes.length ? 'recognized' : 'unrecognized', target_key: topTargets.length ? topTargets[0].path[0] : null, ref_paths: refEntries.slice(0, 6).map(r => r.path.map(k => facts.keyName(k)).join('.').slice(0, 80)), ref_key_class: !refEntries.length ? null : refEntries.some(r => r.path.length === 1 && TARGET_KEYS.has(r.path[0])) ? 'target' : cacheOnly ? 'cache' : 'other', index_refs: Math.min(20, facts.indexes.length), contradiction };
  cmp('request_envelope_consistent', contradiction ? 'fail' : corr.request.envelope.kind === 'recognized' ? 'pass' : 'skipped');
  // 0.18.35: value-free diagnostics of where C's and the sibling's initFormData components name each other (masked key paths).
  if (S) {
    const pathsNaming = (obj, id) => { const out = [], nm = diagNamer(), st = [[obj, []]]; while (st.length && out.length < 6) { const [v, at] = st.pop(); if (typeof v === 'string') { if (sameId(v, id)) out.push(at.map(k => nm.key(k)).join('.').slice(0, 80)); } else if (Array.isArray(v)) for (const x of v) st.push([x, at]); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) if (k !== 'id') st.push([x, [...at, k]]); } return out; };
    const cObj = initComps.find(c => c.id === C), sObj = initComps.find(c => c.id === S);
    corr.init_dependency = { component_in_init: !!cObj, sibling_in_init: !!sObj, component_names_sibling: cObj ? pathsNaming(cObj, S) : [], sibling_names_component: sObj ? pathsNaming(sObj, C) : [] };
  }
  const correlation = !body || contradiction ? null : onlyRef === C ? 'component' : childRefs.length === 1 && onlyRef === childRefs[0] ? 'tree' : !knownRefs.length && indexHit ? 'component_index' : S && onlyRef === S && sibMatch && single ? 'sibling_event' : null;
  // (iii) the check picker names C under the documented transform.
  const lab = dom.label && typeof dom.label === 'object' ? dom.label : null;
  const kinds = [['dom_id', 'dom_id_vs_component_id', [dom.dd?.id, dom.combo?.id]], ['name', 'dom_name_vs_component_id', [dom.dd?.name, dom.combo?.name]], ['aria', 'dom_aria_vs_component_id', [...(dom.dd?.aria ?? []), ...(dom.combo?.aria ?? [])].flatMap(([, v]) => domTokens(v))], ['data', 'dom_data_vs_component_id', [...(dom.dd?.data ?? []), ...(dom.combo?.data ?? [])].flatMap(([, v]) => domTokens(v))], ['label_attr', 'label_attr_vs_component_id', lab ? [lab.id, lab.for] : []]];
  let link = null, linkToken = null;
  for (const [kind, check, values] of kinds) { const vs = values.filter(v => typeof v === 'string' && v), hit = vs.find(v => sameId(v, C)); cmp(check, vs.length ? (hit ? 'pass' : 'fail') : 'skipped'); if (hit && !link) { link = kind; linkToken = hit; } }
  // Diagnostics only (never a link): an ancestor id, the initFormData label, the field name.
  const anc = (dom.ancestors ?? []).slice(0, 4).filter(v => typeof v === 'string' && v); cmp('ancestor_id_vs_component_id', anc.length ? (anc.some(v => sameId(v, C)) ? 'pass' : 'fail') : 'skipped');
  const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim().replace(/[\s*:]+$/, '').toLowerCase(), LABEL_FIELDS = ['label', 'toolTip', 'caption', 'title', 'text'];
  const labelsOf = c => LABEL_FIELDS.filter(k => typeof c?.[k] === 'string' && c[k].trim()).map(k => [k, norm(c[k])]);
  const exact = initComps.find(c => c.id === C); corr.init_match = exact ? 'exact' : null;
  const domText = norm(lab?.text), variants = new Set(labels.map(norm).filter(Boolean)), cLabels = exact ? labelsOf(exact) : [];
  const variantField = cLabels.find(([, v]) => variants.has(v))?.[0] ?? null;
  cmp('label_vs_init_label', exact ? (variantField ? 'pass' : 'fail') : 'skipped'); cmp('dom_label_text_vs_field_label', domText ? (variants.has(domText) ? 'pass' : 'fail') : 'skipped');
  corr.label_field = variantField; corr.dom.label = lab ? { id: MASK64(lab.id), for: MASK64(lab.for), text: MASK64(lab.text) } : null;
  corr.init_label_ids = [...new Set(initComps.filter(c => typeof c.id === 'string' && labelsOf(c).some(([, v]) => variants.has(v) || (domText && v === domText))).map(c => c.id))].slice(0, 5).map(MASK64);
  // Uniqueness: C named only inside the check picker's field, by at most one <label>; the check picker names no other component.
  const cLinkers = linkers(C), outside = cLinkers.filter(e => e.owner !== 'check' && e.owner !== 'check:box').length, labelsNaming = cLinkers.filter(e => e.label).length;
  const otherIds = [...known].filter(id => id !== C), pickerOthers = index ? index.entries.filter(e => e.owner === 'check' && e.tokens.some(t => otherIds.some(id => sameId(t, id)))).length : 0;
  // 0.18.35 (Sol R5-5: the transform was only checked token -> raw id): the transform must be injective over every known id; two known ids
  // with the same canonical form (e.g. a dotted id and its literal-star twin) make every link ambiguous.
  const canonGroups = new Map(); for (const k of known) { const c = canonId(k); if (!canonGroups.has(c)) canonGroups.set(c, new Set()); canonGroups.get(c).add(k); }
  const aliases = [...canonGroups.values()].filter(g => g.size > 1).length;
  const unique = !!index && !idxTrunc && outside === 0 && labelsNaming <= 1 && pickerOthers === 0 && aliases === 0;
  corr.link_collisions = { outside_check: Math.min(100, outside), labels: Math.min(100, labelsNaming), picker_other_components: Math.min(100, pickerOthers), aliases: Math.min(100, aliases) };
  cmp('link_unique', link ? (unique ? 'pass' : 'fail') : 'skipped');
  corr.link_normalization = linkToken ? { kind: linkToken === C ? 'literal' : 'normalized', prefix_stripped: /^label-/.test(linkToken), star_mapped: linkToken.includes('*') } : null;
  if (!body) return no('no_request_body', { structure, field: src.field, confirmed_by_init: inInit });
  if (reqAt === null) return no('request_time_unknown', { structure, field: src.field, confirmed_by_init: inInit });
  if (!afterEdit) return no('stale_request', { structure, field: src.field, confirmed_by_init: inInit });
  if (contradiction) return no('envelope_contradiction', { structure, field: src.field, confirmed_by_init: inInit });
  if (!correlation) return no('uncorrelated', { structure, field: src.field, confirmed_by_init: inInit });
  if (!link) return no('picker_unconfirmed', { structure, field: src.field, confirmed_by_init: inInit });
  if (!unique) return no('link_collision', { structure, field: src.field, confirmed_by_init: inInit });
  const placesRendered = texts.filter(t => placeholderLabel(t)).length;
  return { ok: true, structure, correlation_diag: { ...corr, comparisons: comparisons.slice(0, 40) }, detail: { evidence: 'component_list', operation: 'handleComponentEvent', field: src.field, decoding: src.parsed.decoding, correlation, ...(correlation === 'sibling_event' ? { sibling_match: sibMatch, sibling_role: sibRole, sibling_attr: sibAttr } : {}), link, ...(corr.link_normalization?.kind === 'normalized' ? { link_normalization: 'normalized' } : {}), confirmed_by_init: inInit,
    entries: src.parsed.entries, rendered: texts.length, placeholders_rendered: placesRendered, placeholders_in_source: src.parsed.placeholders_in_source, separator_templates: 1, sources: 1, later_updates: 0, gaps: 0 } };
}

// 0.18.33: each entry also keeps its attribute names (attrs, parallel to tokens) and its role in the unit (label / widget / descendant /
// box), and extras lists, for unit elements only, the other aria-* values and the class tokens containing a digit (the sibling binding
// and the attribute inventory; never C's link or its collisions).
// 0.18.32 (Sol R4-2), in page: every element of the form root that carries an id, name, for, ARIA reference (aria-controls,
// aria-owns, aria-labelledby, aria-describedby) or data-* value, with its whitespace-separated tokens and the unit it belongs to:
// 'check' (inside the check picker's widget, or its field <label>; 'check:box' in the field container holding only those), 'op:<i>' (the same for
// the i-th operated control, from the elements this pass operated in it), else 'other'. Tokens stay in memory (never returned in
// a result); at most 5,000 elements of 50 tokens, else truncated (which never links).
// 0.18.34, in page (on the pinned surface handle): the indices of the pinned controls that were hidden at bind, are still hidden and
// changed since the previous snapshot (the PCNX-managed hidden state inputs the Discard guard approves as hidden_state); the snapshot
// is then renewed. Values never leave the page.
export function hiddenStateDiff(surface) {
  if (!surface || !Array.isArray(surface.els) || !Array.isArray(surface.vals)) return [];
  const content = e => e.matches('input[type=checkbox],input[type=radio]') ? String(e.checked) : e.matches('input,textarea,select') ? String(e.value ?? '') : e.textContent;
  const visible = e => { if (!e.getClientRects().length) return false; const box = e.getBoundingClientRect(), own = getComputedStyle(e); if (box.width < 2 || box.height < 2 || own.visibility === 'hidden' || own.opacity === '0') return false; for (let x = e; x && x !== document.body; x = x.parentElement) { const st = getComputedStyle(x), r = x.getBoundingClientRect(); if (st.display === 'none' || st.opacity === '0' || ((st.overflow !== 'visible' || st.clip !== 'auto' || st.clipPath !== 'none') && (r.width < 2 || r.height < 2))) return false; } return true; };
  const now = surface.els.map(e => (e.isConnected ? content(e) : null)), prev = Array.isArray(surface.snap) ? surface.snap : surface.vals, out = [];
  surface.els.forEach((e, i) => { if (surface.vis?.[i] === false && e.isConnected && !visible(e) && now[i] !== prev[i]) out.push(i); });
  surface.snap = now;
  return out;
}
export function formDomIndex(root, [check, ops, surface = null, hiddenOps = []]) {
  const COMPONENT = '.p-dropdown,.p-multiselect,.p-calendar,.p-listbox,.p-autocomplete,.p-inputwrapper,.p-chips';
  const widget = t => { let w = null; for (let x = t; x && x !== root && root.contains(x); x = x.parentElement) if (x.matches(COMPONENT)) w = x; w ??= t.closest('[role="listbox"],[role="combobox"]') || (t.matches('li') ? t.closest('ul') : null) || t; return w === root || w.contains(root) ? t : w; };
  const labelOf = d => {
    const c = d.querySelector ? d.querySelector('[role="combobox"]') : null; let l = null;
    for (const e of [d, c].filter(Boolean)) { for (const i of (e.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)) { const x = document.getElementById(i); if (x) { l = x; break; } } if (l) break; }
    if (!l) l = [d.id, c && c.id].filter(Boolean).map(i => document.querySelector(`label[for="${CSS.escape(i)}"]`)).find(Boolean) || null;
    // 0.18.33: the same walk as the check picker's facts (pickerDom): a preceding label whose for names an element outside d is not taken.
    let stop = false; for (let x = d, i = 0; x && i < 4 && !l && !stop && !x.matches('main,body'); x = x.parentElement, i++) for (let q = x.previousElementSibling; q && !l && !stop; q = q.previousElementSibling) { const cand = q.matches('label') ? q : q.querySelector('label'); if (cand) { const f = cand.getAttribute('for'), t = f ? document.getElementById(f) : null; l = !f || (t && d.contains(t)) ? cand : null; stop = true; } }
    return l && root.contains(l) ? l : null;
  };
  const units = [{ key: 'check', els: check && root.contains(check) ? [check] : [] }, ...(ops || []).map((els, i) => ({ key: `op:${i}`, els: (els || []).filter(e => e && e.isConnected && root.contains(e)) }))];
  for (const u of units) { u.widgets = [...new Set(u.els.map(widget))]; u.labels = [...new Set(u.els.map(labelOf).filter(Boolean))]; }
  // A label claimed by several units (the preceding-label walk) belongs to the one whose widget follows it first in document order.
  const follows = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  for (const l of new Set(units.flatMap(u => u.labels))) {
    const claim = units.filter(u => u.labels.includes(l)); if (claim.length < 2) continue;
    const next = u => u.widgets.filter(w => follows(l, w)).sort((a, b) => (follows(a, b) ? -1 : 1))[0] ?? null;
    const ranked = claim.map(u => [u, next(u)]).filter(([, w]) => w).sort(([, a], [, b]) => (follows(a, b) ? -1 : 1)), win = ranked.length ? ranked[0][0] : null;
    for (const u of claim) if (u !== win) u.labels = u.labels.filter(x => x !== l);
  }
  const lca = nodes => { if (!nodes.length) return null; let a = nodes[0]; for (const n of nodes.slice(1)) while (a && !a.contains(n)) a = a.parentElement; return a && a !== root && root.contains(a) ? a : null; };
  for (const u of units) { const c = lca([...u.widgets, ...u.labels]); u.box = c && !units.some(v => v !== u && [...v.widgets, ...v.labels].some(n => c.contains(n))) ? c : null; }
  // Owner and role: 'label' (the unit's field label), 'widget' (its widget root), 'descendant' (inside it), 'box' (the label row /
  // field container holding only that unit), else 'other'.
  const ownerOf = e => { for (const u of units) { if (u.labels.includes(e)) return [u.key, 'label']; if (u.widgets.includes(e)) return [u.key, 'widget']; if (u.widgets.some(w => w.contains(e))) return [u.key, 'descendant']; } for (const u of units) if (u.box && u.box.contains(e)) return [`${u.key}:box`, 'box']; return ['other', 'other']; };
  const REF = new Set(['id', 'name', 'for', 'aria-controls', 'aria-owns', 'aria-labelledby', 'aria-describedby']);
  const out = [], extras = []; let truncated = false, extrasTruncated = false;
  const all = [root, ...root.querySelectorAll('*')], ord = new Map(all.map((e, i) => [e, i]));
  // 0.18.34: every id, name, for, aria-* and data-* token of an element (ID-reference values split on whitespace, other aria-* whole).
  let attrTrunc = false;
  const attrsAll = e => { const tokens = [], attrs = []; for (const a of e.attributes) { const n = a.name; if (REF.has(n) || n.startsWith('data-')) { for (const t of String(a.value).split(/\s+/)) if (t) { tokens.push(t); attrs.push(n); } } else if (n.startsWith('aria-') && a.value) { tokens.push(String(a.value)); attrs.push(n); } } if (tokens.length > 50) attrTrunc = true; return { tokens: tokens.slice(0, 50), attrs: attrs.slice(0, 50) }; };
  const NXT = /^(label-)?[^.*,~\s]+[.*][^,\s]*,\S+$/, nxIn = e => attrsAll(e).tokens.some(t => NXT.test(t));
  // 0.18.34: the hidden state inputs changed in each edit window (hiddenOps[i]: indices into the pinned surface) and their ancestors
  // up to the nearest one carrying an NX id (at most 6 levels): owner 'op:<i>', group = the surface index; and, for the typed date
  // inputs, the ancestors above their widget root up to the nearest one carrying an NX id (inventory only).
  const hidden = [], ancestors = [];
  (hiddenOps || []).forEach((idx, i) => (idx || []).forEach(k => {
    const h = surface?.els?.[k]; if (!h || !h.isConnected || !root.contains(h)) return;
    const chain = [h]; for (let x = h.parentElement, d = 0; x && x !== root && d < 6; x = x.parentElement, d++) { chain.push(x); if (nxIn(x)) break; }
    chain.forEach((e, j) => { const a = attrsAll(e); if (a.tokens.length) hidden.push({ ...a, owner: `op:${i}`, group: k, role: j === 0 ? 'hidden_input' : 'hidden_parent', n: ord.get(e) ?? -1 }); });
  }));
  (ops || []).forEach((els, i) => (els || []).filter(e => e && e.isConnected && root.contains(e) && e.matches('input')).forEach(e => {
    const w = widget(e); for (let x = (w === e ? e : w).parentElement, d = 0; x && x !== root && d < 6; x = x.parentElement, d++) { const a = attrsAll(x); if (a.tokens.length) ancestors.push({ ...a, owner: `op:${i}`, role: 'ancestor', n: ord.get(x) ?? -1 }); if (nxIn(x)) break; }
  }));
  for (const e of all) {
    const tokens = [], attrs = [];
    for (const a of e.attributes) { const n = a.name; if (REF.has(n) || n.startsWith('data-')) for (const t of String(a.value).split(/\s+/)) if (t) { tokens.push(t); attrs.push(n); } }
    const [owner, role] = ownerOf(e);
    // 0.18.33: for the elements of a unit (the check picker and every operated control), also every other aria-* value (whole) and
    // every class token containing a digit: for the sibling binding and the attribute inventory only, never for C's link.
    if (owner !== 'other') {
      const xt = [], xa = [];
      for (const a of e.attributes) { const n = a.name; if (n.startsWith('aria-') && !REF.has(n) && a.value) { xt.push(String(a.value)); xa.push(n); } else if (n === 'class') for (const t of String(a.value).split(/\s+/)) if (t && /\d/.test(t)) { xt.push(t); xa.push('class'); } }
      if (xt.length) { if (extras.length >= 2000 || xt.length > 50) extrasTruncated = true; else extras.push({ tokens: xt, attrs: xa, owner, role, label: e.matches('label'), n: ord.get(e) }); }
    }
    if (!tokens.length) continue;
    if (out.length >= 5000 || tokens.length > 50) { truncated = true; break; }
    out.push({ tokens, attrs, owner, role, label: e.matches('label'), n: ord.get(e) });
  }
  return { entries: out, extras, hidden: hidden.slice(0, 400), ancestors: ancestors.slice(0, 400), truncated, extras_truncated: extrasTruncated || attrTrunc || hidden.length > 400 || ancestors.length > 400 };
}
// A handleComponentEvent / initFormData record as the observer keeps it (parsed JSON and request body in memory only), for tests.
export const contractRecord = (json, at, { post = '', op = 'handleComponentEvent', path = `/avatarnx-services/web/server/${op}`, url = path, ct = 'application/json', requestAt = at, method = 'POST', postError = false } = {}) => {
  const text = JSON.stringify(json), recOp = operationOf(path), rec = bodyRecord(text, at, MASK_PATH(path), { source: 'http', content: 'json', size: text.length, op: recOp });
  Object.defineProperty(rec, 'contract_exact', { value: path === `/avatarnx-services/web/server/${recOp}` && (recOp !== 'handleComponentEvent' || method === 'POST'), enumerable: false });
  Object.defineProperty(rec, 'contract_json', { value: json, enumerable: false }); Object.defineProperty(rec, 'post', { value: post, enumerable: false });
  Object.defineProperty(rec, 'request_ct', { value: ct, enumerable: false }); Object.defineProperty(rec, 'request_url', { value: url, enumerable: false }); Object.defineProperty(rec, 'request_at', { value: requestAt, enumerable: false });
  Object.defineProperty(rec, 'request_meta', { value: { method, content: post ? (/json/.test(ct) ? 'json' : 'form') : 'none', has_post_data: !!post, post_data_length: post.length, post_data_null: !post, post_data_buffer_null: !post, post_data_error: postError }, enumerable: false });
  return rec;
};

// 0.18.22 (Sol R2-2) / 0.18.25 / 0.18.27: observes, from start() (right before the form is opened) until stop(), everything the owned
// page receives from the PCNX origin: every HTTP response with a 2xx status that is not a static asset (script, stylesheet, image,
// font, media, manifest, text track), whatever its content type (bodyRecord); and every WebSocket text frame of a socket of the owned
// page whose host is the PCNX host (deps.socketHosts overrides the hosts, for synthetic tests), including a socket the app opened
// before start() (task.sockets registers them from page creation). Sockets are diagnostics only. Other origins are listed by
// other_origin_<n> (diagnostics only). 0.18.27 (Sol R3-3): at most 16 body reads are pending at once; a body whose Content-Length (or,
// without one, its encoded size from the browser) exceeds 2 MB is never read; every dropped (record cap 400, read concurrency),
// oversize, unreadable (a body that could not be read, or a handleComponentEvent / initFormData body that is not JSON) or still
// pending (timed out at evidence) record is an observation gap with its time, and a gap in the listing window makes the coverage
// unknown. handleComponentEvent and initFormData responses keep their parsed JSON and the request body in memory for the contract
// (never logged or returned).
const STATIC_TYPES = new Set(['script', 'stylesheet', 'image', 'font', 'media', 'manifest', 'texttrack']);
const contentClass = ct => (!ct || ct === 'none' ? 'none' : /json/i.test(ct) ? 'json' : /html/i.test(ct) ? 'html' : /xml/i.test(ct) ? 'xml' : /^text\//i.test(ct) ? 'text' : /octet-stream/i.test(ct) ? 'binary' : /^image\//i.test(ct) ? 'image' : /javascript|ecmascript/i.test(ct) ? 'script' : /css/i.test(ct) ? 'css' : /font/i.test(ct) ? 'font' : 'other');
// 0.18.32 (Sol R4-6): a body is read only with a trustworthy size bound: its Content-Length, else the browser's sizes(); without one
// it is never read (gap 'unbounded'). A compressed body (Content-Encoding other than identity) is read only when its encoded size is at
// most 200 KB (MAX_COMPRESSED), bounding the decoded size materialized before the 2 MB post-read check; other-origin JSON diagnostics
// use the same preflight (skipped, not a gap).
const MAX_BODY = 2000000, MAX_COMPRESSED = 200000, MAX_PENDING = 16, CONTRACT_OPS = new Set(['handleComponentEvent', 'initFormData']);
export function listObserver(p, sockets = null, { socketHosts = null } = {}) {
  const seen = [], others = [], gaps = [], pending = new Set(), hosts = new Set(socketHosts ?? [new URL(origin).host]), attached = new WeakSet(), unwatch = [], hostIds = new Map(), sentAt = new WeakMap();
  const onRequest = rq => { if (!off && since !== null) sentAt.set(rq, Date.now()); };
  const stats = { http_responses: 0, socket_frames: 0, sockets: 0, binary_frames: 0, other_origin_responses: 0, other_host_sockets: 0, oversize: 0, unbounded: 0, dropped: 0, unreadable: 0, timed_out: 0 };
  let since = null, off = false, datesAt = null;
  const gap = (kind, at = Date.now()) => { stats[kind]++; gaps.push({ at, kind }); };
  const keep = rec => { if (seen.length >= 400) gap('dropped', rec.at); else seen.push(rec); };
  const hostId = h => { if (!hostIds.has(h)) hostIds.set(h, `other_origin_${hostIds.size + 1}`); return hostIds.get(h); };
  const bound = async resp => {
    const h = resp.headers(), enc = String(h['content-encoding'] ?? '').trim().toLowerCase(), compressed = enc !== '' && enc !== 'identity';
    const cl = String(h['content-length'] ?? '').trim(); let size = /^\d+$/.test(cl) ? Number(cl) : null;
    if (size === null) { const sz = await within(Promise.resolve().then(() => resp.request().sizes()), 5000).catch(() => null); size = sz && Number.isSafeInteger(sz.responseBodySize) && sz.responseBodySize >= 0 ? sz.responseBodySize : null; }
    return size === null ? 'unbounded' : size > (compressed ? MAX_COMPRESSED : MAX_BODY) ? 'oversize' : 'ok';
  };
  const sizeOk = async (resp, at) => { const b = await bound(resp); if (b !== 'ok') { gap(b, at); return false; } return true; };
  const onResponse = resp => {
    if (off || since === null) return;
    const at = Date.now();
    if (pending.size >= MAX_PENDING) { gap('dropped', at); return; }
    const job = (async () => {
      const u = new URL(resp.url()), type = resp.request().resourceType();
      if (u.origin !== origin) {
        if (['xhr', 'fetch', 'websocket', 'eventsource'].includes(type)) stats.other_origin_responses++;
        const ct = resp.headers()['content-type'] || '', len = Number(resp.headers()['content-length'] || 0);
        const o = { at, host: hostId(u.host), path: MASK_PATH(u.pathname), type: STATIC_TYPES.has(type) || ['xhr', 'fetch', 'document', 'websocket', 'eventsource', 'other'].includes(type) ? type : 'other', media: contentClass(ct.split(';')[0].trim().toLowerCase()), size: Number.isSafeInteger(len) && len > 0 ? len : null };
        if (others.length < 200) others.push(o);
        if (datesAt !== null && at >= datesAt && /json/i.test(ct) && resp.status() >= 200 && resp.status() <= 299 && await bound(resp) === 'ok') { const body = await within(resp.body(), 5000).catch(() => null); if (body && body.length <= MAX_BODY) { o.size = body.length; o.record = bodyRecord(body.toString('utf8'), at, o.path, { source: 'http', content: 'json', size: body.length, op: 'other' }); } }
        return;
      }
      if (STATIC_TYPES.has(type) || resp.status() < 200 || resp.status() > 299) return;
      if (!await sizeOk(resp, at)) return;
      const ct = resp.headers()['content-type'] || '', op = operationOf(u.pathname);
      let body; try { body = await within(resp.body(), 5000); } catch { gap('unreadable', at); return; }
      if (body.length > MAX_BODY) { gap('oversize', at); return; }
      stats.http_responses++;
      const text = body.toString('utf8'), rec = bodyRecord(text, at, MASK_PATH(u.pathname), { source: 'http', content: contentClass(ct), size: body.length, op });
      if (CONTRACT_OPS.has(op)) {
        Object.defineProperty(rec, 'contract_json', { value: (() => { try { return JSON.parse(text.replace(/^\s*\)\]\}',?\s*/, '')); } catch { return undefined; } })(), enumerable: false });
        const rq = resp.request(), safe = f => { try { return f(); } catch { return null; } };
        let postError = false; const pd = (() => { try { return rq.postData(); } catch { postError = true; return null; } })(), pb = (() => { try { return rq.postDataBuffer(); } catch { postError = true; return null; } })(), ct = String(safe(() => rq.headers()['content-type']) ?? ''), method = String(safe(() => rq.method()) ?? '');
        // 0.18.32 (Sol R4-1): only the exact NX endpoint path with POST is a contract exchange (other paths / methods are observed only).
        Object.defineProperty(rec, 'contract_exact', { value: u.pathname === `/avatarnx-services/web/server/${op}` && (op !== 'handleComponentEvent' || method === 'POST'), enumerable: false });
        const bodyText = typeof pd === 'string' && pd ? pd : pb && pb.length ? pb.toString('utf8') : '';
        // 0.18.35 (Sol R5-3): a request body over the 2 MB bound is never parsed from its prefix: an observation gap, no body kept.
        if (bodyText.length > MAX_BODY) gap('oversize', at);
        Object.defineProperty(rec, 'post', { value: bodyText.length > MAX_BODY ? '' : bodyText, enumerable: false }); Object.defineProperty(rec, 'request_ct', { value: ct, enumerable: false }); Object.defineProperty(rec, 'request_url', { value: String(safe(() => rq.url()) ?? ''), enumerable: false });
        Object.defineProperty(rec, 'request_at', { value: sentAt.get(rq) ?? (t => (Number.isFinite(t) && t > 0 ? t : null))(safe(() => rq.timing().startTime)), enumerable: false }); // the request's issue time
        Object.defineProperty(rec, 'request_meta', { value: { method: ['GET', 'POST', 'PUT', 'PATCH'].includes(method) ? method : 'other', content: /json/i.test(ct) ? 'json' : /x-www-form-urlencoded/i.test(ct) ? 'form' : /multipart/i.test(ct) ? 'multipart' : /^text\//i.test(ct) ? 'text' : ct ? 'other' : 'none', has_post_data: !!bodyText, post_data_length: Math.min(MAX_BODY, bodyText.length), post_data_null: pd === null || pd === undefined, post_data_buffer_null: pb === null || pb === undefined, post_data_error: postError }, enumerable: false });
        if (rec.contract_json === undefined && op === 'initFormData') gap('unreadable', at);
      }
      keep(rec);
    })().catch(() => gap('unreadable', at)).finally(() => pending.delete(job));
    pending.add(job);
  };
  const attach = ws => {
    if (attached.has(ws)) return; attached.add(ws);
    let u; try { u = new URL(ws.url()); } catch { return; }
    if (!hosts.has(u.host)) { stats.other_host_sockets++; return; }
    stats.sockets++;
    const path = MASK_PATH(u.pathname);
    const onFrame = ({ payload }) => {
      if (off || since === null) return;
      if (typeof payload !== 'string') { stats.binary_frames++; return; }
      if (payload.length > MAX_BODY) { gap('oversize'); return; }
      stats.socket_frames++;
      keep(bodyRecord(payload, Date.now(), path, { source: 'socket', content: 'frame', size: payload.length, op: 'other' }));
    };
    ws.on('framereceived', onFrame); unwatch.push(() => ws.off('framereceived', onFrame));
  };
  return {
    start: () => {
      since = Date.now(); p.on('request', onRequest); p.on('response', onResponse);
      if (sockets) { for (const ws of sockets.list(p)) attach(ws); unwatch.push(sockets.watch((q, ws) => { if (q === p) attach(ws); })); }
      else { const onWs = ws => attach(ws); p.on('websocket', onWs); unwatch.push(() => p.off('websocket', onWs)); }
    },
    markDates: () => { datesAt = Date.now(); },
    stop: () => { off = true; p.off('request', onRequest); p.off('response', onResponse); for (const u of unwatch.splice(0)) try { u(); } catch { /* listener already gone */ } },
    stats: () => ({ ...stats }),
    // ctx: the contract inputs (picker DOM facts, label variants). Returns { contract, diag }: the component-list contract, and the diagnostics-only
    // classifier with the value-free shapes and the capture counts.
    // 0.18.32 (Sol R4-3: one allSettled snapshot missed a read that started while it drained): the pending reads are drained to a
    // stable generation (repeated until nothing is pending, within one 5 s bound), then the observer is frozen in the same synchronous
    // step, so nothing observed later changes the certified state; any read still pending at the bound is an observation gap.
    async evidence(texts, openedAt, ctx = {}) {
      let timedOut = 0;
      const deadline = Date.now() + 5000;
      while (pending.size) { const left = deadline - Date.now(); if (left <= 0) { timedOut = pending.size; break; } await within(Promise.allSettled([...pending]), left).catch(() => {}); }
      off = true;
      if (timedOut) { stats.timed_out += timedOut; }
      const contract = componentListEvidence(seen, texts, { ...ctx, datesAt, gaps, timedOut });
      const diag = networkEvidence(seen, texts, { openedAt, datesAt }, others);
      return { contract, diag: { ...diag, counts: { ...diag.counts, ...stats } } };
    }
  };
}

// One pass over the form. listOnly reads the check list and stops; otherwise the report is processed and exported. check is
// { ordinal, label, list_sha256 }: the label is only ever used to click the option and is never stored or returned.
async function cycle(r, def, filters, id, update, { check = null, listOnly = false } = {}, deps, clock) {
  const spec = { form: def.label, form_id: null }, exp = exportExpectation(def.expectKey), read = makeRead(clock), binding = deps.binding ?? [], labelledby = deps.labelledby ?? [];
  let owned = async () => false, opened, bound, processed = false, uncertain = false;
  let viewer, download, result, partial, quarantined, primary, interruptedStage, review = false, stage = 'report_setup', p, stopWatch;
  let net = null; // 0.18.22: the listing pass's JSON-response observer (listObserver)
  let refused = null; // 0.18.5: the survey of the last refused (or waiting) dialog state, recorded as report_failure.dialog
  const reviewDate = reason => {
    review = true; interruptedStage ??= stage; stage = 'report_date_confirmation'; primary = { ...primary, confirmation_reason: reason, ...(refused && ['unknown_dialog', 'date_entry_rejected', 'processing_timeout'].includes(reason) ? { dialog: refused } : {}) };
    return new ReportError('REPORT_DATE_REVIEW_REQUIRED', reason === 'date_entry_rejected' ? 'PCNX rejected the report dates. The owned billing page was closed; no alternate dates or repeated Process were attempted.'
      : reason === 'processing_timeout' ? 'PCNX was still showing its processing overlay when the wait ended. The owned billing page was closed without answering anything; Process is not repeated. Review is required before a new request.'
      : 'The owned billing page showed an unverified form or server dialog. It was closed without answering or discarding. Review is required before a new request.', 409);
  };
  // 0.18.6: time spent behind PCNX's waiting overlay, across passes (deps.waiting), reported with every progress message.
  const wt = deps.waiting ?? { seen: false, ms: 0 }, say = update;
  let waitStart = null, lastMessage = '';
  update = message => { lastMessage = message; say(message, { waiting_seen: wt.seen, waiting_ms: wt.ms }); };
  const track = v => {
    if (v === 'wait') { if (waitStart === null) { waitStart = Date.now(); wt.seen = true; update(lastMessage); } }
    else if (waitStart !== null) { wt.ms += Date.now() - waitStart; waitStart = null; update(lastMessage); }
  };
  const processingTimeout = () => { track('ok'); return reviewDate('processing_timeout'); };
  const verdict = async completionAllowed => { const s = await dialogState(p, rd, def.label, deps.diagnoseDialogs === true), v = dialogVerdict(s, completionAllowed); if (v !== 'ok') refused = s.diag; track(v); return v; };
  // Before Process a waiting overlay is waited out (bounded by one step); anything else open stops the pass.
  const noDialog = async () => {
    for (const until = Date.now() + clock.stepMs; ;) {
      if (task.nativePrompt()) throw reviewDate('native_prompt');
      const v = await verdict(false);
      if (v === 'ok') return;
      if (v === 'refuse') throw reviewDate('unknown_dialog');
      if (Date.now() >= until) throw processingTimeout();
      await sleepMs(250);
    }
  };
  // 0.18.1 owned-page hygiene. A pass that fails after its form opened and before any Process click discards that form with the
  // form's own Discard (the control discovery uses), only while the pinned Process control is still the single visible submit on the
  // owned page and no dialog or native prompt is open, then waits for Home like discovery's settleHome. Otherwise the owned page is
  // closed without discarding, as before. Never after a Process click, never a form this pass did not open.
  let hygiene = null;
  const HYGIENE = { discarded: ' The owned report form was discarded with its own Discard and Home was verified before the page was closed.',
    not_discarded: ' The owned page was closed without discarding its form.', left_open: ' The opened form could not be pinned, or new or edited work appeared in it, so it was left open (not discarded) and its page was closed; review is required.', discard_unverified: ' The owned report form\'s Discard was clicked, but Home was not verified before the page was closed.' };
  // 0.18.15: a form whose element identity was never pinned (its id failed validation) is never discarded: it is left open, the
  // pass fails UNEXPECTED_OPEN_FORM with form_hygiene 'left_open' and review. A pinned form is discarded only by one in-page step
  // that re-verifies, in the same task, the handles retained when it was bound (same Process element, still the single visible
  // submit with the same id, same <main> root, the same single visible Discard) and then clicks that Discard element.
  const discardOwnedForm = async e => {
    if (!opened || !owned.handle) return e?.opened_submit ? 'left_open' : null;
    if (processed || uncertain || task.nativePrompt() || p.isClosed()) return null;
    const b = x => within(Promise.resolve(x), 5000), discard = p.getByRole('button', { name: 'Discard', exact: true });
    try {
      if (!owned.discard || !owned.root) return 'not_discarded';
      if (await b(p.locator(DIALOG_SELECTOR).count()) || dialogVerdict(await dialogState(p, b, def.label), false) !== 'ok') return 'not_discarded';
      const done = await b(owned.handle.evaluate(pinnedDiscard, [owned.discard, owned.root, opened.submit_id, owned.surface, (owned.typed || []).filter(Boolean), (owned.touched || []).filter(Boolean)]));
      if (done && typeof done === 'object' && done.refused === 'surface_changed') { primary = { ...primary, discard_surface: done }; return 'left_open'; }
      // 0.18.24: a click with changes that did not count (PCNX's own managed inputs, our widgets) records them, value-free.
      if (done && typeof done === 'object' && done.clicked === true) primary = { ...primary, discard_surface: done };
      else if (done !== true) return 'not_discarded';
    } catch { return 'not_discarded'; }
    return await settleHome(r, p, context, opened.anySubmit, discard).then(left => left ? 'discard_unverified' : 'discarded', () => 'discard_unverified');
  };
  const note = e => {
    if (!hygiene || !e || typeof e !== 'object' || e.form_hygiene) return e;
    if (hygiene === 'discarded') e.message = String(e.message).replace(/ Nothing was discarded\./g, '').replace(/ without answering or discarding/g, ' without answering');
    e.message += HYGIENE[hygiene]; e.form_hygiene = hygiene; return e;
  };
  // A failure after Process was clicked is marked, so the queue never runs this form again on its own (sign-in recovery included).
  const flag = e => { if (e && typeof e === 'object') { note(e); if (processed) e.process_started = true; if (uncertain) e.process_outcome_unknown = true; if (review) e.review_required = true; if (quarantined) e.quarantine = quarantined; if (result?.file) e.partial = { completed: [result.file] }; } return e; };
  if (Date.now() >= clock.deadline) fail('JOB_TIME_BUDGET', 'This export used its time budget before it could continue. Nothing further was clicked; request a narrower date range.', 504);
  const task = await sharedPage(r, update);
  // Every bounded read also stops on an unanswered native prompt (the page cannot answer reads while it is open).
  const rd = promise => read(Promise.race([promise, task.interrupted]));
  r.busy = true;
  p = task.page;
  const context = task.context;
  try {
    stage = 'report_search';
    await noDialog(); // a dialog that was already open is never searched around
    // 0.18.25 (live 0.18.24, job 7fa99ef2): the listing pass observes everything the owned page receives from the PCNX origin from
    // the moment the form is opened (HTTP bodies of any content type, WebSocket text frames; listObserver), not only after the dates.
    net = def.per_check && listOnly ? listObserver(p, task.sockets ?? null, { socketHosts: deps.socketHosts ?? null }) : null;
    net?.start();
    update(`Opening ${def.label}`);
    opened = await openForm(p, def.label, { strict: true, rd });
    spec.form_id = opened.submit_id.replace(/^nxSubmitButton_/, ''); // the date-warning detector adds the prefix back
    owned = await bindForm(opened.process, rd);
    // 0.18.15: the form's own root and Discard, pinned now, are the only elements the hygiene Discard may ever act on.
    owned.root = await rd(p.locator('main').elementHandle({ timeout: 2000 })).catch(() => null);
    const discardNow = p.getByRole('button', { name: 'Discard', exact: true });
    owned.discard = await rd(discardNow.count()) === 1 ? await rd(discardNow.elementHandle({ timeout: 2000 })).catch(() => null) : null;
    // 0.18.22: the editable surface is pinned now; date boxes this pass types into are recorded as they are typed (owned.typed).
    owned.surface = await rd(p.locator('main').evaluateHandle(pinSurface)).catch(() => null); owned.typed = []; owned.touched = []; owned.lastMut = null;
    // 0.18.23: every control this pass operates is recorded (touched) before it is operated, so its own changes never count as foreign.
    // 0.18.35 (Sol R5-1): touch() and touch.mark() stamp the pass's last actual filter mutation (right before the click it precedes).
    const touch = async loc => { owned.touched.push(await rd(loc.elementHandle({ timeout: 2000 })).catch(() => null)); owned.lastMut = Date.now(); };
    touch.mark = () => { owned.lastMut = Date.now(); };
    // 0.18.30: each control this pass operates, with its label variants and operation window (in memory only), for sibling_event.
    // 0.18.32: also the elements this pass operated in it (touched / typed, by identity) and whether it edited the filter at all.
    // 0.18.34: the PCNX-managed hidden state inputs that changed during the pass, attributed to the edit window they changed in (from one
    // operation's start to the next's, the last up to the evidence); an input changed in several windows belongs to the latest.
    const hiddenStep = async () => { const ch = owned.surface ? await rd(owned.surface.evaluate(hiddenStateDiff)).catch(() => []) : []; const last = operated[operated.length - 1]; if (last && Array.isArray(ch)) for (const k of ch) { for (const o of operated) o.hidden = (o.hidden ?? []).filter(x => x !== k); last.hidden.push(k); } };
    const operated = [], operate = async (role, name, fn, editedOf = v => v !== false) => { await hiddenStep(); const g = exp.groups[exp.index(name)], o = { role, labels: [name, ...(g?.variants ?? [])], from: Date.now(), to: null, edited: true, els: [], hidden: [] }, t0 = owned.touched.length, y0 = owned.typed.length; operated.push(o); try { const v = await fn(); o.edited = editedOf(v) !== false; return v; } finally { o.to = Date.now(); o.lastMutationAt = Number.isFinite(owned.lastMut) && owned.lastMut >= o.from ? owned.lastMut : null; o.els = [...owned.touched.slice(t0), ...owned.typed.slice(y0)].filter(Boolean); } };
    bound = await rd(p.locator('main').evaluateHandle(bindBilling, { process: owned.handle, origin, css: DIALOG_CSS, actionMs: clock.stepMs }));
    const own = async () => {
      if (!task.live() || p.context() !== context || new URL(p.url()).origin !== origin || await rd(opened.process.count()) !== 1 || await rd(opened.anySubmit.count()) !== 1) fail('UNEXPECTED_OPEN_FORM', 'The owned report form could not be verified. Its page was closed without answering or discarding.', 409);
      // 0.18.17: owned() swallows its own read errors (false), so a false read after the budget ran out is the budget, not a
      // changed form: it surfaces as JOB_TIME_BUDGET and the pinned form is discarded through the normal hygiene path.
      const mine = await rd(owned());
      if (!mine && clock.hard && Date.now() >= clock.deadline) fail('JOB_TIME_BUDGET', 'This export used its time budget before it could continue. Nothing further was clicked; request a narrower date range.', 504);
      if (!mine || !await rd(bound.evaluate(b => b.owned()))) throw reviewDate('ownership_changed');
    };
    const checkpoint = async () => { await own(); await noDialog(); if (!await rd(r.isAuthenticated(p))) fail('SIGN_IN_REQUIRED', 'PCNX authentication expired on the owned billing page.', 409); };
    if (await rd(p.locator('main').evaluate(e => e.isContentEditable || e.matches('[role="textbox"]')))) throw mismatch(def, 'the submission root is editable');
    await checkpoint();
    stage = 'report_filters';
    update('Verifying the report form');
    const reread = async () => { const l = await readLive(p, exp, rd, opened.submit_id); verifyForm(l, exp, def); return l; };
    let live = await reread();
    const dates = def.dates.map(n => exp.groups[exp.index(n)]), [startKey, endKey] = ['start_date', 'end_date'];
    // 0.18.9: controls PCNX enables late are waited for (bounded); only the waiting overlay is tolerated meanwhile.
    const enableMs = deps.enableWaitMs ?? 20000, pollMs = deps.pollMs ?? 250;
    const pace = async () => { if (task.nativePrompt()) throw reviewDate('native_prompt'); if (await verdict(false) === 'refuse') throw reviewDate('unknown_dialog'); };
    const box = (grp, waitMs = enableMs) => textboxFor(p, def, grp, rd, true, { waitMs, pace, pollMs });
    // 0.18.11: a fixed option PCNX already shows (pre-filled from an earlier pass) is verified, not picked again.
    const ensureChoice = async (dd, value) => { if ((await rd(dd.locator('.p-dropdown-label').innerText())).trim() !== value) { await touch(dd); await pickFromList(p, dd, value, rd, null, touch.mark); return true; } return false; };
    const fillDates = async () => {
      update('Setting report dates');
      for (const [i, key] of [startKey, endKey].entries()) { await checkpoint(); const target = await box(dates[i]); await operate('date', def.dates[i], async () => { const h = await rd(target.elementHandle({ timeout: 2000 })).catch(() => null); if (await rd(target.inputValue()) === dateText(filters[key])) return false; /* 0.18.35 (Sol R5-2): prefilled: not edited, not typed */ owned.typed.push(h); return typeDate(p, target, key, dateText(filters[key]), rd, touch.mark); }); await checkpoint(); }
    };
    if (def.mode) {
      await checkpoint(); const dd = dropdownFor(p, live, exp, def, def.mode.group); await operate('mode', def.mode.group, () => ensureChoice(dd, def.mode.value));
      // The mode's date boxes enable after a server round-trip: both must be visible and enabled (one shared 20 s bound) before filling.
      const t0 = Date.now();
      try { for (const g of dates) await box(g, Math.max(0, enableMs - (Date.now() - t0))); }
      catch (e) { if (e?.code === 'BILLING_FORM_MISMATCH') primary = { ...primary, after_mode_wait_ms: Date.now() - t0 }; throw e; }
      if ((await rd(dd.locator('.p-dropdown-label').innerText())).trim() !== def.mode.value) fail('FILTER_MISMATCH', 'PCNX did not retain the selected option.', 502);
      await checkpoint(); live = await reread();
    }
    if (def.per_check || def.mode) await fillDates();
    net?.markDates();
    update('Selecting Divine Healthcare');
    live = await reread(); await checkpoint(); const providerKind = await operate('provider', def.provider, () => pickProvider(p, def, exp, rd, live, touch), v => v?.diag?.clicked === true); await checkpoint(); await verifyProvider(p, rd, providerKind, live, exp, def);
    if (def.choice) { live = await reread(); await checkpoint(); await operate('choice', def.choice.group, () => ensureChoice(dropdownFor(p, live, exp, def, def.choice.group), def.choice.value)); await checkpoint(); }
    if (!def.per_check && !def.mode) await fillDates();
    live = await reread(); await checkpoint();
    let list = null;
    if (def.per_check) {
      // 0.18.9: the checks picker enables after the dates and agency; it is waited for (bounded) before it is refused.
      for (const until = Date.now() + enableMs; groupHits(live, exp, def.checks).fields.some(f => f.disabled);) {
        if (Date.now() >= until) throw mismatch(def, `${def.checks} is not enabled after the date range`);
        await pace(); await p.waitForTimeout(pollMs); live = await reread();
      }
      const dd = dropdownFor(p, live, exp, def, def.checks);
      await touch(dd);
      update(listOnly ? 'Listing checks in the date range' : 'Selecting the check');
      const read = await readChecks(p, dd, def, rd, { pollMs: deps.pollMs, listMs: deps.listMs, keepOpen: !listOnly, endMs: deps.listEndMs, deadline: clock.hard ? clock.deadline : Infinity, hardMs: deps.listDeadlineMs, settleMs: deps.panelSettleMs, maxChecks: deps.maxChecks });
      if (listOnly) {
        list = read;
        // 0.18.22 (Sol R2-2): end_of_list proves only the end of the RENDERED list. 0.18.27 (Sol R3-1 / R3-2 / R3-3): it counts as complete
        // only with the NX component-list contract (componentListEvidence): the picker's component id, the single correlated
        // handleComponentEvent response after the dates whose components[] entry with that id carries the list, parsed into exactly the
        // rendered real labels, with no later update, no observation gap and no decoding conflict. list_evidence is then
        // 'component_list' (fixed enums and counts). Otherwise coverage is unknown: CHECK_LIST_INCOMPLETE before any Process, unless the
        // HTTP-only request option accept_unknown_coverage is set (then list_coverage 'unknown' everywhere, never complete).
        if (read.list_evidence === 'end_of_list') {
          // 0.18.28: the check picker's DOM facts (in memory only: its and its combobox's id, name, ARIA relations, data-* attributes, and
          // the ids of its 4 nearest ancestors) and the check field's approved name variants, for the contract's structural link (iii).
          const pickerDom = d => { const attrs = e => (e ? { id: e.id || '', name: e.getAttribute('name') || '', aria: ['aria-controls', 'aria-owns', 'aria-labelledby'].map(a => [a, e.getAttribute(a) || '']).filter(([, v]) => v), data: Array.from(e.attributes).filter(a => a.name.startsWith('data-')).slice(0, 20).map(a => [a.name, a.value]) } : null); const anc = []; for (let x = d.parentElement; x && anc.length < 4 && !x.matches('main,body'); x = x.parentElement) anc.push(x.id || ''); const labelOf = () => { const c = d.querySelector('[role="combobox"]'); let l = null; for (const e of [d, c].filter(Boolean)) { for (const i of (e.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)) { const x = document.getElementById(i); if (x) { l = x; break; } } if (l) break; } if (!l) l = [d.id, c && c.id].filter(Boolean).map(i => document.querySelector(`label[for="${CSS.escape(i)}"]`)).find(Boolean) || null; let stop = false; for (let x = d, i = 0; x && i < 4 && !l && !stop && !x.matches('main,body'); x = x.parentElement, i++) for (let q = x.previousElementSibling; q && !l && !stop; q = q.previousElementSibling) { const cand = q.matches('label') ? q : q.querySelector('label'); if (cand) { const f = cand.getAttribute('for'), t = f ? document.getElementById(f) : null; l = !f || (t && d.contains(t)) ? cand : null; stop = true; } } return l ? { id: l.id || '', for: l.getAttribute('for') || '', text: (l.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200) } : null; }; return { dd: attrs(d), combo: attrs(d.querySelector('[role="combobox"]')), ancestors: anc, label: labelOf() }; };
          const picker = await rd(read.ddh.evaluate(pickerDom)).catch(() => null), group = exp.groups[exp.index(def.checks)];
          // 0.18.32 (Sol R4-2): every element of the form naming an id, by the unit it belongs to (null if unreadable: never links).
          await hiddenStep();
          const domIndex = await rd(p.locator('main').evaluate(formDomIndex, [read.ddh, operated.map(o => o.els), owned.surface ?? null, operated.map(o => o.hidden ?? [])])).catch(() => null);
          const { contract, diag } = await net.evidence(read.texts, read.opened_at, { picker, labels: [def.checks, ...(group?.variants ?? [])], operated, domIndex });
          const classifier = diag.rule ? { rule: diag.rule, ...(diag.operation ? { operation: diag.operation } : {}), ...(diag.source ? { source: diag.source } : {}) } : null;
          const unknownDetail = { contract: { reason: contract.reason, ...(contract.field ? { field: contract.field } : {}), ...(contract.confirmed_by_init !== undefined ? { confirmed_by_init: contract.confirmed_by_init } : {}), ...contract.counts, ...(contract.structure ? { structure: contract.structure } : {}), ...(contract.correlation ? { correlation: contract.correlation } : {}) },
            ...diag.counts, ...(classifier ? { classifier } : {}), ...(diag.shape ? { shape: diag.shape, unknown_keys: diag.unknown_keys } : {}), ...(diag.other_origin ? { other_origin: diag.other_origin } : {}), ...(diag.other_origin_shapes ? { other_origin_shapes: diag.other_origin_shapes } : {}) };
          if (deps.diagnoseListSource) list.list_source = { ...(contract.structure ?? { parse: contract.reason }), ...((contract.correlation_diag ?? contract.correlation) ? { correlation: contract.correlation_diag ?? contract.correlation } : {}) };
          if (contract.ok) Object.assign(list, { list_evidence: 'component_list', completeness: 'component_list', list_evidence_detail: { ...(read.list_evidence_detail ?? {}), network: contract.detail } });
          else if (deps.acceptUnknownCoverage) Object.assign(list, { list_evidence: 'none', completeness: 'unknown', list_coverage: 'unknown', list_evidence_detail: { ...(read.list_evidence_detail ?? {}), network: unknownDetail } });
          else throw Object.assign(new ReportError('CHECK_LIST_INCOMPLETE', 'The rendered check list ended, but PCNX\'s component-list data did not confirm it is complete, so its coverage is unknown. Nothing was exported.', 502), { check_list: { declared: read.declared_count, settled: 0, polls: 0, paged: false, network: unknownDetail } });
        }
      } else {
        if (read.list_sha256 !== check.list_sha256 || read.labels[check.ordinal - 1] !== check.label) fail('CHECK_LIST_CHANGED', 'The check list is not the one that was listed at the start of this job. Nothing further was exported.', 409);
        await checkpoint(); await pickPinned(p, dd, check.label, rd, read);
      }
    }
    // Everything must still read back exactly as requested, and nothing may be open, before the report's own Process is clicked.
    if (!await rd(bound.evaluate(b => b.capture()))) throw reviewDate('ownership_changed');
    update('Verifying report parameters');
    await checkpoint();
    for (const [i, key] of [startKey, endKey].entries()) if (await rd((await box(dates[i], 0)).inputValue()) !== dateText(filters[key])) throw Object.assign(new ReportError('FILTER_MISMATCH', 'PCNX did not retain the requested dates.', 502), { mismatch: { field: key, expected: dateText(filters[key]), observed: null } });
    live = await reread(); // the whole approved form, again, immediately before submission
    await verifyProvider(p, rd, providerKind, live, exp, def);
    // Read back by group, so a list matched through a label variant or bound by proximity is checked the same way.
    const shown = name => rd(dropdownFor(p, live, exp, def, name).locator('.p-dropdown-label').innerText()).then(t => t.trim());
    for (const [name, value] of [def.choice && [def.choice.group, def.choice.value], def.mode && [def.mode.group, def.mode.value], def.per_check && !listOnly && [def.checks, check.label]].filter(Boolean)) if (await shown(name) !== value) fail('FILTER_MISMATCH', 'PCNX did not retain the selected report option.', 502);
    binding.push(...proximityGroups(live, exp)); labelledby.push(...proximityGroups(live, exp, 'aria_labelledby'));
    await checkpoint();
    if (listOnly) { result = { list }; return result; }
    if (!await rd(opened.process.isEnabled())) throw mismatch(def, 'Process is not enabled');
    const viewerMs = deps.viewerMs ?? 180000; // viewer-readiness bound (popup, viewer URL, export controls)
    const popup = p.waitForEvent('popup', { timeout: viewerMs });
    popup.catch(() => {});
    stage = 'process_click';
    update(`Running ${def.label}`);
    if (!task.live()) throw reviewDate('ownership_changed');
    uncertain = true;
    // On timeout/prompt the finally block closes the owned page before releasing the queue. Uncertain outcomes are distinct
    // from a definite pre-click refusal; the actual acknowledgement is retained even if a native prompt wins the race.
    const submission = bound.evaluate(b => b.submit()).then(value=>{processed=value;uncertain=false;return value;});
    await rd(Promise.race([submission, task.interrupted]));
    if (!processed) throw reviewDate('submission_refused');
    stage = 'wait_report_popup';
    // Throughout viewer/download handling, anything other than the single known completion is a review condition.
    // The missing-date detector is observation only and uses the unprefixed form ID.
    const rejectedSpec = { form_id: spec.form_id, start: `${def.dates[0]} date`, end: `${def.dates[1]} date` };
    let watching = true, monitorError, nativeDialogs = 0;
    const health = async () => {
      if (monitorError) throw monitorError;
      if (task.nativePrompt()) throw reviewDate('native_prompt');
      if (!task.live() || new URL(p.url()).origin !== origin || await rd(p.getByRole('button', { name: 'Login with Enterprise Credentials', exact: true }).isVisible())) fail('SIGN_IN_REQUIRED', 'PCNX authentication expired after Process. The owned billing page was closed; the export will not be repeated.', 409);
      // A completion modal can hide Logout from accessibility queries. Check its presence and the fixed provider banner,
      // not arbitrary body text returned to Node. Missing authentication is never inferred from a successful viewer alone.
      if (!await rd(p.getByRole('button', { name: 'Logout', exact: true, includeHidden: true }).count()) || !await rd(p.locator('body').evaluate(e => /AVPM\s*\|\s*DIVI\s*\|/.test(e.textContent)))) fail('SIGN_IN_REQUIRED', 'The owned billing page lost its authentication evidence after Process. The export will not be repeated.', 409);
      // A waiting overlay ('wait') is a reason to keep polling; the bounded waits below end it as processing_timeout.
      if (await verdict(true) === 'refuse') {
        if (await rd(rejectedReportDates(p, rejectedSpec))) throw reviewDate('date_entry_rejected');
        throw reviewDate('unknown_dialog');
      }
    };
    const watch = (async () => {
      while (watching) {
        await health();
        await sleepMs(250);
      }
    })();
    watch.catch(e => { monitorError = e; });
    stopWatch = () => { watching = false; };
    // Reads race the PCNX monitor; actions check it before and after and are awaited, never left clicking in the background.
    // A bounded wait that ends while the waiting overlay is still up is processing_timeout (nothing answered), not a plain timeout.
    const wait = (promise, ms = viewerMs) => makeRead({ ...clock, stepMs: ms })(Promise.race([promise, watch])).catch(e => { if (e?.name === 'TimeoutError' && waitStart !== null) throw processingTimeout(); throw e; });
    const act = async fn => { await health(); const value = await fn(); await health(); return value; };
    viewer = await wait(popup);
    viewer.on('dialog', () => { nativeDialogs++; monitorError = reviewDate('native_prompt'); });
    stage = 'wait_report_viewer';
    await wait(viewer.waitForURL(viewerUrl, { timeout: viewerMs, waitUntil: 'domcontentloaded' }));
    update('Waiting for report export controls');
    const frame = viewer.frameLocator('#Viewer');
    stage = 'wait_export_controls';
    await wait(frame.getByRole('button', { name: 'Export', exact: true }).waitFor({ state: 'visible', timeout: viewerMs }));
    const content = frame.frameLocator('iframe[id$="_iframe"]:visible');
    stage = 'verify_report_header';
    // The header is checked when the report prints a date range (the form's dates were already read back above). A header with two
    // dates that are not the requested ones stops the job; a header that is absent is recorded as not verified.
    let dateHeader = 'not_found';
    const heading = content.getByText(/Date\s*Range\s*:/i).first();
    if (await heading.waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false)) {
      const text = await rd(heading.innerText());
      if ((text.match(/\d{1,2}\/\d{1,2}\/\d{4}/g) || []).length >= 2) {
        if (!headerMatches(text, filters)) { console.error(JSON.stringify({ event: 'date_header_mismatch', characters: text.length })); fail('REPORT_MISMATCH', 'The report header did not confirm the requested date range.', 502); }
        dateHeader = 'confirmed';
      } else dateHeader = 'no_dates';
    }
    const empty = await rd(content.getByText('No Data Found for Selected Parameters', { exact: true }).count()) > 0;
    stage = 'report_export_options';
    update('Opening report export options');
    // 0.18.24 (live 0.18.23, job 30708e49: the options stalled past the fixed 15 s once and PCNX recovered on the retry): the Export
    // click and the format options wait share one bound, the remaining job time capped at exportOptionsMs (default 120 s). On a
    // failure here report_failure.export_options records, value-free, which control was awaited, both controls' count / visible /
    // enabled state, the elapsed and bound ms, and the dialogs seen (visible dialog-like elements in the viewer, native prompts).
    const optsStart = Date.now(), optsCap = deps.exportOptionsMs ?? 120000;
    const optsLeft = () => Math.max(1, Math.min(optsCap - (Date.now() - optsStart), clock.deadline - Date.now()));
    let awaited = 'export_click';
    try {
      await act(() => frame.getByRole('button', { name: 'Export', exact: true }).click({ timeout: optsLeft() }));
      awaited = 'format_options';
      await wait(frame.locator('#FormatOptions').waitFor({ state: 'visible', timeout: optsLeft() }), optsLeft());
    } catch (e) {
      primary = { ...primary, export_options: await exportOptionsState(viewer, frame, { awaited, elapsed_ms: Date.now() - optsStart, bound_ms: Math.min(optsCap, Math.max(0, clock.deadline - optsStart)), native_dialogs: nativeDialogs }).catch(() => ({ awaited, elapsed_ms: Date.now() - optsStart })) };
      throw e;
    }
    const texts = await rd(frame.locator('#FormatOptions option').evaluateAll(es => es.slice(0, 100).map(e => e.textContent)));
    const { offered, other } = offeredFormats(texts);
    const selected = chooseFormat(def, offered);
    if (!selected) fail('UNSUPPORTED_FORMAT', `The report viewer offers none of the approved export formats (${def.preferred.map(k => FORMAT_LABELS[k]).join(', ')}). Nothing was downloaded.`, 502);
    const label = normalize(FORMAT_LABELS[selected]);
    await act(() => frame.locator('#FormatOptions').selectOption({ index: texts.findIndex(t => normalize(t) === label) }));
    const selectedLabels = loc => rd(loc.evaluate(el => Array.from(el.selectedOptions).map(o => o.textContent.trim())));
    if (JSON.stringify((await selectedLabels(frame.locator('#FormatOptions'))).map(normalize)) !== JSON.stringify([label])) fail('FILTER_MISMATCH', 'The complete selected export format set could not be verified.', 502);
    update(`Configuring ${FORMAT_LABELS[selected]} export`);
    if (selected === 'xls' || selected === 'xlsx') {
      await frame.getByRole('checkbox', { name: EXCEL_SETTINGS.checkboxes[0], exact: true }).waitFor({ state: 'visible' });
      const widths = frame.getByRole('combobox').nth(1);
      if (await rd(widths.count()) !== 1) fail('FILTER_MISMATCH', 'The expected single-select Excel width control was not found.', 502);
      const width = await rd(widths.elementHandle());
      await act(() => width.selectOption({ label: EXCEL_SETTINGS.widths }));
      if (JSON.stringify(await selectedLabels(width)) !== JSON.stringify([EXCEL_SETTINGS.widths])) fail('FILTER_MISMATCH', 'The complete selected export settings could not be verified.', 502);
      for (const name of EXCEL_SETTINGS.checkboxes) await act(() => frame.getByRole('checkbox', { name, exact: true }).check());
    } else if (selected === 'csv') {
      await act(() => frame.locator('#Delimiter').fill('"'));
      await act(() => frame.locator('#Separator').fill(','));
      await act(() => frame.getByRole('radio', { name: 'Isolate Page/Report Sections', exact: true }).check());
      await act(() => frame.getByRole('radio', { name: 'Isolate Group Sections', exact: true }).check());
      await act(() => frame.getByRole('checkbox', { name: 'Preserve Date Formatting', exact: true }).check());
      await act(() => frame.getByRole('checkbox', { name: 'Preserve Number Formatting', exact: true }).uncheck());
    }
    download = watchDownload(context, 120000, viewer);
    update('Waiting for the report download');
    await act(() => frame.getByRole('button', { name: 'Ok', exact: true }).click());
    stage = 'wait_report_download';
    const dl = await wait(download.promise, 120000);
    update('Receiving report file');
    if (await wait(dl.failure(), STEP_MS)) fail('DOWNLOAD_FAILED', 'PCNX or Chrome blocked the download. Check the report window.', 502);
    await mkdir(r.dir, { recursive: true });
    stage = 'validate_report';
    const base = `${filters.report}_${filters.start_date}_${filters.end_date}_${id}${check === null ? '' : `_check${String(check.ordinal).padStart(2, '0')}`}`;
    partial = path.join(r.dir, `${base}.partial`);
    // saveAs is awaited to completion; a raced write must never recreate a .partial file after cleanup.
    const received = partial; partial = null;
    let data, format, fileProof;
    try { ({data,format,fileProof}=await receiveBillingFile(dl,received,selected,def,filters,check,health,r.dir,base)); }
    catch(e) { quarantined=e.quarantine??null;throw e; }
    const name = `${base}.${format}`, file = path.join(r.dir, name);
    await rename(received, file);
    const sha256 = createHash('sha256').update(data).digest('hex');
    const warnings = [];
    let pdfText = null;
    if (format === 'pdf') {
      try {
        const pages = await (deps.pdfText ?? pdfPageText)(file);
        const textName = `${name}.text.json`;
        await writeFile(path.join(r.dir, textName), JSON.stringify({ source: name, source_sha256: sha256, pages }, null, 2));
        pdfText = { name: textName, pages: pages.length };
      } catch { warnings.push('The PDF was saved, but its page text could not be extracted. Parse the PDF directly.'); }
    }
    // Metadata only: names this connector generated, counts, hashes, dates and constants. No page text, option text or file content.
    const entry = { name, format, selected_format: selected, bytes: data.length, sha256, ...fileProof, ...(check === null ? {} : { check_ordinal: check.ordinal }), ...(pdfText ? { pdf_text: pdfText } : {}), generated_at: new Date().toISOString() };
    result = { file: entry, empty, date_header: dateHeader, formats_offered: offered, warnings };
    await writeFile(`${file}.json`, JSON.stringify({ ...filters, report: filters.report, provider, source: def.label, date_basis: def.date_basis, ...(def.view ? { view: def.view } : {}), ...entry, ...(check === null ? {} : { check_list_sha256: check.list_sha256 }), empty, date_header: dateHeader, formats_offered: offered, formats_other_count: other, read_only: true }, null, 2));
    await health();
    // 0.18.15: success needs the page settled ('ok'). A waiting overlay is waited out within the viewer-readiness bound while the
    // monitor keeps running; at the bound the verified file stays partial evidence and the pass ends processing_timeout (no repeat).
    for (const until = Date.now() + (deps.finalWaitMs ?? viewerMs); ;) {
      const v = await verdict(true);
      if (v === 'ok') break;
      if (v === 'refuse') throw reviewDate('unknown_dialog');
      if (Date.now() >= until) throw processingTimeout();
      await sleepMs(250); await health();
    }
    return result;
  } catch (e) {
    await task.abort();
    hygiene = await discardOwnedForm(e).catch(() => 'not_discarded');
    review = true; e.review_required = true;
    if (result?.file) e.partial = { completed: [result.file] };
    primary = { ...primary, primary_stage: stage, interrupted_stage: interruptedStage, primary_code: reportCode(e instanceof ReportError ? e.code : e.name === 'TimeoutError' ? 'PCNX_TIMEOUT' : 'PCNX_ERROR'), ...(e.mismatch ? { mismatch: e.mismatch } : {}), ...(e.check_list ? { check_list: e.check_list } : {}), ...(e.picker ? { picker: e.picker } : {}), ...(e.provider ? { provider: e.provider } : {}) };
    // Classification only: sign-out removes the bound form, so ownership cannot gate detecting it. This never authorizes a click.
    if (processed && !task.nativePrompt() && await dialogState(p, rd, def.label).then(s => dialogsAllowed(s, false)).catch(() => false) && await rd(p.getByRole('button', { name: 'Login with Enterprise Credentials', exact: true }).isVisible()).catch(() => false)) {
      e = Object.assign(new ReportError('SIGN_IN_REQUIRED', 'PCNX needed sign-in after Process. The owned billing page was closed and the export will not be repeated.', 409), { review_required: true });
    }
    if (e instanceof ReportError) { e.report_failure = reportFailure(primary); throw flag(e); }
    if (e.name === 'TimeoutError') {
      console.error(JSON.stringify({ event: 'pcnx_timeout', report: def.id, download: e.download_diagnostics, report_failure: reportFailure(primary) }));
      throw flag(Object.assign(new ReportError('PCNX_TIMEOUT', 'PCNX did not finish a step in time. The owned billing page was closed without replay; review the failure before a new request.', 502), { report_failure: reportFailure(primary) }));
    }
    const kind = /strict mode violation/i.test(e.message) ? 'ambiguous_control' : /detached/i.test(e.message) ? 'detached_frame' : /closed/i.test(e.message) ? 'closed_page' : 'other';
    console.error(JSON.stringify({ event: 'export_error', report: def.id, type: e.name || 'Error', kind, stage }));
    throw flag(Object.assign(new ReportError('PCNX_ERROR', 'The PCNX export stopped. The owned billing page was closed without replay; review the failure before a new request.', 502), { report_failure: reportFailure(primary) }));
  } finally {
    net?.stop();
    stopWatch?.();
    track('ok');
    download?.dispose();
    if (partial) await dropFile(partial);
    try { await task.release(); }
    catch (e) { throw flag(Object.assign(e, { review_required: true, ...(result?.file ? { partial: { completed: [result.file] } } : {}) })); }
    finally { r.busy = false; }
  }
}

// 0.18.24: the value-free state of the report viewer's export controls after a failed export-options step: per control its
// count, visibility and enabled state; the visible dialog-like elements in the viewer page and its #Viewer frame. Reads are
// bounded (1 s each) and a closed viewer is reported as closed.
const VIEWER_DIALOGS = '[role="dialog"],[role="alertdialog"],dialog[open],.modal,.ui-dialog,.p-dialog';
async function exportOptionsState(viewer, frame, base) {
  const b = x => within(Promise.resolve(x), 1000), closed = !viewer || viewer.isClosed();
  const probe = async loc => {
    if (closed) return { count: null };
    try { const n = await b(loc.count()); if (n !== 1) return { count: Math.min(20, n) }; return { count: 1, visible: await b(loc.isVisible()).catch(() => null), enabled: await b(loc.isEnabled()).catch(() => null) }; } catch { return { count: null }; }
  };
  const seen = loc => (closed ? null : b(loc.evaluateAll(es => es.filter(e => !!e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden').length)).then(n => Math.min(20, n), () => null));
  return { ...base, viewer_closed: closed, export_button: await probe(frame.getByRole('button', { name: 'Export', exact: true })), format_options: await probe(frame.locator('#FormatOptions')),
    dialogs_seen: { viewer: await seen(viewer?.locator(VIEWER_DIALOGS)), frame: await seen(frame.locator(VIEWER_DIALOGS)) } };
}

// 0.18.22: the ZIP central directory of an XLSX: its end record, then every central entry; true when it names [Content_Types].xml,
// xl/workbook.xml and at least one xl/worksheets/*.xml, with every entry inside the buffer. Substrings alone never pass.
export function ooxmlContainer(data) {
  try {
    if (!Buffer.isBuffer(data) || data.length < 22 || data.readUInt32LE(0) !== 0x04034b50) return false;
    let eocd = -1;
    for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 65535); i--) if (data.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) return false;
    const count = data.readUInt16LE(eocd + 10), size = data.readUInt32LE(eocd + 12), start = data.readUInt32LE(eocd + 16);
    if (!count || count > 10000 || start + size > eocd) return false;
    const names = new Set();
    for (let k = 0, at = start; k < count; k++) {
      if (at + 46 > eocd || data.readUInt32LE(at) !== 0x02014b50) return false;
      const n = data.readUInt16LE(at + 28), x = data.readUInt16LE(at + 30), m = data.readUInt16LE(at + 32), local = data.readUInt32LE(at + 42);
      if (at + 46 + n + x + m > eocd || local + 30 > start || data.readUInt32LE(local) !== 0x04034b50) return false;
      names.add(data.subarray(at + 46, at + 46 + n).toString('utf8')); at += 46 + n + x + m;
    }
    return names.has('[Content_Types].xml') && names.has('xl/workbook.xml') && [...names].some(s => /^xl\/worksheets\/[^/]+\.xml$/i.test(s));
  } catch { return false; }
}

// 0.18.14 backfill (POST /api/reports/billing-capture {job_id}): captures the verified files a FAILED Check/EFT job lists in
// partial.completed, without re-exporting. Each file is re-hashed on disk against the recorded sha256 and its sidecar must show the
// same name, ordinal, report and hash with title, date range and check identity verified. All or nothing: any refused entry means no
// row is written. Rows already archived under the same id and hash are reported as already_captured. Ordinals and ids only.
export async function backfillCapture(store, dir, body) {
  if (!obj(body) || Object.keys(body).join() !== 'job_id' || typeof body.job_id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(body.job_id)) fail('INVALID_REQUEST', 'Supply exactly job_id, the failed Check/EFT job UUID.');
  const j = store.job(body.job_id), def = BILLING_EXPORTS[j?.filters?.report];
  if (!j || !def?.per_check) fail('NOT_FOUND', 'No saved Check/EFT job has this ID.', 404);
  if (j.state !== 'failed' || !Array.isArray(j.partial?.completed) || !j.partial.completed.length) fail('BILLING_CAPTURE_REFUSED', 'Only a failed Check/EFT job that lists verified completed files can be captured. Nothing was captured.', 409);
  // 0.18.15: every canonical field is checked before anything is written, and any difference refuses the whole request: the job's
  // own scope (report, dates, ALL programs), the listed count, distinct ordinals within it, the exact file name this job writes for
  // that ordinal, the bytes (hash, size, the format detected from the bytes, which must be one the report exports: XLSX for
  // Check/EFT), and the sidecar's report, dates, programs, provider, source, date basis, format and verification flags. A row that
  // already exists under the capture id must equal the proposed capture exactly (columns and serialized metadata).
  const files = [], refused = [], f0 = j.filters, n = j.partial.checks_listed, seenOrd = new Set(), seenName = new Set();
  const scopeOk = Array.isArray(f0.programs) && f0.programs.length === 1 && f0.programs[0] === 'ALL';
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_CHECKS_CEILING || !scopeOk) fail('BILLING_CAPTURE_REFUSED', 'The failed job does not record a valid listed check count and ALL-programs scope. Nothing was captured.', 409);
  const sameList = (a, b) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);
  // Workstream I (review item 2): every completed entry is processed (none is silently skipped); a list longer than the job's
  // listed count cannot be honest and refuses the whole request before anything is read.
  if (j.partial.completed.length > n) fail('BILLING_CAPTURE_REFUSED', 'The failed job lists more completed files than checks. Nothing was captured.', 409);
  for (const c of j.partial.completed) {
    const ord = Number.isSafeInteger(c?.check_ordinal) ? c.check_ordinal : null, no = reason => refused.push({ check_ordinal: ord, reason });
    if (ord === null || ord < 1 || ord > n || seenOrd.has(ord) || typeof c.name !== 'string' || seenName.has(c.name) || !/^[a-f0-9]{64}$/.test(c.sha256 ?? '')) { no('invalid_entry'); continue; }
    seenOrd.add(ord); seenName.add(c.name);
    let data, side;
    try { data = await readFile(path.join(dir, path.basename(c.name))); } catch { no('file_missing'); continue; }
    if (createHash('sha256').update(data).digest('hex') !== c.sha256) { no('sha256_mismatch'); continue; }
    const format = detectFormat(data), expected = `${f0.report}_${f0.start_date}_${f0.end_date}_${j.id}_check${String(ord).padStart(2, '0')}.${format}`;
    if (!def.preferred.includes(format) || c.name !== expected || (c.bytes !== undefined && c.bytes !== data.length)) { no('format_or_name_mismatch'); continue; }
    try { side = JSON.parse(await readFile(path.join(dir, `${c.name}.json`), 'utf8')); } catch { no('sidecar_missing'); continue; }
    if (!obj(side) || side.name !== c.name || side.sha256 !== c.sha256 || side.check_ordinal !== ord || side.bytes !== data.length || side.format !== format) { no('sidecar_mismatch'); continue; }
    if (side.report !== f0.report || side.start_date !== f0.start_date || side.end_date !== f0.end_date || !sameList(side.programs, ['ALL']) || side.provider !== provider || side.source !== def.label || side.date_basis !== def.date_basis) { no('scope_mismatch'); continue; }
    if (side.title_verified !== true || side.date_range_verified !== true || side.check_identity_verified !== true) { no('not_verified'); continue; }
    // 0.18.22 (Sol R2-5): the bytes themselves are verified again before anything is archived. An XLSX must be a real OOXML container
    // (its ZIP central directory lists [Content_Types].xml, xl/workbook.xml and a worksheet); title and dates are re-verified from the
    // bytes; and the identity proof must be bound to this file: the job's identity_digest (sha256 of the file's sha256 and the labelled
    // Check/EFT Number value, recorded when the export verified it) must equal the sidecar's and the digest re-derived from the bytes.
    if (format === 'xlsx' && !ooxmlContainer(data)) { no('container_invalid'); continue; }
    if (!/^[a-f0-9]{64}$/.test(c.identity_digest ?? '') || side.identity_digest !== c.identity_digest) { no('identity_unbound'); continue; }
    const again = await verifyFile(path.join(dir, path.basename(c.name)), format, def, f0, { bind: true }).catch(() => null);
    if (!again || again.identity_digest !== c.identity_digest) { no('reverify_failed'); continue; }
    files.push({ name: c.name, format, sha256: c.sha256, title_verified: true, date_range_verified: true, check_identity_verified: true, check_ordinal: ord, generated_at: side.generated_at });
  }
  const evidence = LIST_EVIDENCE.includes(j.partial.list_evidence) ? j.partial.list_evidence : null, unknownCoverage = j.partial.list_coverage === 'unknown';
  const bs = refused.length ? [] : files.map(f => store.billingRow(j, dir, f, { checkCount: n, dateBasis: def.date_basis, listEvidence: unknownCoverage ? null : evidence, listCoverage: unknownCoverage ? 'unknown' : null }));
  for (const b of bs) if (store.billingRowMatches(j, b) === false) refused.push({ check_ordinal: b.check_ordinal, reason: 'existing_capture_mismatch' });
  if (refused.length) throw Object.assign(new ReportError('BILLING_CAPTURE_REFUSED', 'A completed file could not be re-verified exactly. Nothing was captured.', 409), { refused });
  const byOrd = new Map(bs.map(b => [b.check_ordinal, b.id]));
  const { ids, inserted } = store.insertBillingRows(j, bs, () => {
    for (const c of j.partial.completed) if (byOrd.has(c.check_ordinal)) c.snapshot_id = byOrd.get(c.check_ordinal);
    j.partial.snapshot_ids = bs.map(b => b.id); store.save(j);
  });
  return { job_id: j.id, captured: bs.map(b => ({ check_ordinal: b.check_ordinal, snapshot_id: b.id, state: inserted.includes(b.id) ? 'captured' : 'already_captured' })), snapshot_ids: ids, list_coverage: unknownCoverage ? 'unknown' : evidence ? 'complete' : 'incomplete' };
}

// 0.18.18 Check/EFT label grammar. (0.18.15-0.18.17 took only the label's leading token; on the live picker, job daad9c4b, every
// label failed it: shapes numeric_suffix and mixed.) The label is read left to right into tokens:
//  - date:   M/D/YYYY or MM/DD/YYYY, not touching another letter, digit, '.' or '/';
//  - amount: '$' then digits (optionally with thousands commas and a decimal part), or bare digits with thousands commas and/or a
//            decimal point (1,234 / 1,234.56 / 25.00) that do not touch a letter, digit, '.', ',' or '/' on either side;
//  - word:   what lies between dates and amounts, split on whitespace and the separators en dash, em dash, | , ( ) : ; an ASCII '-'
//            is a separator only at a word's edges, so "EFT-77A" stays one word and "0012345-10/28/2026" is the word 0012345 and a date.
// A word of 1-40 letters, digits, '.', '_', '-', '/' or '#' (0.18.19: '/' and '#' added; the live labels, job 3e5e1cf9, are
// "<15 digits>/<15 digits><letter> - <MM/DD/YYYY>" and the placeholder "<word> <word>#<6 digits> - <date>") that starts with a letter or
// digit is an identifier-charset token; any other word is 'other' and is ignored. Dates and amounts are taken first, so a date is
// never an identifier. The candidates are the FIRST and the LAST identifier-charset token of the label: exactly one candidate (the
// label has exactly one such token) is the identifier; none is unparseable_label; two (e.g. "EFT 0012345 10/28/2026", or the live
// placeholder) is ambiguous_identifier, and that check never runs. There are no word lists or length heuristics. The identifier must
// also be unique (case-insensitive) across the listed labels as a whole identifier (0.18.20; a component of a composite <A>/<B> is
// identifying only when no other listed check has it, see identityKeys), and after export every "Check/EFT Number:" value of the file
// must be the whole identifier or, for <A>/<B>, exactly one identifying component (trimmed, whitespace-collapsed, case-insensitive,
// billing_file.py; the SAPC Check/EFT rule): that file equality is the identity proof; the grammar only chooses which token to prove.
const LABEL_VALUE = /(?<![\w./])\d{1,2}\/\d{1,2}\/\d{4}(?![\w/])|\$\s?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?!\w)|(?<![\w.,$/])(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+\.\d+)(?![\w./]|,\d)/g;
const ID_CHARSET = /^[A-Za-z0-9][A-Za-z0-9._\-/#]{0,39}$/;
// The normalized keys an identifier can be proved by: the whole, and for a composite <A>/<B> (exactly one '/') each component.
export const identityKeys = id => { if (!id) return []; const k = String(id).replace(/\s+/g, ' ').trim().toLowerCase(), m = /^([^/]+)\/([^/]+)$/.exec(k); return m && m[1].trim() && m[2].trim() ? [k, m[1].trim(), m[2].trim()] : [k]; };
export function labelTokens(label) {
  const s = String(label ?? ''), out = [];
  const words = gap => { for (const w of gap.split(/[\s\u2013\u2014|,():]+/)) { const t = w.replace(/^-+|-+$/g, ''); if (t) out.push({ kind: ID_CHARSET.test(t) ? 'id' : 'other', t }); } };
  let at = 0;
  for (const m of s.matchAll(LABEL_VALUE)) { words(s.slice(at, m.index)); out.push({ kind: m[0].includes('/') ? 'date' : 'amount', t: m[0] }); at = m.index + m[0].length; }
  words(s.slice(at));
  return out;
}
// { id, reason, token_count }: id is the identifier or null; reason is null, 'unparseable_label' or 'ambiguous_identifier'.
export function checkLabel(label) {
  const tokens = labelTokens(label), ids = tokens.filter(x => x.kind === 'id');
  const candidates = ids.length ? [...new Set([ids[0], ids.at(-1)])] : [];
  return { id: candidates.length === 1 ? candidates[0].t : null, reason: !candidates.length ? 'unparseable_label' : candidates.length > 1 ? 'ambiguous_identifier' : null, token_count: tokens.length };
}
export const checkId = label => checkLabel(label).id;
// 0.18.22: a known placeholder / empty-selection label: labelShape placeholder_word or blank, or one of those words alone inside
// punctuation ("-- Select --", "(none)", "N/A"). Such a check is needs_review / placeholder_label before any Process.
export const placeholderLabel = label => ['placeholder_word', 'blank'].includes(labelShape(label)) || /^[\s\-\u2013\u2014_*().\[\]<>]*(select|choose|none|n\/?a|null|blank|all|empty)[\s\-\u2013\u2014_*().\[\]<>]*$/i.test(String(label ?? ''));
// 0.18.18: a label's structure only: every letter becomes A, every digit 9, whitespace collapses, ASCII punctuation is kept and any
// other character becomes '?'; at most 60 characters. No identifier, date or amount survives it.
export const labelTemplate = label => String(label ?? '').replace(/\p{L}/gu, 'A').replace(/\p{N}/gu, '9').replace(/\s+/g, ' ').trim().replace(/[^A9 \x21-\x2F\x3A-\x40\x5B-\x60\x7B-\x7E]/g, '?').slice(0, 60);
// 0.18.14: the shape of a picker label as a fixed enum (the label itself is never stored).
export const labelShape = label => { const s = String(label ?? '').trim();
  return !s ? 'blank' : /^\d+$/.test(s) ? 'numeric' : /^\d+\D/.test(s) ? 'numeric_suffix' : /^(select|none|n\/?a|null|blank|all|empty)$/i.test(s) ? 'placeholder_word' : /^[A-Za-z]+$/.test(s) ? 'alpha' : 'mixed'; };
// 0.18.32 (Sol R4 message boundary): every terminal Check/EFT failure states its list coverage. A failure that has not stated it (it
// happened before the list was proven, e.g. CHECK_LIST_INCOMPLETE at the listing) is ' Check-list coverage: UNKNOWN.', never
// attributed to accept_unknown_coverage; the per-check loop states complete or the accept_unknown_coverage UNKNOWN itself.
export async function exportBilling(r, filters, id, update = () => {}, deps = {}) {
  try { return await exportBillingRun(r, filters, id, update, deps); }
  catch (e) { if (BILLING_EXPORTS[filters?.report]?.per_check && e && typeof e === 'object' && typeof e.message === 'string' && !['BUSY', 'INVALID_REQUEST'].includes(e.code) && !e.message.includes('Check-list coverage:')) e.message += ' Check-list coverage: UNKNOWN.'; throw e; }
}
async function exportBillingRun(r, filters, id, update = () => {}, deps = {}) {
  // A stored job is validated again; only the "not in the future" rule is skipped, because a queued job may run on a later day.
  const req = billingFilters({ report: filters?.report, start_date: filters?.start_date, end_date: filters?.end_date }, '9999-12-31');
  const def = BILLING_EXPORTS[req.report], started = Date.now(), budget = deps.budgetMs ?? JOB_BUDGET_MS;
  const clock = { deadline: started + budget, stepMs: deps.stepMs ?? STEP_MS, hard: true };
  // The queue's exclusive slot spans the whole job; each pass holds runner.busy only while its owned page is open.
  if (r.busy) fail('BUSY', 'An export is already running.', 409);
  const limits = jobCheckLimits(deps.checkGroups); // workstream I: max_checks per job and group_size (billing-check-groups.mjs)
  deps = { ...deps, maxChecks: limits.max_checks, binding: [], labelledby: [], diagnoseDialogs: filters?.diagnose_dialogs === true, acceptUnknownCoverage: deps.acceptUnknownCoverage === true || filters?.accept_unknown_coverage === true, diagnoseListSource: deps.diagnoseListSource === true || filters?.diagnose_list_source === true, waiting: { seen: false, ms: 0 } }; // group names bound by label proximity / aria-labelledby in any pass (telemetry)
  const files = [], warnings = [], offered = new Set(), headers = new Set();
  let checks = null;
  const take = out => { files.push({ ...out.file, empty: out.empty }); for (const f of out.formats_offered) offered.add(f); headers.add(out.date_header); warnings.push(...out.warnings); };
  if (def.per_check) {
    // One pass lists the checks; then each check is exported on its own pass from Home, so a failure never leaves a half-filled form.
    // A failure after some checks were exported ends the job and records which were completed (ordinals, names, hashes only).
    const listing = (await cycle(r, def, req, id, update, { listOnly: true }, deps, clock)).list, n = listing.labels.length;
    const unknown = listing.list_coverage === 'unknown' && deps.acceptUnknownCoverage === true;
    if (!unknown && !LIST_EVIDENCE.includes(listing.list_evidence)) fail('CHECK_LIST_INCOMPLETE', 'The check list has no positive completeness evidence. Nothing was exported.', 502);
    if (unknown) warnings.push('The check list could not be proven complete (no authoritative total). The exports ran because accept_unknown_coverage was set; list coverage is UNKNOWN, not complete.');
    checks = { listed: n, declared_count: listing.declared_count, skipped_denied: listing.skipped_denied, list_sha256: listing.list_sha256, list_completeness: listing.completeness, list_evidence: listing.list_evidence, ...(listing.list_evidence_detail ? { list_evidence_detail: listEvidenceDetail(listing.list_evidence_detail) } : {}), ...(listing.list_source ? { list_source: listSourceShape(listing.list_source) } : {}), list_coverage: unknown ? 'unknown' : 'complete' };
    // 0.18.27 (Sol R3-7): every final message of this job states the list coverage, complete or UNKNOWN.
    const coverageNote = unknown ? ' Check-list coverage: UNKNOWN (accept_unknown_coverage): the check list was not proven complete.' : ' Check-list coverage: complete.';
    const covered = e => { if (e && typeof e === 'object' && typeof e.message === 'string' && !e.message.includes('Check-list coverage:')) e.message += coverageNote; return e; };
    // 0.18.17 test observation only (the queue never passes it): a copy of the listing summary once the listing pass has released its
    // page and before any check pass; a throw here ends the job with nothing processed.
    if (deps.onListing) deps.onListing(JSON.parse(JSON.stringify(checks)));
    // 0.18.14: each verified file is captured (deps.capture: one batches row and its outbox entry) before the next check, so a later
    // failure keeps it. 0.18.15: every listed check gets one truthful outcome (checks.outcomes / partial.outcomes, ordinals and enums
    // only): captured (or verified when its capture is deferred), empty (EMPTY_CHECK_REPORT, quarantined), needs_review or
    // not_attempted. A check whose label does not parse with the Check/EFT grammar (checkId), or whose identifier is not unique in the
    // list, is needs_review without a pass; a file that fails verification (REPORT_MISMATCH) is quarantined as that check's
    // needs_review and the other checks continue. Any needs_review ends the job REPORT_MISMATCH with review, never as a success.
    const empties = [], outcomes = listing.labels.map((_, i) => ({ check_ordinal: i + 1, outcome: 'not_attempted' }));
    // 0.18.18: outcomes for needs_review and empty checks carry the label's structure only (label_template, token_count).
    const parsed = listing.labels.map(checkLabel), ids = parsed.map(x => x.id);
    // 0.18.20 (live 0.18.19, job 8caa78e7: every real check shared one component, so the 0.18.19 per-component rule held all ten):
    // uniqueness is required for the WHOLE identifier only (a duplicate is ambiguous_identifier / duplicate_identifier). A component
    // of a composite <A>/<B> is identifying only if no other listed check has it as its whole or as a component; a shared component
    // never makes the label ambiguous, it just cannot prove identity (billing_file.py rejects it as shared_component).
    const keys = ids.map(identityKeys), wholeDup = i => ids.some((x, j) => j !== i && x && keys[j][0] === keys[i][0]);
    const sharedParts = i => ['a', 'b'].filter((_, p) => keys[i][p + 1] !== undefined && keys.some((other, j) => j !== i && other.includes(keys[i][p + 1])));
    // Counts only (no values): the sharing pattern of the listed identifiers (partial.components / checks.components).
    const distinct = sel => new Set(keys.map(sel).filter(x => x !== undefined)).size;
    const components = { listed: n, distinct_whole: distinct(k => k[0]), distinct_a: distinct(k => k[1]), distinct_b: distinct(k => k[2]) };
    checks.components = components;
    const shape = i => ({ label_shape: labelShape(listing.labels[i]), label_template: labelTemplate(listing.labels[i]), token_count: parsed[i].token_count });
    const done = () => files.map(f => ({ check_ordinal: f.check_ordinal, name: f.name, bytes: f.bytes, sha256: f.sha256, ...(f.identity_digest ? { identity_digest: f.identity_digest } : {}), ...(f.snapshot_id ? { snapshot_id: f.snapshot_id } : {}) }));
    // Workstream I: consecutive check groups (billing-check-groups.mjs). One group (n <= group_size) is exactly the old job: no group
    // fields, messages or budget changes. Several groups: each group after the first gets a fresh JOB_BUDGET_MS from its first check,
    // the partial carries groups {size, count, completed, failed_group, failed_range} and a stop names its group.
    const size = limits.group_size, groups = checkGroups(n, size), multi = groups.length > 1;
    const gp = failedOrdinal => multi ? { groups: groupsPartial(n, size, failedOrdinal) } : {};
    const grouped = (e, failedOrdinal) => { if (multi && e && typeof e === 'object' && typeof e.message === 'string') e.message += groupStopNote(groupsPartial(n, size, failedOrdinal)); return e; };
    // at: the ordinal whose group stopped the job (the failed check, or the next check when the budget ran out before it).
    const partial = (failedOrdinal, at = failedOrdinal) => ({ report: def.id, checks_listed: n, list_evidence: listing.list_evidence, list_coverage: checks.list_coverage, components: { ...components }, completed: done(), empty: [...empties], outcomes: outcomes.map(o => ({ ...o })), snapshot_ids: files.map(f => f.snapshot_id).filter(Boolean), failed_check_ordinal: failedOrdinal, not_attempted: outcomes.filter(o => o.outcome === 'not_attempted').length, ...gp(at) }); // workstream I: the failed check is already 'failed' when this runs, so it is not subtracted again (was off by one)
    if (multi) checks.groups = { size, count: groups.length };
    // Review item 1: one absolute deadline for the whole job (started + ceil(max_checks / 25) x budget), whatever the group size; a
    // group's fresh budget never reaches past it. deps.now / deps.beforeCheck are test-only (the queue never passes them): a skewed
    // clock for these loop-level checks, and a hook run at the top of each check's iteration.
    const now = typeof deps.now === 'function' ? deps.now : Date.now, jobEnd = jobDeadline(started, limits.max_checks, budget);
    for (const [i, label] of listing.labels.entries()) {
      if (deps.beforeCheck) await deps.beforeCheck(i + 1);
      const g = groups[Math.floor(i / size)];
      if (multi && i + 1 === g.from && g.group > 1) { clock.deadline = groupDeadline(now(), budget, jobEnd); update(`Starting check group ${g.group} of ${g.of} (checks ${g.from}-${g.to})`); }
      if (now() > clock.deadline) { const scope = multi && clock.deadline === jobEnd ? 'job' : 'group';
        throw covered(grouped(Object.assign(new ReportError('JOB_TIME_BUDGET', `This export used its ${scope === 'job' ? 'overall job time limit' : 'time budget'} before every check was exported. The completed checks are listed; request the rest with a narrower date range.`, 504), { partial: { ...partial(0, i + 1), ...(multi ? { time_limit: scope } : {}) }, process_started: files.length > 0, review_required: outcomes.some(o => o.outcome === 'needs_review') }), i + 1)); }
      const cid = ids[i];
      // 0.18.22 (Sol R2-6): a placeholder or empty-selection label never reaches Process, whatever the grammar says.
      if (placeholderLabel(label)) { outcomes[i] = { check_ordinal: i + 1, outcome: 'needs_review', reason: 'placeholder_label', ...shape(i) }; continue; }
      if (!cid || wholeDup(i)) { outcomes[i] = { check_ordinal: i + 1, outcome: 'needs_review', reason: cid ? 'ambiguous_identifier' : parsed[i].reason, ...(cid ? { ambiguity_kind: 'duplicate_identifier' } : parsed[i].reason === 'ambiguous_identifier' ? { ambiguity_kind: 'two_candidates' } : {}), ...shape(i) }; continue; }
      update(`Exporting check ${i + 1} of ${n}${multi ? ` (group ${g.group} of ${g.of})` : ''}`);
      clock.hard = true;
      try { take(await cycle(r, def, req, id, update, { check: { ordinal: i + 1, label, id: cid, shared: sharedParts(i), list_sha256: listing.list_sha256 } }, deps, clock)); }
      catch (e) {
        if (e?.code === 'EMPTY_CHECK_REPORT') { empties.push({ check_ordinal: i + 1, label_shape: labelShape(label) }); outcomes[i] = { check_ordinal: i + 1, outcome: 'empty', ...shape(i) }; continue; }
        if (e?.code === 'REPORT_MISMATCH' && e.quarantine) { outcomes[i] = { check_ordinal: i + 1, outcome: 'needs_review', reason: 'report_mismatch', ...shape(i), ...(e.identity ? { identifier_template: labelTemplate(cid), ...e.identity } : {}) }; continue; }
        outcomes[i] = { check_ordinal: i + 1, outcome: 'failed', code: reportCode(e?.code) };
        e.partial = { ...partial(i + 1), ...(e.partial?.completed?.length ? { completed: [...done(), ...e.partial.completed] } : {}) }; e.process_started ||= files.length > 0 || empties.length > 0 || outcomes.some(o => o.reason === 'report_mismatch'); throw covered(grouped(e, i + 1));
      }
      const f = files.at(-1);
      outcomes[i] = { check_ordinal: i + 1, outcome: 'verified' };
      if (deps.capture) try { f.snapshot_id = deps.capture({ ...f, check_identity_verified: true }, { checkCount: n, dateBasis: def.date_basis, listEvidence: unknown ? null : listing.list_evidence, listCoverage: unknown ? 'unknown' : null }); outcomes[i] = { check_ordinal: i + 1, outcome: 'captured', snapshot_id: f.snapshot_id }; } catch { warnings.push(`Check ${i + 1} was verified, but its archive capture could not be recorded now; it is retried when the job completes.`); }
    }
    checks.exported = files.length; checks.not_attempted = outcomes.filter(o => o.outcome === 'not_attempted').length; checks.empty = empties; checks.outcomes = outcomes;
    const review = outcomes.filter(o => o.outcome === 'needs_review');
    // 0.18.19: the message tells label-only review (a label not tied to one identifier, e.g. a placeholder entry: never run) apart from a
    // file that failed identity after Process; partial.review_counts holds the same counts.
    const labelReview = review.filter(o => o.reason !== 'report_mismatch').length, fileReview = review.length - labelReview, s = (k, one, many) => k === 1 ? one : many;
    const reviewMessage = `Exported and verified ${files.length} of ${n} listed checks${empties.length ? `; ${empties.length} returned an empty report` : ''}.`
      + (labelReview ? ` ${labelReview} check ${s(labelReview, 'label', 'labels')} could not be tied to one identifier (ambiguous, unparseable or a placeholder entry), so ${s(labelReview, 'it was', 'they were')} not run.` : '')
      + (fileReview ? ` ${fileReview} exported ${s(fileReview, 'file', 'files')} did not verify the check identity and ${s(fileReview, 'was', 'were')} quarantined.` : '')
      + ' The verified checks are kept and captured; review is required and nothing is repeated.';
    if (review.length) throw covered(Object.assign(new ReportError('REPORT_MISMATCH', reviewMessage, 502), { partial: { ...partial(0), review_counts: { exported: files.length, empty: empties.length, label_not_run: labelReview, file_mismatch: fileReview }, ...(checks?.list_evidence_detail ? { list_evidence_detail: checks.list_evidence_detail } : {}), ...(checks?.list_source ? { list_source: checks.list_source } : {}) }, review_required: true, process_started: files.length > 0 || empties.length > 0 || review.some(o => o.reason === 'report_mismatch') }));
    if (files.length + empties.length !== n || files.length + empties.length + listing.skipped_denied !== listing.declared_count) throw covered(Object.assign(new ReportError('CHECK_LIST_INCOMPLETE', 'Exported checks do not match the declared complete list. Completed files are retained; request review before another export.', 502), { partial: partial(0), review_required: true, process_started: files.length > 0 }));
  } else take(await cycle(r, def, req, id, update, {}, deps, clock));
  const formats = [...new Set(files.map(f => f.format))];
  return {
    report: def.id, form: def.label, provider, request: { start_date: req.start_date, end_date: req.end_date, ...(def.view ? { view: def.view } : {}) }, date_basis: def.date_basis,
    files, file_count: files.length, ...(files.length === 1 ? { name: files[0].name } : {}), bytes: files.reduce((n, f) => n + f.bytes, 0),
    format: formats.length === 1 ? formats[0] : formats.length ? 'mixed' : null, formats_offered: [...offered], date_header: [...headers],
    ...(checks ? { checks } : {}), empty: files.every(f => f.empty), warnings,
    ...(deps.binding.length ? { binding: 'proximity', proximity_groups: [...new Set(deps.binding)] } : {}),
    ...(deps.labelledby.length ? { labelledby_groups: [...new Set(deps.labelledby)] } : {}),
    session: 'shared', read_only: true, exported: files.length > 0, generated_at: new Date().toISOString()
  };
}

// Shared-session readiness probe: the same acquisition as an export, then a clean-Home check of the owned page and its release.
// No report is opened, nothing is typed, no credential or MFA input is entered. Telemetry is fixed enums and counts only.
export async function probeBillingAuth(r, filters, id, update = () => {}) {
  if (filters?.report !== 'billing-auth-probe') fail('INVALID_REQUEST', 'Expected billing-auth-probe.');
  const trace = authTrace(v => { r.billingAuthTelemetry = v; update('Verifying the shared PCNX session', { auth: v }); });
  trace.emit('started', { session: 'shared' });
  let task, owned = false;
  try {
    task = await sharedPage(r, update);
    r.busy = owned = true;
    const p = task.page, d = r.taskAuthDiagnostics || {};
    trace.emit('state_restored', { enterprise_clicks: d.enterprise_actions || 0, provider_actions: d.provider_actions || 0, popup_count: d.owned_popups || 0 });
    const home = task.live() && p.url() === `${origin}/#/home` && await r.isAuthenticated(p) && await p.getByRole('textbox', { name: 'What can I help you find?', exact: true }).isVisible()
      && !await p.locator(DIALOG_SELECTOR).count() && !await p.locator('[id^="nxSubmitButton_"]:visible').count() && !await p.getByRole('button', { name: 'Discard', exact: true }).isVisible();
    if (!home) throw Object.assign(new ReportError('BILLING_HOME_REVIEW_REQUIRED', 'The owned page did not open at a clean authenticated PCNX Home. Nothing was dismissed or submitted; it was closed and review is required.', 409), { review_required: true });
    trace.emit('home_verified', { home_verified: true, reason: 'authenticated' });
    const t = task; task = null; await t.release();
    trace.emit('teardown_verified');
    return { auth_probe: true, session: 'shared', home_verified: true, teardown_verified: true, exported: false, auth: authTelemetry(trace.data) };
  } catch (e) {
    trace.emit('failed', { reason: e.code === 'BILLING_HOME_REVIEW_REQUIRED' ? 'home_review' : 'stopped' });
    e.auth_telemetry = authTelemetry(trace.data);
    throw e;
  } finally { try { await task?.release(); } finally { if (owned) r.busy = false; } }
}
