import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { prepareAuth, autoSignIn, bootstrapTaskSession, settleOpeningOverlay } from './auth.mjs';
import { localVault } from './vault.mjs';
import { hasCatalogPatientScope, reportById, reportProvider, reports } from './catalog.mjs';
import {catalogName,hasCatalogEvidence,stageCatalog,publishCatalog,catalogProofFor,hasCatalogPeriodScope,catalogViewerProofRevision,attachmentDateProof,patientScopeProved,catalogEvidenceCode,catalogEvidenceMessage,catalogRejected} from './catalog-evidence.mjs';
import { todayPacific } from './catalog-plans-drafts.mjs';
import { pinFormId, scopeField } from './report-plans-drafts.mjs';
import { inspectCsv, CsvLimit, CsvSchemaError, CatalogSectionMismatch } from './csv.mjs';
import { maxWorkbookBytes, inspectWorkbook } from './ooxml.mjs';
import { admitValidation, downloadAdmission, runValidator, maxCsvBytes, smallCsvBytes, csvUnavailable, workbookUnavailable, validationUnavailable, isValidationUnavailable } from './catalog-validation.mjs';
import { readBoundedFile } from './bounded-file.mjs';
import {captureSession,installSessionStorage,sessionState,sessionStorage} from './session.mjs';
import {reportCode,reportFailure,reportSurface} from './report-diagnostics.mjs';
import {reportDateConfirmation,waitReportPopup} from './report-date-confirmation.mjs';
import {enterReportDates,verifyReportDates,checkRejectedReportDates} from './report-dates.mjs';
import {loginTransition} from './login-transition.mjs';
import {returnOwnedPrintout} from './printout-return.mjs';
import {reloadLockedHome,lockedHome} from './idle-session.mjs';
import {gatedBootstrap,routingAttempt,guardFor,isRefusal,noteRoutingFailure,routingFailure} from './auto-reconnect.mjs';
import { readCatalogHeader,readControlDefaults,dateShapes} from './report-header.mjs'; // workstream J
import {withTitleOverride} from './report-title-overrides.mjs'; // workstream J
import {runStarted,viewerWaitState} from './report-viewer-wait.mjs'; // workstream J: blank-viewer diagnosis
import {originalViewerPages,viewerUrl,wasReportViewer,watchReportViewer} from './report-viewer-proof.mjs';
import {catalogFormProof,retainCatalogForm} from './catalog-form-proof.mjs';
import {isBlankProgramRequest,BLANK_PROGRAMS,blankProgramSelection} from './program-scope.mjs';
import {opaqueShadowClear} from './opaque-shadow.mjs';
// 0.18.45: tags a main-window surface met before a job opened anything (hold-policy.mjs uses the same codes).
const mainSurface=e=>{if(e&&typeof e==='object'&&['UNEXPECTED_OPEN_FORM','WORKER_REVIEW_REQUIRED','REPORT_DATE_REVIEW_REQUIRED'].includes(e.code))e.main_surface=true;return e;};

export const origin = 'https://lasapcpcnx.netsmartcloud.com';
export const HOME_URL = `${origin}/#/home`;
export const DOCUMENT_CHART_URL = `${origin}/#/docking/view/chart`;
export const HOME_BLOCKERS = Object.freeze({
  dialogs:'[role="dialog"],[role="alertdialog"],[aria-modal="true"],dialog[open],.p-dialog,.p-dialog-mask,.p-confirm-dialog,.modal.show',
  forms:'[id^="nxSubmitButton_"],form,[role="form"]',
  embedded:'iframe,frame,object,embed',
  editors:'textarea:not([readonly]):not([disabled]),[contenteditable]:not([contenteditable="false"])',
  auth:'input[type="password"],input[type="email"],input[autocomplete~="username" i],input[autocomplete~="one-time-code" i],input[autocomplete~="current-password" i],input[autocomplete~="new-password" i],#idp-discovery-username',
  login:'#app-login-niam-unlock-button,#app-login-niam-login-button'
});
const visibleSelectors = s => s.split(',').map(sel=>sel==='dialog[open]'?sel:`${sel}:visible`).join(',');
// Any visible dialog, modal or overlay on a PCNX page.
export const DIALOG_SELECTOR = visibleSelectors(HOME_BLOCKERS.dialogs);
export const TASK_AUTH_INPUT_SELECTOR = visibleSelectors(HOME_BLOCKERS.auth);
const HOME_FORM_SELECTOR = visibleSelectors(HOME_BLOCKERS.forms);
const EMBEDDED_SELECTOR = visibleSelectors(HOME_BLOCKERS.embedded);
const HOME_LOGIN_SELECTOR = visibleSelectors(HOME_BLOCKERS.login);
const TEXT_FIELDS='input'+['hidden','button','submit','reset','image','checkbox','radio','color','range'].map(type=>`:not([type="${type}" i])`).join('');
const TASK_CHOICES='select,input[type="checkbox"],input[type="radio"]';
const pageSearches=new WeakMap();
// The signed-in vendor Home wraps its sole Explore input in a native form.
// Recheck the element, its associated controls and its live value in the caller's
// renderer turn. A second form or a user's pending query still requires review.
async function withExploreForm(page,read){
  if(page.url()!==HOME_URL||typeof page.evaluateHandle!=='function')return read(null);
  const allowed=await page.evaluateHandle(({href,receipt,otherBlockers})=>form=>{
    if(location.href!==href||form.matches(otherBlockers)||!form.matches('app-dashboard main app-homeview app-exploresearch form:not([role],[action],[method],[target])'))return false;
    const input=form.firstElementChild;
    return form.getRootNode()===document&&form.children.length===1&&!form.textContent.trim()&&
      input?.matches('input#homeviewSearchText[type="text"][aria-label="What can I help you find?"]')&&
      document.querySelectorAll('#homeviewSearchText').length===1&&
      form.elements.length===1&&form.elements[0]===input&&input.form===form&&
      !input.disabled&&!input.readOnly&&!input.isContentEditable&&input.checkVisibility()&&
      input.getBoundingClientRect().width>0&&input.getBoundingClientRect().height>0&&
      (input.value===''||receipt?.owns(input)===true);
  },{href:HOME_URL,receipt:await ownedSearchReceipt(page),otherBlockers:[HOME_BLOCKERS.dialogs,HOME_BLOCKERS.editors,HOME_BLOCKERS.login,'[id^="nxSubmitButton_"]'].join(',')}).catch(()=>null);
  try{return await read(allowed);}finally{await allowed?.dispose().catch(()=>{});}
}
async function hasBlockingControl(page,selector){
  const controls=page.locator(selector);
  if(!await controls.count())return false;
  return withExploreForm(page,allowed=>allowed?
    controls.evaluateAll((elements,allow)=>elements.some(e=>!allow(e)),allowed):true);
}
export async function homeSurfaceBlocked(page,{allowLogin=false,allowDialogs=false}={}){
  const controls=[HOME_FORM_SELECTOR,EMBEDDED_SELECTOR,visibleSelectors(HOME_BLOCKERS.editors),TASK_AUTH_INPUT_SELECTOR,...(allowDialogs?[]:[DIALOG_SELECTOR]),...(allowLogin?[]:[HOME_LOGIN_SELECTOR])];
  return await hasBlockingControl(page,controls.join(','))
    || await page.getByRole('button',{name:'Discard',exact:true}).isVisible()
    || !allowLogin&&await page.getByRole('button',{name:'Login with Enterprise Credentials',exact:true}).isVisible();
}

