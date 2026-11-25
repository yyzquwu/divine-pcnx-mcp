// Round 25 live CSV layouts (structure from the real exports; every value here is fictional).
// Census: title, one "Provider Site Admission Dates:" line, one flat table whose rows print Provider and Program.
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
