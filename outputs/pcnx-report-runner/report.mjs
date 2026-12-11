import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { open, readFile, writeFile, mkdir, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { prepareAuth, autoSignIn, bootstrapTaskSession, settleOpeningOverlay } from './auth.mjs';
import { localVault } from './vault.mjs';
import { reportById, reports } from './catalog.mjs';
import { todayPacific } from './catalog-plans-drafts.mjs';
import { pinFormId, scopeField } from './report-plans-drafts.mjs';
import { inspectCsv, dateScope } from './csv.mjs';
import { watchDownload, REPORT_VIEWER_BINDING, REPORT_DOWNLOAD_BINDING } from './download.mjs';
import {captureSession,installSessionStorage,sessionState,sessionStorage} from './session.mjs';
import {reportCode,reportFailure,reportSurface} from './report-diagnostics.mjs';
import {reportDateConfirmation,waitReportPopup} from './report-date-confirmation.mjs';
import {enterReportDates,verifyReportDates,checkRejectedReportDates} from './report-dates.mjs';
import {loginTransition} from './login-transition.mjs';
import {returnOwnedPrintout} from './printout-return.mjs';
import {reloadLockedHome,lockedHome} from './idle-session.mjs';
import {gatedBootstrap,routingAttempt,guardFor,isRefusal,noteRoutingFailure,routingFailure} from './auto-reconnect.mjs';
import {readCatalogHeader,readControlDefaults,dateShapes,headerVerdict} from './report-header.mjs'; // workstream J
import {withTitleOverride} from './report-title-overrides.mjs'; // workstream J
import {runStarted,viewerWaitState} from './report-viewer-wait.mjs'; // workstream J: blank-viewer diagnosis
import {isBlankProgramRequest,BLANK_PROGRAMS,blankProgramSelection} from './program-scope.mjs';
import {switchEvidenceOn,recordSwitchEvidence,homeTeardownFacts} from './switch-evidence.mjs';
// 0.18.45: tags a main-window surface met before a job opened anything (hold-policy.mjs uses the same codes).
const mainSurface=e=>{if(e&&typeof e==='object'&&['UNEXPECTED_OPEN_FORM','WORKER_REVIEW_REQUIRED','REPORT_DATE_REVIEW_REQUIRED'].includes(e.code))e.main_surface=true;return e;};

export const origin = 'https://lasapcpcnx.netsmartcloud.com';
export const launchRunnerBrowser = (runner, pw, options) => runner.simulator
  ? runner.simulator.launchBrowser(pw, options) : pw.chromium.launch(options);
export const newRunnerContext = (runner, browser, options) => runner.simulator
  ? runner.simulator.newContext(browser, options) : browser.newContext(options);
// Any visible dialog, modal or overlay on a PCNX page.
export const DIALOG_SELECTOR = '[role="dialog"]:visible,[role="alertdialog"]:visible,dialog[open],.p-dialog:visible,.p-dialog-mask:visible,.p-confirm-dialog:visible,.modal.show:visible';
export const provider = 'DIVINE HEALTHCARE SERVICES, INC.';
export const programs = [
  'DIVI 1200 Walnut Ave', 'DIVI 17303 Bixby Ave', 'DIVI 2211 Cherry Ave',
  'DIVI 2225 Cherry Ave', 'DIVI 2824 W. 108th St', 'DIVI 315 E. 109th St',
  'DIVI 317 E. 109th St', 'DIVI 3940 W. 60th St', 'DIVI 405 West Manchester Blvd, Ste A+4',
  'DIVI 4459 Pepperwood Ave', 'DIVI 4793 E. Pacific Coast Highway',
  'DIVI 645 Sunrise Blvd', 'DIVI 647 Sunrise Blvd', 'DIVI 842 E. Silva St'
];
export class ReportError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}
const fail = (code, message, status) => { throw new ReportError(code, message, status); };
export function validate(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail('INVALID_REQUEST', 'Send a JSON object.');
  const keys = ['report', 'start_date', 'end_date', 'programs', 'format', 'date_basis'];
  if (Object.keys(v).some(k => !keys.includes(k))) fail('INVALID_REQUEST', 'An unsupported filter was supplied.');
  const spec = reportById(v.report);
  if (!spec) fail('UNSUPPORTED_REPORT', 'Choose a report returned by /api/reports.');
  // Dec 3 2026 (DEFECT-REPORT-01): only a string that is an own basis id; Object.hasOwn alone accepted ['next-update'] (coerced).
  if (spec.date_bases ? !(typeof v.date_basis === 'string' && Object.hasOwn(spec.date_bases, v.date_basis)) : v.date_basis !== undefined)
    fail('INVALID_DATE_BASIS', spec.date_bases ? `Choose ${Object.keys(spec.date_bases).join(', ')}.` : 'This report has a fixed date basis; omit date_basis.');
  for (const k of ['start_date', 'end_date']) {
    const d = v[k];
    if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d) || !Number.isFinite(Date.parse(d)) || new Date(d).toISOString().slice(0, 10) !== d)
      fail('INVALID_DATE', 'Use valid dates in YYYY-MM-DD format.');
  }
  if (v.start_date > v.end_date) fail('INVALID_RANGE', 'Start date must be on or before end date.');
  if (spec.end === null && v.end_date > todayPacific()) fail('INVALID_DATE', 'This report has no end-date parameter; end_date is the as-of export date and cannot be in the future.');
  if (spec.end_max_today && v.end_date > todayPacific()) fail('INVALID_DATE', 'This report shows current document state; end_date cannot be in the future.');
  if ((Date.parse(v.end_date) - Date.parse(v.start_date)) / 86400000 >= spec.max_days)
    fail('RANGE_TOO_LARGE', `This report supports at most ${spec.max_days} inclusive days per request.`);
  if (!Array.isArray(v.programs) || !v.programs.length || v.programs.length > programs.length || new Set(v.programs).size !== v.programs.length)
    fail('INVALID_PROGRAMS', 'Select ALL or one or more distinct program names.');
  if (!isBlankProgramRequest(v.report, v.programs) && (v.programs.includes('ALL') ? v.programs.length !== 1 : v.programs.some(p => !programs.includes(p)))) // L: ['BLANK'] (program-scope.mjs)
    fail('INVALID_PROGRAMS', 'Use ALL by itself, or exact program names returned by /api/reports.');
  if (spec.agency_wide && (v.programs.length !== 1 || v.programs[0] !== 'ALL')) fail('INVALID_PROGRAMS', 'This report is agency-wide; use ALL.');
  const format = v.format ?? 'csv';
  if (!spec.formats.includes(format)) fail('UNSUPPORTED_FORMAT', 'Choose CSV or XLSX.');
  return { report: v.report, start_date: v.start_date, end_date: v.end_date, programs: [...v.programs], format, ...(spec.date_bases ? { date_basis: v.date_basis } : {}) };
}
export const dateText = d => `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}`;
// Dec 3 2026 (DEFECT-REPORT-02..05): the decision is report-header.mjs headerVerdict (today's rule plus refusal on a recognised
// contradiction: another labelled range, another selected basis, another report's title, a named patient; HEADER_RULES switches).
export function headerMatches(header, v) {
  return headerVerdict(header, v, reportById(v.report)).ok;
}
export function selectedMatches(actual, expected) {
  return actual.length === expected.length && expected.every(p => actual.includes(p));
}
// Dec 3 2026 (DEFECT-REPORT-08): an XLSX download is a workbook only when it is a real ZIP whose central directory lists both parts.
// Pure: bytes in, { ok, reason } out; reason is 'workbook', 'not_pk' (does not start with "PK", as before), 'no_end_record' (no
// end-of-central-directory record in the last 64 KiB + 22 bytes), 'no_directory' (no end record leads to a readable directory)
// or 'parts_missing' (a directory was read and lacks a part). Every end record found is tried, last first. ZIP64 end records, an
// archive comment, bytes before the first local header or after the end record, and data descriptors are accepted; local headers
// and part contents are not read.
export const WORKBOOK_PARTS = Object.freeze(['[Content_Types].xml', 'xl/workbook.xml']);
const ZIP_TAIL_BYTES = 22 + 0xffff + 20;
const ZIP_READ_BYTES = 64 * 1024;
const HASH_READ_BYTES = 1024 * 1024;
function* zipDirectoryParts(tail, tailOffset, i) {
  let size = tail.readUInt32LE(i + 12), offset = tail.readUInt32LE(i + 16), end = tailOffset + i;
  const loc = end - 20;
  if (i >= 20 && tail.readUInt32LE(i - 20) === 0x07064b50) {
    const declared = Number(tail.readBigUInt64LE(i - 12));
    for (const at of [loc - 56, declared]) {
      if (!Number.isSafeInteger(at) || at < 0 || at + 56 > loc) continue;
      const record = yield [at, 56];
      if (record.readUInt32LE(0) !== 0x06064b50) continue;
      size = Number(record.readBigUInt64LE(40)); offset = Number(record.readBigUInt64LE(48)); end = at;
      break;
    }
  }
  // The directory ends where the end record starts; its stated offset is off by any bytes placed before the archive.
  for (const start of [end - size, offset]) {
    if (!Number.isSafeInteger(start) || start < 0 || start + 46 > end) continue;
    let readable = false, contentTypes = false, workbook = false;
    for (let at = start; at + 46 <= end;) {
      const header = yield [at, 46];
      if (header.readUInt32LE(0) !== 0x02014b50) break;
      const n = header.readUInt16LE(28), next = at + 46 + n + header.readUInt16LE(30) + header.readUInt16LE(32);
      if (next > end) break;
      readable = true;
      if (n === WORKBOOK_PARTS[0].length || n === WORKBOOK_PARTS[1].length) {
        const name = (yield [at + 46, n]).toString('latin1');
        contentTypes ||= name === WORKBOOK_PARTS[0];
        workbook ||= name === WORKBOOK_PARTS[1];
        if (contentTypes && workbook) return true;
      }
      at = next;
    }
    if (readable) return false;
  }
  return null;
}
function* workbookMetadata(size) {
  if (size < 2 || (yield [0, 2]).readUInt16LE(0) !== 0x4b50) return { ok: false, reason: 'not_pk' };
  const tailOffset = Math.max(0, size - ZIP_TAIL_BYTES);
  const tail = yield [tailOffset, size - tailOffset];
  let reason = 'no_end_record';
  for (let i = tail.length - 22; i >= Math.max(0, tail.length - 22 - 0xffff); i--) {
    if (tail.readUInt32LE(i) !== 0x06054b50) continue;
    const parts = yield* zipDirectoryParts(tail, tailOffset, i);
    if (parts) return { ok: true, reason: 'workbook' };
    if (parts === false) reason = 'parts_missing';
    else if (reason === 'no_end_record') reason = 'no_directory';
  }
  return { ok: false, reason };
}
export function workbookVerdict(bytes) {
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const metadata = workbookMetadata(b.length);
  let result = metadata.next();
  while (!result.done) {
    const [at, length] = result.value;
    result = metadata.next(b.subarray(at, at + length));
  }
  return result.value;
}
const invalidWorkbook = () => fail('INVALID_DOWNLOAD', 'The download is not an Excel workbook. It may be an error or login page.', 502);
async function readExportBytes(file, buffer, length, position) {
  for (let offset = 0; offset < length;) {
    const { bytesRead } = await file.read(buffer, offset, length - offset, position + offset);
    if (!bytesRead) invalidWorkbook();
    offset += bytesRead;
  }
}
async function fileWorkbookVerdict(file, size, first) {
  const metadata = workbookMetadata(size);
  let result = metadata.next(), tail, tailOffset, window, windowOffset, windowLength;
  while (!result.done) {
    const [at, length] = result.value;
    if (at + length <= first.length) result = metadata.next(first.subarray(at, at + length));
    else if (tail && at >= tailOffset && at + length <= size) result = metadata.next(tail.subarray(at - tailOffset, at - tailOffset + length));
    else if (at + length === size) {
      tail = Buffer.allocUnsafe(length);
      tailOffset = at;
      await readExportBytes(file, tail, length, at);
      result = metadata.next(tail);
    } else {
      if (!window || at < windowOffset || at + length > windowOffset + windowLength) {
        windowOffset = at;
        windowLength = Math.min(ZIP_READ_BYTES, size - at);
        window ??= Buffer.allocUnsafe(ZIP_READ_BYTES);
        await readExportBytes(file, window, windowLength, at);
      }
      result = metadata.next(window.subarray(at - windowOffset, at - windowOffset + length));
    }
  }
  return result.value;
}
// request (optional, DEFECT-DATAIN-09/-11): a CSV whose printed date range or patient selection contradicts it is refused as
// REPORT_MISMATCH (csv.mjs printedScopeVerdict). sha256 (DEFECT-SURFACE-08): the digest of the exact bytes checked here; the
// job result records it, so a download of the file after it was replaced is refused (server.mjs sendFile).
// Dec 3 2026 (DEFECT-REPORT-09): a download larger than this is refused before it is read (the largest saved so far is 41 MiB).
export const MAX_EXPORT_BYTES = 512 * 1024 * 1024;
function assertExportSize(size) {
  if (size < 100) fail('INVALID_DOWNLOAD', 'PCNX returned an empty or incomplete file.', 502);
  if (size > MAX_EXPORT_BYTES) fail('INVALID_DOWNLOAD', 'PCNX returned a file larger than any report export (over 512 MiB). Nothing was imported.', 502);
}
export async function readExport(file, format = 'xlsx', spec, request) {
  if (format === 'csv') {
    const size = (await stat(file)).size;
    assertExportSize(size);
    const data = await readFile(file);
    const sha256 = () => createHash('sha256').update(data).digest('hex');
    try { return {bytes:size,csv:inspectCsv(data,spec,request),sha256:sha256()}; } catch (e) {
      if (e.printed_scope) { const d = e.printed_scope.contradictions.find(c => c.field !== 'patient'); throw Object.assign(new ReportError('REPORT_MISMATCH', 'Source CSV parameters name a different date range or patient selection than the request. Nothing was imported.', 502), d ? { mismatch: { field: d.field, expected: dateText(d.expected), observed: dateText(d.printed) } } : {}); }
      fail('INVALID_DOWNLOAD', spec?.history ? e.message : 'PCNX did not return a recognizable CSV report.', 502);
    }
  }
  const input = await open(file);
  try {
    const { size, mtimeMs } = await input.stat();
    assertExportSize(size);
    const chunk = Buffer.allocUnsafe(Math.min(size, HASH_READ_BYTES));
    await readExportBytes(input, chunk, chunk.length, 0);
    if (!(await fileWorkbookVerdict(input, size, chunk)).ok) invalidWorkbook();
    const hash = createHash('sha256').update(chunk);
    for (let at = chunk.length; at < size; at += chunk.length) {
      const length = Math.min(chunk.length, size - at);
      await readExportBytes(input, chunk, length, at);
      hash.update(chunk.subarray(0, length));
    }
    const current = await input.stat();
    if (current.size !== size || current.mtimeMs !== mtimeMs) invalidWorkbook();
    return {bytes:size,csv:null,sha256:hash.digest('hex')};
  } finally {
    await input.close();
  }
}
export async function verifyFile(file,format='xlsx',spec){return (await readExport(file,format,spec)).bytes;}
// Called only after the verified file and its source metadata have been saved.
export async function finishExport(r,viewer,result){
  try {
    await viewer.close();
    const yes=r.page.getByRole('button',{name:'Yes',exact:true});
    if(await yes.isVisible())await yes.click();
  } catch { result.cleanup_warning='The verified report was saved, but its browser window did not close cleanly. Return PCNX to Home before another export.'; }
  try { await r.saveSession(); } catch { /* Session caching cannot invalidate saved source evidence. */ }
  return result;
}
export async function returnReportPage(r,p,spec){
  const dialog=p.getByRole('alertdialog',{name:'Form Return',exact:true});
  if(await dialog.count()===0)return;
  if(await dialog.count()!==1||await dialog.getByText(`${spec.form} has completed. Do you wish to return to form?`,{exact:true}).count()!==1)
    fail('REPORT_RETURN_MISMATCH','The owned report return dialog could not be verified.',502);
  await dialog.getByRole('button',{name:'Yes',exact:true}).click();
  if(!await r.waitAuthenticated(p))fail('SIGN_IN_REQUIRED','The owned report page did not return to its authenticated state.',409);
}
export async function openExportDialog(frame){
  for(let n=0;n<2;n++){
    await frame.getByRole('button',{name:'Export',exact:true}).click();
    if(await frame.locator('#FormatOptions').waitFor({state:'visible',timeout:15000}).then(()=>true,()=>false))return;
  }
  fail('EXPORT_DIALOG_UNAVAILABLE','Report export options did not open after two attempts. The browser session was retained.',502);
}