// One renderer turn immediately before a document tab is closed. The tab can still be on its
// read-only chart route or on the specific printout form opened by this request.
async function taskCloseClear(page,{href,ownedSubmitId,ownedForm,formProof,taskDocument,ownedInputs=[],signedOut=false,checkCompletion=false,choicesOnly=false,capture=false,allowedEmbed,allowedControl,requiredInputs=[],searchReceipt}){
  const printout=['Progress Note Printout','Patient Medications Printout'].includes(ownedForm)?ownedSubmitId:null;
  const buttons='button:visible,[role="button"]:visible,input[type="button"]:visible,input[type="submit"]:visible';
  const fields='textarea:not([readonly]):visible,[contenteditable]:not([contenteditable="false"]):visible';
  // A field is owned only while its original element and the job's last expected value both match.
  const inputs=[];
  for(const field of ownedInputs)if(await field.element.evaluate(e=>e.isConnected).catch(()=>false))inputs.push(field);
  const choices=visibleSelectors(TASK_CHOICES);
  const selectors=choicesOnly?[choices]:[DIALOG_SELECTOR,TASK_AUTH_INPUT_SELECTOR,HOME_FORM_SELECTOR,capture?HOME_BLOCKERS.embedded:EMBEDDED_SELECTOR,HOME_LOGIN_SELECTOR,buttons,fields,visibleSelectors(TEXT_FIELDS),choices];
  if(!choicesOnly&&!await opaqueShadowClear(page))return false;
  return await withExploreForm(page,explore=>page.locator(selectors.join(',')).evaluateAll((els,{href,printout,formProof,taskDocument,blockers,signedOut,checkCompletion,inputs,textFields,choicesOnly,choiceSelector,capture,allowedEmbed,allowedControl,requiredInputs,searchReceipt,explore})=>{
    if(location.href!==href||taskDocument&&document!==taskDocument)return false;
    const expected=e=>inputs.findLast(field=>field.element===e);
    if(requiredInputs.some(e=>!els.includes(e)||!e.isConnected||!expected(e)))return false;
    if(searchReceipt&&!requiredInputs.some(e=>searchReceipt.owns(e,'document')))return false;
    if(els.some(e=>{
      if(!e.matches(choiceSelector)||e.matches(':disabled'))return false;
      const field=expected(e);
      if(e.tagName!=='SELECT')return e.checked!==(field?field.value:e.defaultChecked);
      const options=[...e.options],selected=options.filter(o=>o.selected);
      if(field)return selected.length!==field.value.length||selected.some((o,i)=>o.value!==field.value[i]||field.labels&&o.label.trim()!==field.labels[i]);
      let defaults=options.filter(o=>o.defaultSelected);
      if(!e.multiple)defaults=defaults.length?defaults.slice(-1):e.size<=1?options.filter(o=>!o.matches(':disabled')).slice(0,1):[];
      return selected.length!==defaults.length||selected.some((o,i)=>o!==defaults[i]);
    }))return false;
    if(choicesOnly)return true;
    if(allowedEmbed&&!els.includes(allowedEmbed)||allowedControl&&!els.includes(allowedControl))return false;
    if(els.some(e=>e.matches(blockers.auth)||e.matches(blockers.embedded)&&e!==allowedEmbed||!checkCompletion&&e.matches(blockers.dialogs)))return false;
    const submits=els.filter(e=>e.id.startsWith('nxSubmitButton_'));
    const own=!!printout&&submits.length===1&&submits[0].id===printout&&(!formProof||submits[0]===formProof.submit&&formProof.href===href);
    if(submits.length&&!own)return false;
    if(formProof&&(capture||submits.length||href!==`${location.origin}/#/home`)&&(!own||!els.includes(formProof.discard)))return false;
    const forms=els.filter(e=>e.matches('form,[role="form"]')&&!explore?.(e));
    if(forms.length&&(!own||forms.length!==1||!forms[0].contains(submits[0])&&submits[0].form!==forms[0]))return false;
    return els.every(e=>{
      if(e!==allowedControl&&e.matches(textFields)&&!e.readOnly&&!e.matches(':disabled')&&(expected(e)?expected(e).value!==e.value:!!e.value.trim()))return false;
      if(e.matches('textarea,[contenteditable]')&&String(e.value??e.textContent??'').trim())return false;
      const label=(e.getAttribute('aria-labelledby')?.trim().split(/\s+/).map(id=>e.getRootNode().getElementById(id)?.textContent??'').join(' ')
        ||e.getAttribute('aria-label')||e.innerText||e.value||'').trim().replace(/\s+/g,' ');
      if(!signedOut&&(e.matches(blockers.login)||label==='Login with Enterprise Credentials'))return false;
      return own&&e===submits[0]||!e.matches('button,[role="button"],input[type="button"],input[type="submit"]')||
        !/^(?:save|submit|sign|finali[sz]e)\b/i.test(label)&&(label!=='Discard'||own&&(!formProof||e===formProof.discard));
    });
  },{href,printout,formProof,taskDocument,blockers:HOME_BLOCKERS,signedOut,checkCompletion,inputs,textFields:TEXT_FIELDS,choicesOnly,choiceSelector:TASK_CHOICES,capture,allowedEmbed,allowedControl,requiredInputs,searchReceipt,explore}))===true;
}
export const taskChoiceClear=(page,ownedInputs=[])=>taskCloseClear(page,{href:page.url(),ownedInputs,choicesOnly:true});
export const provider = reportProvider;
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
const catalogReview=reason=>Object.assign(new ReportError('WORKER_REVIEW_REQUIRED',
  'The report form requires review in its original window.',409),{worker_review_required:true,review_reason:reason});
