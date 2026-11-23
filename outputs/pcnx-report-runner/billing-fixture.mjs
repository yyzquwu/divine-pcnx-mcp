import './test-routing-exemption.mjs';
import { chromium } from 'playwright';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { Runner, origin, provider } from './report.mjs';
import { installSessionStorage } from './session.mjs';
import { BILLING_EXPORTS, billingReportIds } from './billing-expected.mjs';
const vo='https://lasapcnx.netsmartcloud.com';
const ids={ 'contract-performance-2023':'USER_Report901','check-eft':'USER_Report902','eob-summary':'USER_Report903' };
export const ALL_FORMATS=['Rich Text Format (RTF)','Adobe Acrobat (PDF)','Separated Values (CSV)','Microsoft Excel Record (XLSX)','Microsoft Excel Record (XLS)'];
export const site = cfg => {
  // cfg.modeLabel: the live Check/EFT mode label ("All or Date Range?"). cfg.unnamed (0.18.2): live shapes where a standalone <label>
  // (no for=) precedes a control with no name of its own: unnamed dropdowns, and the agency picker as a search box (aria-label
  // "search") plus a "checklist virtual scroll" listbox. cfg.providerDropdown: the agency picker is a dropdown with no Clear button.
  const shown = label => (label === 'All of Date Range?' ? cfg.modeLabel ?? label : label);
  // cfg.rows (0.18.3): each unnamed parameter sits in its own row container with the label in a sibling wrapper; cfg.labelAfter puts
  // the label after its dropdown; cfg.labelledby gives the dropdown combobox an aria-labelledby pointing at its own value label.
  const row = inner => (cfg.rows ? `<div class="form-row">${inner}</div>` : inner), lab = text => (cfg.rows ? `<div class="form-label"><label>${text}</label></div>` : `<label>${text}</label>`);
  const ddId = label => 'v_' + label.replace(/[^A-Za-z0-9]/g, '_');
  // 0.18.28 cfg.pickerIdMode ('id' default / 'ancestor' / 'aria' / 'none'): how the check picker carries its component id.
  const pmode = cfg.pickerIdMode ?? 'id', isCheck = label => cfg.primeng && label === 'Check/EFT Number';
  const anc0 = label => (isCheck(label) && pmode === 'ancestor' ? `<div id="fld_${cfg.checkComponentId}">` : ''), anc1 = label => (isCheck(label) && pmode === 'ancestor' ? '</div>' : '');
  // 0.18.31 cfg.checkLabelId / checkLabelText: the NX field <label id> right before the check picker (live 0.18.30 shape).
  const lab0 = label => (isCheck(label) && cfg.checkLabelId ? `<label id="${cfg.checkLabelId}">${cfg.checkLabelText ?? shown(label)}</label>` : '');
  const ddHtml = label => `${lab0(label)}${anc0(label)}<div class="p-dropdown" data-name="${label}"${isCheck(label) && pmode === 'id' ? ` id="${cfg.checkComponentId}"` : ''}><input role="combobox"${cfg.primeng && label === 'Check/EFT Number' ? (pmode === 'aria' ? ` aria-controls="${cfg.checkComponentId}_list"` : '') : ` aria-controls="list_${label.replace(/[^A-Za-z0-9]/g, '_')}"`}${cfg.unnamed ? '' : ` aria-label="${shown(label)}"`}${cfg.labelledby ? ` aria-labelledby="${ddId(label)}"` : ''}${label === 'Check/EFT Number' ? ' disabled' : ''}><span class="p-dropdown-label" id="${ddId(label)}">Select</span><button type="button" aria-label="dropdown trigger" onclick="window.openList(this)"></button></div>${anc1(label)}`;
  // cfg.live184 (0.18.4, the live 0.18.3 label_bindings shapes): a standalone <label id> names its .p-dropdown and the dropdown's
  // required combobox through aria-labelledby; date calendars carry a second "date input"; the agency picker is a search box, a
  // required "filter" input and a "checklist virtual scroll" <ul> whose rows hold a checkbox and the agency name.
  const lid = label => 'L_' + label.replace(/[^A-Za-z0-9]/g, '_');
  const ddLive = label => `<label id="${lid(label)}">${shown(label)}</label>${anc0(label)}<div class="p-dropdown" data-name="${label}" aria-labelledby="${lid(label)}"${isCheck(label) && pmode === 'id' ? ` id="${cfg.checkComponentId}"` : ''}><input role="combobox" required aria-labelledby="${lid(label)}"${cfg.primeng && label === 'Check/EFT Number' ? (pmode === 'aria' ? ` aria-controls="${cfg.checkComponentId}_list"` : '') : ` aria-controls="list_${label.replace(/[^A-Za-z0-9]/g, '_')}"`}${label === 'Check/EFT Number' ? ' disabled' : ''}><span class="p-dropdown-label">Select</span><button type="button" aria-label="dropdown trigger" onclick="window.openList(this)"></button></div>${anc1(label)}`;
  const dropdown = label => cfg.live184 ? ddLive(label) : !cfg.unnamed ? ddHtml(label) : row(cfg.labelAfter ? `<div class="form-control">${ddHtml(label)}</div>${lab(shown(label))}` : `${lab(shown(label))}<div class="form-control">${ddHtml(label)}</div>`);
  const date = (label, kind, off) => `<label for="d_${kind}">${label} *</label><div class="p-calendar"><input id="d_${kind}" data-date="${kind}" type="text" aria-label="${label} date"${cfg.live184 ? ' required' : ''}${off ? ' disabled' : ''}>${cfg.live184 ? '<input type="text" aria-label="date input" tabindex="-1">' : ''}</div>`;
  const options = `<div role="option" class="prov" onclick="window.pick(this)">${provider}</div><div role="option" class="prov" onclick="window.pick(this)">${cfg.otherAgency ?? 'OTHER FICTIONAL AGENCY, INC.'}</div>`;
  const checklist = `<ul aria-label="checklist virtual scroll"><li class="prov" onclick="window.pick(this)"><input type="checkbox" tabindex="-1">${provider}</li><li class="prov" onclick="window.pick(this)"><input type="checkbox" tabindex="-1">${cfg.otherAgency ?? 'OTHER FICTIONAL AGENCY, INC.'}</li></ul>`;
  const agency = label => cfg.live184 && cfg.providerDropdown ? dropdown(label) : cfg.live184 ? `<label>${label} *</label><input type="text" aria-label="search">${cfg.trailBreak ? '<input type="text" aria-label="Post payments to ledger">' : ''}<input type="text" required aria-label="filter">${cfg.selectAllHeader ? '<div class="p-multiselect-header"><div class="p-checkbox p-multiselect-select-all"><input type="checkbox" aria-label="Select All" tabindex="-1"></div></div>' : ''}${checklist}<button type="button" onclick="window.clearProv()">${label} Clear</button>`
    : cfg.providerDropdown ? dropdown(label)
    : cfg.unnamed && cfg.rows ? row(`${lab(label + ' *')}${cfg.plainPicker ? '' : '<div class="p-multiselect">'}<input type="text" aria-label="search"><div role="listbox" aria-label="checklist virtual scroll">${options}</div><input type="text" required tabindex="-1">${cfg.plainPicker ? '' : '</div>'}<button type="button" onclick="window.clearProv()">${label} Clear</button>`)
    : cfg.unnamed ? `<label>${label} *</label><input type="text" aria-label="search"><button type="button" onclick="window.clearProv()">${label} Clear</button><div role="listbox" aria-label="checklist virtual scroll">${options}</div>`
    : `<label ${cfg.providerLabelId ? `id="${cfg.providerLabelId}"` : 'for="prov"'}>${label} *</label><input id="prov"><button type="button"${cfg.providerAttr ? ` ${cfg.providerAttr[0]}="${cfg.providerAttr[1]}"` : ''} onclick="window.clearProv()">${label} Clear</button>${options}`;
  const confusion = cfg.confusion ? '<label for="post">Begin Date</label><input id="post" type="checkbox" required checked>' : '';
  const bulk = confusion + (cfg.extraControls ? Array.from({ length: cfg.extraControls }, () => '<input aria-label="filler">').join('') + '<input type="checkbox" required checked aria-label="Post payments to ledger">' : '');
  // 0.18.24 cfg.pcnxManaged: two inputs PCNX's own script manages inside <main> (a display:none text input and one clipped to a 1-pixel box);
  // window.pcnxManage rewrites them and reformats the typed date boxes when the check picker opens, after the last form read-back of the
  // listing pass (live 0.18.23, job bad519f3).
  // cfg.exportDelayMs: the viewer's export options appear that long after the Export click (job 30708e49).
  const managed = cfg.pcnxManaged ? '<input type="text" style="display:none" aria-label="pcnx state a"><span style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)"><input type="text" aria-label="pcnx state b"></span>' : '';
  const tail = id => `${managed}${bulk}${cfg.extraRequired ? `<input required aria-label="${cfg.strayLabel ?? 'Surprise'}">` : ''}<button id="nxSubmitButton_${cfg.idPrefix ?? ''}${id}" onclick="window.run()">Process</button>${cfg.twoProcess ? '<button id="nxSubmitButton_USER_Report999">Process</button>' : ''}</main><button onclick="window.discard()">Discard</button>`;
  // 0.18.34 cfg.dateComposite { id, on: 'hidden' | 'parent' | 'outside', second }: the two date fields are children of a date-range
  // composite whose NX id is carried by the composite element (data-nx-id, default 'parent') or by a PCNX-managed hidden text input (its
  // name, 'hidden'; inside the End Date calendar as its hidden part, tabindex -1 / aria-hidden, the shape the form reader tolerates), or ('outside')
  // only by an element outside it; PCNX rewrites the hidden input(s) when the check picker opens the first time (the listing pass) and clears them once a check is picked
  // (the 0.18.24 managed-input timing: an unapproved control holding a value at a form read fails verifyForm). second: a second hidden input.
  const dc = inner => { const d = cfg.dateComposite; if (!d) return inner; const on = d.on ?? 'parent'; const hid = `<input type="text" style="display:none" tabindex="-1" aria-hidden="true" id="nx_cmp_state"${on === 'hidden' ? ` name="${d.id}"` : ''}>${d.second ? `<input type="text" style="display:none" tabindex="-1" aria-hidden="true" id="nx_cmp_state2" name="${d.second}">` : ''}`; return `<div class="nx-composite"${on === 'parent' ? ` data-nx-id="${d.id}"` : ''}>${inner.replace(/<input id="d_end"[^>]*>/, m => m + hid)}</div>${on === 'outside' ? `<span data-nx-id="${d.id}"></span>` : ''}`; };
  const forms = {
    'contract-performance-2023': `<main>${agency('Service Provider(s)')}${dropdown('Detail or Summary?')}${date(cfg.renamed ? 'Service Begin Dates' : 'Service Begin Date', 'start')}${cfg.noEnd ? '' : date('Service End Date', 'end')}${tail(ids['contract-performance-2023'])}`,
    'check-eft': `<main>${dropdown('All of Date Range?')}${dc(date('Begin Date', 'start', true) + date('End Date', 'end', true))}${agency('Provider(s)')}${dropdown('Check/EFT Number')}${tail(ids['check-eft'])}`,
    'eob-summary': `<main>${date('Begin Date', 'start')}${date('End Date', 'end')}${agency('Select Provider(s)')}${tail(ids['eob-summary'])}`
  };
  if (cfg.nativeForm) for (const k of Object.keys(forms)) forms[k] = forms[k].replace('<main>', '<form onsubmit="return false"><main>').replace('</main>', '</main><input type="checkbox" required checked aria-label="Post payments to ledger"></form>');
  const auth = '<div>AVPM | DIVI | Fictional provider</div><button>Logout</button>';
  const home = auth + '<input aria-label="What can I help you find?">' + billingReportIds.map(k => `<div role="row"><button>Undock ${BILLING_EXPORTS[k].label}</button><span onclick="window.form('${k}')">${BILLING_EXPORTS[k].label}</span></div>`).join('');
  // cfg.dialog (0.18.5): the post-Process dialog's HTML, with {form} replaced by the form label. 0.18.9: cfg.modeDelayMs / modeNever
  // enable the Check/EFT dates late or never after "Date Range" (cfg.modeOverlay, id "wm", shows meanwhile); cfg.checksDelayMs /
  // checksNever do the same for the checks picker. 0.18.17: cfg.primengMaxPx / primengItemPx size the PrimeNG wrapper and rows (the live
  // shape is 200 px / 36 px, so the last row starts below the fold), primengLateMs appends only the last row later, primengLoadingRow
  // keeps a 'Loading...' row. 0.18.22: the PrimeNG check picker marks its .p-dropdown with p-dropdown-open while its panel is up, and its list
  // arrives through the data-loading contract cfg.listApi (default for primeng): GET /api/checklist returns {data:[{id,text}]} once the dates
  // and agency are set (cfg.apiChecks overrides the items; cfg.apiLateMs / apiLateChecks send a later second response that appends rows;
  // listApi false keeps the list in the page only; 0.18.23: cfg.apiShape 'components' / 'split_b' delivers the label's parts as separate
  // fields and the page composes the label; cfg.liveInternals changes each picker's own combobox value when it opens and on a pick); cfg.afterPanel calls window.afterPanel(d) once the check panel is built.
  // 0.18.21: cfg.livePickers mirrors the live PrimeNG pickers: every dropdown's panel is a .p-dropdown-panel
  // marking its .p-dropdown with p-dropdown-open and its combobox aria-expanded while open (Escape on the combobox and a second trigger click
  // close it; cfg.lingerMs keeps a closed panel visible like the leave animation); the check panel renders cfg.livePanelMs (200) after the
  // click and closes on any outside mousedown, focus change or scroll outside it; cfg.liveStuck names a dropdown whose panel stays open
  // after its pick, cfg.livePreOpen opens the check picker by itself when it enables, cfg.liveSelfCloseMs closes it that long after it
  // opens. window.checkOpens / clicksWhileOpen count trigger clicks; primengGrowPx grows a spacer under the rows by that many px every 100 ms (the wrapper never reaches its end). 0.18.15: cfg.primengDelayMs renders every PrimeNG row after the first that much later,
  // with no loader (a silent chunk); cfg.primengNoPos / primengNoSize omit aria-posinset / aria-setsize from a virtual list. 0.18.12: cfg.selectAllHeader (a checked Select All header after the pick), pickBoth,
  // tokenEcho (a selected-looking token echoing the agency). 0.18.10: cfg.primeng (true | 'virtual') makes the checks picker PrimeNG-shaped: no
  // aria-controls/owns, a body-appended .p-dropdown-panel with ul.p-dropdown-items[role=listbox] and li.p-dropdown-item[role=option]
  // rows ('virtual': a windowed .p-scroller with aria-setsize/aria-posinset); cfg.primengPanels opens 0 or 2 panels instead of one.
  const dialogs = Object.fromEntries(billingReportIds.map(k => [k, cfg.dialog ? cfg.dialog.replaceAll('{form}', BILLING_EXPORTS[k].label) : `<div role="alertdialog" aria-label="Form Return"><p>${BILLING_EXPORTS[k].label} has completed.${cfg.returnQuestion ? ' Do you wish to return to form?' : ''}</p><button onclick="${cfg.returnQuestion ? 'window.form(window.key)' : 'window.home()'}">${cfg.returnQuestion ? 'Yes' : 'OK'}</button>${cfg.returnQuestion ? '<button onclick="window.home()">No</button>' : ''}</div>`]));
  return `<script>
const AUTH=${JSON.stringify(auth)},FORMS=${JSON.stringify(forms)},DIALOGS=${JSON.stringify(dialogs)},CFG=${JSON.stringify(cfg)};
window.LISTS={'Detail or Summary?':['Detail','Summary'],'All of Date Range?':['All','Date Range'],'Check/EFT Number':CFG.checks};
if(CFG.providerDropdown)for(const k of ['Service Provider(s)','Provider(s)','Select Provider(s)'])window.LISTS[k]=[${JSON.stringify(provider)},CFG.otherAgency??'OTHER FICTIONAL AGENCY, INC.'];
window.discards=0;window.typed=0;window.S={};window.key=null;
window.home=()=>{location.hash='/home';document.body.innerHTML=${JSON.stringify(home)}};
window.form=k=>{window.key=k;location.hash='/form/report';document.body.innerHTML=AUTH+FORMS[k];window.S={};for(const i of document.querySelectorAll('input[data-date]')){i.addEventListener('input',()=>window.typed++);i.addEventListener('change',()=>{if(CFG.dropDates){i.value='';return;}S[i.dataset.date]=i.value;if(CFG.dialogOnDate)document.body.insertAdjacentHTML('beforeend','<div role="alertdialog"><p>Unexpected notice</p><button>OK</button></div>');window.refresh();});}};
window.discard=()=>{window.discards++;window.home();};
window.nxPost=(op,body)=>(op==='handleComponentEvent'&&CFG.contractDelayMs&&!window.nxDelayed?(window.nxDelayed=true,new Promise(r=>setTimeout(r,CFG.contractDelayMs))):Promise.resolve()).then(()=>fetch('/avatarnx-services/web/server/'+op,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})).then(r=>r.json());
if(CFG.contractMode){const form2=window.form;window.form=k=>{form2(k);if(k==='check-eft'&&!CFG.noInit)window.nxPost('initFormData',{formId:'SYNTHETIC-FORM'}).catch(()=>{});};}
window.nxList=j=>(CFG.nxPageExtra??[]).concat(j.components[1][CFG.nxField??'data'].split(CFG.nxRec??String.fromCharCode(10)).map(x=>x.trim()).filter(Boolean).map(e=>{const p=e.split(CFG.nxFld??'|');return p.length===3?p[0]+'/'+p[1]+' - '+p[2]:e;}));
window.textList=t=>({data:t.split(String.fromCharCode(10)).map(x=>x.trim()).filter(Boolean).map(e=>{const p=e.split('|');return {text:p.length===3?p[0]+'/'+p[1]+' - '+p[2]:e};})});
if(CFG.listInDefinition){const form1=window.form;window.form=k=>{form1(k);if(k==='check-eft')fetch('/api/formdef').then(r=>r.json()).then(j=>{window.LISTS['Check/EFT Number']=window.nxList(j);});};}
if(CFG.listSocket&&CFG.socketPort){window.sock=new WebSocket('ws://127.0.0.1:'+CFG.socketPort+'/hubs/form');window.sock.onmessage=e=>{for(const part of String(e.data).split(String.fromCharCode(30))){if(!part.trim())continue;let m=null;try{m=JSON.parse(part);}catch(x){m=null;}if(m&&m.type===1&&m.arguments&&m.arguments[0]&&m.arguments[0].components&&window.sockResolve&&CFG.listSocket!=='noise'){const r=window.sockResolve;window.sockResolve=null;r(m.arguments[0]);}}};}
window.sockList=()=>new Promise(res=>{window.sockResolve=res;const go=()=>window.sock.send('list');if(window.sock.readyState===1)go();else window.sock.addEventListener('open',go);});
window.pcnxManage=()=>{window.managedRuns=(window.managedRuns||0)+1;for(const k of ['pcnx state a','pcnx state b','pcnx display c','pcnx display d']){const e=document.querySelector('[aria-label="'+k+'"]');if(e)e.value='STATE '+window.managedRuns;}document.querySelectorAll('input[data-date]').forEach(i=>{if(i.value)i.value=i.value.split('/').map(x=>x.length===2&&x[0]==='0'?x[1]:x).join('/');});};
window.clearProv=()=>{if(CFG.toggle)return;document.querySelectorAll('.prov').forEach(o=>{o.classList.remove('ui-state-highlight');const c=o.querySelector('input[type=checkbox]');if(c)c.checked=false;});delete S.provider;};
window.pick=el=>{window.picks=(window.picks||0)+1;if(CFG.toggle&&el.classList.contains('ui-state-highlight')){el.classList.remove('ui-state-highlight');const c=el.querySelector('input[type=checkbox]');if(c)c.checked=false;delete S.provider;return;}if(CFG.swapOnPick){window.form(window.key);document.querySelector('main').insertAdjacentHTML('beforeend','<textarea required aria-label=\"User notes\"></textarea>');return;}const all=[...document.querySelectorAll('.prov')];const t=CFG.badPick?all.find(o=>o!==el):el;all.forEach(o=>{o.classList.remove('ui-state-highlight');const c=o.querySelector('input[type=checkbox]');if(c)c.checked=o===t;});t.classList.add('ui-state-highlight');S.provider=t.textContent;if(CFG.pickBoth)all.forEach(o=>o.classList.add('ui-state-highlight'));if(CFG.selectAllHeader){const h=document.querySelector('.p-multiselect-select-all input');if(h)h.checked=true;}if(CFG.tokenEcho)document.body.insertAdjacentHTML('beforeend','<div class="p-multiselect-label"><div class="p-multiselect-token" role="option" aria-selected="true">'+t.textContent.trim()+'</div></div>');window.refresh();};
window.refresh=()=>{if(CFG.otherOrigin&&S.start&&S.end&&S.provider&&!window.otherAsked){window.otherAsked=true;fetch(CFG.otherOrigin+'/data/rows/123').catch(()=>{});}if(CFG.listSocket==='noise'&&window.sock&&window.sock.readyState===1)window.sock.send('tick');const c=document.querySelector('[data-name="Check/EFT Number"] input');const api=CFG.listApi??!!CFG.primeng;if(c&&api&&!CFG.checksNever&&S.start&&S.end&&S.provider&&!window.listAsked){window.listAsked=true;c.disabled=true;(CFG.listSocket==='list'?window.sockList():CFG.contractMode?(CFG.contractBody==='none'||CFG.contractBody==='url'?fetch('/avatarnx-services/web/server/handleComponentEvent'+(CFG.contractBody==='url'?'?componentId='+encodeURIComponent(CFG.checkComponentId):''),{method:'POST'}).then(r=>r.json()):CFG.contractBody==='form'?fetch('/avatarnx-services/web/server/handleComponentEvent',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'componentId='+encodeURIComponent((CFG.contractRefs??[CFG.checkComponentId])[0]||'agencyCmp0001')+'&eventType=change'}).then(r=>r.json()):window.nxPost('handleComponentEvent',CFG.contractBody==='index'?{componentIndex:CFG.contractIndex??0,eventType:'change'}:{componentId:CFG.contractSource||CFG.checkComponentId,eventType:'change',refresh:CFG.contractRefs??[]})):fetch('/api/checklist?from='+encodeURIComponent(S.start)+'&to='+encodeURIComponent(S.end)).then(r=>CFG.apiShape==='text'?r.text().then(window.textList):r.json())).then(j=>{window.LISTS['Check/EFT Number']=j.pageList?CFG.checks.slice():j.components?(CFG.nxPageExtra??[]).concat(j.components[1][CFG.nxField??'data'].split(CFG.nxRec??String.fromCharCode(10)).map(x=>x.trim()).filter(Boolean).map(e=>{const p=e.split(CFG.nxFld??'|');return p.length===3?p[0]+'/'+p[1]+' - '+p[2]:e;})):j.data.map(x=>x.text??(x.checkNum+'/'+x.payee+(x.payeeSuffix??'')+' - '+x.checkDate));window.listReady=true;window.refresh();if(CFG.apiLateMs)setTimeout(()=>(CFG.contractMode?window.nxPost('handleComponentEvent',{componentId:'agencyCmp0001',page:2,refresh:[CFG.checkComponentId]}):fetch('/api/checklist?page=2').then(r=>r.json())).then(j=>{for(const x of j.data){window.LISTS['Check/EFT Number'].push(x.text);const ul=document.querySelector('.p-dropdown-panel.p-component ul');if(ul){const e=document.createElement('li');e.className='p-dropdown-item';e.setAttribute('role','option');e.style.cssText='height:'+(CFG.primengItemPx||20)+'px;margin:0;list-style:none';e.textContent=x.text;ul.appendChild(e);}}}),CFG.apiLateMs);});return;}if(c&&api&&!window.listReady){c.disabled=true;return;}if(c){const on=!CFG.checksNever&&!!(S.start&&S.end&&S.provider);if(on&&CFG.checksDelayMs&&c.disabled)setTimeout(()=>{c.disabled=false;},CFG.checksDelayMs);else c.disabled=!on;if(on&&CFG.livePreOpen&&!window.preOpened){window.preOpened=true;setTimeout(()=>window.primeList(c.closest('.p-dropdown'),'Check/EFT Number',window.LISTS['Check/EFT Number']),0);}}};
window.liveOpen=d=>{d.classList.add('p-dropdown-open');const c=d.querySelector('[role=combobox]');if(c){c.setAttribute('aria-expanded','true');if(!c.dataset.esc){c.dataset.esc='1';c.addEventListener('keydown',e=>{if(e.key==='Escape'&&d.classList.contains('p-dropdown-open'))window.liveClose(d);});}}};
window.liveRelease=d=>{d.classList.remove('p-dropdown-open');d.querySelector('[role=combobox]')?.setAttribute('aria-expanded','false');for(const [t,f] of (d.__closers||[]))document.removeEventListener(t,f,true);d.__closers=[];};
window.liveClose=d=>{const own=d.dataset.name==='Check/EFT Number'&&CFG.primeng;window.liveRelease(d);document.querySelectorAll(own?'.p-dropdown-panel.p-component':'.overlay:not(.p-component)').forEach(x=>x.remove());};
window.liveWatch=d=>{const inside=e=>{const t=e.target;return !!(t&&t.closest&&(t.closest('.p-dropdown-panel')||d.contains(t)));};const on=[['mousedown',e=>{if(!inside(e))window.liveClose(d);}],['focusin',e=>{if(!inside(e))window.liveClose(d);}],['scroll',e=>{const t=e.target;if(!(t&&t.closest&&t.closest('.p-dropdown-panel')))window.liveClose(d);}]];d.__closers=on;for(const [t,f] of on)document.addEventListener(t,f,true);if(CFG.liveSelfCloseMs)setTimeout(()=>window.liveClose(d),CFG.liveSelfCloseMs);};
window.openList=btn=>{const d=btn.closest('.p-dropdown'),name=d.dataset.name;if(CFG.dateComposite&&name==='Check/EFT Number'&&!window.cmpDone){window.cmpDone=true;const h=document.getElementById('nx_cmp_state');if(h)h.value=(S.start||'')+'|'+(S.end||'');const h2=document.getElementById('nx_cmp_state2');if(h2)h2.value=(S.start||'')+'#'+(S.end||'');}if(CFG.pcnxManaged&&name==='Check/EFT Number')window.pcnxManage();if(CFG.liveInternals){const ci=d.querySelector('[role=combobox]');if(ci)ci.value='filtering';}if(CFG.livePickers&&d.classList.contains('p-dropdown-open')){window.clicksWhileOpen=(window.clicksWhileOpen||0)+1;window.liveClose(d);return;}if(name==='Check/EFT Number')window.checkOpens=(window.checkOpens||0)+1;if(name!=='Check/EFT Number')window.opens=(window.opens||0)+1;document.querySelectorAll('.overlay').forEach(o=>o.remove());if(!CFG.livePickers){document.querySelectorAll('.p-dropdown.p-dropdown-open').forEach(x=>x.classList.remove('p-dropdown-open'));d.classList.add('p-dropdown-open');}const o=document.createElement('div');o.setAttribute('aria-busy','false');o.className=CFG.livePickers?'overlay p-dropdown-panel':'overlay';o.setAttribute('role','listbox');o.id='list_'+name.replace(/[^A-Za-z0-9]/g,'_');const items=window.LISTS[name]||[];if(CFG.primeng&&name==='Check/EFT Number')return window.primeList(d,name,items);if(name==='Check/EFT Number'&&!CFG.noCount)o.setAttribute('aria-setsize',CFG.total??items.length);if(CFG.virtual&&name==='Check/EFT Number'){o.style.cssText='max-height:20px;overflow:auto';o.addEventListener('scroll',()=>{if(o.dataset.more)return;o.dataset.more='1';for(const t of items.slice(2))add(t);});}const asyncMs=CFG.asyncMs&&name==='Check/EFT Number'?CFG.asyncMs:0;if(asyncMs){o.setAttribute('aria-busy','true');setTimeout(()=>o.setAttribute('aria-busy','false'),asyncMs+10);}if(!items.length&&!CFG.noEmptyMessage){const m=document.createElement('div');m.className='p-dropdown-empty-message';m.textContent='No results found';o.appendChild(m);}for(const t of (CFG.virtual&&name==='Check/EFT Number'?items.slice(0,2):items)){if(asyncMs)setTimeout(()=>add(t),asyncMs);else if(CFG.chunkMs&&name==='Check/EFT Number'&&t!==items[0])setTimeout(()=>add(t),CFG.chunkMs);else add(t);}function add(t){const e=document.createElement('div');e.setAttribute('role','option');if(CFG.setsize&&name==='Check/EFT Number')e.setAttribute('aria-setsize',CFG.setsize);e.textContent=t;e.onclick=()=>{d.querySelector('.p-dropdown-label').textContent=t;S[name]=t;if(CFG.dateComposite&&name==='Check/EFT Number')for(const i of ['nx_cmp_state','nx_cmp_state2']){const h=document.getElementById(i);if(h)h.value='';}if(!CFG.livePickers)d.classList.remove('p-dropdown-open');if(CFG.liveInternals){const ci=d.querySelector('[role=combobox]');if(ci)ci.value=t;}if(/Provider/.test(name))S.provider=t;const stuck=CFG.livePickers&&CFG.liveStuck===name;if(CFG.livePickers&&!stuck)window.liveRelease(d);if(!stuck){if(CFG.lingerMs)setTimeout(()=>o.remove(),CFG.lingerMs);else o.remove();}if(name==='All of Date Range?'&&t==='Date Range'&&!CFG.modeNever){const en=()=>{document.getElementById('wm')?.remove();document.querySelectorAll('input[data-date]').forEach(i=>i.disabled=false);};if(CFG.modeOverlay)document.body.insertAdjacentHTML('beforeend',CFG.modeOverlay);if(CFG.modeDelayMs)setTimeout(en,CFG.modeDelayMs);else en();}window.refresh();};o.appendChild(e);}(CFG.overlayInMain?document.querySelector('main'):document.body).appendChild(o);if(CFG.livePickers)window.liveOpen(d);};
window.primeList=(d,name,items)=>{if(CFG.contractEcho&&name==='Check/EFT Number')setTimeout(()=>window.nxPost('handleComponentEvent',{componentId:CFG.checkComponentId,eventType:'open'}).catch(()=>{}),CFG.contractEcho);const virt=CFG.primeng==='virtual';document.querySelectorAll('.overlay').forEach(o=>o.remove());
const li=(t,i)=>{const e=document.createElement('li');e.className='p-dropdown-item';e.setAttribute('role','option');e.style.cssText='height:'+(virt?20:(CFG.primengItemPx||20))+'px;margin:0;list-style:none';if(virt){if(!CFG.primengNoSize)e.setAttribute('aria-setsize',String(items.length));if(!CFG.primengNoPos)e.setAttribute('aria-posinset',String(i+1));}e.textContent=t;e.onclick=()=>{d.querySelector('.p-dropdown-label').textContent=t;S[name]=t;if(CFG.dateComposite&&name==='Check/EFT Number')for(const i of ['nx_cmp_state','nx_cmp_state2']){const h=document.getElementById(i);if(h)h.value='';}if(CFG.liveInternals){const ci=d.querySelector('[role=combobox]');if(ci)ci.value=t;}d.classList.remove('p-dropdown-open');if(CFG.livePickers)window.liveRelease(d);document.querySelectorAll('.p-dropdown-panel').forEach(x=>x.remove());window.refresh();};return e;};
const mk=()=>{const pn=document.createElement('div');pn.className='p-dropdown-panel p-component overlay';pn.style.cssText='position:absolute;top:0;left:0;width:300px;background:#fff;z-index:10';const w=document.createElement('div');w.className=virt?'p-scroller':'p-dropdown-items-wrapper';w.style.cssText=virt?'height:100px;overflow:auto;position:relative':'max-height:'+(CFG.primengMaxPx||400)+'px;overflow:auto';const ul=document.createElement('ul');ul.className='p-dropdown-items';ul.setAttribute('role','listbox');if(CFG.pickerIdMode==='aria'&&name==='Check/EFT Number')ul.id=CFG.checkComponentId+'_list';ul.style.cssText='margin:0;padding:0';
if(virt){const sp=document.createElement('div');sp.style.cssText='position:relative;height:'+(items.length*20)+'px';ul.style.cssText='position:absolute;left:0;right:0;margin:0;padding:0';sp.appendChild(ul);w.appendChild(sp);const render=()=>{const s=Math.floor(w.scrollTop/20),e=Math.min(items.length,s+6);ul.style.top=(s*20)+'px';ul.replaceChildren();for(let i=s;i<e;i++)ul.appendChild(li(items[i],i));};w.addEventListener('scroll',render);render();}
else{if(!items.length){const m=document.createElement('li');m.className='p-dropdown-empty-message';m.textContent='No results found';ul.appendChild(m);}items.forEach((t,i)=>{const late=CFG.primengDelayMs&&i?CFG.primengDelayMs:CFG.primengLateMs&&i===items.length-1?CFG.primengLateMs:0;if(late)setTimeout(()=>ul.appendChild(li(t,i)),late);else ul.appendChild(li(t,i));});if(CFG.primengLoadingRow){const r=document.createElement('li');r.className='p-dropdown-item';r.setAttribute('role','option');r.textContent='Loading...';ul.appendChild(r);}w.appendChild(ul);if(CFG.primengGrowPx){const g=document.createElement('div');g.style.height='0px';w.appendChild(g);setInterval(()=>{g.style.height=(parseInt(g.style.height)+CFG.primengGrowPx)+'px';},100);}}
pn.appendChild(w);document.body.appendChild(pn);};
const build=()=>{for(let k=0;k<(CFG.primengPanels??1);k++)mk();if(CFG.primengPanels!==0)d.classList.add('p-dropdown-open');if(CFG.livePickers)window.liveWatch(d);if(CFG.afterPanel)window.afterPanel?.(d);};if(CFG.livePickers){window.liveOpen(d);setTimeout(build,CFG.livePanelMs??200);}else build();};
window.prefill=o=>{const ag=${JSON.stringify(provider)};
 if(o.provider){const all=[...document.querySelectorAll('.prov')];const sel=o.provider==='multiple'?all:all.filter(x=>(x.textContent.trim()===ag)===(o.provider==='agency'));sel.forEach(x=>{x.classList.add('ui-state-highlight');const c=x.querySelector('input[type=checkbox]');if(c)c.checked=true;});S.provider=sel[0]&&sel[0].textContent;}
 if(o.mode){const m=document.querySelector('[data-name="All of Date Range?"] .p-dropdown-label');if(m)m.textContent='Date Range';document.querySelectorAll('input[data-date]').forEach(i=>i.disabled=false);}
 if(o.choice){const c=document.querySelector('[data-name="Detail or Summary?"] .p-dropdown-label');if(c)c.textContent='Detail';}
 if(o.dates)[...document.querySelectorAll('input[data-date]')].forEach((i,n)=>{i.value=o.dates[n];S[i.dataset.date]=o.dates[n];});
 window.refresh();};
document.addEventListener('keydown',e=>{if(e.key==='Escape')document.querySelectorAll('.overlay').forEach(o=>o.remove());});
window.run=()=>{window.runs=(window.runs||0)+1;if(CFG.missingDates){document.body.insertAdjacentHTML('beforeend','<div role=\"alertdialog\"><p>Processing Report</p><p>The following fields are missing: Begin Date</p><button id=\"nx-error-dialog-ok-button\">OK</button></div>');return;}const st=JSON.stringify({key:window.key,...S});if(CFG.swapAfterRun){window.swap=()=>{window.form(window.key);document.querySelector('main').insertAdjacentHTML('beforeend','<textarea required aria-label=\"User notes\">UNSAVED SYNTHETIC WORK</textarea>');};}else if(CFG.signOutAfterRun){document.body.innerHTML='<button>Login with Enterprise Credentials</button>';}else{const d=DIALOGS[window.key]+(CFG.extraDialog||'');document.body.insertAdjacentHTML('beforeend',CFG.maskWrap?'<div class=\"p-dialog-mask\" style=\"display:block\">'+d+'</div>':d);}setTimeout(()=>window.open('${vo}/AvatarNX-ReportViewer/View.aspx?s='+encodeURIComponent(st)),CFG.popupMs||0);};
onload=()=>{if(sessionStorage.getItem('fixture_auth')!=='synthetic-session'){document.body.innerHTML='<input type="password">';return;}window.home();if(CFG.homeExtra)document.body.insertAdjacentHTML('beforeend',CFG.homeExtra);};
const form0=window.form;window.form=k=>{form0(k);if(CFG.prefill)window.prefill(CFG.prefill);if(CFG.formExtra)document.querySelector('main').insertAdjacentHTML('beforeend',CFG.formExtra);if(CFG.editableRoot)document.querySelector('main').contentEditable='true';if(CFG.normalUi){document.body.insertAdjacentHTML('beforeend','<input type="hidden"><div role="dialog" hidden>Hidden template</div>');for(const e of document.querySelectorAll('input[data-date]'))e.addEventListener('input',()=>e.classList.add('ng-dirty'));}if(CFG.formHook)(new Function(CFG.formHook))();};
const pick0=window.pick;window.pick=e=>{pick0(e);if(CFG.pickHook)(new Function(CFG.pickHook))();};
const run0=window.run;window.run=()=>{run0();if(CFG.normalUi){document.querySelector('[id^="nxSubmitButton_"]').disabled=true;document.querySelector('main').setAttribute('aria-hidden','true');document.body.classList.add('p-overflow-hidden');}if(CFG.runHook)(new Function(CFG.runHook))();};
document.addEventListener('click',e=>{if(e.target.matches('button')&&['No','Yes','Discard','OK'].includes(e.target.textContent.trim()))window.answers.push(e.target.textContent.trim());},true);window.answers=[];

</script>`;
};