export async function findReport(r,p,spec,{timeout=8000}={}){
  const context=r.ctx,search=p.getByRole('textbox',{name:'What can I help you find?',exact:true}),process=p.locator(`[id="nxSubmitButton_${spec.form_id}"]:visible`);
  const safe=async()=>r.page===p&&r.ctx===context&&!p.isClosed()&&p.url()===`${origin}/#/home`&&!await p.getByRole('button',{name:'Discard',exact:true}).isVisible()&&await p.locator('[id^="nxSubmitButton_"]:visible').count()===0&&await r.isAuthenticated(p);
  for(let attempt=0;attempt<2;attempt++){
    if(!await safe())fail('UNEXPECTED_OPEN_FORM','Report search requires authenticated Home. The current page was preserved.',409);
    // A repeated query can leave PCNX's autocomplete closed; reset its value first.
    await search.fill('');await search.fill(spec.form);
    const row=p.getByRole('row').filter({has:p.getByRole('button',{name:`Undock ${spec.form}`,exact:true})});
    try{await row.getByText(spec.form,{exact:true}).click({timeout});return;}
    catch(e){
      if(e.name!=='TimeoutError'||attempt)throw e;
      if(await process.isVisible())return;
      if(!await safe()||await search.inputValue()!==spec.form)fail('UNEXPECTED_OPEN_FORM','Report search changed before recovery. The current page was preserved.',409);
      await p.reload({waitUntil:'domcontentloaded'});
      // Propagation: the page was verified authenticated Home (safe()) just before this reload.
      const restored=await r.bootstrapTaskSession(p,()=>r.isAuthenticated(p),{propagate:true});
      if(!restored.ready)fail('SIGN_IN_REQUIRED','PCNX requires verification after refreshing its Home search.',409);
      if(r.preserveTaskReview&&r.ctx.pages().some(page=>page!==p&&!page.isClosed())){const e=new ReportError('WORKER_REVIEW_REQUIRED','Report search opened an unexpected popup. Review its original window.',409);e.worker_review_required=true;throw e;}
      for(const popup of restored.popups)if(!popup.isClosed())await popup.close();
      r.authStats.report_search_reloads=(r.authStats.report_search_reloads||0)+1;
    }
  }
}

async function liveAuthenticated(page){
  return !!page&&!page.isClosed()&&new URL(page.url()).origin===origin&&await page.locator('#app-login-niam-unlock-button:visible,#app-login-niam-login-button:visible').count()===0&&await page.getByRole('button',{name:'Logout',exact:true}).isVisible()&&/AVPM\s*\|\s*DIVI\s*\|/.test(await page.locator('body').innerText());
}
function editedTaskField(page,ownedSearch){
  return page.locator('input:visible,textarea:visible,select:visible,[contenteditable]:visible').evaluateAll((fields,ownedSearch)=>fields.some(field=>{
    if(field.disabled||field.readOnly)return false;
    if(field.isContentEditable)return !!field.innerHTML.trim();
    if(field.tagName==='TEXTAREA')return !!field.value;
    const name=(field.getAttribute('aria-labelledby')?.split(/\s+/).map(id=>document.getElementById(id)?.textContent).join(' ')||
      field.getAttribute('aria-label')||[...(field.labels||[])].map(label=>label.textContent).join(' ')).trim();
    if(field.tagName==='SELECT'){
      if(['Header Episode','Chart View Episode'].includes(name))return false;
      const options=[...field.options],defaults=options.filter(option=>option.defaultSelected);
      if(field.multiple)return options.some(option=>option.selected!==option.defaultSelected);
      return field.selectedOptions[0]!==(defaults.at(-1)||options.find(option=>!option.disabled));
    }
    if(field.tagName!=='INPUT')return false;
    if(['button','submit','reset','image'].includes(field.type))return false;
    if(['checkbox','radio'].includes(field.type))return field.checked!==field.defaultChecked;
    if(field.type==='file')return !!field.files?.length;
    if(name==='What can I help you find?'&&field.value===ownedSearch)return false;
    return field.value!==field.defaultValue;
  }),ownedSearch).catch(()=>true);
}
// The owned task surface review of Runner.acquireTaskPage, moved here unchanged (Dec 8 2026) so the window's own page
// (acquireOwnTaskPage) runs the same review. s: the task's page, anchor, context, readOnly, reuseOnly, acquired, annotate.
async function taskReview(r,{page,anchor,context,readOnly,reuseOnly,acquired,annotate},{finish=false,ownedSubmitId,requiredHome=false,ownedSearch}={}){
      if(page.isClosed())return null;
      if(requiredHome){
        let safe=false;
        try{safe=page.url()===`${origin}/#/home`&&await r.isAuthenticated(page)&&await page.getByRole('textbox',{name:'What can I help you find?',exact:true}).isVisible()&&!await page.locator(DIALOG_SELECTOR).count()&&!await page.getByRole('button',{name:'Discard',exact:true}).isVisible()&&!await page.locator('[id^="nxSubmitButton_"]:visible').count()&&context.pages().every(p=>p===anchor||p===page||p.isClosed());}catch{/* An unreadable owned surface must be retained for review. */}
        if(!safe){const e=new ReportError('WORKER_REVIEW_REQUIRED','The owned read-only task did not return to clean Home; its original window was preserved.',409);e.worker_review_required=true;return e;}
      }
      if(!r.preserveTaskReview&&!readOnly&&!reuseOnly)return null;
      const modal=await r.modalError(page),authenticated=await r.isAuthenticated(page);
      const submits=await page.locator('[id^="nxSubmitButton_"]:visible').evaluateAll(es=>es.map(e=>e.id)),ownedForm=finish&&ownedSubmitId&&submits.length===1&&submits[0]===ownedSubmitId;
      if((reuseOnly||finish&&acquired)&&new URL(page.url()).origin!==origin||modal&&modal.code!=='SIGN_IN_REQUIRED'||!ownedForm&&(await page.getByRole('button',{name:'Discard',exact:true}).isVisible()||submits.length)||!finish&&authenticated&&page.url()!==`${origin}/#/home`||context.pages().some(p=>p!==anchor&&p!==page&&!p.isClosed())||
        finish&&readOnly&&await editedTaskField(page,ownedSearch)){
        const e=!reuseOnly&&modal&&modal.code!=='SIGN_IN_REQUIRED'?modal:new ReportError('WORKER_REVIEW_REQUIRED',reuseOnly?'The owned task opened an unexpected form or popup. Review its original window before continuing.':'The document task opened an unexpected form or popup. Review its original window before continuing.',409);e.worker_review_required=true;return annotate(e,finish);
      }
      return null;
}
// Dec 3 2026 (DEFECT-WORKERS-07, DEFECT-REPORT-06): content on a Home page that a stricter "clean Home" can refuse, one switch
// per form, ALL OFF. Nothing records what a real PCNX Home page holds; a form that is ordinarily present on Home would keep every
// worker window and stop the queue for a person, so each form stays off until counts from real pages show it is absent there.
//   typed_text   a visible, enabled text field, textarea or contenteditable region holding text (the Home search box excluded)
//   save_control a visible button whose label starts with Save, Submit, Sign, Finalize, Process or Discard
//   frame        a visible iframe, frame, object or embed (content the page checks cannot see into)
// The same names, the same in-page read (homeFormsInPage) and the same rule (homeBlocking) serve the auto-close classifier
// (harmless-close.mjs pageKind) and the retained-window Home proof (Runner.workerTeardownHome). To turn a form on, set its switch to
// true. The main session's Home proof (reportReviewResolved) never uses them.
export const HOME_BLOCKER_FORMS=Object.freeze(['typed_text','save_control','frame']);
export const HOME_BLOCKER_SWITCHES=Object.seal({typed_text:false,save_control:false,frame:false});
// In-page and value-free: whole counts per form only; no text, value, label or address leaves the page.
export function homeFormsInPage(){
  const shown=e=>{if(!e.isConnected||!e.getClientRects().length)return false;const s=getComputedStyle(e);if(s.visibility==='hidden'||s.display==='none')return false;const r=e.getBoundingClientRect();return r.width>0&&r.height>0;};
  const label=e=>(e.getAttribute('aria-labelledby')?.split(/\s+/).map(id=>document.getElementById(id)?.textContent||'').join(' ')||e.getAttribute('aria-label')||e.innerText||e.value||'').replace(/\s+/g,' ').trim();
  const TEXT=['text','search','email','tel','url','number','password'];
  const typed=[...document.querySelectorAll('input,textarea,[contenteditable]')].filter(e=>{
    if(!shown(e)||e.disabled||e.readOnly||e.getAttribute('aria-label')==='What can I help you find?')return false;
    if(e.tagName==='TEXTAREA')return !!e.value.trim();
    if(e.tagName==='INPUT')return TEXT.includes(e.type)&&!!e.value.trim();
    return e.isContentEditable&&!!e.textContent.trim();
  }).length;
  const save=[...document.querySelectorAll('button,[role="button"],input[type="button"],input[type="submit"]')].filter(e=>shown(e)&&/^(save|submit|sign|finali[sz]e|process|discard)\b/i.test(label(e))).length;
  const frame=[...document.querySelectorAll('iframe,frame,object,embed')].filter(shown).length;
  return {typed_text:typed,save_control:save,frame};
}
// Pure: an in-page read -> {typed_text,save_control,frame} whole counts (capped at 999), or null when it is not such a read.
export function homeFormCounts(raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
  const out={};
  for(const f of HOME_BLOCKER_FORMS){const v=raw[f];if(!Number.isSafeInteger(v)||v<0)return null;out[f]=Math.min(v,999);}
  return out;
}
// Pure: the switched-on forms that block clean Home. counts null (the page could not be read) blocks on every switched-on form.
export function homeBlocking(counts,switches=HOME_BLOCKER_SWITCHES){
  const on=HOME_BLOCKER_FORMS.filter(f=>switches?.[f]===true);
  return counts?on.filter(f=>counts[f]>0):on;
}
// switches (Dec 3 2026): the Home-content forms to refuse, read at the start of the proof; null (the main session) checks none.
// With no form switched on the proof makes exactly the reads it made before.
async function homeProof(r,{timeoutMs=3000,allowedPages}={},auth,clearAuth=async()=>true,switches=null){
    const p=r.page,ctx=r.ctx;
    const on=switches?HOME_BLOCKER_FORMS.filter(f=>switches[f]===true):[],enabled=Object.fromEntries(on.map(f=>[f,true]));
    // Dec 5 2026 (switch evidence, DEFECT-REPORT-06): on the retained-worker proof only (switches given) and with switch_evidence
    // on, the Home-content counts are read once where the stricter proof would read them, never awaited by the proof, and
    // recorded with today's state once both are known. With a form switched on, its own first read is used instead.
    const evidence=switches!==null&&switchEvidenceOn();let evidenceRead,settled=false;
    const content=async()=>{const read=p.evaluate(homeFormsInPage);if(evidence&&!evidenceRead)evidenceRead=Promise.resolve(read);return !homeBlocking(homeFormCounts(await read),enabled).length;};
    const budget=Number.isSafeInteger(timeoutMs)&&timeoutMs>=50&&timeoutMs<=3000?timeoutMs:3000,started=performance.now();
    const pages=allowedPages===undefined?[p]:Array.isArray(allowedPages)?[...allowedPages]:allowedPages;
    const owned=()=>!!p&&!!ctx&&!p.isClosed()&&r.page===p&&r.ctx===ctx&&p.url()===`${origin}/#/home`&&Array.isArray(pages)&&pages.includes(p)&&new Set(pages).size===pages.length&&ctx.pages().every(q=>pages.includes(q))&&pages.every(q=>q.isClosed()||ctx.pages().includes(q));
    const clear=async()=>await p.locator(`${DIALOG_SELECTOR},[id^="nxSubmitButton_"]:visible`).count()===0&&!await p.getByRole('button',{name:'Discard',exact:true}).isVisible()&&await clearAuth(p);
    let timer,result;
    try{result=await Promise.race([(async()=>{
      if(!owned())return 'ownership_or_route';
      if(!await clear())return 'dialog_or_form';
      if(evidence&&!on.length&&!settled){try{evidenceRead=Promise.resolve(p.evaluate(homeFormsInPage));}catch(e){evidenceRead=Promise.reject(e);}evidenceRead.catch(()=>{});}
      if(on.length&&!await content())return 'home_content';
      if(!await auth(p))return 'authentication';
      if(!owned()||!await clear()||on.length&&!await content()||!owned())return 'surface_changed';
      return 'verified';
    })(),new Promise(resolve=>{timer=setTimeout(()=>resolve('timed_out'),budget);})]);}
    catch{result='unavailable';}finally{clearTimeout(timer);settled=true;}
    const elapsed=Math.max(0,performance.now()-started);
    if(result==='verified'&&elapsed>=budget)result='timed_out';
    if(evidenceRead){const today=result;evidenceRead.then(raw=>{const c=homeFormCounts(raw);return homeTeardownFacts(c,c?'ok':'unreadable',today);},()=>{let closed=false;try{closed=p.isClosed();}catch{}return homeTeardownFacts(null,closed?'closed':'unreadable',today);}).then(facts=>recordSwitchEvidence('home_teardown',facts),()=>{});}
    r.homeCheck={state:result,duration_ms:Math.min(60000,Math.round(elapsed)),budget_ms:budget};
    return result==='verified';
  }