export function validate(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail('INVALID_REQUEST', 'Send a JSON object.');
  const keys = ['report', 'start_date', 'end_date', 'programs', 'format', 'date_basis'];
  if (Object.keys(v).some(k => !keys.includes(k))) fail('INVALID_REQUEST', 'An unsupported filter was supplied.');
  const spec = reportById(v.report);
  if (!spec) fail('UNSUPPORTED_REPORT', 'Choose a report returned by /api/reports.');
  if (spec.date_bases ? !Object.hasOwn(spec.date_bases, v.date_basis) : v.date_basis !== undefined)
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
export function headerBasisMatches(header, v) {
  const basis = ({'diagnosis-date':'Diagnosis Date','diagnosis-entry':'Submission Date'})[v.date_basis] || reportById(v.report)?.date_bases?.[v.date_basis];
  return !basis || header.replace(/\s+/g, ' ').includes(basis);
}
export function headerMatches(header, v) {
  const dates = (header.match(/\d{1,2}\/\d{1,2}\/\d{4}/g) || []).map(d => { const [m, day, y] = d.split('/'); return `${y}-${m.padStart(2, '0')}-${day.padStart(2, '0')}`; });
  return dates.includes(v.start_date) && (dates.includes(v.end_date) || reportById(v.report)?.end === null) && headerBasisMatches(header, v);
}
export function selectedMatches(actual, expected) {
  return actual.length === expected.length && expected.every(p => actual.includes(p));
}
export function inspectExport(data, format = 'xlsx', spec) {
  const size = data.length;
  if (size < 100) fail('INVALID_DOWNLOAD', 'PCNX returned an empty or incomplete file.', 502);
  if (format === 'csv') {
    if (size > maxCsvBytes) throw csvUnavailable({retryable:false});
    try { return {bytes:size,csv:inspectCsv(data,spec)}; }
    catch (e) {
      if (e instanceof CsvLimit) throw csvUnavailable({retryable:false});
      if (e instanceof CsvSchemaError || e instanceof CatalogSectionMismatch) {
        const code = e instanceof CsvSchemaError ? 'IMPORT_INVALID' : 'REPORT_MISMATCH';
        throw Object.assign(new ReportError(code, e.message, 502), {review_reason:'catalog_result_mismatch'});
      }
      fail('INVALID_DOWNLOAD', spec?.history ? e.message : 'PCNX did not return a recognizable CSV report.', 502);
    }
  }
  const workbook=inspectWorkbook(data);
  if(workbook.resourceLimited)throw workbookUnavailable();
  if(!workbook.valid)invalidWorkbook();
  return {bytes:size,csv:null};
}
const invalidWorkbook=()=>fail('INVALID_DOWNLOAD', 'The download did not contain a complete, readable Excel workbook.', 502);
const catalogLimit = format => format === 'csv' ? maxCsvBytes : maxWorkbookBytes;
export function readCatalogBytes(file,format,maxBytes=catalogLimit(format)){
  return readBoundedFile(file,maxBytes,{
    limited:()=>validationUnavailable(format,{retryable:false}),
    changed:()=>format === 'csv' ? new ReportError('INVALID_DOWNLOAD','The CSV could not be read as a complete source file.',502)
      : new ReportError('INVALID_DOWNLOAD','The download did not contain a complete, readable Excel workbook.',502)
  });
}
function withCatalogFile(file,format,verify,{send,signal}={}){
  return lstat(file).then(({size})=>{
    if (size > catalogLimit(format)) throw validationUnavailable(format,{retryable:false});
    const maxBytes = format === 'csv' && size <= smallCsvBytes ? smallCsvBytes : catalogLimit(format);
    const validate = () => admitValidation(format,size,async()=>{
      const data = await readCatalogBytes(file,format,maxBytes);
      if (signal?.aborted) throw new ReportError('REQUEST_ABORTED','The download request was closed.',499);
      return verify(data);
    },{signal});
    return send ? downloadAdmission(format,size,async()=>send(await validate())) : validate();
  });
}
export async function inspectExportAsync(data,format='xlsx',spec,catalogWorkbookRows=false){
  if(data.length>catalogLimit(format))throw validationUnavailable(format);
  return admitValidation(format,data.length,()=>runValidator(data,{format,spec,workbookRows:catalogWorkbookRows}));
}
export function readExport(file,format='xlsx',spec){
  return withCatalogFile(file,format,data=>runValidator(data,{format,spec},{transfer:true}));
}
function catalogOptions(v,spec,{programs=v.programs,defaults,scopeRequired=false,dateField,viewerDates=false,formChoices=false}={}){
  return {format:v.format,spec,catalog:{filters:v,scope:{provider,programs,defaults,viewerDates,formChoices:formChoices===true},scopeRequired,dateField}};
}
export async function inspectCatalogResult(data,v,spec=reportById(v.report),scope){
  if(data.length>catalogLimit(v.format))throw validationUnavailable(v.format);
  return admitValidation(v.format,data.length,()=>runValidator(data,catalogOptions(v,spec,scope)));
}
export function inspectCatalogFile(file,v,spec=reportById(v.report),scope,{beforeInspect,send,signal}={}){
  return withCatalogFile(file,v.format,async data=>{
    const expected = beforeInspect ? await beforeInspect(data) : scope;
    if (expected === null) return null;
    return runValidator(data,catalogOptions(v,spec,expected),{transfer:true,returnData:true,signal});
  },{send,signal});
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
export async function openExportDialog(frame,beforeClick){
  for(let n=0;n<2;n++){
    await beforeClick?.();
    await frame.getByRole('button',{name:'Export',exact:true}).click();
    if(await frame.locator('#FormatOptions').waitFor({state:'visible',timeout:15000}).then(()=>true,()=>false))return;
  }
  fail('EXPORT_DIALOG_UNAVAILABLE','Report export options did not open after two attempts. The browser session was retained.',502);
}

export async function ownedSearchReceipt(page){
  const receipt=pageSearches.get(page);
  if(!receipt||await receipt.evaluate(r=>r.connected()).catch(()=>false))return receipt??null;
  if(pageSearches.get(page)===receipt)pageSearches.delete(page);
  await receipt.dispose().catch(()=>{});
  return null;
}
export async function rememberOwnedSearch(page,input,value,kind){
  const prior=pageSearches.get(page);
  const receipt=await input.evaluateHandle((e,{value,kind})=>{
    let active=e.isConnected&&e.value===value;
    const dispose=()=>{active=false;e.removeEventListener('input',dispose,true);};
    e.addEventListener('input',dispose,true);
    return {owns:(node,purpose)=>active&&(!purpose||purpose===kind)&&node===e&&e.isConnected&&e.value===value,connected:()=>e.isConnected,dispose};
  },{value,kind});
  pageSearches.set(page,receipt);
  if(prior){await prior.evaluate(r=>r.dispose()).catch(()=>{});await prior.dispose().catch(()=>{});}
}
export async function findReport(r,p,spec,{timeout=8000}={}){
  const context=r.ctx,search=p.getByRole('textbox',{name:'What can I help you find?',exact:true});
  const safe=async()=>r.page===p&&r.ctx===context&&!p.isClosed()&&p.url()===`${origin}/#/home`&&!await p.getByRole('button',{name:'Discard',exact:true}).isVisible()&&await p.locator('[id^="nxSubmitButton_"]:visible').count()===0&&await r.isAuthenticated(p);
  for(let attempt=0;attempt<2;attempt++){
    if(!await safe())fail('UNEXPECTED_OPEN_FORM','Report search requires authenticated Home. The current page was preserved.',409);
    const input=await search.evaluateHandle(e=>e);
    try{
      if(!await homeDomVerified(p)||!await safe())fail('UNEXPECTED_OPEN_FORM','Report search requires clean Home. Existing fields were preserved.',409);
      const prior=pageSearches.get(p);
      if(!await input.evaluate((e,receipt)=>e.isConnected&&(e.value===''||receipt?.owns(e)),prior??null))
        fail('UNEXPECTED_OPEN_FORM','The Home search field changed. Its text was preserved.',409);
      // Re-open autocomplete only on the same field whose previous query the connector owns.
      if(await input.inputValue())await input.fill('');
      await input.fill(spec.form);
      await rememberOwnedSearch(p,input,spec.form,'catalog');
    }finally{await input.dispose().catch(()=>{});}
    const row=p.getByRole('row').filter({has:p.getByRole('button',{name:`Undock ${spec.form}`,exact:true})});
    try{await row.getByText(spec.form,{exact:true}).click({timeout});return;}
    catch(e){
      if(e.name!=='TimeoutError'||attempt)throw e;
      if(!await safe()||await search.inputValue()!==spec.form||!await homeDomVerified(p))fail('UNEXPECTED_OPEN_FORM','Report search changed before recovery. The current page was preserved.',409);
      await p.reload({waitUntil:'domcontentloaded'});
      // Propagation: the page was verified authenticated Home (safe()) just before this reload.
      const restored=await r.bootstrapTaskSession(p,()=>r.isAuthenticated(p),{propagate:true});
      if(!restored.ready)fail('SIGN_IN_REQUIRED','PCNX requires verification after refreshing its Home search.',409);
      if(r.preserveTaskReview&&r.ctx.pages().some(page=>page!==p&&!page.isClosed())){const e=new ReportError('WORKER_REVIEW_REQUIRED','Report search opened an unexpected popup. Review its original window.',409);e.worker_review_required=true;throw e;}
      if(context.pages().some(page=>page!==p&&!page.isClosed()&&restored.popups.includes(page)))
        throw catalogReview('catalog_form_unverified');
      r.authStats.report_search_reloads=(r.authStats.report_search_reloads||0)+1;
    }
  }
}

// Why a post-return sign-in check failed: counts and flags only, no page text beyond fixed dialog titles.
async function cleanupAuthShape(page){
  try{
    return await page.evaluate(({dialogs,login})=>{
      const shown=e=>e.checkVisibility({visibilityProperty:true});
      const ds=[...document.querySelectorAll(dialogs)].filter(shown);
      const logout=[...document.querySelectorAll('button,[role="button"],a')].filter(e=>e.textContent.trim()==='Logout');
      return {route:location.hash.slice(0,20).replace(/[^#/a-z]/gi,''),dialogs:ds.length,
        dialog_titles:ds.map(e=>e.querySelector('.p-dialog-title,.p-dialog-header,[role="heading"]')?.textContent.trim()).filter(t=>t&&/^[A-Za-z ]{1,40}$/.test(t)).slice(0,4),
        logout:logout.length,logout_shown:logout.filter(shown).length,logout_aria_hidden:logout.filter(e=>e.closest('[aria-hidden="true"],[inert]')).length,
        login_controls:document.querySelectorAll(login).length,banner:/AVPM\s*\|\s*DIVI\s*\|/.test(document.body.innerText),
        submits:document.querySelectorAll('[id^="nxSubmitButton_"]').length};
    },{dialogs:HOME_BLOCKERS.dialogs,login:HOME_BLOCKERS.login});
  }catch{return {read:false};}
}

async function liveAuthenticated(page){
  return !!page&&!page.isClosed()&&new URL(page.url()).origin===origin&&await page.locator(HOME_LOGIN_SELECTOR).count()===0&&await page.getByRole('button',{name:'Logout',exact:true}).isVisible()&&/AVPM\s*\|\s*DIVI\s*\|/.test(await page.locator('body').innerText());
}

// One renderer turn for the final route, authentication, blockers and optional attended mutation check.
export async function homeDomVerified(page,mutationKey){
  if(!await opaqueShadowClear(page))return false;
  const search=await ownedSearchReceipt(page);
  const proof=await withExploreForm(page,explore=>page.evaluate(({href,blockers,mutationKey,textFields,choices,search,explore})=>{
    const visible=e=>{
      if(!e.isConnected)return false;
      const s=getComputedStyle(e);
      if(s.visibility!=='visible')return false;
      if(s.display==='contents')return [...e.childNodes].some(n=>{
        if(n.nodeType===1)return visible(n);
        if(n.nodeType!==3)return false;
        const range=document.createRange();range.selectNode(n);
        const r=range.getBoundingClientRect();return r.width>0&&r.height>0;
      });
      if(!e.checkVisibility())return false;
      const r=e.getBoundingClientRect();return r.width>0&&r.height>0;
    };
    const roots=[document];
    for(const root of roots)for(const el of root.querySelectorAll('*'))if(el.shadowRoot)roots.push(el.shadowRoot);
    const all=selector=>roots.flatMap(root=>[...root.querySelectorAll(selector)]);
    const name=e=>(e.getAttribute('aria-labelledby')?.trim().split(/\s+/).map(id=>e.getRootNode().getElementById(id)?.textContent||'').join(' ')
      ||e.getAttribute('aria-label')||e.innerText||(e instanceof HTMLInputElement?e.value:'')||'').replace(/\s+/g,' ').trim();
    const hiddenFromRole=e=>{
      for(let node=e;node;node=node.parentElement??node.getRootNode().host)
        if(node.matches('[aria-hidden="true"],[inert]'))return true;
      return false;
    };
    const buttons=all('button,[role~="button"],summary,input[type="button"],input[type="submit"],input[type="reset"],input[type="image"]').filter(visible);
    const changedChoice=all(choices).some(e=>{
      if(!visible(e)||e.matches(':disabled'))return false;
      if(e.tagName!=='SELECT')return e.checked!==e.defaultChecked;
      const options=[...e.options],selected=options.filter(o=>o.selected);
      let defaults=options.filter(o=>o.defaultSelected);
      if(!e.multiple)defaults=defaults.length?defaults.slice(-1):e.size<=1?options.filter(o=>!o.matches(':disabled')).slice(0,1):[];
      return selected.length!==defaults.length||selected.some((o,i)=>o!==defaults[i]);
    });
    const clear=!changedChoice&&!all(Object.values(blockers).join(',')).some(e=>(e.matches('dialog[open]')||visible(e))&&!explore?.(e))
      &&!all(textFields).some(e=>visible(e)&&!e.readOnly&&!e.disabled&&e.value.trim()&&!search?.owns(e))
      &&!buttons.some(e=>['Discard','Login with Enterprise Credentials'].includes(name(e))||/^(?:save|submit|sign|finali[sz]e)\b/i.test(name(e)));
    return {home:location.href===href,logout:buttons.some(e=>!hiddenFromRole(e)&&name(e)==='Logout'),
      divine:/AVPM\s*\|\s*DIVI\s*\|/.test(document.body?.innerText||''),
      clear:clear&&(!mutationKey||window[mutationKey]?.unchanged()===true)};
  },{href:HOME_URL,blockers:HOME_BLOCKERS,mutationKey,textFields:TEXT_FIELDS,choices:TASK_CHOICES,search:search??null,explore}));
  return !!proof&&Object.keys(proof).length===4&&['home','logout','divine','clear'].every(k=>proof[k]===true);
}
async function homeProof(r,{timeoutMs=3000,allowedPages}={},auth){
    const p=r.page,ctx=r.ctx;
    const budget=Number.isSafeInteger(timeoutMs)&&timeoutMs>=50&&timeoutMs<=3000?timeoutMs:3000,started=performance.now();
    const pages=allowedPages===undefined?[p]:Array.isArray(allowedPages)?[...allowedPages]:allowedPages;
    const owned=()=>!!p&&!!ctx&&!p.isClosed()&&r.page===p&&r.ctx===ctx&&p.url()===HOME_URL&&Array.isArray(pages)&&pages.includes(p)&&new Set(pages).size===pages.length&&ctx.pages().every(q=>pages.includes(q))&&pages.every(q=>q.isClosed()||ctx.pages().includes(q));
    let timer,result;
    try{result=await Promise.race([(async()=>{
      if(!owned())return 'ownership_or_route';
      if(await homeSurfaceBlocked(p))return 'dialog_or_form';
      if(!await auth(p))return 'authentication';
      if(!owned()||await homeSurfaceBlocked(p)||!await homeDomVerified(p)||!owned())return 'surface_changed';
      return 'verified';
    })(),new Promise(resolve=>{timer=setTimeout(()=>resolve('timed_out'),budget);})]);}
    catch{result='unavailable';}finally{clearTimeout(timer);}
    const elapsed=Math.max(0,performance.now()-started);
    if(result==='verified'&&elapsed>=budget)result='timed_out';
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
    if(this.page&&!this.page.isClosed())return true;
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
  async saveSession({page=this.page,context=this.ctx,auth=this.auth,pages=[],storage=auth?.session?.session_storage||{},canSave}={}) {
    if(!auth?.cfg.reuse_session||!context||!await this.isAuthenticated(page))return false;
    try{
      const snapshot=await captureSession(context,page,{pages});snapshot.session_storage=this.mergeTaskSeed({...storage,...snapshot.session_storage},page,context);
      if(!await this.isAuthenticated(page)||canSave&&!await canSave())return false;
      const hash=createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
      if(this.sessionCheckpoint?.vault===auth.vault&&this.sessionCheckpoint.hash===hash){auth.session=snapshot;this.authStats.session_unchanged=(this.authStats.session_unchanged||0)+1;return true;}
      await auth.vault.save('session',snapshot);auth.session=snapshot;this.sessionCheckpoint={vault:auth.vault,hash};this.noteAuth('session_saved');return true;
    }catch(e){this.noteAuth('session_save_failed');throw e;}
  }
  async acquireReportPage(spec,{rd=p=>p,reuseOnly=false}={}){
    if(!reuseOnly)await this.background();
    const p=this.page,context=this.ctx;
    if(!context||!await rd(this.isAuthenticated(p))){const held=await rd(this.modalError(p));if(held)throw held;fail('SIGN_IN_REQUIRED','PCNX sign-in is required before opening a report.',409);}
    const originals=new Set(context.pages());
    if([...originals].some(page=>page!==p&&!page.isClosed()&&(this.preserveTaskReview||wasReportViewer(page))))throw Object.assign(new ReportError('WORKER_REVIEW_REQUIRED','An unexpected page is open in the report session. Review its original window.',409),{worker_review_required:true});
    const home=async()=>p.url()===`${origin}/#/home`&&!await rd(p.getByRole('button',{name:'Discard',exact:true}).isVisible())&&await rd(p.locator('[id^="nxSubmitButton_"]:visible').count())===0;
    if(!await home())fail('UNEXPECTED_OPEN_FORM','Return the dedicated PCNX page to Home before exporting. The existing form was preserved.',409);
    const popups=new Set();let released=false,step='close_viewer';
    const track=page=>{popups.add(page);page.on('popup',track);};p.on('popup',track);
    this.noteAuth('report_page_reused');
    const owns=()=>this.ctx===context&&this.page===p&&!p.isClosed()&&
      !context.pages().some(page=>!originals.has(page)&&!page.isClosed());
    const check=async(formProof,operation)=>{
      if(!owns())throw catalogReview('catalog_form_unverified');
      const state=formProof?await formProof.check(operation):await home()&&await homeDomVerified(p)?'clear':'catalog_form_unverified';
      if(!owns()||!['clear','returned','discarded'].includes(state))throw catalogReview(owns()?state:'catalog_form_unverified');
      return state;
    };
    return {page:p,ownedPopupCount:()=>popups.size,release:async({preserveSurface=false,formProof}={})=>{
      if(released)return;released=true;
      try{
        if(preserveSurface)return;
        step='return_form';
        const returned=await check(formProof,'return');
        if(returned==='returned'){
          await p.locator('[id^="nxSubmitButton_"]:visible').or(
            p.getByRole('textbox',{name:'What can I help you find?',exact:true})).first().waitFor({state:'visible',timeout:5000});
          // The form stays visible behind Form Return, so it is found at once. Yes closes the dialog (and its mask)
          // asynchronously; until then Logout is outside the accessibility tree and the page reads as a dialog
          // over a signed-out page. Wait for PCNX's own close. A dialog that stays open is still a hold below.
          await p.locator(DIALOG_SELECTOR).first().waitFor({state:'hidden',timeout:10000}).catch(()=>{});
        }
        if(!await this.waitAuthenticated(p,returned==='returned'?5000:0)){
          console.error(JSON.stringify({event:'report_cleanup_auth',...await cleanupAuthShape(p)}));
          const held=await this.modalError(p);if(held)throw held;fail('SIGN_IN_REQUIRED','PCNX requires verification. The browser was kept open.',409);
        }
        if(!await home()){
          step='return_home';
          if(await check(formProof,'discard')!=='discarded')throw catalogReview('catalog_form_unverified');
          await p.waitForURL(`${origin}/#/home`);
        }
        step='verify_home';
        await p.getByRole('textbox',{name:'What can I help you find?',exact:true}).waitFor({state:'visible',timeout:15000});
        await p.locator('[id^="nxSubmitButton_"]:visible').waitFor({state:'hidden',timeout:15000});
        if(!await this.waitAuthenticated(p)||!await home()||!await homeDomVerified(p))throw catalogReview('catalog_home_unverified');
        this.noteAuth('report_home_returns');
        try{await this.saveSession();}catch{/* A cache failure must not invalidate the downloaded report. */}
      }catch(e){retainCatalogForm(p);this.noteAuth('report_cleanup_failed');const why=await formProof?.why?.().catch?.(()=>null)??null;console.error(JSON.stringify({event:'report_cleanup_failed',step,code:e.code||e.name||'Error',review:e.review_reason??null,why}));throw e.worker_review_required?e:catalogReview(step==='return_form'?'catalog_return_unverified':'catalog_form_unverified');}
      finally{p.off('popup',track);for(const page of popups)page.off('popup',track);}
    }};
  }
  async acquireTaskPage({documentTask=false}={}){
    const worker=this.preserveTaskReview,guarded=worker||documentTask;
    if(guarded&&this.taskReviewOrigin)throw Object.assign(new ReportError('WORKER_REVIEW_REQUIRED','The existing document task requires review in its original window.',409),{worker_review_required:true});
    try{await this.background();}catch(e){throw worker?e:mainSurface(e);} // Main window changed before this task opened a tab.
    const {ctx:context,page:anchor}=this.workerOrigin??this;
    if(documentTask&&!worker&&anchor&&context?.pages().some(p=>p!==anchor&&!p.isClosed()))throw mainSurface(new ReportError('WORKER_REVIEW_REQUIRED','An additional page is open in the dedicated PCNX session. Review its original window.',409));
    const taskOrigin=guarded?{ctx:context,page:anchor,taskPage:null,pages:anchor?[anchor]:[],serial:!worker}:null;
    if(taskOrigin)this.taskReviewOrigin=taskOrigin;
    const clearTask=()=>{if(taskOrigin&&this.taskReviewOrigin===taskOrigin)this.taskReviewOrigin=null;};
    const anchorUrl=anchor?.url();
    let page,taskDocument,baseline,seed,released=false,acquired=false,preserved=false,popups=[],signedOut=false,nativePrompt=false,onPrompt;
    const prompt=new Promise(resolve=>{onPrompt=resolve;});
    const onDialog=()=>{nativePrompt=true;onPrompt();};
    const stopWatching=()=>context?.off('dialog',onDialog);
    const inventory=(allowBlankPopup=false)=>{
      if(this.ctx!==context||!context||!anchor||anchor.isClosed()||page?.isClosed()||originalViewerPages(this,context).size)return false;
      const expected=page?[anchor,page]:[anchor],pages=context.pages();
      return new Set(pages).size===pages.length&&expected.every(p=>pages.includes(p))&&pages.every(p=>expected.includes(p)||allowBlankPopup&&!p.isClosed()&&p.url()==='about:blank');
    };
    const owns=allowBlankPopup=>!nativePrompt&&this.page===(page??anchor)&&inventory(allowBlankPopup);
    const hold=({issue,message='The document task surface requires review in its original window.',allowBlankPopup=false}={})=>{
      preserved=true;
      if(guarded){
        if(worker&&!acquired&&!allowBlankPopup)this.requiresManualStartupReview=true;
        const pages=new Set(taskOrigin.pages);
        try{for(const p of context.pages())pages.add(p);}catch{}
        for(const p of originalViewerPages(this,context))pages.add(p);
        taskOrigin.pages=[...pages];
      }
      return Object.assign((!documentTask&&issue)||new ReportError('WORKER_REVIEW_REQUIRED',message,409),{worker_review_required:true});
    };
    const inspect=async fn=>{
      if(!guarded)return fn();
      if(nativePrompt)throw hold();
      const interrupted={};
      const result=await Promise.race([fn(),prompt.then(()=>interrupted)]);
      if(result===interrupted||nativePrompt)throw hold();
      return result;
    };
    const signedOutHome=async p=>p.url()===`${origin}/#/home`&&await p.locator('#app-login-niam-login-button:visible').count()===1&&await p.evaluate(lockedHome,{idleLogin:true});
    const taskSignIn=diagnostics=>{
      this.noteAuth('task_session_failed');
      return Object.assign(new ReportError('SIGN_IN_REQUIRED','The owned task page could not reuse the verified PCNX session.',409),{auth_diagnostics:diagnostics});
    };
    const formControls='[id^="nxSubmitButton_"]:visible';
    const discard=p=>p.getByRole('button',{name:'Discard',exact:true}).isVisible();
    const anchorClear=async()=>anchor.url()===HOME_URL&&!await homeSurfaceBlocked(anchor);
    const anchorSafe=async()=>worker?anchorClear():anchor.url()===anchorUrl&&(anchorUrl!==HOME_URL||await homeDomVerified(anchor)&&await taskChoiceClear(anchor));
    const taskRoute=(href,formProof)=>!documentTask||href===HOME_URL||href===DOCUMENT_CHART_URL||formProof?.href===href;
    const captureClear=options=>inspect(async()=>{
      const href=page.url();
      if(!owns()||!taskRoute(href,options.formProof)||!await anchorSafe())return false;
      if(!await this.isAuthenticated(page)){
        if(owns()&&await signedOutHome(page))fail('SIGN_IN_REQUIRED','The document task signed out before capture was verified.',409);
        return false;
      }
      return await taskCloseClear(page,{...options,href,taskDocument,capture:true})&&owns()&&page.url()===href&&anchor.url()===anchorUrl;
    });
    const reviewError=async({finish=false,ownedSubmitId,ownedForm,formProof,requiredHome=false}={})=>{
      if(guarded&&!owns(!acquired))return hold();
      if(page.isClosed())return null;
      try{
        if(requiredHome&&!(owns()&&page.url()===`${origin}/#/home`&&await this.isAuthenticated(page)&&await page.getByRole('textbox',{name:'What can I help you find?',exact:true}).isVisible()&&!await page.locator(`${DIALOG_SELECTOR},${formControls}`).count()&&!await discard(page)&&owns())){
          return hold({message:'The owned read-only task did not return to clean Home; its original window was preserved.'});
        }
        if(!guarded)return null;
        const url=page.url(),startup=!acquired;
        if((startup?url!==HOME_URL:new URL(url).origin!==origin||!taskRoute(url,formProof))||!await this.isAuthenticated(anchor)||!await anchorSafe())return hold();
        const modal=await this.modalError(page);
        const submits=await page.locator(formControls).evaluateAll(es=>es.map(e=>e.id));
        const ownPrintout=finish&&(!documentTask||formProof)&&['Progress Note Printout','Patient Medications Printout'].includes(ownedForm)&&ownedSubmitId&&submits.length===1&&submits[0]===ownedSubmitId;
        const authenticated=await this.isAuthenticated(page);
        if(modal||await page.locator(`${DIALOG_SELECTOR},${TASK_AUTH_INPUT_SELECTOR},${EMBEDDED_SELECTOR}`).count())return hold({issue:modal?.code==='SIGN_IN_REQUIRED'?null:modal});
        if(!ownPrintout&&(submits.length||await discard(page)))return hold();
        if(!ownPrintout&&await hasBlockingControl(page,'form:visible,[role="form"]:visible'))return hold();
        signedOut=!authenticated&&await signedOutHome(page);
        const enterprise=page.getByRole('button',{name:'Login with Enterprise Credentials',exact:true});
        if(startup&&authenticated&&(!await homeDomVerified(page)||!await taskChoiceClear(page)))return hold();
        if((signedOut||authenticated&&!await enterprise.isVisible())&&owns(startup)&&page.url()===url){
          if(!owns())return hold({allowBlankPopup:authenticated&&startup});
          return null;
        }
      }catch{/* An unreadable surface requires review. */}
      return hold();
    };
    const release=async({ownedSubmitId,ownedForm,formProof,ownedInputs,requiredHome=false,preserveSurface=false,completedPrintout=false}={})=>{
      if(released||preserved)return;
      released=true;
      if(preserveSurface){const error=hold();if(documentTask)throw error;return;}
      try{
        if(guarded&&acquired&&ownedSubmitId&&(!documentTask||completedPrintout)&&owns()&&await inspect(()=>page.locator(DIALOG_SELECTOR).count())){
          if(!await inspect(anchorSafe)||!await inspect(()=>taskCloseClear(page,{href:page.url(),ownedSubmitId,ownedForm,formProof,taskDocument,ownedInputs,checkCompletion:true}))||!owns())throw hold();
          if(await inspect(()=>returnOwnedPrintout(page,DIALOG_SELECTOR,origin,{form:ownedForm,submitId:ownedSubmitId}))&&!await inspect(()=>this.waitAuthenticated(page)))throw hold();
        }
        const options={finish:true,ownedSubmitId,ownedForm,formProof,requiredHome};
        const review=await inspect(()=>reviewError(options));if(review)throw review;
        const releaseClear=()=>inspect(async()=>{
          const href=page.url();
          return owns()&&taskRoute(href,formProof)&&new URL(href).origin===origin&&await opaqueShadowClear(anchor)&&await taskCloseClear(page,{href,ownedSubmitId,ownedForm,formProof,taskDocument,ownedInputs,signedOut})&&owns()&&page.url()===href&&anchor.url()===anchorUrl;
        });
        if(guarded&&!await releaseClear())throw hold();
        let candidate=null,authLost=false,sessionPages;
        if(this.ctx===context){
          if(acquired&&await inspect(()=>this.isAuthenticated(page))){
            try{
              const pages=[...popups,anchor],latest={...seed,...await inspect(()=>sessionStorage(context,page,{pages}))};
              if(await inspect(()=>this.isAuthenticated(page))){
                candidate={context,anchor,baseline,latest};sessionPages=pages;
              }
            }catch{/* An incomplete session read must not replace the last verified seed. */}
          }
          authLost||=!acquired||!await inspect(()=>this.isAuthenticated(page));
        }
        if(guarded){
          const final=await inspect(()=>reviewError(options));if(final)throw final;
        }
        if(candidate){
          try{if(await inspect(()=>this.saveSession({page,context,pages:sessionPages,storage:candidate.latest,...(guarded?{canSave:releaseClear}:{})})))candidate.latest=this.auth.session.session_storage;else if(this.auth?.cfg.reuse_session)authLost=true;}catch{/* Cache failure must not invalidate captured evidence. */}
        }
        if(guarded){
          if(!await releaseClear()||!owns())throw hold();
          await page.close();
          if(this.ctx!==context||this.page!==page||anchor.isClosed()||context.pages().length!==1||context.pages()[0]!==anchor)throw hold();
          this.page=anchor;
          clearTask();
        }
        if(this.ctx===context){
          if(authLost||signedOut){this.taskAuthInvalid={context,anchor};this.authMessage='The task lost its PCNX session. The connector will verify the dedicated Home session before the next live request.';}
          else if(candidate)this.taskSeed=candidate;
        }
      }catch(e){if(guarded&&!e?.worker_review_required)throw hold();throw e;}
      finally{
        if(!preserved)stopWatching();
        if(!guarded&&!preserved){
          if(this.page===page)this.page=anchor&&!anchor.isClosed()?anchor:null;
          for(const popup of popups)await popup.close().catch(()=>{});
          await page.close().catch(()=>{});
        }
      }
    };
    try{
      if(worker&&(!owns()||!await anchorClear()))throw hold();
      if(!context||!await this.isAuthenticated(anchor)){
        if(worker){
          if(!owns()||!await signedOutHome(anchor)||!owns())throw hold();
          signedOut=true;
        }
        fail('SIGN_IN_REQUIRED','PCNX sign-in is required before opening a task page.',409);
      }
      baseline={...this.auth?.session?.session_storage,...await sessionStorage(context,anchor,{pages:[]})};seed=this.mergeTaskSeed(baseline,anchor,context);
      if(guarded){context.on('dialog',onDialog);taskOrigin.stopWatching=stopWatching;}
      if(guarded&&(!owns()||!await inspect(anchorSafe)||!owns()))throw hold();
      page=await context.newPage();
      if(taskOrigin){taskOrigin.taskPage=page;taskOrigin.pages.push(page);}
      if(guarded&&(this.page!==anchor||!inventory()))throw hold();
      if(guarded)this.page=page;
      this.authStats.task_pages++;
      await installSessionStorage(page,seed,{replace:true});
      if(guarded&&!owns())throw hold();
      this.page=page;
      await page.goto(`${origin}/#/home`,{waitUntil:'domcontentloaded'});
      // Propagation: the anchor was verified authenticated above; this routes a new owned tab of the same context.
      const canContinue=()=>!guarded||!nativePrompt&&this.ctx===context&&this.page===page&&!page.isClosed()&&!anchor.isClosed()&&context.pages().includes(anchor)&&context.pages().includes(page);
      const result=await inspect(()=>this.bootstrapTaskSession(page,()=>this.isAuthenticated(page),{propagate:true,allowedPages:[anchor],canContinue}));popups=result.popups??[];this.taskAuthDiagnostics=result.diagnostics;
      const review=await inspect(reviewError);if(review)throw review;
      if(guarded&&!result.ready&&!signedOut)throw hold();
      if(!result.ready||signedOut)throw taskSignIn(result.diagnostics);
      if(documentTask)taskDocument=await inspect(()=>page.evaluateHandle(()=>document));
      acquired=true;this.noteAuth('task_session_restored');
      return {page,release,...(documentTask?{owns,captureClear,choicesClear:ownedInputs=>taskCloseClear(page,{href:page.url(),ownedInputs,taskDocument,choicesOnly:true})}: {})};
    }catch(e){
      if(preserved)throw e;
      if(page){
        await release();
        if(worker&&signedOut&&e?.code!=='SIGN_IN_REQUIRED')throw taskSignIn();
      }else if(worker&&!signedOut)throw hold();
      else clearTask();
      throw e;
    }
  }
  async recoverSerialTaskHome(canReview,release=()=>{}){
    const review=this.taskReviewOrigin;
    if(!review?.serial||!canReview?.()||this.busy)return false;
    const {ctx,page:anchor,taskPage:task}=review;
    const current=()=>canReview()&&!this.busy&&this.taskReviewOrigin===review&&this.ctx===ctx&&(this.page===task||this.page===anchor);
    const pages=()=>[anchor,...(task&&!task.isClosed()?[task]:[])];
    const owned=()=>current()&&!anchor.isClosed()&&!originalViewerPages(this,ctx).size&&
      ctx.pages().length===pages().length&&ctx.pages().every(p=>pages().includes(p));
    const verified=p=>homeProof({ctx,page:p},{allowedPages:pages()},liveAuthenticated);
    try{
      if(!owned()||!await verified(anchor)||!await taskChoiceClear(anchor)||!owned())return false;
      if(task&&!task.isClosed()){
        if(this.page!==task||!await verified(task)||!await taskCloseClear(task,{href:HOME_URL})||!owned())return false;
        release(task);
        await task.close();
      }
      if(!owned()||ctx.pages()[0]!==anchor||!await verified(anchor)||!await taskChoiceClear(anchor)||!owned())return false;
      this.page=anchor;this.taskReviewOrigin=null;review.stopWatching?.();
      return true;
    }catch{return false;}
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
  async restoreSessionOnly(canAdopt) {
    const refused = () => new ReportError('SESSION_REUSE_UNAVAILABLE','No reusable PCNX session was verified at clean Home.',409);
    if (this.busy || this.authPending || this.passwordSubmission || this.taskAuthInvalid || this.sessionRestoreBrowser?.isConnected()) throw refused();
    if (this.page && !this.page.isClosed()) {
      let recovered=false;
      if(!await homeProof(this,{},liveAuthenticated)){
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
          if (!await homeProof(this,{},liveAuthenticated) || !canAdopt()) throw refused();
          proven=true;
        });
        recovered=true;
      }
      if (!await homeProof(this,{},liveAuthenticated) || !canAdopt()) throw refused();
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
      candidate = await pw.chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true,timeout:15000});
      const ctx = await candidate.newContext({acceptDownloads:true,storageState:saved.storage_state});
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
      while (!await homeProof(probe,{timeoutMs:Math.max(50,Math.min(3000,Math.floor(deadline-performance.now())))},liveAuthenticated)) {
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
    const onlyHome=(ctx,p)=>!!ctx&&!!p&&!p.isClosed()&&p.url()===HOME_URL&&ctx.pages().includes(p)&&ctx.pages().every(q=>q===p||q.isClosed());
    const source=()=>this.browser===browser&&this.ctx===context&&this.page===page&&onlyHome(context,page)&&browser.contexts().length===1&&browser.contexts()[0]===context;
    const safe=async()=>source()&&await this.reportReviewResolved()&&source();
    if(!await safe())fail('UNEXPECTED_OPEN_FORM','Background handoff requires the dedicated PCNX session at Home with no other open pages. Existing pages were preserved.',409);
    const snapshot=await captureSession(context,page,{pages:[]});
    snapshot.session_storage=this.mergeTaskSeed({...this.auth.session?.session_storage,...snapshot.session_storage},page,context);
    let next;
    try{
      next=await this.pw.chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});this.authStats.browser_launches++;
      const ctx=await next.newContext({acceptDownloads:true,storageState:snapshot.storage_state});
      await installSessionStorage(ctx,snapshot.session_storage);ctx.setDefaultTimeout(25000);ctx.setDefaultNavigationTimeout(60000);
      const p=await ctx.newPage();await p.goto(`${origin}/#/home`,{waitUntil:'domcontentloaded'});
      // Propagation: safe() verified the visible page at authenticated clean Home before the snapshot.
      const restored=await this.bootstrapTaskSession(p,()=>this.isAuthenticated(p),{propagate:true});
      if(!restored.ready)fail('SIGN_IN_REQUIRED','The background session could not be verified. The existing sign-in window was preserved.',409);
      for(const popup of restored.popups)await popup.close();
      if(!await homeProof({ctx,page:p},{},q=>this.isAuthenticated(q))||!await safe()
        ||!await homeDomVerified(p)||!await homeDomVerified(page)||!onlyHome(ctx,p)||!source())
        fail('UNEXPECTED_OPEN_FORM','The sign-in session changed during background handoff. Existing pages were preserved.',409);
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
    this.browser = await this.pw.chromium.launch({ channel: 'chrome', headless, chromiumSandbox: true });
    this.authStats.browser_launches++;
    let restored=sessionState(transfer||this.auth.session);
    try{this.ctx=await this.browser.newContext({acceptDownloads:true,...(restored?{storageState:restored.storage_state}:{})});}
    catch(e){if(!restored)throw e;this.noteAuth('session_restore_failed');restored=null;this.auth.session=null;this.ctx=await this.browser.newContext({acceptDownloads:true});}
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
  async attendedHomeProof({liveAuth=false,page=this.page,allowedPages=[page]}={}){
    const main=this.page,ctx=this.ctx,key='__pcnxHome_'+crypto.randomUUID().replaceAll('-','');
    const pages=[...allowedPages];
    let live=true;
    const invalidate=()=>{live=false;};
    const bindings=[];
    const on=(obj,event,fn)=>{obj.on(event,fn);bindings.push([obj,event,fn]);};
    const valid=()=>{
      if(!live||this.page!==main||this.ctx!==ctx||!pages.includes(page)||page.isClosed()||page.url()!==HOME_URL)return false;
      const actual=ctx.pages();
      return actual.length===pages.length&&new Set(actual).size===actual.length&&actual.every(p=>pages.includes(p)&&!p.isClosed());
    };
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
          const home=()=>liveAuth?homeProof(page===main&&pages.length===1?this:{page,ctx},{allowedPages:pages},liveAuthenticated):this.reportReviewResolved();
          if(!valid()||!await home()){invalidate();return false;}
          const unchanged=await homeDomVerified(page,key);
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
  // Worker teardown can use live evidence without making an invalidated session reusable.
  async workerTeardownHome(options){
    return homeProof(this,options,liveAuthenticated);
  }
  async reportReviewStatus(){
    const [surface,home_verified]=await Promise.all([reportSurface(this.page),this.reportReviewResolved()]);
    return {...surface,home_verified,...(this.homeCheck?{home_check:{...this.homeCheck}}:{})};
  }
  async run(input, id, update, {attempt,checkInterrupt} = {}) {
    let clock=Date.now();const mark=(key,message)=>{const now=Date.now();update(message,{[key]:Math.max(0,now-clock)});clock=now;};
    const v0 = validate(input), blankProgram = isBlankProgramRequest(v0.report, v0.programs), v = blankProgram ? { ...v0, programs: ['ALL'] } : v0;
    const name=catalogName(v0,id);
    if(!name)fail('INVALID_REQUEST','Invalid catalog export filename.');
    const file=path.join(this.dir,name);
    const evidenceReview=()=>new ReportError(catalogEvidenceCode,catalogEvidenceMessage,409);
    if(hasCatalogEvidence(file))throw evidenceReview();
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
    let viewer, viewerGuard, formProof, result, primary, captureFailure,interruptedStage,confirmationReason,preserveSurface=false,stage='report_setup';
    let viewerFrom=null;const runDone=runStarted(); // workstream J (report-viewer-wait.mjs)
    const viewerReview=()=>Object.assign(new ReportError('WORKER_REVIEW_REQUIRED','The report viewer requires review in its original window.',409),
      {worker_review_required:true,review_reason:viewerGuard.refusal()??'viewer_surface_unverified'});
    const requireViewer=async()=>{if(!await viewerGuard.clear())throw viewerReview();};
    const reviewDate=reason=>{
      preserveSurface=true;interruptedStage??=stage;confirmationReason??=reason;stage='report_date_confirmation';
      return new ReportError('REPORT_DATE_REVIEW_REQUIRED',reason==='date_entry_rejected'?'PCNX did not register the requested report dates. The report form was preserved for review; no alternate dates or unverified export were accepted.':'The report date confirmation requires review in the dedicated PCNX window. No dates were changed and no unverified warning was accepted.',409);
    };
    const confirmation=reportDateConfirmation({runner:this,page:p,spec,request:v,origin,dateText,provider,review:reviewDate});
    try {
      stage='report_search';
      mark('report_connect_ms','Opening report filters');
      await findReport(this,p,spec);
      if (!spec.form_id) spec = { ...spec, form_id: await pinFormId(p) };
      await p.locator(`[id="nxSubmitButton_${spec.form_id}"]`).waitFor({ state: 'visible', timeout: 60000 });
      formProof=await catalogFormProof(p,spec,HOME_BLOCKERS,provider);
      if(!formProof)throw catalogReview('catalog_form_unverified');
      viewerGuard=watchReportViewer(this,p,v.report,HOME_BLOCKERS,{format:v.format,formId:spec.form_id,request:v});
      const edit=async(operation,locator,action=element=>element.click({timeout:5000}))=>{
        if(!await formProof.edit(locator,operation,action)){
          const form_why=await formProof.why();
          // Structure only (control kinds, fields, moved flags, form wording): the live shape of a refused edit.
          console.error(JSON.stringify({event:'catalog_form_refused',report:v.report,form_why,diff:await formProof.diff()}));
          throw Object.assign(catalogReview('catalog_form_changed'),{form_why});
        }
      };
      const button=(label,kind='program')=>edit({kind,label},p.getByRole('button',{name:kind==='clear'?label+' Clear':label,exact:true}));
      const option=(label,kind='program',action)=>edit({kind,label},p.getByRole('option',{name:label,exact:true}),action);
      stage='report_filters';
      update('Selecting Divine Healthcare');
      await button(`${spec.provider} Clear`,'provider');
      await option(provider,'provider',async element=>{
        await element.click({timeout:5000});
        if(spec.program)await p.getByRole('option',{name:programs[0],exact:true}).waitFor({state:'visible',timeout:5000});
      });
      update('Setting report dates');
      if (spec.patient) await edit({kind:'text',label:spec.patient,expected:''},p.getByRole('textbox',{name:spec.patient,exact:true}),field=>field.fill(''));
      for (const field of spec.clear || []) await button(field,'clear');
      const criteria = spec.reporting_criteria && ['Report Criteria', spec.reporting_criteria];
      const choices = [...(spec.choices || []), ...(criteria ? [criteria] : []), ...(spec.date_bases ? [[spec.basis_label ?? 'Date Selector', spec.date_bases[v.date_basis]]] : [])];
      const dropdown = label => p.locator('.p-dropdown').filter({ has: p.getByRole('combobox', { name: label, exact: true, includeHidden: true }) });
      const verifyChoice = async (label, value) => {
        if ((await dropdown(label).locator('.p-dropdown-label').innerText()).trim() !== value) fail('FILTER_MISMATCH', `PCNX did not retain ${label}.`, 502);
      };
      for (const [label, value] of choices) {
        await edit({kind:'open',label,expected:value},dropdown(label).getByRole('button',{name:'dropdown trigger',exact:true}),async element=>{
          await element.click({timeout:5000});
          await p.getByRole('option',{name:value,exact:true}).waitFor({state:'visible',timeout:5000});
        });
        await edit({kind:'choose',label,expected:value},p.getByRole('option',{name:value,exact:true}));
        await verifyChoice(label, value);
      }
      const dates={confirmation,dateText,edit,mismatch:diagnostic=>{throw Object.assign(new ReportError('FILTER_MISMATCH','PCNX did not retain the requested dates and date basis.',502),{mismatch:diagnostic});}};
      await enterReportDates(p,spec,v,dates);
      if (spec.program) await button(`${spec.program} Clear`);
      update('Selecting programs');
      const all = v.programs[0] === 'ALL';
      if (spec.program && all && !spec.all_blank) await button(`${spec.program} All`);
      else if (spec.program && !all) for (const name of v.programs) await option(name);
      if(confirmation.eligible)await confirmation.check();
      await verifyReportDates(p,spec,v,dates);
      const opts = await p.getByRole('option').evaluateAll(es => es.map(e => ({ name: e.textContent.trim(), selected: e.classList.contains('ui-state-highlight') })));
      const live = opts.filter(x => x.name.startsWith('DIVI ')).map(x => x.name);
      const picked = opts.filter(x => x.selected).map(x => x.name);
      if ((spec.program && !live.length) || !selectedMatches(picked, spec.program && !(all && spec.all_blank) ? [provider, ...(all ? live : v.programs)] : [provider]))
        fail('FILTER_MISMATCH', 'The selected provider/programs could not be verified. Nothing was exported.', 502);
      // Dependent re-rendering may redraw dropdown labels; every chosen value must still be displayed.
      for (const [label, value] of choices) await verifyChoice(label, value);
      const formDefaults = spec.default_controls ? await readControlDefaults(p, spec) : null; // workstream J: left untouched, recorded
      mark('report_filters_ms','Running PCNX report');
      const popupDeadline=Date.now()+180000;
      const popup = p.waitForEvent('popup', { timeout: 180000 });
      popup.catch(() => {});
      stage='process_click';
      if(!await confirmation.perform(()=>formProof.process(viewerGuard))){
        const state=await formProof.check().catch(()=>'catalog_form_unverified');
        throw state==='clear'?viewerReview():catalogReview(state);
      }
      stage='wait_report_popup';viewerFrom=Date.now();
      viewer = await waitReportPopup(viewerGuard.wait(popup),confirmation,{deadline:popupDeadline,validation:active=>checkRejectedReportDates(p,spec,active,reviewDate)});
      if(!await viewerGuard.bindPopup(viewer))throw viewerReview();
      stage='wait_report_viewer';viewerFrom=Date.now();
      update('Waiting for PCNX report viewer');
      await viewerGuard.wait(viewer.waitForURL(viewerUrl, { timeout: 180000, waitUntil: 'domcontentloaded' }));
      update('Waiting for report export controls');
      stage='wait_export_controls';
      const frame=await viewerGuard.waitForControls(viewer,spec.history?600000:180000);
      if(!frame)throw viewerReview();
      // Inspect only the report header/empty-result marker; do not log patient records.
      const content = frame.frameLocator('iframe[id$="_iframe"]:visible');
      update('Verifying report date header');
      stage='verify_report_header';
      let empty = false, viewerPatientSelector, headerDates = false;
      if (spec.header_combine) { // workstream J (report-header.mjs): all heading matches combined; structure-only diagnostic on failure
        const h = await readCatalogHeader(content, spec, v);
        empty = h.empty;
        headerDates = h.ok === true;
        if (!h.ok) {
          // 0.18.48 (integration review): shapes and counts only in combine mode; never the dates themselves.
          console.error(JSON.stringify({ event: 'date_header_mismatch', date_shapes: dateShapes(h.text), date_count: (h.text.match(/\d{1,2}\/\d{1,2}\/\d{4}/g) || []).length, characters: h.characters }));
          throw Object.assign(new ReportError('REPORT_MISMATCH', 'The report header did not confirm the requested date range and basis.', 502),
            {header:h.diagnostic,worker_review_required:true,review_reason:'catalog_result_mismatch'});
        }
      } else if (!spec.history || v.format === 'xlsx') {
        const h = await readCatalogHeader(content, spec, v);
        empty = h.empty;
        headerDates = h.ok === true;
        viewerPatientSelector = h.patient_selector;
        if (!h.ok) {
          if (viewerPatientSelector === 'conflict') {
            throw Object.assign(new ReportError('REPORT_MISMATCH', 'The report viewer has a conflicting or unrecognized parameter for this all-patient request.', 502),
              {header:h.diagnostic,worker_review_required:true,review_reason:'catalog_result_mismatch'});
          }
          console.error(JSON.stringify({ event: 'date_header_mismatch', date_shapes: dateShapes(h.text), characters: h.characters }));
          throw Object.assign(new ReportError('REPORT_MISMATCH', 'The report header did not confirm the requested date range and basis.', 502),
            {header:h.diagnostic,worker_review_required:true,review_reason:'catalog_result_mismatch'});
        }
        if((hasCatalogPatientScope(spec.id)||hasCatalogPeriodScope(spec.id))&&(h.catalog_scope_regions_checked!==true||h.catalog_scope_regions_revision!==catalogViewerProofRevision)) {
          throw Object.assign(new ReportError('REPORT_MISMATCH', 'The report viewer did not confirm all header and footer scopes.', 502),
            {worker_review_required:true,review_reason:'catalog_result_scope_unverified'});
        }
      }
      mark('report_render_ms','Opening report export options');
      stage='report_export_options';
      viewerGuard.step('export_click');
      if(!await viewerGuard.postback(()=>openExportDialog(frame,requireViewer)))throw viewerReview();
      viewerGuard.step('format_select');
      update(`Configuring ${v.format.toUpperCase()} export`);
      if(!await viewerGuard.selectFormat(v.format==='csv'?'Separated Values (CSV)':'Microsoft Excel Record (XLSX)'))throw viewerReview();
      if (v.format === 'csv') {
        await requireViewer();
        viewerGuard.step('csv_fields');
        await frame.locator('#Delimiter').fill('"');
        await frame.locator('#Separator').fill(',');
        if(!await viewerGuard.configureCsvSections())throw viewerReview();
        await frame.getByRole('checkbox', { name: 'Preserve Date Formatting', exact: true }).check();
        await frame.getByRole('checkbox', { name: 'Preserve Number Formatting', exact: true }).uncheck();
      } else {
        await viewerGuard.wait(frame.getByRole('checkbox', { name: 'Export object formatting', exact: true }).waitFor({ state: 'visible' }));
        if(!await viewerGuard.selectPageHeader())throw viewerReview();
        for (const name of ['Export object formatting', 'Maintain relative object position', 'Maintain column alignment'])
          await frame.getByRole('checkbox', { name, exact: true }).check();
        const images=frame.getByRole('checkbox',{name:/^export images$/i});
        if(await images.isVisible()){await requireViewer();await images.check();}
      }
      mark('report_export_options_ms','Waiting for the report download');
      stage='wait_report_download';
      const dl=await viewerGuard.receive(spec.id==='census'||spec.history?600000:120000);
      if(!dl)throw viewerReview();
      const admit=()=>{
        checkInterrupt?.();
        if(!viewerGuard.receiptCurrent())throw viewerReview();
      };
      update('Receiving report file');
      admit();
      stage='validate_report';
      mark('report_download_ms','Validating downloaded report');
      const field = spec.date_field ? scopeField(spec, v) : spec.id === 'medication-history' ? 'Medication Review Date' : spec.id === 'diagnosis-history' ? (v.date_basis === 'diagnosis-date' ? 'Diagnosis Date' : 'Dx Form Submission Date') : spec.id === 'financial-eligibility-change' ? 'Date of Change' : spec.id === 'county-aid-code' ? '271 Posted Date' : spec.id === 'census' ? 'Site Admission Date' : spec.id === 'discharge-reason' ? 'Date of Discharge' : spec.id === 'authorization-status' ? ({ 'authorization-end': 'End Date', 'authorization-start': 'Begin Date' })[v.date_basis] : 'Date of Service';
      const {data,bytes,sha256,csv,scopeVerified,scopeSections,dateScope:scope,patientSelector} = await inspectCatalogFile(await dl.path(),v0,spec,{
        programs:all?live:v.programs,defaults:formDefaults,scopeRequired:viewerGuard.requiresResultScope(),dateField:field,viewerDates:headerDates,
        // Every dropdown choice was read back on this owned form right before its bound Process.
        formChoices:choices.length>0
      });
      if(!scopeVerified){
        throw Object.assign(viewerReview(),{review_reason:'catalog_result_scope_unverified',scope_sections:scopeSections});
      }
      const patientScope = hasCatalogPatientScope(spec.id) ? { viewer:viewerPatientSelector, attachment:patientSelector } : undefined;
      if(patientScope&&!patientScopeProved(patientScope)) {
        throw Object.assign(new ReportError('REPORT_MISMATCH', 'The viewer and attachment did not confirm the all-patient selection.', 502),
          {worker_review_required:true,review_reason:'catalog_result_scope_unverified'});
      }
      if(!viewerGuard.acceptResultScope())throw viewerReview();
      const warnings = scope && (scope.before_start || scope.after_end || scope.missing_or_unreadable || scope.unavailable) ? ['PCNX returned dates outside the requested range or dates that could not be checked. All source records are preserved; review date_scope before reconciliation.'] : [];
      result = { name, bytes, empty: csv ? csv.empty : empty, ...(csv ? { records: csv.records, header_row: csv.header < 0 ? null : csv.header + 1, charset: csv.charset, ...(spec.status ? { source_batch_status: csv.source_batch_status, empty_marker: csv.empty_marker } : {}) } : {}), format: v.format, date_basis: spec.date_bases?.[v.date_basis] || spec.date_basis, ...(spec.status ? { batch_status: spec.status } : {}), programs: spec.agency_wide ? ['ALL'] : all ? live : v.programs };
      if (spec.id === 'county-aid-code') warnings.push('Eligibility Period, not request dates or 271 Posted Date, defines coverage. Missing responses do not establish ineligibility.');
      if (patientScope) Object.assign(result,{patient_scope:patientScope,patient_scope_proof:catalogProofFor(v.report)});
      if (hasCatalogPeriodScope(v.report)) result.date_scope_proof=catalogProofFor(v.report);
      if (spec.id === 'financial-eligibility-change') warnings.push('Financial eligibility audit entries include previous values and open-ended setup dates. They do not independently establish monthly Medi-Cal eligibility.');
      if (spec.history) {
        warnings.push(spec.purpose);
        if (spec.id === 'medication-history') warnings.push('PCNX and the guide label only Begin/End Date; the underlying medication date basis is unconfirmed. Empty history does not establish absence of medication treatment. Symptoms apply to all drugs on a form.');
        if (csv?.omitted_fields?.length) warnings.push('Crystal CSV omits Diagnosing Practitioner. It is null, not shifted into Submitted By; original source bytes are retained.');
        Object.assign(result,{source_layout:csv?.source_layout,omitted_fields:csv?.omitted_fields});
      }
      Object.assign(result, { sha256, attachment_date_proof:attachmentDateProof, date_scope: scope, warnings, ...(criteria ? { reporting_criteria: spec.reporting_criteria } : {}) });
      if (reportById(v.report).form_id === null) result.observed_form_id = spec.form_id; // 0.18.45: pin it in catalog-plans-drafts.mjs once confirmed.
      if (formDefaults) { result.form_defaults = formDefaults; warnings.push('Some PCNX filters were left at their form defaults (form_defaults); the rows cover only what those defaults select.'); }
      if (spec.form_override) result.search_title = spec.form;
      if (spec.all_blank && all) Object.assign(result,{programs:['ALL'],available_programs:live,program_selection:'Blank program filter: all provider data (SAPC guide p32)'});
      if (blankProgram) Object.assign(result,{programs:[BLANK_PROGRAMS],program_selection:blankProgramSelection});
      await mkdir(this.dir, { recursive: true });
      admit();
      await stageCatalog(file,data);
      await publishCatalog(file,data,{...v,...result,provider,generated_at:new Date().toISOString(),source:spec.form,purpose:spec.purpose},
        {id,attempt,filters:v0,result,proof:catalogProofFor(v.report),admit});
      mark('report_validate_ms','Report validated; returning to Home');
      return result;
    } catch (e) {
      if(stage==='validate_report'&&!e.worker_review_required&&e.code!=='INTERRUPTED'&&!catalogRejected(e.code)&&hasCatalogEvidence(file))e=evidenceReview();
      if(isValidationUnavailable(e.code)){
        Object.assign(e,{worker_review_required:true,review_reason:e.code.toLowerCase()});
        viewerGuard?.retain(e.review_reason);
      }
      if(catalogRejected(e.code)||e.code===catalogEvidenceCode||isValidationUnavailable(e.code))captureFailure=e;
      primary={primary_stage:stage,interrupted_stage:interruptedStage,confirmation_reason:confirmationReason,
        review_reason:e.review_reason??viewerGuard?.refusal(),primary_code:reportCode(e instanceof ReportError?e.code:e.name==='TimeoutError'?'PCNX_TIMEOUT':'PCNX_ERROR'),...(e.mismatch?{mismatch:e.mismatch}:{}),...(e.header?{header:e.header}:{}),...(e.scope_sections?{scope_sections:e.scope_sections}:{}),...(e.form_why?{form_why:e.form_why}:{})};
      if(e.worker_review_required){
        preserveSurface=true;
        viewerGuard?.retain(e.review_reason);
      }
      if(e.review_reason?.startsWith('catalog_'))retainCatalogForm(p);
      if(stage==='wait_report_viewer'||stage==='wait_report_popup')primary.viewer=viewerWaitState(viewer,viewerFrom); // workstream J
      if(viewerGuard&&(e.worker_review_required||viewerGuard.refusal()||e.name==='TimeoutError'))primary.viewer_chain=await viewerGuard.chainDiagnostics().catch(()=>null);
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
      confirmation.dispose();
      // Keep the authenticated tab and context; restore Home after success or failure.
      let cleanup,cleanupWhy=null,cleanupText=null;
      if(viewerGuard&&!preserveSurface&&formProof){
        const state=await formProof.check().catch(()=>'catalog_form_unverified');
        if(state!=='clear'){retainCatalogForm(p);preserveSurface=true;cleanup=catalogReview(state);cleanupWhy='form_'+state+'_'+(await formProof.why().catch(()=>null)??'none');cleanupText=await formProof.returnText().catch(()=>null);}
      }
      try{
        if(viewerGuard&&!await viewerGuard.finish({preserve:preserveSurface})){
          if(!preserveSurface)cleanup??=viewerReview();
          cleanupWhy??='viewer_'+(viewerGuard.finishWhy()??'unknown');
          preserveSurface=true;
        }
      }catch{preserveSurface=true;cleanup??=viewerReview();cleanupWhy??='viewer_error';}
      try{await task.release({preserveSurface,formProof});}catch(e){cleanup=e;cleanupWhy??='release_'+String(e?.review_reason??e?.code??'error').toLowerCase().replace(/[^a-z_]/g,'').slice(0,40);}
      finally{await formProof?.dispose();this.busy=false;runDone();}
      if(cleanup){
        if(result&&!primary){result.cleanup_warning='The verified report was saved, but PCNX could not finish returning Home. The browser was kept open for review.';if(cleanupWhy&&/^[a-z_]{1,60}$/.test(cleanupWhy))result.cleanup_proof=cleanupWhy;if(cleanupWhy?.endsWith('_return_text')){const t=cleanupText;if(typeof t==='string'&&/^[A-Za-z ().?,:'-]{1,200}$/.test(t))result.cleanup_return_text=t;}if(cleanup.worker_review_required)result.review_required=true;if(cleanup.review_reason)result.review_reason=cleanup.review_reason;}
        else {
          const failure=captureFailure??cleanup;
          if(cleanup.worker_review_required)failure.worker_review_required=true;
          failure.report_failure=reportFailure({...primary,review_reason:primary?.review_reason??cleanup.review_reason,...(!primary?{primary_code:reportCode(cleanup.code),primary_stage:'report_cleanup'}:{}),cleanup_code:reportCode(cleanup.code)});
          throw failure;
        }
      }
      if(result&&!primary&&!cleanup)mark('report_cleanup_ms','Report saved; PCNX returned to Home');
    }
  }
  // Read-only verdict for shutdown, with the same final Home evidence used by worker teardown.
  async shutdownSurface(){
    if(this.busy)return {safe:false,reason:'browser_busy'};
    if(!this.browser&&!this.ctx&&!this.page)return {safe:true,reason:'not_launched'};
    const p=this.page,context=this.ctx,browser=this.browser;
    if(!p||p.isClosed()||!context)return {safe:false,reason:'surface_unknown'};
    if(context.pages().some(q=>q!==p&&!q.isClosed()))return {safe:false,reason:'extra_pages_open'};
    const surface=(await this.status()).session_surface;
    if(!surface?.at_home||p.url()!==HOME_URL)return {safe:false,reason:'not_at_home'};
    if(surface.discard_visible||await hasBlockingControl(p,HOME_FORM_SELECTOR))return {safe:false,reason:'form_open'};
    if(await p.locator(DIALOG_SELECTOR).count())return {safe:false,reason:'dialog_open'};
    if(await p.locator(TASK_AUTH_INPUT_SELECTOR).count())return {safe:false,reason:'auth_input_open'};
    if(!await homeProof(this,{allowedPages:context.pages()},liveAuthenticated)||this.busy||this.browser!==browser||
      this.ctx!==context||this.page!==p||p.isClosed()||p.url()!==HOME_URL||context.pages().some(q=>q!==p&&!q.isClosed()))return {safe:false,reason:'surface_unknown'};
    return {safe:true,reason:'home'};
  }
  async close() { if(this.sessionRestoreBrowser?.isConnected())fail('SESSION_REUSE_CLEANUP_UNVERIFIED','The owned session probe requires browser review.',409);const browser=this.browser,context=this.ctx,page=this.page,auth=this.auth;if(auth?.cfg.reuse_session&&context&&page)try{await this.saveSession({page,context,auth});}catch{}await browser?.close();if(this.browser===browser){this.browser=null;this.ctx=null;this.page=null;this.taskSeed=null;} }
}
