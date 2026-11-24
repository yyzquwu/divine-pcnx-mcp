import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectCatalogResult,provider} from './report.mjs';
import {closeIdleCatalogValidator} from './catalog-validation.mjs';
import {styledWorkbookParts,sheetPath,stylesPath,zipWorkbook} from './workbook-fixture.mjs';

const filters={report:'progress-note-status',start_date:'2026-10-01',end_date:'2026-10-02',programs:['ALL']};
const columns=['Patient ID','Patient Name','Date of Service','Status'];
const rows=(metadata,detail=['00123','Fictional Person','10/01/2026','Final'])=>[
  ['Progress Note Status Report'], ['Date Range: 10/01/2026 - 10/02/2026'],
  ['Provider: '+provider], ['Program(s): All'], ...metadata, columns, detail,
];
const xml=text=>text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const csv=data=>Buffer.from(data.map(row=>row.map(value=>'"'+String(value).replaceAll('"','""')+'"').join(',')).join('\r\n')+'\r\n');

function workbook(data) {
  const entries=data.map((row,i)=>'<row r="'+(i+1)+'">'+row.map((value,j)=>{
    const address=String.fromCharCode(65+j)+(i+1);
    return typeof value==='number' ? '<c r="'+address+'" s="1"><v>'+value+'</v></c>' :
      '<c r="'+address+'" t="inlineStr"><is><t>'+xml(value)+'</t></is></c>';
  }).join('')+'</row>').join('');
  const parts={...styledWorkbookParts};
  parts[sheetPath]=parts[sheetPath].replace(/<sheetData>.*<\/sheetData>/,'<sheetData>'+entries+'</sheetData>');
  parts[stylesPath]=parts[stylesPath].replace('<cellXfs count="1">','<cellXfs count="2">')
    .replace('</cellXfs>','<xf numFmtId="22" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>');
  return zipWorkbook(parts);
}

test('date fields outside detail data are checked independently of unfamiliar captions',async()=>{
  const cases=[
    [true, [['Export Ceiling','10/02/2026 11:59:59 PM']]],
    [true, [['Report Run: 11/23/2026 09:15']]],
    [true, [['Report Run:', '11/23/2026 09:15']]],
    [true, [['Report Run:'], ['11/23/2026 09:15']]],
    [true, [['Between 10/01/2026 and 10/02/2026']]],
    [true, [['End Date [inclusive]:','10/02/2026']]],
    [true, [['Start Date {incl.}: 10/01/2026'], ['Cutoff Date [PST]:','10/02/2026']]],
    [true, [['Through and Including:', '10/02/2026']]],
    [true, [['Effective Thru (Local Time): 10/02/2026']]],
    [true, [], ['00123','Fictional Person','10/01/2026','Last Date: 12/31/2026']],
    [false, [['Export Ceiling','10/02/2026 12:00 PM']]],
    [false, [['Export Ceiling (exclusive): 10/02/2026']]],
    [false, [['End Date [inclusive]:','10/01/2026']]],
    [false, [['End Date ［inclusive］: 10/01/2026']]],
    [false, [['End Date [exclusive] (Local Time):','10/02/2026']]],
    [false, [['End Date [exclusive):','10/02/2026']]],
    [false, [['End Date: 10/02/2026 [exclusive]']]],
    [false, [['Last Included Service Date: 10/01/2026']]],
    [false, [['Effective Thru (Local Time): 10/01/2026']]],
    [false, [['Export Ceiling: 2025-12-31']]],
    [false, [['Export Ceiling'], [], ['2025-12-31']]],
    [false, [['Export mode: full; Export Ceiling: 2025-12-31']]],
    [false, [['Between 10/01/2026 and 10/03/2026']]],
    [false, [['Report Run: 11/23/2026 09:15; Export Ceiling: 12/31/2026']]],
  ];
  for(const [ok,metadata,detail] of cases)for(const [format,write] of [['csv',csv],['xlsx',workbook]]) {
    const detailLabel=JSON.stringify(metadata);
    const inspect=()=>inspectCatalogResult(write(rows(metadata,detail)),{...filters,format});
    if(ok)await assert.doesNotReject(async()=>assert.equal((await inspect()).attachmentDatesComplete,true),format+' '+detailLabel);
    else await assert.rejects(inspect,{code:'REPORT_MISMATCH'},format+' '+detailLabel);
  }
});

test('new date labels retain native Excel time precision',async()=>{
  const day=Date.parse('2026-10-02')/86400000+25569;
  const inspect=value=>inspectCatalogResult(workbook(rows([['Export Ceiling:',value]])),{...filters,format:'xlsx'});
  assert.equal((await inspect(day+86399/86400)).attachmentDatesComplete,true);
  await assert.rejects(()=>inspect(day+0.5),{code:'REPORT_MISMATCH'});
  await assert.rejects(()=>inspect(day+86399.1/86400),{code:'REPORT_MISMATCH'});
});

test.after(closeIdleCatalogValidator);