export class Runner {
  // 0.18.43: every routing call goes through the auto-reconnect choke point (auto-reconnect.mjs gateRoute).
  constructor(dir, pw, deps={}) { this.dir = dir; this.pw = pw; this.ctx = null; this.page = null; this.busy = false;this.prepareAuth=deps.prepareAuth||prepareAuth;this.localVault=deps.localVault||localVault;this.autoReconnect=deps.autoReconnect??null;this.bootstrapTaskSession=gatedBootstrap(this,deps.bootstrapTaskSession||bootstrapTaskSession);this.authStats={browser_launches:0,report_page_reused:0,report_home_returns:0,report_cleanup_failed:0,task_pages:0,task_session_restored:0,task_session_failed:0,session_reused:0,session_restored:0,credential_fallback:0,mfa_required:0,session_saved:0,session_save_failed:0,session_restore_failed:0}; }
  noteAuth(outcome){if(Object.hasOwn(this.authStats,outcome)){this.authStats[outcome]++;this.authOutcome=outcome;}}
  async canAutoSignIn() {
    if(this.auth)return !!this.auth.saved;
    const { cfg, vault } = await this.localVault();
    return cfg.auto_sign_in && await vault.exists('login');
  }
  async canConnect(){
    if(this.simulator||this.page&&!this.page.isClosed())return true;
    const {cfg,vault}=this.auth||await this.localVault();
    return !!((cfg.reuse_session&&await vault.exists('session'))||(cfg.auto_sign_in&&await vault.exists('login')));
  }
  async isAuthenticated(page=this.page){
    if(!page||page.isClosed())return false;
    if(this.taskAuthInvalid?.context===this.ctx&&this.taskAuthInvalid.anchor===page)return false;
    try{
      const ok=await liveAuthenticated(page);
      if(ok&&page===this.page)this.passwordSubmission=null;
      return ok;
    }catch{return false;}
  }
  // A PCNX dialog (for example the missing Start Date warning) hides Logout from role queries, so the signed-in page reads as
  // signed out. A dialog over the PCNX origin with the Divine banner still in the page text is a signed-in page behind a dialog:
  // never a sign-in problem, never something to type credentials into or dismiss. Returns 'start_date', 'other' or null.
  async modalState(page=this.page){
    if(!page||page.isClosed())return null;
    try{
      if(new URL(page.url()).origin!==origin)return null;
      const dialogs=page.locator(DIALOG_SELECTOR);
      if(!await dialogs.count())return null;
      if(!/AVPM\s*\|\s*DIVI\s*\|/.test(await page.locator('body').innerText()))return null;
      if(await loginTransition(page,DIALOG_SELECTOR,origin))return 'login';
      const text=await dialogs.first().innerText().catch(()=>'');
      return /start date/i.test(text)&&/missing|required|enter|must|blank|empty/i.test(text)?'start_date':'other';
    }catch{return null;}
  }
  async modalError(page=this.page){
    const m=await this.modalState(page);this.modalHint=m;
    if(!m)return null;
    if(m==='login')return new ReportError('SIGN_IN_REQUIRED','PCNX is still completing its Home login transition. The existing request is waiting; it resumes after clean authenticated Home is verified. Nothing was dismissed and no credentials were entered.',409);
    return m==='start_date'?new ReportError('REPORT_DATE_REVIEW_REQUIRED','The report date confirmation requires review in the dedicated PCNX window. Nothing was dismissed and no dates were changed.',409):new ReportError('UNEXPECTED_OPEN_FORM','A PCNX dialog is open on the dedicated page. It was preserved for review; nothing was dismissed.',409);
  }
  async waitAuthenticated(page=this.page,timeout=5000){
    const until=Date.now()+timeout;do{if(await this.isAuthenticated(page))return true;await new Promise(r=>setTimeout(r,100));}while(Date.now()<until);return false;
  }
  mergeTaskSeed(storage,page,context){
    const seed=this.taskSeed;if(seed?.anchor!==page||seed.context!==context)return storage;
    return {...storage,...Object.fromEntries(Object.entries(seed.latest).filter(([key])=>JSON.stringify(storage[key])===JSON.stringify(seed.baseline[key])))};
  }
  async saveSession({page=this.page,context=this.ctx,auth=this.auth,pages=[],storage=auth?.session?.session_storage||{}}={}) {
    if(!auth?.cfg.reuse_session||!context||!await this.isAuthenticated(page))return false;
    try{
      const snapshot=await captureSession(context,page,{pages});snapshot.session_storage=this.mergeTaskSeed({...storage,...snapshot.session_storage},page,context);
      if(!await this.isAuthenticated(page))return false;
      const hash=createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
      if(this.sessionCheckpoint?.vault===auth.vault&&this.sessionCheckpoint.hash===hash){auth.session=snapshot;this.authStats.session_unchanged=(this.authStats.session_unchanged||0)+1;return true;}
      await auth.vault.save('session',snapshot);auth.session=snapshot;this.sessionCheckpoint={vault:auth.vault,hash};this.noteAuth('session_saved');return true;
    }catch(e){this.noteAuth('session_save_failed');throw e;}
  }
  async acquireReportPage(spec,{rd=p=>p,reuseOnly=false}={}){
    if(!reuseOnly)await this.background();
    const p=this.page,context=this.ctx;
    if(!context||!await rd(this.isAuthenticated(p))){const held=await rd(this.modalError(p));if(held)throw held;fail('SIGN_IN_REQUIRED','PCNX sign-in is required before opening a report.',409);}
    const home=async()=>p.url()===`${origin}/#/home`&&!await rd(p.getByRole('button',{name:'Discard',exact:true}).isVisible())&&await rd(p.locator('[id^="nxSubmitButton_"]:visible').count())===0;
    if(!await home())fail('UNEXPECTED_OPEN_FORM','Return the dedicated PCNX page to Home before exporting. The existing form was preserved.',409);
    const popups=new Set();let released=false,step='close_viewer';
    const track=page=>{popups.add(page);page.on('popup',track);};p.on('popup',track);
    this.noteAuth('report_page_reused');
    return {page:p,ownedPopupCount:()=>popups.size,release:async({preserveSurface=false}={})=>{
      if(released)return;released=true;
      try{
        if(preserveSurface)return;
        if(this.preserveTaskReview&&[...popups].some(page=>!page.isClosed())){const e=new ReportError('WORKER_REVIEW_REQUIRED','The report left an unexpected popup. Review its original window.',409);e.worker_review_required=true;throw e;}
        for(const page of popups)if(!page.isClosed())await page.close();
        if(this.ctx!==context||this.page!==p||p.isClosed())fail('REPORT_CLEANUP_FAILED','The report session changed before it could return Home.',502);
        step='return_form';await returnReportPage(this,p,spec);
        if(!await this.isAuthenticated(p)){const held=await this.modalError(p);if(held)throw held;fail('SIGN_IN_REQUIRED','PCNX requires verification. The browser was kept open.',409);}
        if(!await home()){
          const own=p.locator(`[id="nxSubmitButton_${spec.form_id}"]:visible`),discard=p.getByRole('button',{name:'Discard',exact:true});
          if(new URL(p.url()).origin!==origin||await own.count()!==1||await p.locator('[id^="nxSubmitButton_"]:visible').count()!==1||!await discard.isVisible())
            fail('UNEXPECTED_OPEN_FORM','The report page changed unexpectedly. It was preserved for review.',409);
          step='return_home';await discard.click();await p.waitForURL(`${origin}/#/home`);
        }
        step='verify_home';
        await p.getByRole('textbox',{name:'What can I help you find?',exact:true}).waitFor({state:'visible',timeout:15000});
        await p.locator('[id^="nxSubmitButton_"]:visible').waitFor({state:'hidden',timeout:15000});
        if(!await this.waitAuthenticated(p)||!await home())fail('REPORT_CLEANUP_FAILED','PCNX did not return to an authenticated Home page.',502);
        this.noteAuth('report_home_returns');
        try{await this.saveSession();}catch{/* A cache failure must not invalidate the downloaded report. */}
      }catch(e){this.noteAuth('report_cleanup_failed');console.error(JSON.stringify({event:'report_cleanup_failed',step,code:e.code||e.name||'Error'}));throw e;}
      finally{p.off('popup',track);for(const page of popups)page.off('popup',track);}
    }};
  }
  // Dec 8 2026 (own page): true only on a worker window of the pool (preserveTaskReview) that was opened while warm windows
  // were on (r.warm) and while they are still on (warmOn, installed by browser-workers.mjs acquire). Everywhere else false.
  ownPageAllowed(){
    try{return this.preserveTaskReview===true&&!!this.warm&&typeof this.warm==='object'&&typeof this.warmOn==='function'&&this.warmOn()===true;}catch{return false;}
  }
  // ownPage (Dec 8 2026): a task that ends at clean Home (patient lookup, Sage lookup) asks to run on the window's own page.
  // Honoured only where ownPageAllowed(); otherwise ignored and the task gets its own tab exactly as before.
  async acquireTaskPage({readOnly=false,reuseOnly=false,ownPage=false}={}){
    if(ownPage===true&&!reuseOnly&&this.ownPageAllowed())return this.acquireOwnTaskPage({readOnly});
    if(reuseOnly){
      const held=await this.modalError();
      if(held)throw mainSurface(held);
      if(!this.ctx||!await this.isAuthenticated())fail('SIGN_IN_REQUIRED','PCNX sign-in is required before opening a task page.',409);
      if(!await this.reportReviewResolved())throw mainSurface(new ReportError('UNEXPECTED_OPEN_FORM','Return the dedicated PCNX page to clean Home before starting this task.',409));
    }else{
      try{await this.background();}catch(e){throw this.preserveTaskReview?e:mainSurface(e);} // 0.18.45: main window not clean before this task opened anything
    }
    const context=this.ctx,anchor=this.page;
    if(!context||!await this.isAuthenticated(anchor))fail('SIGN_IN_REQUIRED','PCNX sign-in is required before opening a task page.',409);
    const baseline={...this.auth?.session?.session_storage,...await sessionStorage(context,anchor,{pages:[]})},seed=this.mergeTaskSeed(baseline,anchor,context),page=await context.newPage();let released=false,acquired=false,preserved=false,popups=[];
    this.authStats.task_pages++;
    const annotate=async(e,finish)=>{
      if(!readOnly)return e;
      try{
        const ownedPopupCount=context.pages().filter(p=>popups.includes(p)&&!p.isClosed()).length;
        e.report_failure={primary_stage:finish?'report_cleanup':'report_setup',primary_code:reportCode(e.code),surface:await reportSurface(page,{ownedPopupCount})};
      }catch{/* Observation cannot replace the operation's error. */}
      return e;
    };
    // Dec 8 2026: the review itself moved unchanged into taskReview (above the class) so the own-page path runs the same one.
    const reviewError=o=>taskReview(this,{page,anchor,context,readOnly,reuseOnly,acquired,annotate},o);
    const release=async({ownedSubmitId,ownedForm,requiredHome=false,ownedSearch}={})=>{
      if(released||preserved)return;released=true;
      if(this.preserveTaskReview&&this.ctx===context&&this.page===page&&context.pages().every(p=>p===anchor||p===page||p.isClosed())&&await returnOwnedPrintout(page,DIALOG_SELECTOR,origin,{form:ownedForm,submitId:ownedSubmitId})&&!await this.waitAuthenticated(page))fail('SIGN_IN_REQUIRED','The owned printout page did not return to its authenticated state.',409);
      const review=await reviewError({finish:true,ownedSubmitId,requiredHome,ownedSearch});if(review){released=false;preserved=true;throw review;}
      try{
        if(this.ctx===context){
          let candidate=null,authLost=false;
          if(acquired&&await this.isAuthenticated(page)){
            try{
              const pages=[...popups,anchor],latest={...seed,...await sessionStorage(context,page,{pages})};
              if(await this.isAuthenticated(page)){
                candidate={context,anchor,baseline,latest};
                try{if(await this.saveSession({page,context,pages,storage:latest}))candidate.latest=this.auth.session.session_storage;else if(this.auth?.cfg.reuse_session)authLost=true;}catch{/* Cache failure must not invalidate captured evidence. */}
              }
            }catch{/* An incomplete session read must not replace the last verified seed. */}
          }
          if(this.ctx===context){
            if(!acquired||authLost||!await this.isAuthenticated(page)){this.taskAuthInvalid={context,anchor};this.authMessage='The task lost its PCNX session. The connector will verify the dedicated Home session before the next live request.';}
            else if(candidate)this.taskSeed=candidate;
          }
        }
      }finally{
        if(readOnly){
          const confirm=await reviewError({finish:true,ownedSubmitId,requiredHome,ownedSearch});
          if(confirm){preserved=true;throw confirm;}
        }
        if(this.page===page)this.page=anchor&&!anchor.isClosed()?anchor:null;
        for(const popup of popups)await popup.close().catch(()=>{});
        await page.close().catch(()=>{});
        if(readOnly&&[page,...popups].some(p=>!p.isClosed())){
          const e=new ReportError('WORKER_CLEANUP_FAILED','The owned read-only task did not close. Review its original window.',409);
          throw await annotate(e,true);
        }
      }
    };
    try{
      await installSessionStorage(page,seed,{replace:true});this.page=page;
      await page.goto(`${origin}/#/home`,{waitUntil:'domcontentloaded'});
      // Propagation: the anchor was verified authenticated above; this routes a new owned tab of the same context.
      // 0.18.56: reuse-only tasks (inquiries) propagate the verified session to their new tab exactly like document
      // tasks. A new PCNX tab is not authenticated without this step (Dec 4 live: "could not reuse the verified PCNX
      // session"). Propagation is not the main runner's sign-in routing and is not subject to the sign-in gap.
      const result=await this.bootstrapTaskSession(page,()=>this.isAuthenticated(page),{propagate:true,allowedPages:[anchor]});
      popups=result.popups;this.taskAuthDiagnostics=result.diagnostics;
      // Reuse-only tasks require no other page: close the propagation's own popups once the tab is authenticated.
      if(reuseOnly&&result.ready){for(const popup of popups)await popup.close().catch(()=>{});popups=[];}
      const settled=readOnly&&!result.ready&&result.reason==='timeout'&&await settleOpeningOverlay(this,
        new ReportError('WORKER_REVIEW_REQUIRED','The owned sign-in transition did not finish.',409),
        {restoredPopups:popups,allowedPages:[anchor]})===null;
      const review=await reviewError();if(review){preserved=true;throw review;}
      if(!result.ready&&!settled){this.noteAuth('task_session_failed');this.taskAuthInvalid={context,anchor};this.authMessage='The task could not reuse the PCNX session. Check pcnx_status for retry timing or a verification prompt.';const error=new ReportError('SIGN_IN_REQUIRED','The owned task page could not reuse the verified PCNX session.',409);error.auth_diagnostics=result.diagnostics;throw await annotate(error,false);}
      if(reuseOnly&&!await this.reportReviewResolved({allowedPages:[anchor,page]})){
        preserved=true;
        fail('WORKER_REVIEW_REQUIRED','The owned task page did not reach clean Home. Its original window was preserved.',409);
      }
      acquired=true;this.noteAuth('task_session_restored');
      return {page,release};
    }catch(e){const review=await reviewError().catch(()=>null);if(review){preserved=true;e=review;}await release();throw e;}
  }
  // Dec 8 2026 (own page; only through acquireTaskPage with ownPage honoured): the task runs on the worker window's own page.
  // No new tab, no navigation, no session routing. Handed out only after the same reads BrowserWorkers.requireHome makes
  // before a job (no dialog, no other page, signed in, clean Home, no other page again), on an unchanged window. Any failed
  // or unreadable proof: WORKER_REVIEW_REQUIRED with worker_review_required (the pool keeps the window for review).
  // release runs taskReview with requiredHome (plus the edited-field check for read-only callers, with no owned search
  // excepted: the page stays open, so text the task typed must be gone) and never closes the page. A failed review keeps
  // the page as it is and throws the review error, as the tab path does.
  async acquireOwnTaskPage({readOnly=false}={}){
    const context=this.ctx,page=this.page;let released=false,preserved=false;
    const annotate=async(e,finish)=>{
      if(!readOnly)return e;
      try{e.report_failure={primary_stage:finish?'report_cleanup':'report_setup',primary_code:reportCode(e.code),surface:await reportSurface(page,{ownedPopupCount:0})};}catch{/* Observation cannot replace the operation's error. */}
      return e;
    };
    const review=(message)=>{const e=new ReportError('WORKER_REVIEW_REQUIRED',message,409);e.worker_review_required=true;return e;};
    const same=()=>{try{return !!context&&!!page&&this.ctx===context&&this.page===page&&!page.isClosed()&&context.pages().every(p=>p===page||p.isClosed());}catch{return false;}};
    let ok=false;
    try{ok=same()&&!await this.modalError(page)&&same()&&await this.isAuthenticated(page)&&same()&&await this.reportReviewResolved()&&same();}catch{ok=false;}
    if(!ok)throw await annotate(review('The worker window was not at clean signed-in Home with no other page before this task. Its original window was preserved for review.'),false);
    const release=async()=>{
      if(released||preserved)return;released=true;
      const changed=()=>review('The worker window changed during this task. Its original window was preserved for review.');
      let e;
      try{e=same()?await taskReview(this,{page,anchor:page,context,readOnly,reuseOnly:false,acquired:true,annotate},{finish:true,requiredHome:true}):changed();}
      catch{e=review('The worker window could not be read after this task. Its original window was preserved for review.');}
      if(!e&&!same())e=changed();
      if(e){preserved=true;throw e;}
    };
    return {page,release,ownPage:true};
  }
  // 0.18.43: unattended routing never starts over a visible PCNX form, dialog or extra page, even on a locked page or with
  // the anchor on an identity-provider origin. Read-only. The routing loop repeats this before every action.
  async unattendedSurfaceClear(){
    const p=this.page;
    if(!guardFor(this)||!p||p.isClosed())return true;
    try{
      if(this.ctx?.pages().some(q=>q!==p&&!q.isClosed()))return false;
      if(new URL(p.url()).origin!==origin)return true;
      return !await p.locator(`${DIALOG_SELECTOR},[id^="nxSubmitButton_"]:visible`).count()&&!await p.getByRole('button',{name:'Discard',exact:true}).isVisible();
    }catch{return false;}
  }
  // 0.18.43: the proof a routing attempt needs for success: owned, exact clean Home with no other page open, which also
  // means no owned sign-in popup is unresolved. PCNX's brief login transition dialog can still be closing, so it waits.
  async cleanHomeProof(){
    const end=performance.now()+(this.cleanHomeProofMs??6000);
    for(;;){
      if(await this.reportReviewResolved().catch(()=>false))return true;
      if(performance.now()>=end||!await this.isAuthenticated())return false;
      await new Promise(r=>setTimeout(r,100));
    }
  }
  async signIn({interactive=false,attended=null}={}) {
    this.authTrace = null;
    // Only a person's Connect PCNX may try a saved password again after one whose outcome is unknown.
    if (interactive) this.passwordSubmission = null;
    const work = async () => {
      try {
        if(this.auth?.cfg?.session_identifier_sha256)await reloadLockedHome(this);
        await autoSignIn(this);
      }
      catch (e) {
        noteRoutingFailure('exception');
        if (e?.code === 'SESSION_IDENTIFIER_REQUIRED') throw new ReportError(e.code, this.authMessage, 409);
        // Microsoft's popup can close during a successful sign-in click.
        if ((await this.status().catch(() => ({}))).state !== 'ready') {
          // An unexpected failure is a sign-in hold, so recovery runs. Log only step, error name/code and origin class: error text can carry URLs.
          const t = this.authTrace || {}, code = String(e?.code || e?.name || 'Error').replace(/[^\w.-]/g, '').slice(0, 40) || 'Error';
          console.error(JSON.stringify({ event: 'auto_sign_in_failed', step: t.step || 'unknown', code, origin: t.origin || 'unknown' }));
          throw Object.assign(new ReportError('SIGN_IN_REQUIRED', 'Automatic sign-in stopped unexpectedly. It will retry automatically; use Connect PCNX if it does not recover.', 409), { routing_exception: true });
        }
      }
      // Failure dominates: a main page that looks signed in does not clear a failure this attempt recorded.
      if (!routingFailure() && await this.isAuthenticated()) {
        this.authMessage = '';this.authPending=false;
        // An attended route releases this claim only with the server's bound durable clear.
        if (!guardFor(this)?.isAuthority(attended)) this.idleReloadPage=null;
        try { await this.saveSession(); }
        catch { this.authMessage = 'Connected. Session could not be saved; automatic login will run again next time.'; }
      }
    };
    // 0.18.43: with saved-session routing, autoSignIn does nothing while MFA is pending or a credential outcome is
    // unknown (auth.mjs), so that call is no routing attempt and is not reserved.
    if (this.auth?.cfg?.session_identifier_sha256 && (this.passwordSubmission || this.authPending)) return work();
    // Attended authority allows one routing pass for its request, consumed by routingAttempt. A further pass routes nothing.
    const guard=guardFor(this),authority=guard?.isAuthority(attended)?attended:null;
    if(authority&&!guard.attendedPassAvailable(authority))return;
    if (!authority && !guard?.stopped && !await this.unattendedSurfaceClear()) {
      const held=await settleOpeningOverlay(this,new ReportError('UNEXPECTED_OPEN_FORM','Automatic sign-in stopped before routing because a PCNX form, dialog or extra page is open. Nothing was clicked, discarded or submitted.',409));
      if(held)throw held;
      await this.finishVerification({requireCleanHome:true});return;
    }
    // Every other sign-in is one routing attempt, reserved before the reload/routing and settled on a fresh clean-Home proof.
    return routingAttempt(this, {attended:authority, source:'sign_in', verify:()=>this.cleanHomeProof()}, work);
  }
  // noRelaunch (0.18.49 review, lock repair only): see open().
  async connect({interactive=true,attended=null,noRelaunch=false}={}){
    const guard=guardFor(this),seq=guard?.attemptSeq??0,who={...(attended?{attended}:{}),...(noRelaunch?{noRelaunch:true}:{})};
    let status=await this.open({interactive:false,...who});
    if(status.state!=='ready'&&interactive){
      // 0.18.43: when this call's first attempt latched, the visible second attempt is refused; keep today's
      // not-ready result (fronting already happened in open) so the caller's hold rules are unchanged.
      try{status=await this.open({interactive:true,...who});}
      catch(e){if(!isRefusal(e)||(guard?.attemptSeq??0)===seq)throw e;status=await this.status();}
    }
    if(status.state==='ready'){await this.background();return this.status();}
    return status;
  }
  async restoreClosedReviewHome(canAdopt){
    const context=this.ctx,previous=this.page;
    if(this.busy||this.authPending||this.passwordSubmission||this.taskAuthInvalid||
      previous&&!previous.isClosed()||!canAdopt())return;
    if(!context){await this.restoreSessionOnly(canAdopt);return;}
    // Reuse an empty owned context without closing any browser or page. This attempt only opens Home.
    const saved=sessionState(this.auth?.session);
    if(!saved||context.pages().length!==0)return;
    const page=await context.newPage();
    const owns=()=>canAdopt()&&this.ctx===context&&!page.isClosed()&&context.pages().length===1&&context.pages()[0]===page;
    if(!owns()||this.page!==previous)return;
    this.page=page;
    await installSessionStorage(page,saved.session_storage,{replace:true});
    if(owns()&&this.page===page&&page.url()==='about:blank')await page.goto(`${origin}/#/home`,{waitUntil:'domcontentloaded',timeout:15000});
  }
  async restoreSessionOnly(canAdopt) {
    const refused = () => new ReportError('SESSION_REUSE_UNAVAILABLE','No reusable PCNX session was verified at clean Home.',409);
    const clearAuth = async page => !await page.getByRole('button',{name:'Login with Enterprise Credentials',exact:true}).isVisible() &&
      await page.locator('input[type="password"]:visible,input[autocomplete="one-time-code"]:visible').count() === 0;
    if (this.busy || this.authPending || this.passwordSubmission || this.taskAuthInvalid || this.sessionRestoreBrowser?.isConnected()) throw refused();
    if (this.page && !this.page.isClosed()) {
      let recovered=false;
      if(!await homeProof(this,{},liveAuthenticated,clearAuth)){
        if(!this.auth?.cfg.session_identifier_sha256||!canAdopt()||this.ctx.pages().some(p=>p!==this.page&&!p.isClosed()))throw refused();
        const locked=await this.page.evaluate(lockedHome).catch(()=>false);
        if(!locked&&!await this.page.evaluate(lockedHome,{allowLogin:true}).catch(()=>false))throw refused();
        // 0.18.43: the reload and routing are one unattended attempt, settled on the final clean-Home proof.
        let proven=false;
        await routingAttempt(this,{source:'session_reuse',verify:async()=>proven},async()=>{
          if(locked&&!await reloadLockedHome(this,canAdopt))throw refused();
          if(!canAdopt())throw refused();
          const routed=await this.bootstrapTaskSession(this.page,()=>this.isAuthenticated(),{identifierHash:this.auth.cfg.session_identifier_sha256,canContinue:canAdopt});
          this.taskAuthDiagnostics=routed.diagnostics;
          if(!routed.ready)throw refused();
          if (!await homeProof(this,{},liveAuthenticated,clearAuth) || !canAdopt()) throw refused();
          proven=true;
        });
        recovered=true;
      }
      if (!await homeProof(this,{},liveAuthenticated,clearAuth) || !canAdopt()) throw refused();
      this.idleReloadPage=null;this.authPending=false;this.authMessage='';
      if(recovered)await this.saveSession();
      return;
    }
    // Only launch a new owned browser when no prior browser or context needs review.
    if (this.ctx || this.browser?.isConnected()) throw refused();
    const prior = this.browser;
    const {cfg, vault} = await this.localVault();
    const saved = cfg.reuse_session && sessionState(await vault.load('session').catch(() => null));
    const auth = saved && {cfg,vault,saved:cfg.auto_sign_in && await vault.exists('login'),session:saved};
    if (!saved || !canAdopt()) throw refused();
    // 0.18.43: the cold probe may route, so it is one unattended attempt, reserved before launch and settled on adoption.
    let adopted=false;
    await routingAttempt(this,{source:'session_reuse_cold',verify:async()=>adopted},async()=>{
    let candidate;
    try {
      const pw = this.pw ?? createRequire(import.meta.url)('playwright');
      candidate = await launchRunnerBrowser(this,pw,{channel:'chrome',headless:true,chromiumSandbox:true,timeout:15000});
      const ctx = await newRunnerContext(this,candidate,{acceptDownloads:true,storageState:saved.storage_state});
      await installSessionStorage(ctx,saved.session_storage);
      ctx.setDefaultTimeout(25000);
      ctx.setDefaultNavigationTimeout(60000);
      const page = await ctx.newPage();
      await page.goto(`${origin}/#/home`,{waitUntil:'domcontentloaded',timeout:15000});
      if(cfg.session_identifier_sha256){
        const routed=await this.bootstrapTaskSession(page,()=>liveAuthenticated(page),{identifierHash:cfg.session_identifier_sha256,canContinue:canAdopt});
        if(!routed.ready)throw refused();
        for(const popup of routed.popups)if(!popup.isClosed())await popup.close();
        this.taskAuthDiagnostics=routed.diagnostics;
      }
      const probe = {page,ctx};
      const deadline = performance.now()+5000;
      while (!await homeProof(probe,{timeoutMs:Math.max(50,Math.min(3000,Math.floor(deadline-performance.now())))},liveAuthenticated,clearAuth)) {
        if (probe.homeCheck.state!=='authentication' || performance.now()>=deadline || !canAdopt()) throw refused();
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      if (performance.now()>=deadline || !candidate.isConnected() || !canAdopt() || this.browser !== prior || this.ctx || (this.page && !this.page.isClosed())) throw refused();
      const browser = candidate;
      browser.on('disconnected',() => { if (this.browser === browser) {this.ctx = null;this.page = null;} });
      Object.assign(this,{pw,browser,ctx,page,auth,headless:true,taskSeed:null});
      candidate = null;
      this.authStats.browser_launches++;
      this.noteAuth('session_restored');
      adopted=true;
    } catch {
      if (candidate) {
        try { await candidate.close(); if (candidate.isConnected()) throw refused(); }
        catch {
          this.sessionRestoreBrowser = candidate;
          throw new ReportError('SESSION_REUSE_CLEANUP_UNVERIFIED','The owned session probe could not be closed. Browser review is required.',409);
        }
      }
      throw refused();
    }
    });
  }
  // 0.18.43: observes a sign-in a person is finishing; it never routes. A new routing pass needs a new Connect PCNX, and
  // automatic recovery is the separate gated scheduler. requireCleanHome: an attended Connect's watch counts only clean Home.
  async finishVerification({requireCleanHome=false}={}){
    if(!this.page||this.page.isClosed())return this.status();
    const held=await this.modalError();if(held)throw held;
    if(await this.isAuthenticated()&&(!requireCleanHome||await this.reportReviewResolved().catch(()=>false))){this.authPending=false;this.authMessage='';await this.background();try{await this.saveSession();}catch{}}
    return this.status();
  }
  async background(){
    if(this.headless!==false||!this.browser||this.auth?.cfg.headless===false)return;
    if(this.busy)fail('BUSY','Wait for the current operation before returning to background mode.',409);
    const browser=this.browser,context=this.ctx,page=this.page;
    const safe=async()=>this.browser===browser&&this.ctx===context&&this.page===page&&!page.isClosed()&&page.url()===`${origin}/#/home`&&await this.isAuthenticated(page)&&!await page.getByRole('button',{name:'Discard',exact:true}).isVisible()&&await page.locator('[id^="nxSubmitButton_"]:visible').count()===0&&await page.locator(DIALOG_SELECTOR).count()===0&&context.pages().every(p=>p===page||p.isClosed())&&this.browser===browser&&this.ctx===context&&this.page===page&&page.url()===`${origin}/#/home`;
    if(!await safe())fail('UNEXPECTED_OPEN_FORM','Background handoff requires the dedicated PCNX session at Home with no other open pages. Existing pages were preserved.',409);
    const snapshot=await captureSession(context,page,{pages:[]});
    snapshot.session_storage=this.mergeTaskSeed({...this.auth.session?.session_storage,...snapshot.session_storage},page,context);
    let next;
    try{
      next=await launchRunnerBrowser(this,this.pw,{channel:'chrome',headless:true,chromiumSandbox:true});this.authStats.browser_launches++;
      const ctx=await newRunnerContext(this,next,{acceptDownloads:true,storageState:snapshot.storage_state});
      await installSessionStorage(ctx,snapshot.session_storage);ctx.setDefaultTimeout(25000);ctx.setDefaultNavigationTimeout(60000);
      const p=await ctx.newPage();await p.goto(`${origin}/#/home`,{waitUntil:'domcontentloaded'});
      // Propagation: safe() verified the visible page at authenticated clean Home before the snapshot.
      const restored=await this.bootstrapTaskSession(p,()=>this.isAuthenticated(p),{propagate:true});
      if(!restored.ready)fail('SIGN_IN_REQUIRED','The background session could not be verified. The existing sign-in window was preserved.',409);
      for(const popup of restored.popups)await popup.close();
      if(!await this.isAuthenticated(p)||p.url()!==`${origin}/#/home`||await p.getByRole('button',{name:'Discard',exact:true}).isVisible()||await p.locator('[id^="nxSubmitButton_"]:visible').count()||await p.locator(DIALOG_SELECTOR).count()||ctx.pages().some(q=>q!==p&&!q.isClosed())||!await safe())fail('UNEXPECTED_OPEN_FORM','The sign-in session changed during background handoff. Existing pages were preserved.',409);
      // The visible session is closed only after the replacement is authenticated.
      await browser.close();this.browser=next;this.ctx=ctx;this.page=p;this.headless=true;this.taskSeed=null;this.taskAuthInvalid=null;this.authPending=false;
      next.on('disconnected',()=>{if(this.browser===next){this.ctx=null;this.page=null;}});
      this.authStats.background_handoffs=(this.authStats.background_handoffs||0)+1;
      try{await this.saveSession();}catch{}
    }catch(e){if(this.browser!==next)await next?.close().catch(()=>{});this.authStats.background_handoff_failed=(this.authStats.background_handoff_failed||0)+1;throw e;}
  }
  // noRelaunch (0.18.49 review): set only by lock repair. When the main page is missing or closed, open returns the
  // 'closed' status without closing or launching any browser, so a retained worker window that shares the main browser
  // (BrowserWorkers.heldApart) is never destroyed by a repair pass. Every other caller is unchanged.
  async open({ interactive = true, attended = null, noRelaunch = false } = {}) {
    if (this.busy) fail('BUSY', 'An export is running. Wait for it to finish.', 409);
    const held=await settleOpeningOverlay(this,await this.modalError());if(held){if(interactive&&this.headless===false)await this.page.bringToFront();throw held;}
    if(this.taskAuthInvalid?.context===this.ctx&&this.taskAuthInvalid.anchor===this.page){
      if(new URL(this.page.url()).origin!==origin||!this.page.url().endsWith('/home')||await this.page.getByRole('button',{name:'Discard',exact:true}).isVisible()||await this.page.locator('[id^="nxSubmitButton_"]:visible').count())fail('UNEXPECTED_OPEN_FORM','Return the dedicated PCNX browser to Home before refreshing authentication. Nothing was discarded.',409);
      await this.page.reload({waitUntil:'domcontentloaded'});this.taskAuthInvalid=null;this.authPending=false;
    }
    if (await this.isAuthenticated()) {
      this.authPending=false;this.authMessage='';this.noteAuth('session_reused');
      if(!interactive)await this.background();
      if (interactive) { await this.page.bringToFront(); try{await this.saveSession();}catch{this.authMessage='Connected. Session checkpoint is unavailable.';} }
      return this.status();
    }
    if(noRelaunch&&(!this.page||this.page.isClosed()))return this.status();
    if(this.page&&!this.page.isClosed()){const held=await settleOpeningOverlay(this,await this.modalError(this.page));if(held)throw held;}
    this.auth ||= await this.prepareAuth();
    if(this.auth.session_error){this.noteAuth('session_restore_failed');this.auth.session_error=false;}
    const headless = !interactive && this.auth.cfg.headless !== false;
    let transfer=null;
    if (this.page && !this.page.isClosed()) {
      if(!interactive&&this.authPending)return this.status();
      if(interactive&&this.headless){
        // A headless MFA prompt needs a visible browser. Keep transient state
        // in memory; never replace the last verified cache with a failed login.
        transfer=await captureSession(this.ctx,this.page).catch(()=>null);await this.close();this.authPending=false;
      }else{if(interactive)await this.page.bringToFront();await this.signIn({interactive,...(attended?{attended}:{})});return this.status();}
    }
    if(noRelaunch)return this.status(); // the page closed during the awaits above: still nothing closed or launched
    if(this.browser)await this.close();
    this.authMessage='';
    if (!this.pw) {
      const req = createRequire(import.meta.url);
      try { this.pw = req('playwright'); }
      catch { this.pw = req(path.join(process.env.PCNX_NODE_MODULES || '', 'playwright')); }
    }
    // A dedicated session; any saved login/session is protected by Windows DPAPI.
    this.headless = headless;
    this.browser = await launchRunnerBrowser(this,this.pw,{channel:'chrome',headless,chromiumSandbox:true});
    this.authStats.browser_launches++;
    let restored=sessionState(transfer||this.auth.session);
    try{this.ctx=await newRunnerContext(this,this.browser,{acceptDownloads:true,...(restored?{storageState:restored.storage_state}:{})});}
    catch(e){if(!restored)throw e;this.noteAuth('session_restore_failed');restored=null;this.auth.session=null;this.ctx=await newRunnerContext(this,this.browser,{acceptDownloads:true});}
    if(restored)await installSessionStorage(this.ctx,restored.session_storage);
    this.ctx.setDefaultTimeout(25000);
    this.ctx.setDefaultNavigationTimeout(60000);
    this.page = await this.ctx.newPage();
    const browser=this.browser;
    browser.on('disconnected', () => { if(this.browser===browser){this.ctx = null; this.page = null;} });
    await this.page.goto(`${origin}/#/home`, {waitUntil:'domcontentloaded'});
    if(restored&&await this.isAuthenticated()){this.noteAuth('session_restored');this.authPending=false;try{await this.saveSession();}catch{this.authMessage='Connected. Session checkpoint is unavailable.';}return this.status();}
    const fallbacks=this.authStats.credential_fallback;await this.signIn({interactive,...(attended?{attended}:{})});
    if(restored&&this.authStats.credential_fallback===fallbacks&&await this.isAuthenticated())this.noteAuth('session_restored');
    return this.status();
  }
  async status() {
    const auto_sign_in = await this.canAutoSignIn();
    if (!this.page || this.page.isClosed()) return { state: 'closed', auto_sign_in,auth_session:{...this.authStats,last_outcome:this.authOutcome||null,mfa_pending:!!this.authPending,credential_outcome_unknown:!!this.passwordSubmission,last_task:this.taskAuthDiagnostics||null,last_restart:this.lastSignInRestart||null}, message: auto_sign_in ? 'Saved login configured. Run a report or click Connect PCNX.' : 'Open PCNX and sign in to start.' };
    const signed = new URL(this.page.url()).origin===origin&&await this.page.locator('#app-login-niam-unlock-button:visible,#app-login-niam-login-button:visible').count()===0&&await this.page.getByRole('button', { name: 'Logout', exact: true }).isVisible().catch(() => false);
    const invalid=this.taskAuthInvalid?.context===this.ctx&&this.taskAuthInvalid.anchor===this.page;
    const divi = !invalid&&signed && await this.page.locator('body').innerText().then(t => /AVPM\s*\|\s*DIVI\s*\|/.test(t)).catch(() => false);
    const modal=!this.busy?await this.modalState():null;this.modalHint=modal;
    const session_surface={browser_visible:!this.headless,at_home:signed&&this.page.url().endsWith('/home'),discard_visible:await this.page.getByRole('button',{name:'Discard',exact:true}).isVisible().catch(()=>false)};
    return { state: this.busy ? 'running' : modal ? (modal==='login'?'sign_in_required':'review_required') : divi ? 'ready' : signed&&!invalid ? 'wrong_provider' : 'sign_in_required', auto_sign_in,session_surface,...(modal?{review:{kind:modal==='login'?'login_transition':modal==='start_date'?'start_date_dialog':'dialog_open',signed_in_behind_dialog:true}}:{}),auth_session:{...this.authStats,last_outcome:this.authOutcome||null,mfa_pending:!!this.authPending,credential_outcome_unknown:!!this.passwordSubmission,last_task:this.taskAuthDiagnostics||null,last_restart:this.lastSignInRestart||null},
      message: this.busy ? 'Export in progress.' : modal==='login' ? 'PCNX is completing its Home login transition. Waiting requests resume after clean authenticated Home is verified; leave the window intact.' : modal ? 'A PCNX dialog is open on the dedicated page and the session is signed in behind it. Resolve it in the PCNX window without discarding or submitting anything, then return to Home.' : divi ? 'Signed in to Divine Healthcare.' : signed&&!invalid ? 'Select the Divine Healthcare system before exporting.' : this.authMessage || (auto_sign_in ? 'Saved login configured. Click Connect PCNX to sign in automatically.' : 'Complete the normal PCNX sign-in in the separate Chrome window.') };
  }
  async guardReportForm() {
    const p = this.page;
    if (!p || p.isClosed() || new URL(p.url()).origin !== origin) return;
    const discard = await p.getByRole('button', { name: 'Discard', exact: true }).isVisible();
    if (p.url().endsWith('/home') && !discard) return;
    if(!discard&&await p.locator('[id^="nxSubmitButton_"]:visible').count()===0&&await p.getByRole('button',{name:'Login with Enterprise Credentials',exact:true}).isVisible())return;
    const known = p.locator(reports.filter(s => s.form_id).map(s => `[id="nxSubmitButton_${s.form_id}"]:visible`).join(','));
    if (await known.count() !== 1 || await p.locator('[id^="nxSubmitButton_"]:visible').count() !== 1) fail('UNEXPECTED_OPEN_FORM', 'Report access stopped: an existing form or chart is open. Nothing was discarded. Return the dedicated PCNX window to Home.', 409);
  }
  // A short-lived Home proof, not an object-identity assertion. Browser events and a
  // document-local mutation generation invalidate it permanently, even if Home returns.
  // Browser observation is distributed: the final check fences events already delivered
  // to Node plus a fresh renderer acknowledgement; it cannot freeze a remote browser.
  async attendedHomeProof({liveAuth=false}={}){
    const page=this.page,ctx=this.ctx,key='__pcnxHome_'+crypto.randomUUID().replaceAll('-','');
    let live=true;
    const invalidate=()=>{live=false;};
    const bindings=[];
    const on=(obj,event,fn)=>{obj.on(event,fn);bindings.push([obj,event,fn]);};
    const valid=()=>live&&this.page===page&&this.ctx===ctx&&!page.isClosed()&&page.url()===`${origin}/#/home`&&ctx.pages().length===1&&ctx.pages()[0]===page;
    const dispose=async()=>{
      live=false;for(const [obj,event,fn] of bindings)obj.off(event,fn);
      await page?.evaluate(k=>{window[k]?.dispose();delete window[k];},key).catch(()=>{});
    };
    try{
      if(!page||!ctx||!valid())return null;
      for(const event of ['close','crash','framenavigated','frameattached','framedetached'])on(page,event,invalidate);
      on(page,'request',r=>{if(r.isNavigationRequest())invalidate();});
      on(ctx,'close',invalidate);on(ctx,'page',invalidate);
      on(page,'console',m=>{if(m.type()==='debug'&&m.text()===key)invalidate();});
      await page.evaluate(k=>{
        const state={changed:false,observer:null};
        const invalidate=()=>{state.changed=true;console.debug(k);};
        const proto=Element.prototype,descriptor=Object.getOwnPropertyDescriptor(proto,'attachShadow');
        if(!descriptor||typeof descriptor.value!=='function'||!descriptor.configurable)throw Error('Shadow observation unavailable');
        // Playwright Home selectors pierce open roots. MutationObserver subtree does
        // not: register every existing root, including nested ones, before proof.
        state.observer=new MutationObserver(invalidate);
        const roots=new Set();
        const observe=root=>{
          roots.add(root);
          state.observer.observe(root,{subtree:true,childList:true,attributes:true,characterData:true});
          for(const el of root.querySelectorAll('*'))if(el.shadowRoot)observe(el.shadowRoot);
        };
        // Attaching a root to an existing host emits no document mutation. Refuse
        // this proof immediately, even if that new tree is emptied before refresh.
        const attachShadow=function(...args){invalidate();return Reflect.apply(descriptor.value,this,args);};
        const covered=root=>roots.has(root)&&Array.from(root.querySelectorAll('*')).every(el=>!el.shadowRoot||covered(el.shadowRoot));
        state.unchanged=()=>Element.prototype.attachShadow===attachShadow&&!state.changed&&state.observer.takeRecords().length===0&&covered(document);
        state.dispose=()=>{state.observer.disconnect();roots.clear();if(proto.attachShadow===attachShadow)Object.defineProperty(proto,'attachShadow',descriptor);};
        window[k]=state;
        Object.defineProperty(proto,'attachShadow',{...descriptor,value:attachShadow});
        observe(document);
      },key);
      const refresh=async()=>{
        try{
          const home=()=>liveAuth?homeProof(this,{},liveAuthenticated,async p=>!await p.getByRole('button',{name:'Login with Enterprise Credentials',exact:true}).isVisible()&&await p.locator('input[type="password"]:visible,input[autocomplete="one-time-code"]:visible').count()===0):this.reportReviewResolved();
          if(!valid()||!await home()){invalidate();return false;}
          const unchanged=await page.evaluate(k=>!!window[k]&&window[k].unchanged(),key);
          if(!unchanged)invalidate();
          return unchanged&&valid();
        }catch{invalidate();return false;}
      };
      if(await refresh())return {valid,refresh,dispose};
    }catch{invalidate();}
    await dispose();return null;
  }
  // Only a live attended request may adopt the person's already-authenticated Home
  // after a worker invalidated this anchor. No navigation, routing, or latch clear.
  // The mark is provisional until the server's final proof and queue release.
  async recoverReviewedHome(attended){
    const guard=guardFor(this),mark=this.taskAuthInvalid,page=this.page,ctx=this.ctx,auth=this.auth,session=auth?.session,seed=this.taskSeed,checkpoint=this.sessionCheckpoint;
    if(!guard?.attendedBound(attended)||!mark||mark.context!==ctx||mark.anchor!==page||this.busy||this.authPending||this.passwordSubmission)return null;
    const proof=await this.attendedHomeProof({liveAuth:true});if(!proof)return null;
    const prior=attended.bound;let committed=false,adopted=false,snapshot;
    const owned=()=>this.taskAuthInvalid===null&&this.taskSeed===null&&this.sessionCheckpoint===null&&auth?.session===snapshot;
    const bound=()=>proof.valid()&&(!prior||prior())&&(!adopted||owned());
    attended.bound=bound;
    const valid=()=>proof.valid()&&this.page===page&&this.ctx===ctx&&this.auth===auth&&!this.busy&&!this.authPending&&!this.passwordSubmission&&guard.attendedBound(attended);
    const dispose=async()=>{
      if(adopted&&!committed){
        if(this.taskAuthInvalid===null)this.taskAuthInvalid=mark;
        if(this.taskSeed===null)this.taskSeed=seed;
        if(this.sessionCheckpoint===null)this.sessionCheckpoint=checkpoint;
        if(this.auth===auth&&auth.session===snapshot)auth.session=session;
      }
      await proof.dispose();if(attended.bound===bound)attended.bound=prior;
    };
    try{
      if(this.taskAuthInvalid!==mark||!valid()||!await proof.refresh()||!valid()){await dispose();return null;}
      snapshot=await captureSession(ctx,page,{pages:[]});
      if(!valid()||!await proof.refresh()||!valid()||this.taskAuthInvalid!==mark||this.taskSeed!==seed||this.sessionCheckpoint!==checkpoint||auth?.session!==session){await dispose();return null;}
      if(!auth){await dispose();return null;}
      this.taskAuthInvalid=null;this.taskSeed=null;this.sessionCheckpoint=null;auth.session=snapshot;adopted=true;
      const current=()=>valid()&&owned();
      return {valid:current,refresh:async()=>current()&&await proof.refresh()&&current(),commit:()=>{committed=true;},dispose};
    }catch(e){await dispose();throw e;}
  }
  async reportReviewResolved(options){return homeProof(this,options,p=>this.isAuthenticated(p));}
  // Only held-worker teardown may use live evidence without making an invalidated session reusable.
  // Dec 3 2026 (DEFECT-WORKERS-07): also refuses the Home-content forms switched on in HOME_BLOCKER_SWITCHES (none by default).
  async workerTeardownHome(options){
    return homeProof(this,options,liveAuthenticated,async p=>!await p.getByRole('button',{name:'Login with Enterprise Credentials',exact:true}).isVisible(),HOME_BLOCKER_SWITCHES);
  }
  async reportReviewStatus(){
    const [surface,home_verified]=await Promise.all([reportSurface(this.page),this.reportReviewResolved()]);
    return {...surface,home_verified,...(this.homeCheck?{home_check:{...this.homeCheck}}:{})};
  }
  async run(input, id, update) {
    let clock=Date.now();const mark=(key,message,extra)=>{const now=Date.now();update(message,{...extra?.(now),[key]:Math.max(0,now-clock)});clock=now;};
    const v0 = validate(input), blankProgram = isBlankProgramRequest(v0.report, v0.programs), v = blankProgram ? { ...v0, programs: ['ALL'] } : v0;
    let spec = withTitleOverride(reportById(v.report)); // workstream J: config.json report_title_overrides (search title only)
    if (blankProgram) spec = { ...spec, all_blank: true }; // L: run exactly like an all_blank report; the job keeps programs ['BLANK'] as its identity.
    if (this.busy) fail('BUSY', 'An export is already running.', 409);
    let task;
    // 0.18.45: everything before acquireReportPage returns is a check of a surface this export did not open (main runner only).
    try{
    await this.guardReportForm();
    if ((await this.status()).state!=='ready'&&await this.canConnect()) { update('Connecting to PCNX in the background'); await this.open({ interactive: false }); }
    if ((await this.status()).state !== 'ready') fail('SIGN_IN_REQUIRED', this.headless ? 'PCNX requires sign-in attention. Run Connect-PCNX.ps1, complete any verification, then retry the export.' : this.authMessage || 'Open PCNX and sign in to Divine Healthcare first.', 409);
    await this.guardReportForm();
    task = await this.acquireReportPage(spec);
    }catch(e){throw this.preserveTaskReview?e:mainSurface(e);}
    this.busy = true;
    const p = task.page;
    let viewer, download, result, primary,interruptedStage,confirmationReason,preserveSurface=false,stage='report_setup';
    let viewerFrom=null;const runDone=runStarted(); // workstream J (report-viewer-wait.mjs)
    const reviewDate=reason=>{
      preserveSurface=true;interruptedStage??=stage;confirmationReason??=reason;stage='report_date_confirmation';
      if(reason==='probe_timeout'&&interruptedStage==='wait_report_popup')
        return new ReportError('REPORT_DATE_REVIEW_REQUIRED','The date-validation check timed out after Process. PCNX may have run the report. Its window was preserved for review.',409);
      return new ReportError('REPORT_DATE_REVIEW_REQUIRED',reason==='date_entry_rejected'?'PCNX did not register the requested report dates. The report form was preserved for review; no alternate dates or unverified export were accepted.':'The report date confirmation requires review in the dedicated PCNX window. No dates were changed and no unverified warning was accepted.',409);
    };
    const confirmation=reportDateConfirmation({runner:this,page:p,spec,request:v,origin,dateText,provider,review:reviewDate});
    try {
      stage='report_search';
      mark('report_connect_ms','Opening report filters');
      // Timing only: report_filters_ms split into catalog search, form open and filter entry (they add up to it).
      let lap=clock;const phase={},split=(k,now=Date.now())=>{phase[k]=Math.max(0,now-lap);lap=now;};
      let process = p.locator(`[id="nxSubmitButton_${spec.form_id}"]`);
      if (!(await process.isVisible())) {
        const discard = p.getByRole('button', { name: 'Discard', exact: true });
        if (await discard.isVisible()) { await this.guardReportForm(); await discard.click(); await p.waitForURL(`${origin}/#/home`); }
        if (!p.url().endsWith('/home')) fail('FORM_OPEN', 'Return the dedicated PCNX window to its home screen before exporting.', 409);
        await findReport(this,p,spec);split('report_search_ms');
        if (!spec.form_id) { spec = { ...spec, form_id: await pinFormId(p) }; process = p.locator(`[id="nxSubmitButton_${spec.form_id}"]`); }
      }
      await process.waitFor({ state: 'visible', timeout: 60000 });
      phase.report_search_ms??=0;split('report_form_ms');
      stage='report_filters';
      update('Selecting Divine Healthcare');
      await p.getByRole('button', { name: `${spec.provider} Clear`, exact: true }).click();
      await p.getByRole('option', { name: provider, exact: true }).click();
      if (spec.program) await p.getByRole('option', { name: programs[0], exact: true }).waitFor({ state: 'visible' });
      update('Setting report dates');
      if (spec.patient) await p.getByRole('textbox', { name: spec.patient, exact: true }).fill('');
      for (const field of spec.clear || []) await p.getByRole('button', { name: `${field} Clear`, exact: true }).click();
      const criteria = spec.reporting_criteria && ['Report Criteria', spec.reporting_criteria];
      const choices = [...(spec.choices || []), ...(criteria ? [criteria] : []), ...(spec.date_bases ? [[spec.basis_label ?? 'Date Selector', spec.date_bases[v.date_basis]]] : [])];
      const dropdown = label => p.locator('.p-dropdown').filter({ has: p.getByRole('combobox', { name: label, exact: true, includeHidden: true }) });
      const verifyChoice = async (label, value) => {
        if ((await dropdown(label).locator('.p-dropdown-label').innerText()).trim() !== value) fail('FILTER_MISMATCH', `PCNX did not retain ${label}.`, 502);
      };
      for (const [label, value] of choices) {
        await dropdown(label).getByRole('button', { name: 'dropdown trigger', exact: true }).click();
        await p.getByRole('option', { name: value, exact: true }).click();
        await verifyChoice(label, value);
      }
      const dates={confirmation,dateText,mismatch:diagnostic=>{throw Object.assign(new ReportError('FILTER_MISMATCH','PCNX did not retain the requested dates and date basis.',502),{mismatch:diagnostic});}};
      await enterReportDates(p,spec,v,dates);
      if (spec.program) await p.getByRole('button', { name: `${spec.program} Clear`, exact: true }).click();
      update('Selecting programs');
      const all = v.programs[0] === 'ALL';
      if (spec.program && all && !spec.all_blank) await p.getByRole('button', { name: `${spec.program} All`, exact: true }).click();
      else if (spec.program && !all) for (const name of v.programs) await p.getByRole('option', { name, exact: true }).click();
      if(confirmation.eligible)await confirmation.check();
      await verifyReportDates(p,spec,v,dates);
      const opts = await p.getByRole('option').evaluateAll(es => es.map(e => ({ name: e.textContent.trim(), selected: e.classList.contains('ui-state-highlight') })));
      const live = opts.filter(x => x.name.startsWith('DIVI ')).map(x => x.name);
      const picked = opts.filter(x => x.selected).map(x => x.name);
      if ((spec.program && !live.length) || !selectedMatches(picked, spec.program && !(all && spec.all_blank) ? [provider, ...(all ? live : v.programs)] : [provider]))
        fail('FILTER_MISMATCH', 'The selected provider/programs could not be verified. Nothing was exported.', 502);
      if (criteria) await verifyChoice(...criteria);
      const formDefaults = spec.default_controls ? await readControlDefaults(p, spec) : null; // workstream J: left untouched, recorded
      mark('report_filters_ms','Running PCNX report',now=>{split('report_entry_ms',now);return phase;});
      const popupDeadline=Date.now()+180000;
      // Dec 3 2026 (DEFECT-REPORT-10): only a popup that fires after this job's Process click is dispatched is its viewer; an earlier
      // one (another pending PCNX operation) is ignored by the predicate and the wait goes on to the same deadline.
      let processClicked=false;
      const popup = p.waitForEvent('popup', { timeout: 180000, ...(REPORT_VIEWER_BINDING ? { predicate: () => processClicked } : {}) });
      popup.catch(() => {});
      stage='process_click';
      await confirmation.perform(()=>{processClicked=true;return process.click();});
      stage='wait_report_popup';viewerFrom=Date.now();
      viewer = await waitReportPopup(popup,confirmation,{deadline:popupDeadline,validation:active=>checkRejectedReportDates(p,spec,active,reviewDate)});
      stage='wait_report_viewer';viewerFrom=Date.now();
      update('Waiting for PCNX report viewer');
      await viewer.waitForURL('https://lasapcnx.netsmartcloud.com/AvatarNX-ReportViewer/View.aspx?**', { timeout: 180000, waitUntil: 'domcontentloaded' });
      update('Waiting for report export controls');
      const frame = viewer.frameLocator('#Viewer');
      stage='wait_export_controls';
      await frame.getByRole('button', { name: 'Export', exact: true }).waitFor({ state: 'visible', timeout: spec.history ? 600000 : 180000 });
      // Inspect only the report header/empty-result marker; do not log patient records.
      const content = frame.frameLocator('iframe[id$="_iframe"]:visible');
      update('Verifying report date header');
      stage='verify_report_header';
      let empty = false;
      if (spec.header_combine) { // workstream J (report-header.mjs): all heading matches combined; structure-only diagnostic on failure
        const h = await readCatalogHeader(content, spec, v);
        empty = h.empty;
        if (!h.ok) {
          // 0.18.48 (integration review): shapes and counts only in combine mode; never the dates themselves.
          console.error(JSON.stringify({ event: 'date_header_mismatch', date_shapes: dateShapes(h.text), date_count: (h.text.match(/\d{1,2}\/\d{1,2}\/\d{4}/g) || []).length, characters: h.characters }));
          throw Object.assign(new ReportError('REPORT_MISMATCH', 'The report header did not confirm the requested date range and basis.', 502), { header: h.diagnostic });
        }
      } else if (!spec.history || v.format === 'xlsx') {
      const heading = content.getByText(spec.heading ? new RegExp(spec.heading, 'i') : spec.id === 'financial-eligibility-change' ? /Changes\s+for\s+/i : spec.id === 'census' ? /Provider\s+Site\s+Admission\s+Dates\s*:/i : ['discharge-reason','county-aid-code','diagnosis-history'].includes(spec.id) ? /Parameters\s+Selected\s*:/i : /Date\s*Range\s*:/i).first();
      await heading.waitFor({ state: 'visible', timeout: 30000 });
      const header = await (spec.header_parent || ['discharge-reason','county-aid-code','diagnosis-history'].includes(spec.id) ? heading.locator('..') : heading).innerText();
      empty = await content.getByText('No Data Found for Selected Parameters', { exact: true }).count() > 0;
      if (!headerMatches(header, v)) {
        console.error(JSON.stringify({ event: 'date_header_mismatch', dates: header.match(/\d{1,2}\/\d{1,2}\/\d{4}/g) || [], characters: header.length }));
        fail('REPORT_MISMATCH', 'The report header did not confirm the requested date range and basis.', 502);
      }
      }
      mark('report_render_ms','Opening report export options');
      stage='report_export_options';
      await openExportDialog(frame);
      update(`Configuring ${v.format.toUpperCase()} export`);
      await frame.locator('#FormatOptions').selectOption({ label: v.format === 'csv' ? 'Separated Values (CSV)' : 'Microsoft Excel Record (XLSX)' });
      if (v.format === 'csv') {
        await frame.locator('#Delimiter').fill('"');
        await frame.locator('#Separator').fill(',');
        await frame.getByRole('radio', { name: 'Isolate Page/Report Sections', exact: true }).check();
        await frame.getByRole('radio', { name: 'Isolate Group Sections', exact: true }).check();
        await frame.getByRole('checkbox', { name: 'Preserve Date Formatting', exact: true }).check();
        await frame.getByRole('checkbox', { name: 'Preserve Number Formatting', exact: true }).uncheck();
      } else {
        await frame.getByRole('checkbox', { name: 'Export object formatting', exact: true }).waitFor({ state: 'visible' });
        await frame.getByRole('combobox').nth(1).selectOption({ label: 'Page Header' });
        for (const name of ['Export object formatting', 'Maintain relative object position', 'Maintain column alignment'])
          await frame.getByRole('checkbox', { name, exact: true }).check();
      }
      // Dec 3 2026 (DEFECT-REPORT-11): only a download that fires after this job's OK click is dispatched is its file (arm() below).
      download = watchDownload(this.ctx, spec.id === 'census' || spec.history ? 600000 : 120000, viewer, { bound: REPORT_DOWNLOAD_BINDING });
      mark('report_export_options_ms','Waiting for the report download');
      const okButton = frame.getByRole('button', { name: 'Ok', exact: true });
      download.arm(); await okButton.click();
      stage='wait_report_download';
      const dl = await download.promise;
      update('Receiving report file');
      if (await dl.failure()) fail('DOWNLOAD_FAILED', 'PCNX or Chrome blocked the download. Check the report window.', 502);
      await mkdir(this.dir, { recursive: true });
      const name = `${v.report}${v.date_basis ? `_${v.date_basis}` : ''}_${v.start_date}_${v.end_date}_${id}.${v.format}`;
      const file = path.join(this.dir, name);
      await dl.saveAs(`${file}.partial`);
      mark('report_download_ms','Validating downloaded report');
      stage='validate_report';
      const {bytes,csv,sha256} = await readExport(`${file}.partial`, v.format, spec, v);
      await rename(`${file}.partial`, file);
      if (spec.history && csv && !headerMatches(csv.rows.slice(0,csv.header < 0 ? undefined : csv.header).flat().join(' '),v)) fail('REPORT_MISMATCH','Source CSV parameters did not confirm the requested dates and basis.',502);
      const field = spec.date_field ? scopeField(spec, v) : spec.id === 'medication-history' ? 'Medication Review Date' : spec.id === 'diagnosis-history' ? (v.date_basis === 'diagnosis-date' ? 'Diagnosis Date' : 'Dx Form Submission Date') : spec.id === 'financial-eligibility-change' ? 'Date of Change' : spec.id === 'county-aid-code' ? '271 Posted Date' : spec.id === 'census' ? 'Site Admission Date' : spec.id === 'discharge-reason' ? 'Date of Discharge' : spec.id === 'authorization-status' ? ({ 'authorization-end': 'End Date', 'authorization-start': 'Begin Date' })[v.date_basis] : 'Date of Service';
      const scope = csv ? dateScope(csv, field, v) : null;
      const warnings = scope && (scope.before_start || scope.after_end || scope.missing_or_unreadable || scope.unavailable) ? ['PCNX returned dates outside the requested range or dates that could not be checked. All source records are preserved; review date_scope before reconciliation.'] : [];
      result = { name, bytes, sha256, empty: csv ? csv.empty : empty, ...(csv ? { records: csv.records, header_row: csv.header < 0 ? null : csv.header + 1, charset: csv.charset, ...(spec.status ? { source_batch_status: csv.source_batch_status, empty_marker: csv.empty_marker } : {}) } : {}), format: v.format, date_basis: spec.date_bases?.[v.date_basis] || spec.date_basis, ...(spec.status ? { batch_status: spec.status } : {}), programs: spec.agency_wide ? ['ALL'] : all ? live : v.programs };
      if (spec.id === 'county-aid-code') warnings.push('Eligibility Period, not request dates or 271 Posted Date, defines coverage. Missing responses do not establish ineligibility.');
      if (spec.id === 'financial-eligibility-change') warnings.push('Financial eligibility audit entries include previous values and open-ended setup dates. They do not independently establish monthly Medi-Cal eligibility.');
      if (spec.history) {
        warnings.push(spec.purpose);
        if (spec.id === 'medication-history') warnings.push('PCNX and the guide label only Begin/End Date; the underlying medication date basis is unconfirmed. Empty history does not establish absence of medication treatment. Symptoms apply to all drugs on a form.');
        if (csv?.omitted_fields?.length) warnings.push('Crystal CSV omits Diagnosing Practitioner. It is null, not shifted into Submitted By; original source bytes are retained.');
        Object.assign(result,{source_layout:csv?.source_layout,omitted_fields:csv?.omitted_fields});
      }
      Object.assign(result, { date_scope: scope, warnings, ...(criteria ? { reporting_criteria: spec.reporting_criteria } : {}) });
      if (reportById(v.report).form_id === null) result.observed_form_id = spec.form_id; // 0.18.45: pin it in catalog-plans-drafts.mjs once confirmed.
      if (formDefaults) { result.form_defaults = formDefaults; warnings.push('Some PCNX filters were left at their form defaults (form_defaults); the rows cover only what those defaults select.'); }
      if (spec.form_override) result.search_title = spec.form;
      if (spec.all_blank && all) Object.assign(result,{programs:['ALL'],available_programs:live,program_selection:'Blank program filter: all provider data (SAPC guide p32)'});
      if (blankProgram) Object.assign(result,{programs:[BLANK_PROGRAMS],program_selection:blankProgramSelection});
      await writeFile(`${file}.json`, JSON.stringify({ ...v, ...result, provider, generated_at: new Date().toISOString(), source: spec.form, purpose: spec.purpose }, null, 2));
      mark('report_validate_ms','Report validated; returning to Home');
      return result;
    } catch (e) {
      primary={primary_stage:stage,interrupted_stage:interruptedStage,confirmation_reason:confirmationReason,primary_code:reportCode(e instanceof ReportError?e.code:e.name==='TimeoutError'?'PCNX_TIMEOUT':'PCNX_ERROR'),...(e.mismatch?{mismatch:e.mismatch}:{}),...(e.header?{header:e.header}:{})};
      if(stage==='wait_report_viewer'||stage==='wait_report_popup')primary.viewer=viewerWaitState(viewer,viewerFrom); // workstream J
      // Snapshot before cleanup can close a popup or change the owned page.
      if(e.name==='TimeoutError'||e.code==='REPORT_DATE_REVIEW_REQUIRED'){
        let ownedPopupCount;try{ownedPopupCount=task.ownedPopupCount?.();}catch{}
        primary.surface=await reportSurface(p,{ownedPopupCount});
      }
      if (e instanceof ReportError) {e.report_failure=reportFailure(primary);throw e;}
      if (e.name === 'TimeoutError') {
        const source = String(e.stack || '').match(/report\.mjs:(\d+):(\d+)/)?.[0];
        console.error(JSON.stringify({event:'pcnx_timeout',source,download:e.download_diagnostics,report_failure:reportFailure(primary)}));
        throw Object.assign(new ReportError('PCNX_TIMEOUT', 'PCNX did not finish a step in time. Check the dedicated browser for a sign-in prompt, report error, or blocked download.', 502),{report_failure:reportFailure(primary)});
      }
      const source = String(e.stack || '').split('\n').find(line => /report\.mjs:\d+:\d+/.test(line))?.match(/report\.mjs:(\d+):(\d+)/)?.[0];
      const kind = /strict mode violation/i.test(e.message) ? 'ambiguous_control' : /detached/i.test(e.message) ? 'detached_frame' : /closed/i.test(e.message) ? 'closed_page' : 'other';
      console.error(JSON.stringify({ event: 'export_error', type: e.name || 'Error', kind, source }));
      throw Object.assign(new ReportError('PCNX_ERROR', 'The PCNX export stopped. Check the dedicated browser before trying again.', 502),{report_failure:reportFailure(primary)});
    } finally {
      download?.dispose();
      confirmation.dispose();
      // Keep the authenticated tab and context; restore Home after success or failure.
      let cleanup;
      try{
        if(this.preserveTaskReview&&viewer&&!viewer.isClosed()&&await viewer.locator(DIALOG_SELECTOR).count()){preserveSurface=true;cleanup=new ReportError('WORKER_REVIEW_REQUIRED','The report viewer has a warning that requires review in its original window.',409);cleanup.worker_review_required=true;}
        if(!preserveSurface)await viewer?.close();
      }catch{cleanup=new ReportError('REPORT_CLEANUP_FAILED','The owned report viewer could not close cleanly.',502);}
      try{await task.release({preserveSurface});}catch(e){cleanup=e;}finally{this.busy=false;runDone();}
      if(cleanup){
        if(result)result.cleanup_warning='The verified report was saved, but PCNX could not finish returning Home. The browser was kept open for review.';
        else {cleanup.report_failure=reportFailure({...primary,...(!primary?{primary_code:reportCode(cleanup.code),primary_stage:'report_cleanup'}:{}),cleanup_code:reportCode(cleanup.code)});throw cleanup;}
      }
      if(result&&!cleanup)mark('report_cleanup_ms','Report saved; PCNX returned to Home');
    }
  }
  // Read-only verdict for shutdown: true only when closing the browser cannot discard a form or dialog. Uses the
  // same Home check as status() (session_surface.at_home and discard_visible). Anything unverifiable is unsafe.
  async shutdownSurface(){
    if(this.busy)return {safe:false,reason:'browser_busy'};
    if(!this.browser&&!this.ctx&&!this.page)return {safe:true,reason:'not_launched'};
    const p=this.page,context=this.ctx;
    if(!p||p.isClosed()||!context)return {safe:false,reason:'surface_unknown'};
    if(context.pages().some(q=>q!==p&&!q.isClosed()))return {safe:false,reason:'extra_pages_open'};
    const surface=(await this.status()).session_surface;
    if(!surface?.at_home)return {safe:false,reason:'not_at_home'};
    if(surface.discard_visible||await p.locator('[id^="nxSubmitButton_"]:visible').count())return {safe:false,reason:'form_open'};
    if(await p.locator('[role="dialog"]:visible,[role="alertdialog"]:visible').count())return {safe:false,reason:'dialog_open'};
    return {safe:true,reason:'home'};
  }
  async close() { if(this.sessionRestoreBrowser?.isConnected())fail('SESSION_REUSE_CLEANUP_UNVERIFIED','The owned session probe requires browser review.',409);const browser=this.browser,context=this.ctx,page=this.page,auth=this.auth;if(auth?.cfg.reuse_session&&context&&page)try{await this.saveSession({page,context,auth});}catch{}await browser?.close();if(this.browser===browser){this.browser=null;this.ctx=null;this.page=null;this.taskSeed=null;} }
}
