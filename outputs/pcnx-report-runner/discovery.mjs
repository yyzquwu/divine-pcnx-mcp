import { ReportError, origin, provider, DIALOG_SELECTOR, HOME_URL, homeDomVerified, ownedSearchReceipt, rememberOwnedSearch } from './report.mjs';
import {opaqueShadowClear} from './opaque-shadow.mjs';
import {reportById} from './catalog.mjs';
import {BUTTONS, expectedFor, allowedOptions, normalize} from './discovery-expected.mjs';

export const historyForms = { 'medication-history': 'Patient Medication History Export', 'diagnosis-history': 'Diagnosis History Report' };
// Billing and payment report forms. Discovery only: no export spec exists for these yet, so their form ids are read from the opened form.
export const billingForms = {
  'batch-status': 'Batch Status Report',
  'check-eft': 'Check/EFT Number Report',
  'eob-summary': 'EOB Summary by Date Export',
  'eob-remittance': 'Provider EOB Remittance Advice',
  'provider-services-summary': 'Provider Services Summary Report',
  'billing-by-procedure': 'Billing by Procedure Code Report',
  'billing-by-license-loc': 'Billing by License Type and LOC Report',
  // "CPR": the Contract Performance Reports (billed and approved units by site, level of care and HCPCS code).
  'contract-performance-2023': 'FY2023+ Contract Performance Report',
  'contract-performance-2020': 'FY2020+ Contract Performance Report',
  'cost-of-service-by-client': 'Cost of Service by Client Report',
  'services-denied': 'Services Denied in MSO'
};
// 0.18.45: catalog forms discovered by exact title only (no stable discovery id, so the tool enum is unchanged); title mode uses their
// expected labels so a real label is returned instead of 'control N'.
// Workstream J: the live search title of documents-in-draft (discovery job 55372d5c, Nov 12 2026); the guide's names stay aliases.
export const titleForms = { 'problem-list-reminder': 'Problem List Reminder Report', 'documents-in-draft': 'Documents in Draft and for Co Signature' };
export const titleAliases = { 'Documents Requiring Co_Signature': 'documents-in-draft', 'Documents in Draft and for Co_signature': 'documents-in-draft', 'Documents in Draft and for Co Signature Report': 'documents-in-draft' };
export const discoveryTargetIds = [...Object.keys(historyForms), ...Object.keys(billingForms)];
// Constrained exact-title mode, for a report whose menu name is not catalogued yet.
export const validReportTitle = t => typeof t === 'string' && /^[A-Za-z0-9 _\/&().+-]{3,80}$/.test(t) && t === t.trim() && !/ {2,}/.test(t) && /[A-Za-z]/.test(t);
export const MAX_FIELDS = 150, MAX_LABELS = 80, MAX_SCAN = 200;
export const INPUT_TYPES = ['text', 'number', 'date', 'checkbox', 'radio', 'hidden', 'search', 'select-one', 'select-multiple', 'textarea', 'submit', 'button', 'password', 'email', 'tel'];
// Export formats named anywhere on the form (a Format/Export control or option). The viewer's own Export list only exists after Process, which discovery never runs.
const formatWord = /\b(pdf|csv|xlsx?|excel|html|rtf|docx?|word|xml|tiff?)\b/gi;
export function exportFormatHints(texts) {
  const found = new Set();
  for (const t of texts) if (typeof t === 'string') for (const m of t.matchAll(formatWord)) found.add(m[1].toLowerCase());
  return { offered_by_form: [...found].sort(), viewer_formats_observed: false, note: 'The viewer Export format list appears only after the report is processed, which discovery never does. Confirm CSV/XLS versus PDF once, on a first real run.' };
}
const chooseMessage = `Choose one of: ${discoveryTargetIds.join(', ')}; or supply an exact report title.`;

// Validates a discovery request body and returns the durable job filters. Exactly one of report (a stable id) or title.
// 0.18.1: optional diagnose_labels (boolean). Only true is recorded, so a plain request keeps its exact earlier filters.
export function discoveryFilters(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ReportError('INVALID_REQUEST', chooseMessage);
  if ('diagnose_labels' in v && typeof v.diagnose_labels !== 'boolean') throw new ReportError('INVALID_REQUEST', 'diagnose_labels must be true or false.');
  const keys = Object.keys(v).filter(k => k !== 'diagnose_labels'), diag = v.diagnose_labels === true ? { diagnose_labels: true } : {};
  if (keys.length !== 1 || !['report', 'title'].includes(keys[0])) throw new ReportError('INVALID_REQUEST', `Supply exactly one of report or title. ${chooseMessage}`);
  if (keys[0] === 'report') {
    if (!discoveryTargetIds.includes(v.report)) throw new ReportError('INVALID_REQUEST', chooseMessage);
    return { report: 'report-discovery', target: v.report, programs: ['ALL'], format: 'json', ...diag };
  }
  if (!validReportTitle(v.title)) throw new ReportError('INVALID_REQUEST', 'The report title must be 3-80 characters of letters, digits, spaces and _ / & ( ) + - . only.');
  return { report: 'report-discovery', target: 'title', title: v.title, programs: ['ALL'], format: 'json', ...diag };
}
function resolve(name, title) {
  if (name === 'title') {
    if (!validReportTitle(title)) throw new ReportError('INVALID_REPORT', 'The report title must be 3-80 characters of letters, digits, spaces and _ / & ( ) + - . only.');
    return { name, form: title, strict: true, expectKey: Object.entries({ ...historyForms, ...billingForms, ...titleForms }).find(([, v]) => v === title)?.[0] ?? titleAliases[title] ?? null };
  }
  if (title !== undefined) throw new ReportError('INVALID_REPORT', 'A title is only accepted with title discovery.');
  if (historyForms[name]) return { name, form: historyForms[name], form_id: reportById(name).form_id, strict: false, expectKey: name };
  if (billingForms[name]) return { name, form: billingForms[name], strict: true, expectKey: name };
  throw new ReportError('INVALID_REPORT', chooseMessage);
}
// A pre-existing dialog, modal or overlay means a person or PCNX left something open.
const DIALOGS = DIALOG_SELECTOR;
async function home(r){
  const p=r.page;
  if(!p||p.isClosed())return;
  if(new URL(p.url()).origin!==origin||!p.url().endsWith('/home')||await p.getByRole('button',{name:'Discard',exact:true}).count()||await p.locator('[id^="nxSubmitButton_"]:visible').count())throw new ReportError('UNEXPECTED_OPEN_FORM','Report discovery stopped: an existing form or chart is open. Nothing was discarded or closed. Return the dedicated PCNX window to Home.',409);
  if(await p.locator(DIALOGS).count())throw reviewHold('Report discovery stopped: a PCNX dialog is open on the dedicated page. It was preserved for review; nothing was clicked, dismissed or searched.');
}
// An unexpected dialog, or a form this run cannot prove it opened, is never answered or discarded: the code starts the existing
// report-review hold (queue.mjs) and the page is left exactly as it is.
export const reviewHold = message => new ReportError('REPORT_DATE_REVIEW_REQUIRED', message, 409);
// Identity of the form instance this run opened: the element handle of its Process control. A form that was closed and opened again
// (even with the same id) is a different element, so the returned check is false. Discard is only ever clicked while it is true.
export async function bindForm(process, rd = p => p) {
  const handle = await rd(process.elementHandle({ timeout: 8000 }));
  return Object.assign(async () => { try { return !!await rd(handle.evaluate(el => el.isConnected)) && !!await rd(process.evaluate((el, h) => el === h, handle)); } catch { return false; } }, { handle });
}

