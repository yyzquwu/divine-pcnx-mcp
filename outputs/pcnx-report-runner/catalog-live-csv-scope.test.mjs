// Round 25 live CSV layouts (structure from the real exports; every value here is fictional).
// Census: title, one "Provider Site Admission Dates:" line, one flat table whose rows print Provider and Program.
// Authorization status: "Parameters Selected:" prints clients, date selector and range; rows print Program only.
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectCatalogResult,provider} from './report.mjs';
import {reportById} from './catalog.mjs';

const site='DIVI 405 West Manchester Blvd, Ste A+4',other='DIVI 1200 Walnut Ave';
const q=row=>row.map(c=>'"'+String(c).replace(/"/g,'""')+'"').join(',');
const csv=rows=>Buffer.from(rows.map(q).join('\r\n')+'\r\n');
const census=reportById('census'),auth=reportById('authorization-status');
const censusRequest={report:'census',start_date:'2026-11-10',end_date:'2026-11-23',programs:[site],format:'csv'};
const authRequest={report:'authorization-status',start_date:'2026-11-10',end_date:'2026-11-23',date_basis:'authorization-entry',programs:[site],format:'csv'};
const censusColumns=['Provider','Program','Patient Name','Patient ID','Gender','Date of Birth','Age','Site Admission \n\nDate','Provider Site  Form Status',
  'Level of Care Admitted','Last Billed Date of Service','Patient Status','Length of Stay','Date of Discharge','Total Contracted Beds'];
const censusRow=({prov=provider,program=site,id='00123'}={})=>[prov,program,'Fictional Person',id,'X','01/01/1990','36','11/12/2026','Final','ASAM 1.0','11/20/2026','Active','8','','10'];
const censusFile=(rows=[censusRow()])=>csv([[''],['Census Report'],['Provider Site Admission Dates: 11/10/2026 to 11/23/2026'],censusColumns,...rows]);
const censusScope=(formChoices=true)=>({programs:[site],scopeRequired:true,dateField:'Site Admission Date',formChoices});

test('the live flat census CSV proves provider, program and output from its rows and title; criteria from the form', async()=>{
  const ok=await inspectCatalogResult(censusFile([censusRow(),censusRow({id:'00456'})]),censusRequest,census,censusScope());
  assert.equal(ok.scopeVerified,true,JSON.stringify(ok.scopeSections));
});

test('the flat census CSV still needs the form read-back for criteria, and every row naming the provider', async()=>{
  const noForm=await inspectCatalogResult(censusFile(),censusRequest,census,censusScope(false));
  assert.equal(noForm.scopeVerified,false);
  assert.deepEqual(noForm.scopeSections[0].missing,['report criteria']);
  const wrongProvider=await inspectCatalogResult(censusFile([censusRow(),censusRow({prov:'OTHER PROVIDER, INC.',id:'00456'})]),censusRequest,census,censusScope());
  assert.equal(wrongProvider.scopeVerified,false);
  assert.ok(wrongProvider.scopeSections[0].missing.includes('provider'));
});

test('a flat census row from another site is a mismatch', async()=>{
  await assert.rejects(inspectCatalogResult(censusFile([censusRow(),censusRow({program:other,id:'00456'})]),censusRequest,census,censusScope()),{code:'REPORT_MISMATCH'});
});

const authColumns=['Request Date / Time','Member ID','Program','Initial or Continuing','Request Status','Last Name','First Name','Begin Date','End Date','Auth No.',
  'Authorization Level Of Care','Funding Source','Status Updated','Request Submitted By','Care Manager','Last Submitted By'];
const authRow=(program=site,id='00123')=>['11/12/2026 09:00 AM',id,program,'Initial','Approved','Person','Fictional','11/12/2026','02/09/2027','A-1','1.0','Medi-Cal','11/13/2026','Staff One','Staff Two','Staff One'];
const authFile=rows=>csv([['FICTIONAL COUNTY PROVIDER\n\nAuthorization Request Status Report','Print Date: 11/25/2026'],
  ['Parameters Selected: Clients:  All Clients, Date Selector: Data Entry Date, Date Range: 11/10/2026 to 11/23/2026'],[''],authColumns,...rows,['Page 1 of 1']]);
const authScope={programs:[site],scopeRequired:true,dateField:'Request Date / Time',formChoices:true};

test('the live authorization status CSV proves program (and so provider) when every row names a requested site', async()=>{
  const ok=await inspectCatalogResult(authFile([authRow(),authRow(site,'00456')]),authRequest,auth,authScope);
  assert.equal(ok.scopeVerified,true,JSON.stringify(ok.scopeSections));
});

test('an authorization status row from another site is a mismatch', async()=>{
  await assert.rejects(inspectCatalogResult(authFile([authRow(),authRow(other,'00456')]),authRequest,auth,authScope),{code:'REPORT_MISMATCH'});
});

test('an all-program authorization status request keeps the printed "Program(s): All" proof for blank row programs', async()=>{
  const all={...authRequest,programs:['ALL']};
  const file=csv([['Authorization Request Status Report'],['Program(s): All'],['Provider: '+provider],['Date Selector: Data Entry Date'],['Begin Date: 11/10/2026'],['End Date: 11/23/2026'],authColumns,authRow('')]);
  await inspectCatalogResult(file,all,auth,{...authScope,programs:[site,other]});
});
