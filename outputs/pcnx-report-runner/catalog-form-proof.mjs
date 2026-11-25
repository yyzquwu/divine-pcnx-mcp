import {opaqueShadowClear} from './opaque-shadow.mjs';

const unsafeForms=new WeakSet();
export const retainCatalogForm=page=>unsafeForms.add(page);
export const catalogFormRetained=page=>unsafeForms.has(page);

// Hold control identities and values in their original renderer. Only the fixed
// verdict crosses into the report runner.
function pin({formId,title,blockers,provider,program}){
  const originalUrl=location.href,originalDocument=document;
  const actions='button,[role="button"],input[type="button"],input[type="submit"]';
  const editors='input:not([type="hidden"],[type="button"],[type="submit"],[type="reset"],[type="image"]),textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="searchbox"],[role="combobox"],[role="option"],[role="checkbox"],[role="radio"],[role="switch"],[role="spinbutton"],[role="slider"],.p-dropdown-label,.p-multiselect-label,.p-multiselect-token,.p-autocomplete-token';
  const visible=e=>e.checkVisibility({visibilityProperty:true});
  const normalize=t=>String(t??'').trim().replace(/\s+/g,' ');
  const name=e=>normalize(e.getAttribute('aria-labelledby')?.trim().split(/\s+/).map(id=>e.getRootNode().getElementById(id)?.textContent).join(' ')||
    e.getAttribute('aria-label')||e.labels?.[0]?.textContent||e.innerText||e.value);
  const value=e=>JSON.stringify([e.value??e.textContent,e.checked,e.files?.length,[...(e.selectedOptions||[])].map(o=>[o.value,o.label])]);
  const read=()=>{
    const roots=[document],controls=[],buttons=[],submits=[],dialogs=[];
    let nodes=0,chars=0;
    for(const root of roots)for(const e of root.querySelectorAll('*')){
      if(++nodes>25000)return null;
      if(e.shadowRoot)roots.push(e.shadowRoot);
      const shown=visible(e);
      if(shown&&e.matches(blockers.embedded+','+blockers.auth+','+blockers.login))return null;
      if(shown&&e.matches(blockers.dialogs))dialogs.push(e);
      if(shown&&e.matches(actions))buttons.push(e);
      if(shown&&e.id.startsWith('nxSubmitButton_'))submits.push(e);
      if(!e.matches(editors))continue;
      if(controls.length>=2048)return null;
      const currentValue=value(e),shape=JSON.stringify([e.tagName,e.type,e.id,e.getAttribute('name'),e.getAttribute('role'),name(e)]),
        state=JSON.stringify([shape,shown,e.matches(':disabled'),e.readOnly,e.getAttribute('aria-hidden'),e.getAttribute('aria-expanded'),
          e.getAttribute('aria-selected'),e.getAttribute('aria-checked'),e.classList.contains('ui-state-highlight'),currentValue]);
      chars+=state.length;
      if(chars>131072)return null;
      controls.push([e,state,currentValue,shape]);
    }
    return {controls,buttons,submits,dialogs};
  };
  const start=read();
  const single=(rows,n)=>{const matches=rows.filter(e=>name(e)===n);return matches.length===1?matches[0]:null;};
  const process=start?.submits[0],discard=start&&single(start.buttons,'Discard');
  if(!start||start.dialogs.length||start.submits.length!==1||process.id!==`nxSubmitButton_${formId}`||name(process)!=='Process'||!discard)return null;
  let baseline=start.controls,scope,dropdown,authoredText,submitted,dirty=false,returned=false,returnedForm;
  // The overlay controls (options and the one empty search box) this proof admitted when a dropdown opened.
  const panelControls=new WeakSet();
  const inputEvents=['beforeinput','input','change'];
  const targetOf=event=>event.composedPath().find(e=>e instanceof Element&&e.matches(editors+','+actions));
  const watch=event=>{
    const target=targetOf(event);
    if(!target)return;
    if(!submitted&&scope?.element===target&&event.isTrusted)return;
    if(!submitted&&event.type==='change'&&event.isTrusted&&target===authoredText&&baseline.some(([e,,v])=>target===e&&value(e)===v)){
      authoredText=null;return;
    }
    if(event.type!=='click'||target.matches(editors)||!submitted&&start.buttons.includes(target)&&target!==process)dirty=true;
  };
  const signatureMatches=(live,base,identical)=>live.length===base.length&&live.every(([element,state],i)=>
    (!identical||element===base[i][0])&&state===base[i][1]);
  const enabled=e=>e&&!e.matches(':disabled')&&!e.closest('[aria-disabled="true"],[inert]');
  const formActionsClear=(surface,submit)=>!surface.buttons.some(e=>e!==submit&&/^(save|submit|sign|finali[sz]e)\b/i.test(name(e)));
  const formIntact=surface=>surface&&location.href===originalUrl&&surface.submits.length===1&&
    surface.submits[0]===process&&name(process)==='Process'&&single(surface.buttons,'Discard')===discard&&formActionsClear(surface,process);
  const matchesBaseline=surface=>formIntact(surface)&&!surface.dialogs.length&&signatureMatches(surface.controls,baseline,true);
  const option=e=>e.matches('[role="option"]');
  const listOption=(e,kind)=>option(e)&&!e.closest('.p-dropdown,.p-dropdown-panel')&&
    (name(e).startsWith('DIVI ')||kind==='provider'&&name(e)===provider);
  const fieldOf=(e,label)=>{
    const group=e.closest('.p-dropdown'),input=group?.querySelector('[role="combobox"]');
    return input&&name(input)===label?group:null;
  };
  const removedAnchor=records=>records.some(record=>[...record.removedNodes].some(node=>node.contains(process)||node.contains(discard)));
  const observer=new MutationObserver(records=>{
    if(!submitted&&removedAnchor(records))dirty=true;
    if(returned&&!returnedForm&&!dirty)inspect();
  });
  observer.observe(document,{subtree:true,childList:true});
  for(const event of [...inputEvents,'click'])window.addEventListener(event,watch,true);

  // Diagnostics only: the fixed rule that refused the last edit.
  let why=null,returnText=null,diff=null;const trace=[];
  const no=code=>{why=code;return false;};
  // Structure of a refused edit: control kinds, the field each belongs to, which recorded flags moved,
  // and only form wording (never text that could be a person: digits runs, commas, patient fields).
  const stateKeys=['shape','shown','disabled','readonly','hidden','expanded','selected','checked','highlight','value'];
  const safeText=t=>{const s=normalize(t);return s&&s.length<=80&&(!/\d{3,}|,|@/.test(s)||/^DIVI [A-Za-z0-9 .,+#-]+$/.test(s))?s:s?'len:'+s.length:'';};
  const fieldLabel=e=>{
    const box=e.closest('.p-dropdown,.p-multiselect,.p-autocomplete,app-checklist-virtualscroll,.nx-checklist-container,[role="listbox"],[role="radiogroup"],fieldset');
    const combo=box?.querySelector?.('[role="combobox"],[aria-label]');
    return box?{box:(box.getAttribute('role')||box.localName+(box.classList[0]?'.'+box.classList[0]:'')).slice(0,40),label:safeText(combo?name(combo):box.getAttribute('aria-label'))}:{box:null,label:''};
  };
  const patientField=label=>/patid|client|patient|member/i.test(label||'');
  const describe=(e,before,afterState,allowed)=>{
    const f=fieldLabel(e),b=before&&JSON.parse(before),a=afterState&&JSON.parse(afterState);
    const moved=b&&a?b.map((v,i)=>JSON.stringify(v)===JSON.stringify(a[i])?null:stateKeys[i]).filter(Boolean):[];
    const flags=x=>x&&{shown:x[1],disabled:x[2],readonly:x[3],hidden:x[4],expanded:x[5],selected:x[6],checked:x[7],highlight:x[8]};
    const val=x=>{if(!x||patientField(f.label))return undefined;const v=JSON.parse(x[9])[0];return safeText(v);};
    return {change:!b?'new':!a?'gone':'changed',tag:e.localName,role:e.getAttribute('role'),type:e.getAttribute('type'),...f,
      name:patientField(f.label)?'[patient field]':safeText(name(e)),connected:e.isConnected,permitted:allowed,
      in_dropdown:!!dropdown?.group?.contains?.(e),in_dropdown_options:!!dropdown?.options?.has?.(e),
      moved,before:flags(b),after:flags(a),value_before:val(b),value_after:val(a),
      ...(moved.includes('shape')?(()=>{const [s0,s1]=[JSON.parse(b[0]),JSON.parse(a[0])],keys=['tag','type','id','name_attr','role','name'];
        const mask=(v,i)=>i===2?String(v??'').replace(/\d/g,'9').slice(0,40):i===5?(patientField(f.label)?'[patient field]':safeText(v)):v;
        return {shape_moved:keys.filter((_,i)=>s0[i]!==s1[i]).map(k=>({field:k,before:mask(s0[keys.indexOf(k)],keys.indexOf(k)),after:mask(s1[keys.indexOf(k)],keys.indexOf(k))}))};})():{})};
  };
  const begin=(element,{kind,label,expected})=>{
    why=null;diff=null;
    if(dirty)return no('begin_dirty');if(submitted||scope)return no('begin_busy');
    if(removedAnchor(observer.takeRecords()))return no('begin_anchor');
    {const s=read();if(!formIntact(s))return no('begin_form');if(s.dialogs.length)return no('begin_dialog');if(!signatureMatches(s.controls,baseline,true))return no('begin_baseline');}
    if(!enabled(element))return no('begin_disabled');
    const inBaseline=baseline.some(([e])=>e===element);
    const button=start.buttons.includes(element);
    let group;
    if(kind==='text'&&(!inBaseline||!element.matches('input,textarea')||name(element)!==label))return no('begin_text');
    if(['provider','program'].includes(kind)&&!(button&&name(element)===label||inBaseline&&listOption(element,kind)&&name(element)===label))return no('begin_'+kind);
    if(kind==='clear'&&(!button||name(element)!==label+' Clear'))return no('begin_clear');
    if(kind==='open'){
      group=fieldOf(element,label);
      if(dropdown)return no('begin_open_pending');if(!group)return no('begin_open_group');if(!button)return no('begin_open_button');
      if(name(element)!=='dropdown trigger')return no('begin_open_name');
      if(baseline.filter(([e])=>visible(e)&&option(e)&&name(e)===expected).length)return no('begin_open_visible');
    }
    if(kind==='choose'&&(!dropdown||dropdown.label!==label||dropdown.expected!==expected||!dropdown.options.has(element)||
      !visible(element)||name(element)!==expected))return no('begin_choose');
    scope={element,kind,label,expected,group,options:new Set(baseline.map(([e])=>e))};
    return true;
  };
  const end=success=>{
    if(!scope)return false;
    const {element,kind,label,expected,group,options}=scope;
    scope=null;
    const live=read(),after=new Map(live?.controls.map(row=>[row[0],row]));
    const list=e=>['provider','program'].includes(kind)&&listOption(e,kind);
    const dropdownPart=(group,e)=>group.contains(e)&&e.matches('[role="combobox"],[role="option"],.p-dropdown-label');
    const dateGroup=kind==='text'&&element.matches('input.nx-form-date-input')&&element.closest('app-date');
    const mirrorSelector='input[ngbdatepicker][hidden][aria-label="Date Input"]';
    const dateMirror=dateGroup&&dateGroup.querySelectorAll('input').length===2&&
      dateGroup.querySelectorAll(mirrorSelector).length===1?dateGroup.querySelector(mirrorSelector):null;
    const permitted=e=>kind==='text'&&e===element||e===dateMirror&&success&&!visible(e)&&
      element.value===expected&&e.value===expected&&/^\d{2}\/\d{2}\/\d{4}$/.test(expected)||list(e)||
      kind==='clear'&&['',' search'].some(suffix=>name(e)===label+suffix)||
      kind==='open'&&dropdownPart(group,e)||kind==='choose'&&(dropdownPart(dropdown.group,e)||dropdown.options.has(e)||siblingOption(e));
    // Choosing an option deselects its siblings in the same list; only their selection state may change.
    function siblingOption(e){
      const list=element.closest('[role="listbox"],.p-dropdown-items,.p-dropdown-panel');
      if(!list||!option(e)||!list.contains(e))return false;
      const b=baseline.find(([x])=>x===e),n=after.get(e);
      if(!b||!n)return false;
      const [s0,s1]=[JSON.parse(b[1]),JSON.parse(n[1])];
      return s0.every((v,i)=>i===6||i===8||v===s1[i]);
    }
    // Live PrimeNG marks the option it highlights with id="p-highlighted-option" (its aria-activedescendant
    // target) and moves that id with the highlight. Choosing an option therefore changes that option's id
    // (and aria-selected). Only within the open dropdown's own options, and only between no id and that id,
    // is this the same control; every other identity change is still a form change.
    const highlightedId=['','p-highlighted-option'];
    const highlightMove=(e,s0,s1)=>{
      if(kind!=='choose'||!option(e)||!(dropdown.options.has(e)||siblingOption(e)))return false;
      const [a,b]=[JSON.parse(s0),JSON.parse(s1)];
      return a.every((v,i)=>i===2?highlightedId.includes(v)&&highlightedId.includes(b[i]):v===b[i]);
    };
    // The live program checklist is virtually scrolled: clicking a program scrolls it and re-uses an off-screen
    // row for another program. Only during a program pick, only inside that checklist, and only for a row that is
    // unselected before and after may the row's program name change, to another program name; nothing else may
    // move. Every selected program is re-verified by name before Process.
    const recycledRow=e=>{
      if(kind!=='program'||!option(e)||!checklist?.contains(e)||!listOption(e,'program'))return false;
      const row=baseline.find(([x])=>x===e),[b,a]=[JSON.parse(row[1]),JSON.parse(after.get(e)[1])],[s0,s1]=[JSON.parse(b[0]),JSON.parse(a[0])];
      return s0.every((v,i)=>i===5||v===s1[i])&&[s0[5],s1[5]].every(n=>String(n).startsWith('DIVI '))&&
        b.every((v,i)=>i===0||i===9||v===a[i])&&b[8]===false&&a[8]===false;
    };
    const shapeChanged=(e,shape)=>after.get(e)[3]!==shape&&!(kind==='choose'&&e===choice)&&!highlightMove(e,shape,after.get(e)[3])&&!recycledRow(e);
    // Live PrimeNG keeps a chosen dropdown's overlay mounted until a later choice, then removes it whole. Controls
    // admitted as that overlay when it opened may leave with it: options, and its search box only while empty.
    // Each chosen value is re-verified on its own dropdown label before Process. Nothing else may leave.
    const panelClosed=(e,state)=>panelControls.has(e)&&!e.isConnected&&(option(e)||JSON.parse(JSON.parse(state)[9])[0]==='');
    const appearedAll=live?.controls.filter(([e])=>!options.has(e)).map(([e])=>e)??[];
    // Angular may re-render a control without changing it: a control that left is matched one-to-one
    // with a newly mounted control of exactly the same recorded state (shape, flags and value).
    const remounted=new Set(),replacing=new Set(),inherit=[];
    for(const [e,state] of baseline){
      if(after.has(e))continue;
      const twin=appearedAll.find(a=>!replacing.has(a)&&after.get(a)?.[1]===state);
      if(twin){remounted.add(e);replacing.add(twin);inherit.push([e,twin]);}
    }
    // A dropdown choice may re-render dependent display labels. They carry no value; every value that
    // matters is re-verified before Process. Value-carrying fields still may not change.
    const displayOnly=e=>kind==='choose'&&e.matches('.p-dropdown-label,.p-multiselect-label')&&
      !e.matches('input,select,textarea,[contenteditable]:not([contenteditable="false"]),[role]');
    for(const [e] of baseline)if(!after.has(e)&&displayOnly(e))remounted.add(e);
    const appeared=appearedAll.filter(e=>!replacing.has(e)&&!displayOnly(e));
    // Selecting the provider mounts the program list's empty accessibility input.
    // Bind its one-time appearance to the original program widget and its new options.
    const programClear=program&&single(start.buttons,program+' Clear');
    const checklist=programClear?.closest?.('.nx-checklist-container');
    const virtualInput='app-checklist-virtualscroll > .ui-listbox > .ui-listbox-list-wrapper > .ui-helper-hidden-accessible > input[type="text"][readonly][aria-label="Checklist Virtual Scroll"]';
    const programHelper=success&&kind==='provider'&&option(element)&&label===provider&&
      checklist?.contains(programClear)&&live?.buttons.includes(programClear)&&
      appeared.some(e=>checklist.contains(e)&&listOption(e,'program'))&&checklist.querySelectorAll(virtualInput).length===1
      ?checklist.querySelector(virtualInput):null;
    // A choice list can be mounted in a portal. A new overlay may contain only
    // options, and those options belong to the dropdown opened by this action.
    const overlay=kind==='open'?new Set(appeared.filter(option)):new Set();
    const overlayRoots=new Set([...overlay].map(e=>e.closest('[role="listbox"],.p-dropdown-panel,.p-dropdown')));
    const overlayClear=overlayRoots.size<=1&&(!overlayRoots.has(null)||overlay.size===1&&name([...overlay][0])===expected);
    const groupOptions=kind==='open'?live?.controls.filter(([e])=>visible(e)&&option(e)&&group.contains(e)).map(([e])=>e)??[]:[];
    // Live PrimeNG dropdowns mount one empty search box beside the new options when opened. It joins
    // the baseline, so any later change to it is still a form change.
    const panelFilters=kind==='open'?appeared.filter(e=>e.matches('input[type="text"],input[type="search"],input:not([type])')&&!e.value&&
      (group.contains(e)||[...overlay,...groupOptions].some(o=>e.closest('.p-dropdown-panel,.p-overlay')?.contains(o)))):[];
    const panelFilter=panelFilters.length===1?panelFilters[0]:null;
    const choice=kind==='choose'&&dropdown.group.querySelector('.p-dropdown-label');
    const changedBaseline=baseline.find(([e,state,,shape])=>!remounted.has(e)&&!panelClosed(e,state)&&after.get(e)?.[1]!==state&&(!permitted(e)||
        (after.has(e)?shapeChanged(e,shape):!option(e))));
    const strayAppeared=appeared.find(e=>!(list(e)||overlay.has(e)||e===panelFilter||e===programHelper&&!e.value&&!e.getClientRects().length));
    const endWhy=!live?'end_unread':!formIntact(live)?'end_form':live.dialogs.length?'end_dialog':!overlayClear?'end_overlay':
      changedBaseline?(changedBaseline[0].matches('[role="option"]')?'end_changed_option_'+(listOption(changedBaseline[0],'program')||listOption(changedBaseline[0],'provider')?'list':(dropdown?.group??group)?.contains?.(changedBaseline[0])?'group':'other')+'_'+(()=>{const b=JSON.parse(changedBaseline[1]),n=after.get(changedBaseline[0]);if(!n)return 'gone';const x=JSON.parse(n[1]);return x[1]!==b[1]?'shown':x[8]!==b[8]?'highlight':x[6]!==b[6]?'selected':x[0]!==b[0]?'shape':'other';})():changedBaseline[0].matches('input,textarea,select')?'end_changed_input':'end_changed_'+String(changedBaseline[0].getAttribute('role')||changedBaseline[0].localName).replace(/[^a-z]/g,'').slice(0,12)+((scope?.group??dropdown?.group??group)?.contains?.(changedBaseline[0])?'_group':'_out')+(after.has(changedBaseline[0])?(after.get(changedBaseline[0])[3]!==changedBaseline[3]?'_shape':'_state'):'_gone')):
      strayAppeared?(strayAppeared.matches('[role="option"]')?'end_new_option':strayAppeared.matches('input,textarea,select')?'end_new_input':'end_new_other'):
      success&&kind==='text'&&element.value!==expected?'end_text_value':success&&kind==='choose'&&normalize(choice?.innerText)!==expected?'end_choice_label':null;
    const invalid=removedAnchor(observer.takeRecords())||!formIntact(live)||live.dialogs.length||!overlayClear||
      baseline.some(([e,state,,shape])=>!remounted.has(e)&&!panelClosed(e,state)&&after.get(e)?.[1]!==state&&(!permitted(e)||
        (after.has(e)?shapeChanged(e,shape):!option(e))))||
      appeared.some(e=>!(list(e)||overlay.has(e)||e===panelFilter||e===programHelper&&!e.value&&!e.getClientRects().length))||
      success&&kind==='text'&&element.value!==expected||
      success&&kind==='choose'&&normalize(choice?.innerText)!==expected;
    const admittedAs=e=>list(e)?'list':overlay.has(e)?'overlay':e===panelFilter?'panel_filter':e===programHelper?'program_helper':'stray';
    if(trace.length<24)trace.push({kind,label:safeText(label),ok:!(dirty||invalid),gone:baseline.filter(([e])=>!after.has(e)&&!remounted.has(e)).map(([e])=>e.localName+(option(e)?':option':'')+(panelControls.has(e)?':admitted':'')).slice(0,12),
      remounted:remounted.size,appeared:appeared.map(e=>e.localName+':'+(e.getAttribute('type')||e.getAttribute('role')||'')+':'+admittedAs(e)).slice(0,12),panel_filters:kind==='open'?panelFilters.length:undefined});
    if(dirty||invalid){
      why=(dirty?'end_dirty':endWhy??'end_anchor')+'_'+kind;dirty=true;
      try{
        diff={kind,label:safeText(label),expected:safeText(expected),trace,entries:[
          ...baseline.filter(([e,state])=>!remounted.has(e)&&after.get(e)?.[1]!==state).slice(0,12).map(([e,state])=>describe(e,state,after.get(e)?.[1],permitted(e))),
          ...appeared.filter(e=>!(list(e)||overlay.has(e)||e===panelFilter||e===programHelper)).slice(0,6).map(e=>describe(e,null,after.get(e)?.[1],false))]};
      }catch{diff={kind,error:true};}
      return false;
    }
    if(kind==='open'){dropdown={label,expected,group,options:new Set([...overlay,...groupOptions])};for(const e of [...overlay,panelFilter])if(e)panelControls.add(e);}
    if(kind==='choose')dropdown=null;
    if(kind==='text')authoredText=element;
    // A twin that replaced an admitted overlay control is that control (same recorded state) and may leave with its overlay.
    for(const [e,twin] of inherit)if(panelControls.has(e))panelControls.add(twin);
    baseline=live.controls;
    return true;
  };
  const inspect=()=>{
    if(document!==originalDocument||location.origin!==new URL(originalUrl).origin||dirty||scope||dropdown||
      !submitted&&removedAnchor(observer.takeRecords()))return {reason:'catalog_form_changed'};
    const surface=read();
    if(!surface)return {reason:'catalog_form_unverified'};
    const {controls,buttons,submits,dialogs}=surface;
    const liveDiscard=single(buttons,'Discard');
    if(submitted?.some(([e,,v])=>!e.isConnected&&value(e)!==v))return {reason:'catalog_form_changed'};
    if(!dialogs.length&&location.hash==='#/home'&&!submits.length&&!buttons.some(e=>name(e)==='Discard')){
      const searches=controls.filter(([e])=>visible(e)&&e.matches('input')&&name(e)==='What can I help you find?');
      if(searches.length===1&&controls.every(([e])=>e===searches[0][0])&&formActionsClear(surface,null))return {};
      // Home can still be rendering after Discard.
      return {reason:'catalog_form_unverified'};
    }
    if(!dialogs.length&&location.href===originalUrl&&submits.length===1&&submits[0].id===process.id&&name(submits[0])==='Process'&&
      enabled(liveDiscard)&&formActionsClear(surface,submits[0])){
      if(returned){
        if(!returnedForm&&(signatureMatches(controls,start.controls,false)||signatureMatches(controls,submitted,false))){
          returnedForm={process:submits[0],discard:liveDiscard,controls};
        }
        return returnedForm?.process===submits[0]&&returnedForm.discard===liveDiscard&&signatureMatches(controls,returnedForm.controls,true)?
          {discard:liveDiscard}:{reason:'catalog_form_changed'};
      }
      const exact=submits[0]===process&&liveDiscard===discard&&signatureMatches(controls,submitted??baseline,true);
      return exact?{discard:liveDiscard}:{reason:'catalog_form_changed'};
    }
    if(!submitted||returned||!dialogs.length||!formActionsClear(surface,process))return {reason:'catalog_form_unverified'};
    const roots=dialogs.filter(e=>!dialogs.some(parent=>parent!==e&&parent.contains(e)));
    if(roots.length!==1){why='return_roots_'+Math.min(roots.length,9);return {reason:'catalog_return_unverified'};}
    if(!dialogs.some(e=>name(e)==='Form Return')){why='return_name';return {reason:'catalog_return_unverified'};}
    // The live dialog also carries its own title-bar Close button; only Yes is ever clicked.
    const dialog=roots[0],choices=buttons.filter(e=>dialog.contains(e)&&!(name(e)==='Close'&&e.closest('.p-dialog-header,.ui-dialog-titlebar,[class*="header"]'))),yes=single(choices,'Yes');
    const retWhy=!enabled(yes)?'return_yes':choices.length>2?'return_choices':choices.some(e=>!['Yes','No'].includes(name(e)))?'return_other_button':
      dialog.querySelector(editors+',a[href],[role="link"]')?'return_field':submits.some(e=>e!==process)?'return_submit':buttons.some(e=>name(e)==='Discard'&&e!==discard)?'return_discard':null;
    if(retWhy){why=retWhy;return {reason:'catalog_return_unverified'};}
    const body=dialog.cloneNode(true);
    for(const e of body.querySelectorAll(actions+',h1,h2,h3,[role="heading"]'))if(e.matches(actions)||normalize(e.textContent)==='Form Return')e.remove();
    // The live dialog keeps its title in plain text ahead of the message.
    const returnMessage=`${title} has completed. Do you wish to return to form?`;
    if(![returnMessage,`Form Return ${returnMessage}`].includes(normalize(body.textContent))){why='return_text';const t=normalize(body.textContent);returnText=/^[A-Za-z ().?,:'-]{1,200}$/.test(t)?t:null;return {reason:'catalog_return_unverified'};}
    // Behind the dialog the form must still hold exactly the submitted controls; an unchanged re-mount
    // (same recorded state, matched one-to-one) is the same control.
    const expected=new Map(submitted),live=new Map(controls),spare=[...submitted].filter(([e])=>!live.has(e)).map(([,state])=>state);
    for(const [e,state] of controls){
      if(expected.has(e)){
        // While the dialog is open PCNX locks the form (readonly) and may mark it aria-hidden; no other
        // part of the state, values included, may differ.
        const [b,n]=[JSON.parse(expected.get(e)),JSON.parse(state)],diff=b.map((v,i)=>v===n[i]?-1:i).filter(i=>i>=0);
        if(diff.some(i=>i!==3&&i!==4)){why='return_state_'+(e.matches('[role="option"]')?'option':e.matches('input,textarea,select')?'input':'other')+'_'+['shape','shown','disabled','readonly','hidden','expanded','selected','checked','highlight','value'][diff[0]];return {reason:'catalog_form_changed'};}
        continue;
      }
      const k=spare.indexOf(state);if(k<0){why='return_new_'+(e.matches('[role="option"]')?'option':e.matches('input,textarea,select')?'input':'other');return {reason:'catalog_form_changed'};}
      spare.splice(k,1);
    }
    return {yes};
  };
  return {
    process,begin,end,
    arm:()=>{
      const surface=read();
      if(dirty||submitted||scope||dropdown||removedAnchor(observer.takeRecords())||!matchesBaseline(surface)||!enabled(process)){
        dirty=true;return false;
      }
      submitted=surface.controls;
      return true;
    },
    check:(operation,deadline)=>{
      const {reason,yes,discard}=inspect();
      if(reason)return reason;
      if(Date.now()>=deadline)return 'catalog_form_unverified';
      if(operation==='return'&&yes){returned=true;yes.click();inspect();return 'returned';}
      if(operation==='discard'){
        if(yes)return 'catalog_return_unverified';
        if(discard){discard.click();return 'discarded';}
      }
      return 'clear';
    },
    why:()=>why,
    diff:()=>diff,
    returnText:()=>returnText,
    dispose:()=>{
      observer.disconnect();
      for(const event of [...inputEvents,'click'])window.removeEventListener(event,watch,true);
    }
  };
}

export async function catalogFormProof(page,spec,blockers,provider){
  const receipt=await page.evaluateHandle(pin,{formId:spec.form_id,title:spec.form,blockers,provider,program:spec.program});
  if(!await receipt.evaluate(r=>!!r)||!await opaqueShadowClear(page)){
    await receipt.evaluate(r=>r?.dispose()).catch(()=>{});
    await receipt.dispose();return null;
  }
  return {
    async edit(locator,operation,action){
      const element=await locator.elementHandle({timeout:5000});
      try{
        if(!await opaqueShadowClear(page)||!await receipt.evaluate((r,{element,operation})=>r.begin(element,operation),{element,operation}))return false;
        try{await action(element);}
        catch(error){
          const clean=await receipt.evaluate(r=>r.end(false)).catch(()=>false);
          if(clean||error.code==='REPORT_DATE_REVIEW_REQUIRED')throw error;
          return false;
        }
        return await receipt.evaluate(r=>r.end(true)).catch(()=>false);
      }finally{await element.dispose().catch(()=>{});}
    },
    async process(viewerGuard){
      if(!await opaqueShadowClear(page))return false;
      const handle=await receipt.getProperty('process');
      try{return await viewerGuard.process(handle.asElement(),receipt);}
      finally{await handle.dispose().catch(()=>{});}
    },
    why:()=>receipt.evaluate(r=>r.why()).catch(()=>null),
    diff:()=>receipt.evaluate(r=>r.diff()).catch(()=>null),
    returnText:()=>receipt.evaluate(r=>r.returnText()).catch(()=>null),
    async check(operation){
      if(!await opaqueShadowClear(page))return 'catalog_form_unverified';
      const deadline=Date.now()+2500;
      let timer;
      try{
        return await Promise.race([
          receipt.evaluate((r,{operation,deadline})=>r.check(operation,deadline),{operation,deadline}),
          new Promise(resolve=>{timer=setTimeout(()=>resolve('catalog_form_unverified'),2500);})
        ]);
      }finally{clearTimeout(timer);}
    },
    async dispose(){
      try{await receipt.evaluate(r=>r.dispose());}catch{/* Navigated away. */}
      await receipt.dispose().catch(()=>{});
    }
  };
}