// Discovery may observe controls and labels but never inspect their entered values.
// Pin the exit button and editable elements, and refuse edits through the final click.
export function watchDiscoveryExit(button,originalSubmit){
  const submit=originalSubmit.submit??originalSubmit,search=originalSubmit.search;
  const doc=button.ownerDocument,win=doc.defaultView,href=win.location.href;
  const selector='input:not([type="hidden"]),textarea,select,[contenteditable]:not([contenteditable="false"])';
  const roots=()=>{
    const list=[doc];
    for(const root of list)for(const el of root.querySelectorAll('*'))if(el.shadowRoot)list.push(el.shadowRoot);
    return list;
  };
  const surfaces=roots(),all=query=>surfaces.flatMap(root=>[...root.querySelectorAll(query)]);
  const original=all(selector);
  // Chromium copies a field's native dirty-value flag onto its detached clone.
  // A pristine clone follows either test default; a dirty clone ignores both.
  // Only the two validity booleans are inspected. The live control stays untouched.
  const editable=original.filter(el=>el.matches('textarea,input:not([type=button]):not([type=submit]):not([type=image]):not([type=reset]):not([type=checkbox]):not([type=radio])'));
  const pristine=el=>{
    if(search?.owns(el,'discovery'))return true;
    if(el.type==='file')return el.files?.length===0;
    const copy=el.cloneNode(el.tagName==='TEXTAREA');
    if(copy.tagName==='INPUT')copy.type='text';
    copy.disabled=false;copy.readOnly=false;copy.required=true;
    copy.defaultValue='';
    if(!copy.validity.valueMissing)return false;
    copy.defaultValue='x';
    return !copy.validity.valueMissing;
  };
  // Keep only control identities and selection flags in the renderer. No option text or entered values are read.
  const choices=original.filter(el=>el.matches('select,input[type="radio"],input[type="checkbox"]')).map(el=>{
    if(el.tagName!=='SELECT'){const checked=el.checked;return ()=>el.checked===checked;}
    const options=[...el.options],selected=options.map(o=>o.selected);
    return ()=>el.options.length===options.length&&options.every((o,i)=>el.options[i]===o&&o.selected===selected[i]);
  });
  let edited=false,armed=false,sent=false;
  const edit=()=>{edited=true;};
  const changes=records=>records.some(({type,target})=>{
    const el=target.nodeType===1?target:target.parentElement;
    return button.contains(target)||submit.contains(target)||el?.isContentEditable
      ||original.includes(el?.closest('textarea,select'))||type==='attributes'&&original.includes(el);
  });
  const observer=new MutationObserver(records=>{if(changes(records))edit();});
  for(const root of surfaces)observer.observe(root,{subtree:true,attributes:true,attributeFilter:['value','checked','selected','contenteditable','aria-label','aria-labelledby'],childList:true,characterData:true});
  const same=()=>{
    if(changes(observer.takeRecords()))edited=true;
    if(edited||win.location.href!==href||!button.isConnected||!submit.isConnected||button.matches(':disabled,[aria-disabled="true"]'))return false;
    const currentRoots=roots();
    if(currentRoots.length!==surfaces.length||currentRoots.some((r,i)=>r!==surfaces[i]))return false;
    const blockers=all('dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"],.p-dialog,.p-dialog-mask,.modal.show,iframe,frame,object,embed');
    if([...blockers].some(el=>el.matches('dialog[open]')||el.checkVisibility({visibilityProperty:true})&&el.getClientRects().length))return false;
    const current=all(selector);
    return original.length<=4096&&current.length===original.length&&current.every((el,i)=>el===original[i])
      &&choices.every(unchanged=>unchanged())&&editable.every(pristine);
  };
  const click=event=>{
    if(!armed||!event.composedPath().includes(button))return;
    armed=false;
    if(same()){sent=true;return;}
    event.preventDefault();event.stopImmediatePropagation();
  };
  for(const event of ['beforeinput','input','change'])win.addEventListener(event,edit,true);
  win.addEventListener('click',click,true);
  return {
    arm(current){armed=button===current&&same();return armed;},
    sent:()=>sent,
    dispose(){observer.disconnect();for(const event of ['beforeinput','input','change'])win.removeEventListener(event,edit,true);win.removeEventListener('click',click,true);}
  };
}