// The /api/checklist body. Default {data:[{id,text}]}; 0.18.23 apiShape 'components' / 'split_b' (the label's parts as fields);
// 0.18.24 apiShape 'nx': myAvatar NX's form-component update (status, message, focusComponent, components[2]) whose second component
// carries the list in one string field (cfg.nxField, default data): entries joined by cfg.nxRec (default LF), each entry the label's
// A, B and date joined by cfg.nxFld (default '|'); a label without ' - ' (a placeholder) is sent as it is; cfg.nxOmit drops labels.
// 0.18.26: the option list embedded in one text: 'soh' (code and label joined by U+0001), 'html' (<option> markup, '/' as &#47;),
// 'escaped_json' (a JSON list of {value,label} with its quotes and slashes escaped inside the string); 0.18.29 'nx_query' (the live
// format: "<code>=<label>" joined by '&', the code the label's identifier part, no filler) and 'nx_query_html' ('&' as &amp;); each ends with a 220-letter filler
// (the live text was 834 characters; the rule reads strings of 200 or more).
export const embedText = (cfg, list) => {
  let items = list.filter(t => !(cfg.embedDrop ?? []).includes(t));
  if (cfg.embedDup) items = [...items, cfg.embedDup];
  if (cfg.embedExtra) items = [...items, cfg.embedExtra];
  const code = i => 'K' + String(1000 + i);
  if (cfg.embedMode === 'nx_query' || cfg.embedMode === 'nx_query_html') { const q = items.map(t => `${t === cfg.nxBadCode ? 'X' + t : t.replace(/\s+-\s+\d{1,2}\/\d{1,2}\/\d{4}$/, '')}=${t}`).join('&'); return cfg.embedMode === 'nx_query_html' ? q.replace(/&/g, '&amp;') : q; }
  if (cfg.embedMode === 'html') return '<select class="nx-options">' + items.map((t, i) => '<option value="' + code(i) + '">' + t.replace(/&/g, '&amp;').replace(/\//g, '&#47;') + '</option>').join('') + '</select> ' + 'X'.repeat(220);
  if (cfg.embedMode === 'escaped_json') return JSON.stringify(items.map((t, i) => ({ value: code(i), label: t }))).replace(/\//g, '\\/').replace(/"/g, '\\"') + ' ' + 'X'.repeat(220);
  return items.map((t, i) => code(i) + '\u0001' + t).join('\u0001') + '\u0001' + 'X'.repeat(220);
};
export const checklistBody = (cfg, late) => {
  const list = late ? (cfg.apiLateChecks ?? []) : (cfg.apiChecks ?? cfg.checks);
  if (cfg.apiShape === 'embedded') return { status: 'OK', message: '', components: [{ idkey: 'K1', text: embedText(cfg, list), ids: 'SYNTHETIC-IDS-'.padEnd(35, 'X'), values: '' }, { idkey: 'K2', text: 'SYNTHETIC SECOND COMPONENT TEXT 37CH.' }], pageList: true };
  if (cfg.apiShape === 'nx') {
    const rec = cfg.nxRec ?? '\n', fld = cfg.nxFld ?? '|';
    const entry = t => { if (!t.includes(' - ')) return t; const [idp, date] = t.split(' - '), [a, b] = idp.split('/'); return [a, b, date].join(fld); };
    const data = list.filter(t => !(cfg.nxOmit ?? []).includes(t)).map(entry).join(rec) + (cfg.nxTrailing ? rec : '');
    const comp = (k, extra) => ({ idkey: 'K' + k, epidkey: 'E' + k, value: '', text: '', data: '', additionalData: '', drawTypeDefinition: '', modifiedFieldIndexes: [1, 2, 3, 4], ...extra });
    return { status: 'OK', message: '', focusComponent: { idkey: 'F', modifiedFieldIndexes: [1, 2, 3, 4, 5, 6] }, maximumSize: 0, childComponentList: [], required: false,
      components: [comp(1, { drawTypeDefinition: 'SYNTHETIC DRAW TYPE DEFINITION WITHOUT ANY LIST IN IT' }), comp(2, { [cfg.nxField ?? 'data']: data, modifiedFieldIndexes: [1, 2, 3, 4, 5, 6] })] };
  }
  return { data: list.map((t, i) => { if (!cfg.apiShape) return { id: i + 1, text: t }; const [idp, date] = t.split(' - '), [a, b] = idp.split('/'); return cfg.apiShape === 'split_b' ? { id: i + 1, checkNum: a, payee: b.slice(0, -1), payeeSuffix: b.slice(-1), checkDate: date, amount: 12.5 } : { id: i + 1, checkNum: a, payee: b, checkDate: date, amount: 12.5 }; }) };
};
// 0.18.25: the /api/checklist response. apiShape 'text' is a text/plain body (cfg.textContentType overrides), one entry per line,
// A|B|date (a placeholder as it is); any other shape is JSON (checklistBody) served as cfg.jsonContentType (default application/json).
export const checklistRoute = (cfg, late) => {
  if (cfg.apiShape === 'text') {
    const list = late ? (cfg.apiLateChecks ?? []) : (cfg.apiChecks ?? cfg.checks);
    return { contentType: cfg.textContentType ?? 'text/plain; charset=utf-8', body: list.map(t => { if (!t.includes(' - ')) return t; const [idp, d] = t.split(' - '), [a, b] = idp.split('/'); return [a, b, d].join('|'); }).join('\n') };
  }
  return { contentType: cfg.jsonContentType ?? 'application/json', body: JSON.stringify(checklistBody(cfg, late)) };
};
// 0.18.25: a minimal local WebSocket server speaking SignalR's JSON hub framing (records end with 0x1E). On the client message
// 'list' it sends the handshake ack, a ping and a ReceiveFormUpdate invocation whose argument is the NX form-component update
// carrying the list (checklistBody, apiShape 'nx'); on 'tick' (cfg.listSocket 'noise') a ping and an update without any list.
export async function listSocketServer(cfg) {
  const RS = '\u001e', open = new Set();
  const frame = text => { const d = Buffer.from(text), n = d.length; const h = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 255]) : (() => { const b = Buffer.alloc(10); b[0] = 0x81; b[1] = 127; b.writeBigUInt64BE(BigInt(n), 2); return b; })(); return Buffer.concat([h, d]); };
  const update = checks => JSON.stringify({ type: 1, target: 'ReceiveFormUpdate', arguments: [checklistBody({ ...cfg, apiShape: 'nx', apiChecks: checks })] }) + RS;
  const server = http.createServer().on('upgrade', (req, sock) => {
    open.add(sock); sock.on('close', () => open.delete(sock)); sock.on('error', () => {});
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    const send = msgs => { for (const m of msgs) if (!sock.destroyed) sock.write(frame(m)); };
    let buf = Buffer.alloc(0);
    sock.on('data', d => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 2) return;
        let len = buf[1] & 127, p = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); p = 4; } else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); p = 10; }
        const masked = (buf[1] & 128) !== 0; if (buf.length < p + (masked ? 4 : 0) + len) return;
        const mask = masked ? buf.subarray(p, p + 4) : null; p += masked ? 4 : 0;
        const data = Buffer.from(buf.subarray(p, p + len)); if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
        const op = buf[0] & 15; buf = buf.subarray(p + len);
        if (op === 8) { sock.end(); return; }
        if (op !== 1) continue;
        const m = data.toString();
        if (m === 'list') send(['{}' + RS, '{"type":6}' + RS, update(cfg.apiChecks ?? cfg.checks)]);
        else if (m === 'tick') send(['{"type":6}' + RS, update([])]);
      }
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, close: () => new Promise(r => { for (const x of open) x.destroy(); server.close(() => r()); }) };
}
// 0.18.27: the NX component-list contract the live PCNX uses (Sol R3-1): the check picker's DOM id is its NX component id; at form
// open the page posts initFormData (resultData.components[].id lists the form's components); once the dates and the agency are set
// it posts handleComponentEvent (0.18.32 request body: componentId of the check component, or cfg.contractSource; refresh: cfg.contractRefs ?? []); the response's
// components[] entry with the check picker's id carries the option list in its text (embedText: codes and labels joined by U+0001,
// or embedMode html / escaped_json). This is the default list source for PrimeNG pickers (cfg.contractMode, unless listApi false, an
// apiShape, a socket or a form-definition list is configured). Knobs: contractRefs (request refresh ids), contractId (the response
// entry's id), contractField ('text' default), initIds (initFormData ids), noInit, contractEcho (ms after the panel opens: a second
// update for the component), legacyListApi (the 0.18.22 GET /api/checklist {data:[{id,text}]} instead), contractTwice (a second entry for the component in the same response), embedDrop / embedDup / embedExtra; 0.18.30 contractSource (the event source's componentId), contractDelayMs, initLabels; 0.18.32 providerLabelId; 0.18.33 providerAttr ([name, value] on the agency picker's Clear button).
export const CHECK_COMPONENT_ID = 'nxCmp3f9a2c7e5b1d4f6a8c0e2b4d6f8a1c'; // 35 characters, as the live NX component ids
export const nxDefaults = cfg => { cfg.checkComponentId ??= CHECK_COMPONENT_ID; cfg.contractMode = !!cfg.primeng && cfg.listApi !== false && !cfg.apiShape && !cfg.listSocket && !cfg.listInDefinition && !cfg.legacyListApi; return cfg; };
export const initBody = cfg => {
  const comp = id => ({ id, idkey: 'K', text: '', label: id === cfg.checkComponentId ? (cfg.initLabel ?? 'SYNTHETIC FIELD LABEL') : (cfg.initLabels?.[id] ?? 'SYNTHETIC OTHER LABEL') });
  const list = (cfg.initIds ?? [cfg.checkComponentId, 'd_start', 'd_end', 'agencyCmp0001']).map(comp);
  return { status: 'OK', message: '', resultData: { components: cfg.initParent ? [{ id: cfg.initParent, label: 'SYNTHETIC GROUP', childComponentList: list.filter(c => c.id === cfg.checkComponentId) }, ...list.filter(c => c.id !== cfg.checkComponentId)] : list } };
};
export const eventBody = (cfg, req = {}) => {
  const late = req.page === 2, list = late ? (cfg.apiLateChecks ?? []) : (cfg.apiChecks ?? cfg.checks), id = cfg.contractId ?? cfg.checkComponentId, field = cfg.contractField ?? 'text';
  const entry = { id, idkey: 'K1', [field]: embedText(late ? { embedMode: 'nx_query' } : { ...cfg, embedMode: cfg.embedMode ?? 'nx_query' }, list), ids: 'SYNTHETIC-IDS-'.padEnd(35, 'X'), values: '' };
  return { status: 'OK', message: '', components: [entry, ...(cfg.contractTwice ? [{ ...entry }] : []), { id: 'nxCmpOther00000000000000000000000002', text: 'SYNTHETIC SECOND COMPONENT TEXT 37CH.' }], serverEventData: 'SYNTHETIC-SERVER-EVENT', pageList: !late, ...(late ? { data: list.map(text => ({ text })) } : {}) };
};
const fmtKey = l => ({ 'Microsoft Excel Record (XLS)': 'xls', 'Microsoft Excel Record (XLSX)': 'xlsx', 'Separated Values (CSV)': 'csv', 'Adobe Acrobat (PDF)': 'pdf' })[l] ?? 'html';
export const viewerControls = (cfg, state) => `<button onclick="${cfg.exportDelayMs ? `setTimeout(()=>{document.querySelector('#options').hidden=false},${cfg.exportDelayMs})` : "document.querySelector('#options').hidden=false"}">Export</button><iframe id="report_iframe" src="/heading"></iframe><div id="options" hidden><select id="FormatOptions">${cfg.formats.map(f => `<option data-f="${cfg.download ?? (cfg.badCheck && state?.['Check/EFT Number'] === cfg.badCheck ? 'html' : fmtKey(f))}">${f}</option>`).join('')}</select><select id="Widths"><option>Details</option><option>Page Header</option></select><label><input type="checkbox">Export object formatting</label><label><input type="checkbox">Maintain relative object position</label><label><input type="checkbox">Maintain column alignment</label><input id="Delimiter"><input id="Separator"><label><input type="radio">Isolate Page/Report Sections</label><label><input type="radio">Isolate Group Sections</label><label><input type="checkbox">Preserve Date Formatting</label><label><input type="checkbox">Preserve Number Formatting</label><button onclick="location.href='/download?f='+document.querySelector('#FormatOptions').selectedOptions[0].dataset.f">Ok</button></div>`;