// ---- Exact-phrase extraction --------------------------------------------------------------------------------------
// The functions below run inside the page (Playwright serializes their source), so each is self-contained and receives its
// phrases through `max`. The page is asked only which expected phrases it contains and answers with INDEXES; page text itself
// never leaves it. Node maps an index back to a constant from discovery-expected.mjs, so no result string can come from the page.
//  * Matching ignores case, whitespace, a trailing "*" and a trailing "(Required)" / "(Optional)" / "(Conditionally Required)".
//  * A <label> that is nested in, or contains, a value-holding component (dropdown, autocomplete, calendar, listbox, combobox) or
//    any input is skipped before matching, as is a value label such as .p-dropdown-label.
//  * A control's value, a selected item, a table cell and raw DOM or accessibility snapshots are never read.
export function readForm(root, max) {
  const norm = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase().replace(/\s*:$/, '').replace(/\s*\*+$/, '').replace(/\s*\((?:conditionally required|required|optional)\)$/, '').replace(/\s*\*+$/, '').replace(/\s*:$/, '').trim();
  const find = (s, list) => { const n = norm(s); return n ? list.indexOf(n) : -1; };
  const HOLDER = '.p-dropdown,.p-multiselect,.p-autocomplete,.p-calendar,.p-chips,.p-listbox,.p-inputwrapper,[role="listbox"],[role="combobox"]';
  const VALUE_LABEL = '.p-dropdown-label,.p-multiselect-label,.p-autocomplete-token-label,.p-inputtext';
  const labelOk = l => !!l && !l.closest(HOLDER) && !l.matches(VALUE_LABEL) && !l.querySelector(HOLDER + ',input,select,textarea');
  /* BIND-BLOCK 0.18.4: identical in readForm and readDropdownNames (report-discovery.test.mjs compares the two copies). */
  // Control naming and binding.
  //  1. Accessible name: a control's associated <label> (labelOk), its aria-label, then the joined text of the elements its
  //     aria-labelledby ids reference, skipping value labels and anything inside a holder. A top-level holder (.p-dropdown,
  //     .p-multiselect, .p-autocomplete, .p-calendar, [role=combobox], [role=listbox]) whose own or primary control's name matches an
  //     expected phrase binds to that group directly (via 'aria_labelledby' or 'holder_name'); 0.18.15: only its recognized parts are approved (roleOf).
  //  2. Proximity, for a matched standalone <label> (labelOk, no for=/htmlFor, no nested control): its row container (nearest
  //     ancestor 1-3 levels up, strictly inside the scope, holding no other matched label) binds when it holds at most one top-level
  //     holder and every holder and loose control in it is unnamed, widget-internal-named, or named for the same group. The
  //     primary is the holder's control, else the first loose control after the label (else the last before it); every other
  //     recognized part (roleOf) in the row is an approved member. Otherwise the 0.18.2 rule: the first following holder or control in DOM order,
  //     under the same naming test, with no matched label between (a holder binds with its interior).
  //  3. A loose bound control also approves the run of recognized parts (roleOf) right after it in DOM order while each is unnamed or
  //     widget-internal-named and not inside a holder; the run stops at the first list (ul/ol/listbox), label or named control.
  //  A control or holder claimed for two groups binds to neither.
  const HB = '.p-dropdown,.p-multiselect,.p-autocomplete,.p-calendar,[role="combobox"],[role="listbox"]', CTRL = 'input,select,textarea,[role="combobox"]';
  const BIND = HB + ',input:not([type="hidden"]),select,textarea', SEQ = CTRL + ',ul,ol,[role="listbox"],label';
  const INTERNAL = ['search', 'filter', 'date input', 'checklist virtual scroll', 'dropdown trigger', 'select all'];
  const after = (a, b) => !!(a.compareDocumentPosition(b) & 4);
  const top = (x, stop) => { let h = null; for (let y = x; y && y !== stop; y = y.parentElement) if (y.matches(HB)) h = y; return h; };
  const primaryOf = h => (h.matches(CTRL) ? h : h.querySelector('[role="combobox"]') || h.querySelector('input:not([type="hidden"]),select,textarea'));
  // Joined text of aria-labelledby references, skipping value labels and anything inside a holder; null if a reference is missing.
  const refText = x => {
    const parts = [];
    for (const id of String(x.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)) {
      const r = x.ownerDocument.getElementById(id);
      if (!r) return null;
      if (!r.matches(VALUE_LABEL) && !r.closest(HOLDER)) parts.push(r.textContent);
    }
    return parts.join(' ');
  };
  // The name candidates of an element (a holder is named through itself and its primary control), in precedence order.
  const namesOf = el => {
    const h = el.matches(HB) ? el : null, c = (h && primaryOf(h)) || el, l = c.labels && c.labels[0], out = [];
    if (l && labelOk(l)) out.push({ text: l.textContent, via: 'label' });
    for (const x of new Set([c, el])) out.push({ text: x.getAttribute('aria-label'), via: 'aria_label' });
    for (const x of new Set([c, el])) { const t = refText(x); out.push(t === null ? { missing: true } : { text: t, via: 'aria_labelledby' }); }
    return out;
  };
  const namePhrase = el => { for (const n of namesOf(el)) { if (n.missing) continue; const p = find(n.text, max.phrases); if (p >= 0) return { phrase: p, via: n.via }; } return { phrase: -1 }; };
  // 'none' | 'internal' | 'matched' | 'other'.
  const nameOf = el => {
    const ns = namesOf(el);
    if (ns.some(n => n.missing)) return 'other';
    const t = ns.map(n => norm(n.text)).filter(Boolean);
    return !t.length ? 'none' : t.some(n => max.phrases.includes(n)) ? 'matched' : t.every(n => INTERNAL.includes(n)) ? 'internal' : 'other';
  };
  const sameGroup = (a, b) => a === b || (Array.isArray(max.groupOf) && a >= 0 && b >= 0 && max.groupOf[a] === max.groupOf[b]);
  const free = (el, phrase) => { const n = nameOf(el); return n === 'none' || n === 'internal' || (n === 'matched' && sameGroup(namePhrase(el).phrase, phrase)); };
  // 0.18.15: the only widget parts a bound holder, row or trailing run may own: its filter/search text input, its own hidden input
  // (type=hidden, tabindex -1, aria-hidden or .p-hidden-accessible; it may carry the group's own name), a calendar's second "date input",
  // a Select All toggle, and option-row checkboxes/radios (inside li or role=option). Any other control (a named checkbox, a radio or
  // checkbox outside an option row, a select, a textarea, a combobox, a named text input) is never approved by binding: it stays an
  // unknown control, so the unknown-control rules reject it when it is required, checked, selected or holds a value.
  const roleOf = (x, phrase) => {
    if (String(x.tagName || '').toLowerCase() !== 'input') return null;
    const t = String(x.getAttribute('type') || 'text').toLowerCase(), n = nameOf(x), nm = namesOf(x).map(v => norm(v.text)).find(Boolean) || '';
    const hidden = t === 'hidden' || x.tabIndex === -1 || x.getAttribute('aria-hidden') === 'true' || !!x.closest('.p-hidden-accessible');
    if (hidden && !['checkbox', 'radio'].includes(t) && (n === 'none' || n === 'internal' || (n === 'matched' && sameGroup(namePhrase(x).phrase, phrase)))) return nm === 'date input' ? 'date_input' : 'hidden';
    if (n !== 'none' && n !== 'internal') return null;
    if (['checkbox', 'radio'].includes(t)) return x.closest('li,[role="option"]') ? 'option' : nm === 'select all' ? 'select_all' : null;
    return ['text', 'search'].includes(t) ? (nm === 'date input' ? 'date_input' : 'filter') : null;
  };  const bindAll = scope => {
    const holders = new Map(), ctrls = new Map(), info = [];
    if (!scope || typeof scope.querySelectorAll !== 'function' || typeof scope.compareDocumentPosition !== 'function') return { holders, ctrls, info };
    const put = (m, k, phrase, member, via, role = null) => { const o = m.get(k); m.set(k, o && !sameGroup(o.phrase, phrase) ? { phrase: -2 } : { phrase: o ? o.phrase : phrase, member: o ? o.member && member : member, via: o ? o.via : via, role: o ? o.role ?? role : role }); };
    const interior = (h, phrase, via) => { put(holders, h, phrase, false, via); const p = primaryOf(h); if (p) put(ctrls, p, phrase, false, via); for (const x of h.querySelectorAll(CTRL)) if (x !== p) { const r = roleOf(x, phrase); if (r) put(ctrls, x, phrase, true, via, r); } };
    const trail = (from, phrase) => {
      for (const x of Array.from(scope.querySelectorAll(SEQ)).filter(y => after(from, y)).slice(0, 8)) {
        const r = x.matches('ul,ol,[role="listbox"],label') || top(x, scope) || !['none', 'internal'].includes(nameOf(x)) ? null : roleOf(x, phrase);
        if (!r) break;
        put(ctrls, x, phrase, true, 'proximity', r);
      }
    };
    // 1. Holders named for an expected parameter (aria-labelledby, aria-label or an associated label of their own control).
    for (const h of Array.from(scope.querySelectorAll(HB)).slice(0, 200).filter(x => top(x, scope) === x)) {
      const n = namePhrase(h);
      if (n.phrase >= 0) interior(h, n.phrase, n.via === 'aria_labelledby' ? 'aria_labelledby' : 'holder_name');
    }
    // 2-3. Proximity for standalone matched labels.
    const labels = Array.from(scope.querySelectorAll('label')).slice(0, 200).filter(l => labelOk(l) && !l.control && !l.htmlFor && find(l.textContent, max.phrases) >= 0);
    const cands = Array.from(scope.querySelectorAll(BIND)).slice(0, 400).filter(e => !e.closest('button'));
    labels.forEach((l, k) => {
      const phrase = find(l.textContent, max.phrases), entry = { phrase, label: l, depth: null, bound: false };
      info.push(entry);
      for (let c = l.parentElement, d = 1; c && c !== scope && d <= 3; c = c.parentElement, d++) {
        if (labels.some(x => x !== l && c.contains(x))) break;
        const hs = Array.from(c.querySelectorAll(HB)).filter(h => top(h, c) === h), loose = Array.from(c.querySelectorAll(CTRL)).filter(x => !top(x, c));
        if (!hs.length && !loose.length) continue;
        if (hs.length > 1 || !hs.every(h => free(h, phrase)) || !loose.every(x => free(x, phrase))) break;
        const primary = (hs.length && primaryOf(hs[0])) || loose.find(x => after(l, x)) || loose[loose.length - 1];
        if (!primary) break;
        if (hs.length) put(holders, hs[0], phrase, false, 'proximity');
        put(ctrls, primary, phrase, false, 'proximity');
        for (const x of c.querySelectorAll(CTRL)) if (x !== primary) { const r = roleOf(x, phrase); if (r) put(ctrls, x, phrase, true, 'proximity', r); }
        if (!hs.length) trail(primary, phrase);
        entry.depth = d; entry.bound = true; break;
      }
      if (entry.bound) return; // a refused or empty row falls back to the 0.18.2 first-following rule
      const el = cands.find(e => after(l, e)), next = labels[k + 1];
      if (!el || (next && after(next, el))) return;
      const h = top(el, scope), t = h || el;
      if (!free(t, phrase)) return;
      if (h) interior(h, phrase, 'proximity'); else { put(ctrls, el, phrase, false, 'proximity'); trail(el, phrase); }
      entry.bound = true;
    });
    for (const m of [holders, ctrls]) for (const [x, v] of m) if (v.phrase < 0) m.delete(x);
    for (const e of info) if (e.bound && ![...ctrls.values(), ...holders.values()].some(v => sameGroup(v.phrase, e.phrase))) e.bound = false;
    return { holders, ctrls, info };
  };
  /* BIND-BLOCK-END */
  const B = bindAll(root);
  const seen = new Set(), fields = [], base = Array.from(root.querySelectorAll('input,select,textarea,button[id^="nxSubmitButton_"]'));
  // Billing exports pass max.owner (the Process control's id): the controls of the native <form> that owns it are part of the same
  // scan even when they sit outside the root, and the answer says whether the Process control is inside the root at all.
  const ownerEl = max.owner && root.ownerDocument ? root.ownerDocument.getElementById(max.owner) : null;
  const ownerForm = ownerEl && ownerEl.form ? ownerEl.form : null;
  const every = ownerForm ? base.concat(Array.from(ownerForm.elements).filter(e => !base.includes(e))) : base;
  let omitted = 0, i = 0;
  // 0.18.1 opt-in label diagnostic (report discovery only; billing exports never set max.diagnose): the normalized text of report
  // parameter <label>s and field aria-labels that matched no expected phrase, and of <label>s skipped only because they sit inside a
  // value holder. Value labels (.p-dropdown-label etc.), control values and labels that contain controls are never read.
  const diag = max.diagnose === true, unmatched = [], nested = [];
  const note = (list, s) => { const n = norm(s).slice(0, 60); if (diag && n && list.length < 12 && !list.includes(n)) list.push(n); };
  const skippedInHolder = l => !!l && !!l.closest(HOLDER) && !l.matches(VALUE_LABEL) && !l.querySelector(HOLDER + ',input,select,textarea');
  // 0.18.15: text never comes from an option, a selection token, a selected or value-holding element or a picker row (ancestors
  // included): such text can be a selected patient or check value. A label nested in a holder is reported only by structure.
  const SELECTION = '.p-multiselect-token,.p-multiselect-label,.p-dropdown-label,.p-listbox-item,.p-multiselect-item,.p-dropdown-item,.p-autocomplete-token,.p-chips-token,.p-highlight,[role="option"],[aria-selected],[aria-checked],li';
  const inSelection = x => !!x && typeof x.closest === 'function' && !!x.closest(SELECTION);
  const holderKind = l => { const h = l.closest(HOLDER); return !h || typeof h.matches !== 'function' ? 'other' : h.matches('.p-dropdown') ? 'dropdown' : h.matches('.p-multiselect') ? 'multiselect' : h.matches('.p-autocomplete') ? 'autocomplete' : h.matches('.p-calendar') ? 'calendar' : h.matches('.p-listbox,[role="listbox"]') ? 'listbox' : 'other'; };
  const noteNested = l => { if (diag && nested.length < 12) nested.push({ holder: holderKind(l), in_selection: inSelection(l) }); };
  for (const e of every.slice(0, max.fields)) {
    i++;
    const id = e.id || '', submit = id.startsWith('nxSubmitButton_'), held = !!e.closest(HOLDER);
    let phrase = -1, button = -1, via = null, member = false, role = null;
    if (submit) button = find(e.textContent, max.buttons);
    else {
      const le = e.labels && e.labels[0];
      if (labelOk(le)) phrase = find(le.textContent, max.phrases);
      if (phrase < 0) phrase = find(e.getAttribute('aria-label'), max.phrases); // a match yields only an index into our own constants
      if (phrase < 0) { const t = refText(e), p2 = t ? find(t, max.phrases) : -1; if (p2 >= 0) { phrase = p2; via = 'aria_labelledby'; } }
      if (phrase < 0 || (B.ctrls.get(e) && sameGroup(B.ctrls.get(e).phrase, phrase))) { const b = B.ctrls.get(e); if (b) { if (phrase < 0) { phrase = b.phrase; via = b.via || 'proximity'; } member = !!b.member; role = b.role || null; } }
      if (diag && phrase < 0) { if (labelOk(le) && !inSelection(le)) note(unmatched, le.textContent); else if (skippedInHolder(le)) noteNested(le); if (!held && !inSelection(e)) note(unmatched, e.getAttribute('aria-label')); }
    }
    if (phrase >= 0) seen.add(phrase); else if (button < 0) omitted++;
    fields.push({ index: i, kind: submit ? 'submit' : held ? 'combobox' : ['input', 'select', 'textarea'].includes(String(e.tagName || '').toLowerCase()) ? String(e.tagName).toLowerCase() : 'other', type: (max.types || []).includes(e.type) ? e.type : 'other', phrase, button, ...(via ? { binding: via } : {}), ...(member ? { member: true, member_role: role } : {}),
      // 0.18.4: the checkbox of the checklist row whose text is exactly the agency (max.agency, billing only) is the agency pick itself.
      ...(max.agency && ['checkbox', 'radio'].includes(e.type) && e.closest('li,[role="option"]') && norm(e.closest('li,[role="option"]').textContent) === max.agency ? { agency_row: true } : {}),
      required: !!e.required || e.getAttribute('aria-required') === 'true', disabled: !!e.disabled || e.getAttribute('aria-disabled') === 'true', checked: !!e.checked,
      // Only a single disabled, empty placeholder is inactive. Position zero is never an approval boundary.
      ...(max.state ? { active: !!e.checked || (String(e.tagName).toLowerCase() === 'select' && (e.selectedOptions.length > 1 || Array.from(e.selectedOptions).some(o => !o.disabled || o.value !== ''))) || (!['checkbox', 'radio'].includes(e.type) && !!e.value),
        selected: String(e.tagName).toLowerCase() === 'select' ? Array.from(e.selectedOptions).map(o => ({ placeholder: o.disabled && o.value === '' })) : null } : {}) });
  }
  let labelsOmitted = 0;
  for (const l of Array.from(root.querySelectorAll('label')).slice(0, max.labels * 3)) {
    if (!labelOk(l)) { labelsOmitted++; if (diag && skippedInHolder(l)) noteNested(l); continue; }
    const p = find(l.textContent, max.phrases);
    if (p >= 0) seen.add(p); else { labelsOmitted++; if (diag && !inSelection(l)) note(unmatched, l.textContent); }
  }
  // total is every control on the form, so a caller can refuse a form larger than the scan instead of trusting a partial inventory.
  // 0.18.3 diagnostic: for each matched standalone label, the next 4 elements in DOM order described only by fixed values.
  const KIND = x => { const h = x.closest('.p-dropdown,.p-multiselect,.p-autocomplete,.p-calendar'); return !h ? 'none' : h.matches('.p-dropdown') ? 'dropdown' : h.matches('.p-multiselect') ? 'multiselect' : h.matches('.p-autocomplete') ? 'autocomplete' : 'calendar'; };
  const TAGS = ['input', 'select', 'textarea', 'div', 'span', 'ul', 'li', 'p-dropdown', 'p-multiselect', 'p-autocomplete', 'p-calendar'];
  const bindings = () => B.info.slice(0, 12).map(e => ({ phrase: e.phrase, container_depth: e.depth, bound: e.bound,
    after_label: Array.from(root.querySelectorAll('input,select,textarea,' + HB)).filter(x => after(e.label, x)).slice(0, 4).map(x => ({ tag: TAGS.includes(String(x.tagName).toLowerCase()) ? String(x.tagName).toLowerCase() : 'other', holder: KIND(x),
      input: x.matches('input,select,textarea'), required: !!x.required || x.getAttribute('aria-required') === 'true', name: nameOf(x), bound: B.ctrls.has(x) || B.holders.has(x) })) }));
  return { fields, seen: Array.from(seen), omitted: { fields: omitted, labels: labelsOmitted }, total: every.length, owner: { found: !!ownerEl, in_root: !!ownerEl && root.contains(ownerEl), native_form: !!ownerForm }, ...(diag ? { unmatched_labels: unmatched, nested_labels: nested, label_bindings: bindings() } : {}) };
}
// One entry per .p-dropdown: the index of the expected phrase its name matches (its own static <label>, else its aria-label,
// which can only ever match one of our constants) or -1, and whether it has any name at all.
export function readDropdownNames(els, max) {
  const norm = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase().replace(/\s*:$/, '').replace(/\s*\*+$/, '').replace(/\s*\((?:conditionally required|required|optional)\)$/, '').replace(/\s*\*+$/, '').replace(/\s*:$/, '').trim();
  const find = (s, list) => { const n = norm(s); return n ? list.indexOf(n) : -1; };
  const HOLDER = '.p-dropdown,.p-multiselect,.p-autocomplete,.p-calendar,.p-chips,.p-listbox,.p-inputwrapper,[role="listbox"],[role="combobox"]';
  const VALUE_LABEL = '.p-dropdown-label,.p-multiselect-label,.p-autocomplete-token-label,.p-inputtext';
  const labelOk = l => !!l && !l.closest(HOLDER) && !l.matches(VALUE_LABEL) && !l.querySelector(HOLDER + ',input,select,textarea');
  /* BIND-BLOCK 0.18.4: identical in readForm and readDropdownNames (report-discovery.test.mjs compares the two copies). */
  // Control naming and binding.
  //  1. Accessible name: a control's associated <label> (labelOk), its aria-label, then the joined text of the elements its
  //     aria-labelledby ids reference, skipping value labels and anything inside a holder. A top-level holder (.p-dropdown,
  //     .p-multiselect, .p-autocomplete, .p-calendar, [role=combobox], [role=listbox]) whose own or primary control's name matches an
  //     expected phrase binds to that group directly (via 'aria_labelledby' or 'holder_name'); 0.18.15: only its recognized parts are approved (roleOf).
  //  2. Proximity, for a matched standalone <label> (labelOk, no for=/htmlFor, no nested control): its row container (nearest
  //     ancestor 1-3 levels up, strictly inside the scope, holding no other matched label) binds when it holds at most one top-level
  //     holder and every holder and loose control in it is unnamed, widget-internal-named, or named for the same group. The
  //     primary is the holder's control, else the first loose control after the label (else the last before it); every other
  //     recognized part (roleOf) in the row is an approved member. Otherwise the 0.18.2 rule: the first following holder or control in DOM order,
  //     under the same naming test, with no matched label between (a holder binds with its interior).
  //  3. A loose bound control also approves the run of recognized parts (roleOf) right after it in DOM order while each is unnamed or
  //     widget-internal-named and not inside a holder; the run stops at the first list (ul/ol/listbox), label or named control.
  //  A control or holder claimed for two groups binds to neither.
  const HB = '.p-dropdown,.p-multiselect,.p-autocomplete,.p-calendar,[role="combobox"],[role="listbox"]', CTRL = 'input,select,textarea,[role="combobox"]';
  const BIND = HB + ',input:not([type="hidden"]),select,textarea', SEQ = CTRL + ',ul,ol,[role="listbox"],label';
  const INTERNAL = ['search', 'filter', 'date input', 'checklist virtual scroll', 'dropdown trigger', 'select all'];
  const after = (a, b) => !!(a.compareDocumentPosition(b) & 4);
  const top = (x, stop) => { let h = null; for (let y = x; y && y !== stop; y = y.parentElement) if (y.matches(HB)) h = y; return h; };
  const primaryOf = h => (h.matches(CTRL) ? h : h.querySelector('[role="combobox"]') || h.querySelector('input:not([type="hidden"]),select,textarea'));
  // Joined text of aria-labelledby references, skipping value labels and anything inside a holder; null if a reference is missing.
  const refText = x => {
    const parts = [];
    for (const id of String(x.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)) {
      const r = x.ownerDocument.getElementById(id);
      if (!r) return null;
      if (!r.matches(VALUE_LABEL) && !r.closest(HOLDER)) parts.push(r.textContent);
    }
    return parts.join(' ');
  };
  // The name candidates of an element (a holder is named through itself and its primary control), in precedence order.
  const namesOf = el => {
    const h = el.matches(HB) ? el : null, c = (h && primaryOf(h)) || el, l = c.labels && c.labels[0], out = [];
    if (l && labelOk(l)) out.push({ text: l.textContent, via: 'label' });
    for (const x of new Set([c, el])) out.push({ text: x.getAttribute('aria-label'), via: 'aria_label' });
    for (const x of new Set([c, el])) { const t = refText(x); out.push(t === null ? { missing: true } : { text: t, via: 'aria_labelledby' }); }
    return out;
  };
  const namePhrase = el => { for (const n of namesOf(el)) { if (n.missing) continue; const p = find(n.text, max.phrases); if (p >= 0) return { phrase: p, via: n.via }; } return { phrase: -1 }; };
  // 'none' | 'internal' | 'matched' | 'other'.
  const nameOf = el => {
    const ns = namesOf(el);
    if (ns.some(n => n.missing)) return 'other';
    const t = ns.map(n => norm(n.text)).filter(Boolean);
    return !t.length ? 'none' : t.some(n => max.phrases.includes(n)) ? 'matched' : t.every(n => INTERNAL.includes(n)) ? 'internal' : 'other';
  };
  const sameGroup = (a, b) => a === b || (Array.isArray(max.groupOf) && a >= 0 && b >= 0 && max.groupOf[a] === max.groupOf[b]);
  const free = (el, phrase) => { const n = nameOf(el); return n === 'none' || n === 'internal' || (n === 'matched' && sameGroup(namePhrase(el).phrase, phrase)); };
  // 0.18.15: the only widget parts a bound holder, row or trailing run may own: its filter/search text input, its own hidden input
  // (type=hidden, tabindex -1, aria-hidden or .p-hidden-accessible; it may carry the group's own name), a calendar's second "date input",
  // a Select All toggle, and option-row checkboxes/radios (inside li or role=option). Any other control (a named checkbox, a radio or
  // checkbox outside an option row, a select, a textarea, a combobox, a named text input) is never approved by binding: it stays an
  // unknown control, so the unknown-control rules reject it when it is required, checked, selected or holds a value.
  const roleOf = (x, phrase) => {
    if (String(x.tagName || '').toLowerCase() !== 'input') return null;
    const t = String(x.getAttribute('type') || 'text').toLowerCase(), n = nameOf(x), nm = namesOf(x).map(v => norm(v.text)).find(Boolean) || '';
    const hidden = t === 'hidden' || x.tabIndex === -1 || x.getAttribute('aria-hidden') === 'true' || !!x.closest('.p-hidden-accessible');
    if (hidden && !['checkbox', 'radio'].includes(t) && (n === 'none' || n === 'internal' || (n === 'matched' && sameGroup(namePhrase(x).phrase, phrase)))) return nm === 'date input' ? 'date_input' : 'hidden';
    if (n !== 'none' && n !== 'internal') return null;
    if (['checkbox', 'radio'].includes(t)) return x.closest('li,[role="option"]') ? 'option' : nm === 'select all' ? 'select_all' : null;
    return ['text', 'search'].includes(t) ? (nm === 'date input' ? 'date_input' : 'filter') : null;
  };  const bindAll = scope => {
    const holders = new Map(), ctrls = new Map(), info = [];
    if (!scope || typeof scope.querySelectorAll !== 'function' || typeof scope.compareDocumentPosition !== 'function') return { holders, ctrls, info };
    const put = (m, k, phrase, member, via, role = null) => { const o = m.get(k); m.set(k, o && !sameGroup(o.phrase, phrase) ? { phrase: -2 } : { phrase: o ? o.phrase : phrase, member: o ? o.member && member : member, via: o ? o.via : via, role: o ? o.role ?? role : role }); };
    const interior = (h, phrase, via) => { put(holders, h, phrase, false, via); const p = primaryOf(h); if (p) put(ctrls, p, phrase, false, via); for (const x of h.querySelectorAll(CTRL)) if (x !== p) { const r = roleOf(x, phrase); if (r) put(ctrls, x, phrase, true, via, r); } };
    const trail = (from, phrase) => {
      for (const x of Array.from(scope.querySelectorAll(SEQ)).filter(y => after(from, y)).slice(0, 8)) {
        const r = x.matches('ul,ol,[role="listbox"],label') || top(x, scope) || !['none', 'internal'].includes(nameOf(x)) ? null : roleOf(x, phrase);
        if (!r) break;
        put(ctrls, x, phrase, true, 'proximity', r);
      }
    };
    // 1. Holders named for an expected parameter (aria-labelledby, aria-label or an associated label of their own control).
    for (const h of Array.from(scope.querySelectorAll(HB)).slice(0, 200).filter(x => top(x, scope) === x)) {
      const n = namePhrase(h);
      if (n.phrase >= 0) interior(h, n.phrase, n.via === 'aria_labelledby' ? 'aria_labelledby' : 'holder_name');
    }
    // 2-3. Proximity for standalone matched labels.
    const labels = Array.from(scope.querySelectorAll('label')).slice(0, 200).filter(l => labelOk(l) && !l.control && !l.htmlFor && find(l.textContent, max.phrases) >= 0);
    const cands = Array.from(scope.querySelectorAll(BIND)).slice(0, 400).filter(e => !e.closest('button'));
    labels.forEach((l, k) => {
      const phrase = find(l.textContent, max.phrases), entry = { phrase, label: l, depth: null, bound: false };
      info.push(entry);
      for (let c = l.parentElement, d = 1; c && c !== scope && d <= 3; c = c.parentElement, d++) {
        if (labels.some(x => x !== l && c.contains(x))) break;
        const hs = Array.from(c.querySelectorAll(HB)).filter(h => top(h, c) === h), loose = Array.from(c.querySelectorAll(CTRL)).filter(x => !top(x, c));
        if (!hs.length && !loose.length) continue;
        if (hs.length > 1 || !hs.every(h => free(h, phrase)) || !loose.every(x => free(x, phrase))) break;
        const primary = (hs.length && primaryOf(hs[0])) || loose.find(x => after(l, x)) || loose[loose.length - 1];
        if (!primary) break;
        if (hs.length) put(holders, hs[0], phrase, false, 'proximity');
        put(ctrls, primary, phrase, false, 'proximity');
        for (const x of c.querySelectorAll(CTRL)) if (x !== primary) { const r = roleOf(x, phrase); if (r) put(ctrls, x, phrase, true, 'proximity', r); }
        if (!hs.length) trail(primary, phrase);
        entry.depth = d; entry.bound = true; break;
      }
      if (entry.bound) return; // a refused or empty row falls back to the 0.18.2 first-following rule
      const el = cands.find(e => after(l, e)), next = labels[k + 1];
      if (!el || (next && after(next, el))) return;
      const h = top(el, scope), t = h || el;
      if (!free(t, phrase)) return;
      if (h) interior(h, phrase, 'proximity'); else { put(ctrls, el, phrase, false, 'proximity'); trail(el, phrase); }
      entry.bound = true;
    });
    for (const m of [holders, ctrls]) for (const [x, v] of m) if (v.phrase < 0) m.delete(x);
    for (const e of info) if (e.bound && ![...ctrls.values(), ...holders.values()].some(v => sameGroup(v.phrase, e.phrase))) e.bound = false;
    return { holders, ctrls, info };
  };
  /* BIND-BLOCK-END */
  const scopes = new Map(), boundFor = el => { const m = typeof el.closest === 'function' ? el.closest('main') : null; if (!m) return null; if (!scopes.has(m)) scopes.set(m, bindAll(m)); return scopes.get(m); };
  return Array.from(els).slice(0, max.dropdowns).map((el, index) => {
    const cb = el.querySelector('[role="combobox"],input');
    const le = cb && cb.labels && cb.labels[0];
    const aria = cb ? cb.getAttribute('aria-label') : null;
    let phrase = labelOk(le) ? find(le.textContent, max.phrases) : -1, via = null;
    if (phrase < 0) phrase = find(aria, max.phrases);
    const named = phrase >= 0 || !!norm(aria) || !!(le && norm(le.textContent));
    if (phrase < 0) { const B = boundFor(el), v = B && (B.holders.get(el) || (cb && B.ctrls.get(cb))); if (v && !v.member) { phrase = v.phrase; via = v.via || 'proximity'; } }
    return { index, phrase, named: named || phrase >= 0, ...(via ? { binding: via } : {}), ...(max.state ? { active: !['', 'select'].includes(norm(el.querySelector('.p-dropdown-label')?.textContent)) } : {}) };
  });
}
// Runs on the option elements of one opened list: returns the indexes of the allowed options it contains, in page order, and
// counts the rest. max.allowed holds the normalized allowed options; at most max.scan elements are touched.
export function readOptions(els, max) {
  const norm = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();
  const all = Array.from(els), hits = [];
  let other = 0;
  for (const e of all.slice(0, max.scan)) {
    const k = max.allowed.indexOf(norm(e.textContent));
    if (k >= 0) { if (!hits.includes(k)) hits.push(k); } else other++;
  }
  return { total: all.length, hits, other };
}

// Workstream J: 'vocabulary' groups (discovery-expected.mjs) return the option labels of one status-type list. An option label is
// form vocabulary, not a value; even so only labels of a letter, then letters, spaces and & / ( ) ' . _ - (no digit, no comma, so
// no date, identifier or "Last, First" name) of at most 60 characters leave the page, at most VOCAB_MAX of them; the rest are counted.
export const VOCAB_MAX = 20;
export const VOCAB_LABEL = /^[A-Za-z][A-Za-z &\/()'._–-]{0,59}$/;
export function readVocabulary(els, max) {
  const rule = /^[A-Za-z][A-Za-z &\/()'._–-]{0,59}$/, all = Array.from(els), labels = [];
  let redacted = 0;
  for (const e of all.slice(0, max.scan)) { const t = String(e.textContent || '').replace(/\s+/g, ' ').trim(); if (rule.test(t)) { if (!labels.includes(t) && labels.length < 20) labels.push(t); } else if (t) redacted++; }
  return { total: all.length, labels, redacted };
}
// Native <select> variant: the one select in the scope whose label / aria-label normalizes to a group variant.
export function readSelectVocabulary(els, max) {
  const norm = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase().replace(/\s*:$/, '').replace(/\s*\*+$/, '').replace(/\s*\((?:conditionally required|required|optional)\)$/, '').replace(/\s*\*+$/, '').replace(/\s*:$/, '').trim();
  const named = Array.from(els).filter(e => [e.labels && e.labels[0] && e.labels[0].textContent, e.getAttribute('aria-label')].some(t => max.names.includes(norm(t))));
  if (named.length !== 1) return { matched: named.length, total: 0, labels: [], redacted: 0 };
  const rule = /^[A-Za-z][A-Za-z &\/()'._–-]{0,59}$/, opts = Array.from(named[0].options), labels = [];
  let redacted = 0;
  for (const o of opts.slice(0, max.scan)) { const t = String(o.textContent || '').replace(/\s+/g, ' ').trim(); if (rule.test(t)) { if (!labels.includes(t) && labels.length < 20) labels.push(t); } else if (t) redacted++; }
  return { matched: 1, total: opts.length, labels, redacted };
}
// Node-side re-validation of what the page returned.
export const vocabularyResult = g => ({ labels: (Array.isArray(g?.labels) ? g.labels : []).filter(t => typeof t === 'string' && VOCAB_LABEL.test(t)).slice(0, VOCAB_MAX), redacted: Number.isSafeInteger(g?.redacted) && g.redacted >= 0 ? Math.min(1000, g.redacted) : 0, total: Number.isSafeInteger(g?.total) && g.total >= 0 ? Math.min(100000, g.total) : 0 });
// A pinned Process id: one optional bracketed letter prefix (PCNX MSO forms, e.g. nxSubmitButton_[MSO]USER_Report79), one optional
// letter group with an underscore, then letters and 1-6 digits. Used only in quoted attribute selectors and getElementById.
export const SUBMIT_ID = /^nxSubmitButton_(?:\[[A-Za-z]+\])?(?:[A-Za-z]+_)?[A-Za-z]+\d{1,6}$/;
// Opens one report form from the PCNX Home search and pins its Process control. Billing and title forms (strict) must resolve to
// exactly one search result whose text is the exact title; the form id of an unknown form is read from the single submit control
// the opened form shows. Shared by report discovery and the billing exports. Throws before anything is opened if it cannot be sure.
export async function openForm(p, form, { strict = true, form_id = null, rd = p => p, discovery = false } = {}) {
  const search = p.getByRole('textbox',{name:'What can I help you find?',exact:true});
  if(discovery){
    const input=await search.elementHandle(),prior=await ownedSearchReceipt(p);
    try{
      if(p.url()!==HOME_URL||!await homeDomVerified(p)||!await input.evaluate((e,receipt)=>e.isConnected&&(e.value===''||receipt?.owns(e)),prior))
        throw reviewHold('The Home search already contains an unverified entry. It was preserved.');
      await input.fill(form);
      await rememberOwnedSearch(p,input,form,'discovery');
    }finally{await input.dispose();}
  }else await search.fill(form);
  const row = p.getByRole('row').filter({has:p.getByRole('button',{name:`Undock ${form}`,exact:true})});
  if (strict) {
    // Billing and title discovery must resolve to exactly one search result; otherwise nothing is opened.
    await row.first().waitFor({state:'visible',timeout:8000}).catch(() => {});
    const matches = await rd(row.count()), exact = matches === 1 ? await rd(row.getByText(form,{exact:true}).count()) : 0;
    if (matches !== 1 || exact !== 1) {
      if(!discovery)await search.fill('').catch(() => {});
      throw new ReportError(matches > 1 || exact > 1 ? 'REPORT_TITLE_AMBIGUOUS' : 'REPORT_NOT_FOUND', matches > 1 || exact > 1 ? 'More than one PCNX search result matches that report title. Nothing was opened.' : 'No PCNX search result matches that exact report title. Nothing was opened.', matches > 1 || exact > 1 ? 409 : 404);
    }
  }
  if(discovery&&!await search.evaluate((e,receipt)=>receipt?.owns(e,'discovery')===true,await ownedSearchReceipt(p)))
    throw reviewHold('The search changed before the report could be opened. The original entry was preserved.');
  await row.getByText(form,{exact:true}).click();
  const anySubmit = p.locator('[id^="nxSubmitButton_"]:visible');
  let process, submit_id = form_id ? `nxSubmitButton_${form_id}` : null;
  if (submit_id) {
    process = p.locator(`[id="${submit_id}"]:visible`);
    await process.waitFor({state:'visible'});
  } else {
    // The form id is unknown before the first look: the opened form must show exactly one submit control, whose id is then pinned.
    await anySubmit.first().waitFor({state:'visible',timeout:15000}).catch(() => { throw new ReportError('UNEXPECTED_OPEN_FORM','The report form did not open as a recognizable report form. Nothing was discarded.',409); });
    if (await rd(anySubmit.count()) !== 1) throw new ReportError('UNEXPECTED_OPEN_FORM','The opened discovery form could not be verified. Nothing was discarded.',409);
    submit_id = await rd(anySubmit.first().getAttribute('id'));
    // The single submit of the form this click opened travels with the error, so a billing pass may discard that form (0.18.1).
    if (typeof submit_id !== 'string' || !SUBMIT_ID.test(submit_id)) throw Object.assign(new ReportError('UNEXPECTED_OPEN_FORM','The opened discovery form id could not be verified. Nothing was discarded.',409), { opened_submit: anySubmit });
    process = p.locator(`[id="${submit_id}"]:visible`);
  }
  return { process, submit_id, anySubmit };
}

// Why the page is not yet a clean Home, or null when it is. 'changed' cannot heal by waiting.
async function homeLeft(r, p, context, anySubmit, discard) {
  if (r.page !== p || r.ctx !== context || p.isClosed()) return { why: 'changed', fatal: true };
  if (new URL(p.url()).origin !== origin) return { why: 'changed', fatal: true };
  if (!p.url().endsWith('/home')) return { why: 'not at Home' };
  if (await r.isAuthenticated?.(p) === false) return { why: 'not signed in' };
  if (await anySubmit.count() || await discard.count()) return { why: 'form still open' };
  if (await p.locator(DIALOGS).count()) return { why: 'dialog open' };
  return null;
}
export async function settleHome(r, p, context, anySubmit, discard, { settleMs = 15000, pollMs = 250, rd = p => p } = {}) {
  const until = Date.now() + settleMs;
  for (;;) {
    // Each probe is bounded by the time that is left, so a browser read that never settles cannot hold the queue past the deadline.
    let left, timer;
    const remaining = Math.max(1, until - Date.now());
    try { left = await rd(Promise.race([homeLeft(r, p, context, anySubmit, discard), new Promise(resolve => { timer = setTimeout(() => resolve({ why: 'read timed out', fatal: true }), remaining); })])); } catch { left = { why: 'page unreadable', fatal: true }; } finally { clearTimeout(timer); }
    if (!left) return null;
    if (left.fatal || Date.now() >= until) return left.why;
    await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, Math.max(1, until - Date.now()))));
  }
}