// Real minimal file containers, with actual report-title/date cells. No parser or file-validation bypass.
export function fileBytes(fmt,title='EOB Summary by Date Export',dates='Date Range: 07/01/2026 - 10/22/2026',check=null,lines=null) {
 const texts=lines??[title,dates,...(check===null?[]:['Check/EFT Number: '+check]),'Synthetic report; fictional data only.'];
 if(fmt==='html')return Buffer.from('<html>Login</html>'.padEnd(200));
 if(fmt==='csv')return Buffer.from(texts.map(t=>JSON.stringify(t)).join('\n')+'\n"Code","Units"\n"X1","10"\n');
 if(fmt==='xls') {
  const b=Buffer.alloc(5632),end=0xfffffffe,free=0xffffffff;
  Buffer.from('d0cf11e0a1b11ae1','hex').copy(b);b.writeUInt16LE(3,26);b.writeUInt16LE(0xfffe,28);b.writeUInt16LE(9,30);b.writeUInt16LE(6,32);b.writeUInt32LE(1,44);b.writeUInt32LE(1,48);b.writeUInt32LE(4096,56);b.writeUInt32LE(end,60);b.writeUInt32LE(end,68);
  for(let i=0;i<109;i++)b.writeUInt32LE(i?free:0,76+i*4);
  for(let i=0;i<128;i++)b.writeUInt32LE(i===0?0xfffffffd:i===1||i===9?end:i<9?i+1:free,512+i*4);
  const entry=(off,name,type,start,size)=>{const n=Buffer.from(name+'\0','utf16le');n.copy(b,off);b.writeUInt16LE(n.length,off+64);b[off+66]=type;b.writeUInt32LE(start,off+116);b.writeBigUInt64LE(BigInt(size),off+120);};
  entry(1024,'Root Entry',5,end,0);entry(1152,'Workbook',2,2,4096);
  let pos=1536;const rec=(t,d)=>{b.writeUInt16LE(t,pos);b.writeUInt16LE(d.length,pos+2);d.copy(b,pos+4);pos+=4+d.length;};
  const bof=Buffer.alloc(16);bof.writeUInt16LE(0x600);bof.writeUInt16LE(0x10,2);rec(0x809,bof);
  texts.forEach((t,i)=>{const d=Buffer.alloc(9+t.length*2);d.writeUInt16LE(i);d.writeUInt16LE(t.length,6);d[8]=1;Buffer.from(t,'utf16le').copy(d,9);rec(0x204,d);});rec(0x0a,Buffer.alloc(0));return b;
 }
 if(fmt==='xlsx') {
  const xml=t=>t.replaceAll('&','&amp;').replaceAll('<','&lt;');
  const parts={'[Content_Types].xml':'<Types/>','xl/workbook.xml':'<workbook/>','xl/worksheets/sheet1.xml':'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'+texts.map((t,i)=>'<row r="'+(i+1)+'"><c t="inlineStr"><is><t>'+xml(t)+'</t></is></c></row>').join('')+'</sheetData></worksheet>'};
  const chunks=[],central=[];let off=0;
  for(const [name,text]of Object.entries(parts)){const n=Buffer.from(name),d=Buffer.from(text),h=Buffer.alloc(30),c=Buffer.alloc(46);h.writeUInt32LE(0x04034b50);h.writeUInt16LE(20,4);h.writeUInt32LE(crc32(d),14);h.writeUInt32LE(d.length,18);h.writeUInt32LE(d.length,22);h.writeUInt16LE(n.length,26);c.writeUInt32LE(0x02014b50);c.writeUInt16LE(20,4);c.writeUInt16LE(20,6);c.writeUInt32LE(crc32(d),16);c.writeUInt32LE(d.length,20);c.writeUInt32LE(d.length,24);c.writeUInt16LE(n.length,28);c.writeUInt32LE(off,42);chunks.push(h,n,d);central.push(c,n);off+=h.length+n.length+d.length;}
  const cd=Buffer.concat(central),tail=Buffer.alloc(22);tail.writeUInt32LE(0x06054b50);tail.writeUInt16LE(3,8);tail.writeUInt16LE(3,10);tail.writeUInt32LE(cd.length,12);tail.writeUInt32LE(off,16);return Buffer.concat([...chunks,cd,tail]);
 }
 if(fmt==='pdf'){
  const content='BT /F1 10 Tf 20 780 Td '+texts.map((t,i)=>(i?'0 -15 Td ':'')+'('+t.replace(/[()\\]/g,' ') +') Tj').join(' ')+' ET';
  const objs=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>','<< /Length '+Buffer.byteLength(content)+' >>\nstream\n'+content+'\nendstream'];
  let out='%PDF-1.4\n',offsets=[0];objs.forEach((o,i)=>{offsets.push(Buffer.byteLength(out));out+=(i+1)+' 0 obj\n'+o+'\nendobj\n';});const off=Buffer.byteLength(out);out+='xref\n0 6\n0000000000 65535 f \n'+offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n'+off+'\n%%EOF';return Buffer.from(out);
 }
 throw Error('Unsupported fixture format');
}
// Browser-fixture OS adapter. No process table enumeration or OS termination is used by these tests.
export function fixtureOwnership() {
 const browsers=new Map(),owner={instance:'synthetic-fixture',pid:100,born:'synthetic'},valid=()=>true;
 const kernel={lease:async()=>({owner,valid,release:()=>{}}),ownerDead:async()=>true,
  launch:async(row,pw)=>{const b=await pw.chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true,timeout:20000,args:['--pcnx-billing-owner='+row.marker]});browsers.set(row.marker,{b,close:b.__fixtureClose??b.close.bind(b)});return b;},
  active:async row=>Number(browsers.get(row.marker)?.b.isConnected()??false),
  terminate:async row=>{await browsers.get(row.marker)?.close();},finish:async()=>{}};
 return{kernel,owner,valid};
}
// 0.18.0 shared-session fixture: one synthetic PCNX browser whose main page is the runner's authenticated Home. Billing must use
// owned pages of this same context (Runner.acquireTaskPage) and leave the main page untouched at clean Home with nothing else open.
const snapshot=async p=>{let timer;try{return await Promise.race([p.evaluate(()=>({runs:window.runs||0,typed:window.typed||0,answers:window.answers||[],discards:window.discards||0,auth:sessionStorage.getItem('fixture_auth'),opens:window.opens||0,picks:window.picks||0,checkOpens:window.checkOpens||0,clicksWhileOpen:window.clicksWhileOpen||0})),new Promise(resolve=>{timer=setTimeout(()=>resolve({unreadable:true}),500);})]);}catch{return {unreadable:true};}finally{clearTimeout(timer);}};
export async function sharedFixture(t,over={}) {
 const cfg={formats:ALL_FORMATS,checks:['1001','1002','DENIED-77'],returnQuestion:true,...over};nxDefaults(cfg);
 // 0.18.25 cfg.listSocket ('list' / 'noise'): a local SignalR-style WebSocket server (listSocketServer); the page connects at load.
 const sockServer=cfg.listSocket?await listSocketServer(cfg):null;if(sockServer){cfg.socketPort=sockServer.port;t.after(()=>sockServer.close());}
 const browser=await chromium.launch({channel:'chrome',headless:true,...(sockServer?{args:['--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessRespectPreflightResults,BlockInsecurePrivateNetworkRequests']}:{})}),ctx=await browser.newContext({acceptDownloads:true}),dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-billing-shared-'));
 const tasks=[],processed=[],closed=[];let state={},anchorReady=false,saves=0;
 t.after(async()=>{await browser.close();await rm(dir,{recursive:true,force:true});});
 await ctx.route('**/*',async route=>{
  const u=new URL(route.request().url());
  if(u.origin===origin&&u.pathname==='/avatarnx-services/web/server/initFormData')return route.fulfill({contentType:'application/json',body:JSON.stringify(initBody(cfg))});
  if(u.origin===origin&&u.pathname==='/avatarnx-services/web/server/handleComponentEvent'){let b={};try{b=JSON.parse(route.request().postData()||'{}');}catch{b={};}return route.fulfill({contentType:'application/json',body:JSON.stringify(eventBody(cfg,b))});}
  if(cfg.otherOrigin&&u.origin===cfg.otherOrigin)return route.fulfill({contentType:'application/json',headers:{'access-control-allow-origin':'*'},body:JSON.stringify({rows:[{id:1,text:'SYNTHETIC OTHER ORIGIN ROW WITH A LONG ENOUGH TEXT FIELD'}],meta:{total:1}})});
  if(u.origin===origin&&u.pathname==='/api/formdef')return route.fulfill({contentType:'application/json',body:JSON.stringify(checklistBody({...cfg,apiShape:'nx'}))});
  if(u.origin===origin&&u.pathname==='/api/checklist')return route.fulfill(checklistRoute(cfg,u.searchParams.get('page')==='2'));
  if(u.origin===origin)return route.fulfill({contentType:'text/html',body:'<body></body>'+site(anchorReady?{...cfg,...(cfg.perPass?.(tasks.length)||{})}:{...cfg,homeExtra:undefined})});
  if(u.origin!==vo)return route.abort();
  if(u.pathname.endsWith('/View.aspx')){state=JSON.parse(u.searchParams.get('s'));processed.push(state);return route.fulfill({contentType:'text/html',body:'<iframe id="Viewer" src="/controls"></iframe>'});}
  if(u.pathname==='/controls')return route.fulfill({contentType:'text/html',body:viewerControls(cfg,state)+(cfg.viewerHook?'<script>'+cfg.viewerHook+'</script>':'')});
  if(u.pathname==='/heading')return route.fulfill({contentType:'text/html',body:'<p>'+BILLING_EXPORTS[state.key].label+'</p><p>'+(cfg.header??('Date Range: '+state.start+' - '+state.end))+'</p>'+(cfg.noData?'<p>No Data Found for Selected Parameters</p>':'')});
  if(u.pathname==='/download'){
   if(cfg.downloadHook)await tasks.at(-1).evaluate(cfg.downloadHook);
   // 0.18.18: cfg.fileCheckFn(label) gives the file's Check/EFT Number for a label (the real number wherever it sits in the label).
   // 0.18.14: cfg.emptyCheck (a check label) returns the real empty Check/EFT shape for that check; cfg.emptyCheckData adds a data row.
   const blank=cfg.emptyCheck&&state['Check/EFT Number']===cfg.emptyCheck?['Check/EFT Date Range: '+state.start+' - '+state.end+'\nCheck/EFT Number: \nCheck/EFT Amount:  \nProvider(s): ','Batch #','EOB Number','Total Billed','Total Approved','Total Denied','Grand Total:','Program','Client ID','Date of Service','CPT Code','Claim Status','Explanation of Coverage','Billed Amount','Approved Amount','Denied \nAmount',...(cfg.emptyCheckData?['FICTIONAL SITE','Approved']:[])]:null;
   return route.fulfill({contentType:'application/octet-stream',headers:{'Content-Disposition':'attachment; filename="synthetic.bin"'},body:fileBytes(u.searchParams.get('f'),cfg.fileTitle??BILLING_EXPORTS[state.key].label,cfg.fileDates??('Date Range: '+state.start+' - '+state.end),cfg.fileCheck??(cfg.fileCheckFn&&state['Check/EFT Number']?cfg.fileCheckFn(state['Check/EFT Number']):cfg.fileCheckId&&state['Check/EFT Number']?state['Check/EFT Number'].split(' - ')[0]:state['Check/EFT Number'])??null,blank)});
  }
  return route.abort();
 });
 await installSessionStorage(ctx,{[origin]:[['fixture_auth','synthetic-session']]});
 const anchor=await ctx.newPage();await anchor.goto(origin+'/#/home');await anchor.getByRole('button',{name:'Logout',exact:true}).waitFor();anchorReady=true;
 const r=new Runner(dir);Object.assign(r,{browser,ctx,page:anchor,headless:true,auth:{saved:false,cfg:{reuse_session:true,auto_sign_in:false},vault:{load:async()=>{throw Error('VAULT_READ_FORBIDDEN');},save:async()=>{saves++;}}}});
 const np=ctx.newPage.bind(ctx);
 ctx.newPage=async()=>{const p=await np();tasks.push(p);const close=p.close.bind(p);p.close=async o=>{if(!p.isClosed())closed.push(await snapshot(p));return close(o);};if(cfg.pageHook)await cfg.pageHook(p,tasks.length);return p;};
 const clean=async()=>{
  if(r.page!==anchor||r.ctx!==ctx||r.browser!==browser)throw Error('Runner anchor changed');
  if(ctx.pages().some(p=>p!==anchor&&!p.isClosed()))throw Error('Owned page or viewer leaked');
  if(r.busy)throw Error('Runner left busy');
  const main=await anchor.evaluate(()=>({key:window.key,runs:window.runs||0,answers:window.answers.length,discards:window.discards,url:location.href,banner:/AVPM \| DIVI \|/.test(document.body.innerText),forms:document.querySelectorAll('[id^="nxSubmitButton_"],[role="dialog"],[role="alertdialog"]').length}));
  if(main.key!==null||main.runs||main.answers||main.discards||main.forms||!main.banner||main.url!==origin+'/#/home')throw Error('Main page not at clean Home: '+JSON.stringify(main));
  // 0.18.1: a pre-Process failure may Discard the form its own pass opened; Yes/No/OK are never clicked.
  if(closed.some(x=>x.answers?.some(a=>a!=='Discard')||(x.discards||0)!==(x.answers||[]).filter(a=>a==='Discard').length))throw Error('Cleanup control clicked');
 };
 return {r,dir,tasks,processed,closed,anchor,ctx,clean,cfg,saves:()=>saves,socketHost:sockServer?'127.0.0.1:'+sockServer.port:null};
}
export async function fixture(t,over={}) {
 const cfg={formats:ALL_FORMATS,checks:['1001','1002','DENIED-77'],returnQuestion:true,...over};nxDefaults(cfg);
 const humanBrowser=await chromium.launch({channel:'chrome',headless:true}),humanCtx=await humanBrowser.newContext();
 const human=await humanCtx.newPage();await human.setContent('<main contenteditable="true">UNSAVED HUMAN NOTES</main><button>Discard</button><div role="dialog">HUMAN SESSION</div>');
 const before=await human.content(),dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-billing-r7-'));
 const tasks=[],processed=[],closed=[],loads=[],launches=[],denied=[];
 t.after(async()=>{for(const x of tasks)await x.close();await humanBrowser.close();await rm(dir,{recursive:true,force:true});});
 const billingStateDir=await mkdtemp(path.join(os.tmpdir(),'billing-private-'));
 const r=new Runner(dir);Object.assign(r,{page:human,ctx:humanCtx,browser:humanBrowser,billingStateDir,billingOwnership:fixtureOwnership()});
 t.after(()=>rm(billingStateDir,{recursive:true,force:true}));
 for(const key of ['status','guardReportForm','acquireReportPage','acquireTaskPage','background','open'])r[key]=async()=>{denied.push(key);throw Error('VISIBLE_PATH_FORBIDDEN');};
 r.localVault=async()=>({cfg:{reuse_session:true},vault:{load:async name=>{loads.push(name);return cfg.noSeed?null:{version:2,storage_state:{cookies:[],origins:[]},session_storage:{[origin]:[['fixture_auth','synthetic-session']]}};},save:async()=>{throw Error('SHARED_SESSION_WRITE_FORBIDDEN');}}});
 r.pw={chromium:{launch:async options=>{
  launches.push(options);const browser=await chromium.launch(options),nc=browser.newContext.bind(browser),bc=browser.close.bind(browser);
  browser.newContext=async options=>{const ctx=await nc(options),task={browser,ctx,page:null,close:bc};tasks.push(task);
   await ctx.route('**/*',async route=>{
    const u=new URL(route.request().url()),state=task.state||{};
    if(u.origin===origin&&u.pathname==='/avatarnx-services/web/server/initFormData')return route.fulfill({contentType:'application/json',body:JSON.stringify(initBody(cfg))});
  if(u.origin===origin&&u.pathname==='/avatarnx-services/web/server/handleComponentEvent'){let b={};try{b=JSON.parse(route.request().postData()||'{}');}catch{b={};}return route.fulfill({contentType:'application/json',body:JSON.stringify(eventBody(cfg,b))});}
  if(cfg.otherOrigin&&u.origin===cfg.otherOrigin)return route.fulfill({contentType:'application/json',headers:{'access-control-allow-origin':'*'},body:JSON.stringify({rows:[{id:1,text:'SYNTHETIC OTHER ORIGIN ROW WITH A LONG ENOUGH TEXT FIELD'}],meta:{total:1}})});
  if(u.origin===origin&&u.pathname==='/api/formdef')return route.fulfill({contentType:'application/json',body:JSON.stringify(checklistBody({...cfg,apiShape:'nx'}))});
  if(u.origin===origin&&u.pathname==='/api/checklist')return route.fulfill(checklistRoute(cfg,u.searchParams.get('page')==='2'));
  if(u.origin===origin)return route.fulfill({contentType:'text/html',body:'<body></body>'+site({...cfg,...(cfg.perPass?.(tasks.length)||{})})});
    if(u.origin!==vo)return route.abort();
    if(u.pathname.endsWith('/View.aspx')){task.state=JSON.parse(u.searchParams.get('s'));processed.push(task.state);return route.fulfill({contentType:'text/html',body:'<iframe id="Viewer" src="/controls"></iframe>'});}
    if(u.pathname==='/controls')return route.fulfill({contentType:'text/html',body:viewerControls(cfg,state)+(cfg.viewerHook?'<script>'+cfg.viewerHook+'</script>':'')});
    if(u.pathname==='/heading')return route.fulfill({contentType:'text/html',body:'<p>'+BILLING_EXPORTS[state.key].label+'</p><p>'+(cfg.header??('Date Range: '+state.start+' - '+state.end))+'</p>'+(cfg.noData?'<p>No Data Found for Selected Parameters</p>':'')});
    if(u.pathname==='/download'){
     if(cfg.downloadHook)await task.page.evaluate(cfg.downloadHook);
     // 0.18.18: cfg.fileCheckFn(label) gives the file's Check/EFT Number for a label (the real number wherever it sits in the label).
   // 0.18.14: cfg.emptyCheck (a check label) returns the real empty Check/EFT shape for that check; cfg.emptyCheckData adds a data row.
   const blank=cfg.emptyCheck&&state['Check/EFT Number']===cfg.emptyCheck?['Check/EFT Date Range: '+state.start+' - '+state.end+'\nCheck/EFT Number: \nCheck/EFT Amount:  \nProvider(s): ','Batch #','EOB Number','Total Billed','Total Approved','Total Denied','Grand Total:','Program','Client ID','Date of Service','CPT Code','Claim Status','Explanation of Coverage','Billed Amount','Approved Amount','Denied \nAmount',...(cfg.emptyCheckData?['FICTIONAL SITE','Approved']:[])]:null;
   return route.fulfill({contentType:'application/octet-stream',headers:{'Content-Disposition':'attachment; filename="synthetic.bin"'},body:fileBytes(u.searchParams.get('f'),cfg.fileTitle??BILLING_EXPORTS[state.key].label,cfg.fileDates??('Date Range: '+state.start+' - '+state.end),cfg.fileCheck??(cfg.fileCheckFn&&state['Check/EFT Number']?cfg.fileCheckFn(state['Check/EFT Number']):cfg.fileCheckId&&state['Check/EFT Number']?state['Check/EFT Number'].split(' - ')[0]:state['Check/EFT Number'])??null,blank)});
    }
    return route.abort();
   });
   if(cfg.contextHook)await cfg.contextHook(ctx);
   const np=ctx.newPage.bind(ctx);ctx.newPage=async()=>{const p=await np();task.page=p;if(cfg.pageHook)await cfg.pageHook(p,tasks.length);return p;};return ctx;};
  browser.close=async()=>{const task=tasks.find(x=>x.browser===browser);if(task?.page&&!task.page.isClosed()){let timer;try{closed.push(await Promise.race([task.page.evaluate(()=>({runs:window.runs||0,typed:window.typed||0,answers:window.answers||[],discards:window.discards||0,auth:sessionStorage.getItem('fixture_auth')})),new Promise(resolve=>{timer=setTimeout(()=>resolve({unreadable:true}),500);})]).catch(()=>({unreadable:true})));}finally{clearTimeout(timer);}}await bc();};
  browser.__fixtureClose=bc;return browser;
 }}};
 const clean=async()=>{if(denied.length)throw Error('Visible runner path accessed');if(await human.content()!==before)throw Error('Human page changed');if(r.page!==human||r.ctx!==humanCtx||r.browser!==humanBrowser)throw Error('Runner anchor changed');if(tasks.some(x=>x.browser.isConnected()||(x.page&&!x.page.isClosed())))throw Error('Job browser leaked');if(closed.some(x=>x.answers?.length||x.discards))throw Error('Cleanup control clicked');if(launches.some(x=>x.headless!==true))throw Error('Billing not headless');};
 return {r,dir,tasks,processed,closed,loads,launches,human,clean,cfg};
}