export async function discover(r, name, title, { settleMs = 15000, pollMs = 250, diagnoseLabels = false } = {}) {
  const target = resolve(name, title), form = target.form;
  await home(r);
  await r.open({interactive:false});
  if ((await r.status()).state !== 'ready') throw new ReportError('SIGN_IN_REQUIRED','Complete normal PCNX verification.',409);
  await home(r);
  r.busy = true;
  const p = r.page, context = r.ctx;
  let exitProof,processHandle,exitButton;
  try {
    const discard = p.getByRole('button',{name:'Discard',exact:true});
    const { process, submit_id, anySubmit } = await openForm(p, form, { strict: target.strict, form_id: target.form_id, discovery:true });
    const sameForm = await bindForm(process);
    processHandle=sameForm.handle;
    const own=async()=>{
      if(r.page!==p||r.ctx!==context||p.isClosed()||new URL(p.url()).origin!==origin||await process.count()!==1||await anySubmit.count()!==1)throw new ReportError('UNEXPECTED_OPEN_FORM','The opened discovery form could not be verified. Nothing was discarded.',409);
      if(await p.locator(DIALOGS).count())throw reviewHold('A PCNX dialog is open over the discovery form. The page was preserved for review; nothing was clicked or discarded.');
      if(!await sameForm())throw reviewHold('The discovery form is no longer the one this run opened. The page was preserved for review; nothing was clicked or discarded.');
    };
    await own();
    if(await discard.count()!==1||!await opaqueShadowClear(p))throw reviewHold('The discovery form or its Discard control could not be verified. It was preserved.');
    exitButton=await discard.elementHandle({timeout:8000});
    exitProof=await exitButton.evaluateHandle(watchDiscoveryExit,{submit:processHandle,search:await ownedSearchReceipt(p)});
    // From here the form is verified as the one this run opened. A failure while reading still closes it through the same discard path.
    let fields = [], omitted = {}, readFailure, labelDiagnostic = null;
    const choices = {}, truncated = {}, withheld = [], unreadable = [], counts = {}, notListed = {}, proximityBound = [];
    const exp = expectedFor(target.expectKey), seen = new Set();
    try {
      const max = { fields: MAX_FIELDS, labels: MAX_LABELS, dropdowns: 30, scan: MAX_SCAN, phrases: exp.phrases, groupOf: exp.groupOf, buttons: BUTTONS.map(normalize), types: INPUT_TYPES };
      const form = await p.locator('main').evaluate(readForm, { ...max, diagnose: diagnoseLabels === true });
      for (const k of form.seen) seen.add(k);
      omitted = form.omitted;
      // The only page text discovery ever returns, and only on request: bounded, normalized report-parameter label strings.
      if (diagnoseLabels === true) {
        const clip = a => (Array.isArray(a) ? a : []).filter(s => typeof s === 'string').slice(0, 12).map(s => s.slice(0, 60));
        // 0.18.3: binding diagnostic, re-validated here so only fixed values (and our own group names) can leave.
        const one = (v, list, dflt) => (list.includes(v) ? v : dflt);
        const TAGS = ['input', 'select', 'textarea', 'div', 'span', 'ul', 'li', 'p-dropdown', 'p-multiselect', 'p-autocomplete', 'p-calendar', 'other'];
        const label_bindings = (Array.isArray(form.label_bindings) ? form.label_bindings : []).slice(0, 12).map(b => ({
          label: exp.groups[exp.groupOf[b?.phrase]]?.name ?? null, container_depth: [1, 2, 3].includes(b?.container_depth) ? b.container_depth : null, bound: b?.bound === true,
          after_label: (Array.isArray(b?.after_label) ? b.after_label : []).slice(0, 4).map(x => ({ tag: one(x?.tag, TAGS, 'other'), holder: one(x?.holder, ['dropdown', 'multiselect', 'autocomplete', 'calendar', 'none'], 'none'),
            input: x?.input === true, required: x?.required === true, name: one(x?.name, ['none', 'internal', 'matched', 'other'], 'other'), bound: x?.bound === true })) }));
        // 0.18.15: nested labels are structure only (the holder kind and whether the label sits in a selection subtree), never text.
        const nested_labels = (Array.isArray(form.nested_labels) ? form.nested_labels : []).slice(0, 12).map(x => ({ holder: one(x?.holder, ['dropdown', 'multiselect', 'autocomplete', 'calendar', 'listbox', 'other'], 'other'), in_selection: x?.in_selection === true }));
        labelDiagnostic = { unmatched_labels: clip(form.unmatched_labels), nested_labels, label_bindings };
      }
      // Every string below is one of our own constants, chosen by index; a control that matches nothing is just "control N".
      fields = form.fields.map(f => ({ index: f.index, kind: f.kind, type: f.type,
        label: f.phrase >= 0 ? exp.groups[exp.groupOf[f.phrase]].name : f.button >= 0 ? BUTTONS[f.button] : 'control ' + f.index,
        label_source: f.phrase >= 0 ? (['proximity', 'aria_labelledby', 'holder_name'].includes(f.binding) ? f.binding : 'expected_phrase') : f.button >= 0 ? 'button' : 'generic', ...(f.member === true ? { binding_role: 'member' } : {}), required: f.required, disabled: f.disabled }));
      const dds = p.locator('.p-dropdown'), verdicts = await dds.evaluateAll(readDropdownNames, max);
      for (const v of verdicts) {
        // A list that is not opened is reported by index, kind and reason only.
        if (v.phrase < 0) { withheld.push({ index: v.index, kind: 'dropdown', reason: v.named ? 'unrecognized' : 'unnamed' }); continue; }
        seen.add(v.phrase);
        const grp = exp.groups[exp.groupOf[v.phrase]], pol = grp.policy;
        if (['proximity', 'aria_labelledby', 'holder_name'].includes(v.binding)) proximityBound.push({ index: v.index, kind: 'dropdown', label: grp.name, label_source: v.binding });
        if (pol === 'field' || pol === 'never') { withheld.push({ index: v.index, kind: 'dropdown', reason: pol === 'never' ? 'never_open' : 'not_a_list' }); continue; }
        let key = grp.name; for (let n = 2; key in choices || key in counts || unreadable.includes(key); n++) key = grp.name + ' #' + n;
        const allowed = allowedOptions(pol), dd = dds.nth(v.index), cb = dd.getByRole('combobox',{includeHidden:true});
        if (pol === 'vocabulary') { // workstream J: the option labels of this one opened list, vocabulary-filtered (vocabularyOptions)
          try {
            await dd.getByRole('button',{name:'dropdown trigger',exact:true}).click({timeout:8000});
            const panel = p.locator('.p-dropdown-panel:visible');
            if (await panel.count() !== 1) unreadable.push(key);
            else { const got = vocabularyResult(await panel.locator('[role="option"],.p-dropdown-item').evaluateAll(readVocabulary, { scan: MAX_SCAN })); choices[key] = got.labels; if (got.redacted) notListed[key] = got.redacted; if (got.total > VOCAB_MAX) truncated[key] = got.total; }
          } catch { unreadable.push(key); }
          await cb.press('Escape').catch(() => {});
          continue;
        }
        try {
          const baseline = await p.getByRole('option').count();
          await dd.getByRole('button',{name:'dropdown trigger',exact:true}).click({timeout:8000});
          const got = await p.getByRole('option').evaluateAll(readOptions, { ...max, allowed: allowed.norm });
          if (pol === 'count') counts[key] = Math.max(0, got.total - baseline);
          else { choices[key] = got.hits.map(k => allowed.canon[k]); if (got.other) notListed[key] = got.other; if (got.total > MAX_SCAN) truncated[key] = got.total; }
        } catch { unreadable.push(key); }
        await cb.press('Escape').catch(() => {});
      }
      // Workstream J: a vocabulary group that is a native <select> (no .p-dropdown) — its options are in the DOM, nothing is clicked.
      for (const grp of exp.groups.filter(x => x.policy === 'vocabulary' && !(x.name in choices) && !unreadable.includes(x.name))) {
        const got = await p.locator('main select').evaluateAll(readSelectVocabulary, { names: grp.variants.map(normalize), scan: MAX_SCAN });
        if (got.matched === 1) { const r = vocabularyResult(got); choices[grp.name] = r.labels; if (r.redacted) notListed[grp.name] = r.redacted; if (r.total > VOCAB_MAX) truncated[grp.name] = r.total; }
        else if (got.matched > 1) unreadable.push(grp.name);
      }
    } catch (e) { readFailure = e; }
    await own();
    if(await discard.count()!==1||!await opaqueShadowClear(p)||!await discard.evaluate((button,proof)=>proof.arm(button),exitProof))throw reviewHold('The discovery form or its controls changed. The original form was preserved.');
    // This is the only click after the form was verified as the one this run opened: Discard, on that form, nothing else.
    try{
      await exitButton.click({timeout:8000});
      if(!await exitProof.evaluate(proof=>proof.sent()))throw Error('unconfirmed');
    }catch{throw reviewHold('Discovery could not verify its original Discard click. Review the dedicated window.');}
    // PCNX closes the form asynchronously (the route can already read /home while the form is still on screen), so Home is
    // verified by polling for a bounded time. Nothing is clicked while waiting. If the page never reaches the same authenticated,
    // clean Home (or is a different page), it is preserved for a person and nothing further is clicked or saved.
    const left = await settleHome(r, p, context, anySubmit, discard, { settleMs, pollMs });
    if (left) {
      const message = `PCNX Home could not be verified after closing the discovery form (${left}). The page was preserved for review; nothing further was clicked.`;
      throw left === 'dialog open' ? reviewHold(message) : new ReportError('UNEXPECTED_OPEN_FORM', message, 409);
    }
    await r.saveSession();
    if (readFailure) throw new ReportError('DISCOVERY_READ_FAILED','The report form controls could not be read. The form was closed without submitting anything.',502);
    const found = exp.groups.filter((_, i) => [...seen].some(k => exp.groupOf[k] === i)).map(x => x.name);
    const hintTexts = [...found, ...fields.map(f => f.label), ...Object.entries(choices).flatMap(([k, v]) => [k, ...v])];
    return {report:name,...(name === 'title' ? {title:form} : {}),form,provider,submit_id,fields,labels:found,expected_labels:exp.groups.length ? {found,missing:exp.groups.map(x => x.name).filter(n => !found.includes(n))} : null,omitted,choices,export_formats:exportFormatHints(hintTexts),...(Object.keys(truncated).length ? {choices_truncated:truncated} : {}),...(Object.keys(notListed).length ? {choices_redacted:notListed} : {}),...(Object.keys(counts).length ? {choices_count:counts} : {}),...(withheld.length ? {choices_withheld:withheld} : {}),...(unreadable.length ? {choices_unreadable:unreadable} : {}),...(proximityBound.length ? {dropdowns_bound:proximityBound} : {}),...(labelDiagnostic ?? {}),generated_at:new Date().toISOString(),exported:false};
  } finally {
    if(exitProof){await exitProof.evaluate(proof=>proof.dispose()).catch(()=>{});await exitProof.dispose().catch(()=>{});}
    await exitButton?.dispose?.().catch(()=>{});await processHandle?.dispose?.().catch(()=>{});
    r.busy=false;
  }
}
