import { ReportError, origin, provider } from './report.mjs';
import {reportById} from './catalog.mjs';

export const historyForms = { 'medication-history': 'Patient Medication History Export', 'diagnosis-history': 'Diagnosis History Report' };
async function home(r){
  const p=r.page;
  if(!p||p.isClosed())return;
  if(new URL(p.url()).origin!==origin||!p.url().endsWith('/home')||await p.getByRole('button',{name:'Discard',exact:true}).count()||await p.locator('[id^="nxSubmitButton_"]:visible').count())throw new ReportError('UNEXPECTED_OPEN_FORM','Report discovery stopped: an existing form or chart is open. Nothing was discarded or closed. Return the dedicated PCNX window to Home.',409);
}
export async function discover(r, name) {
  const form = historyForms[name];
  if (!form) throw new ReportError('INVALID_REPORT', 'Choose medication-history or diagnosis-history.');
  await home(r);
  await r.open({interactive:false});
  if ((await r.status()).state !== 'ready') throw new ReportError('SIGN_IN_REQUIRED','Complete normal PCNX verification.',409);
  await home(r);
  r.busy = true;
  const p = r.page;
  try {
    const discard = p.getByRole('button',{name:'Discard',exact:true});
    await p.getByRole('textbox',{name:'What can I help you find?',exact:true}).fill(form);
    const row = p.getByRole('row').filter({has:p.getByRole('button',{name:`Undock ${form}`,exact:true})});
    await row.getByText(form,{exact:true}).click();
    const process=p.locator(`[id="nxSubmitButton_${reportById(name).form_id}"]:visible`);
    await process.waitFor({state:'visible'});
    const own=async()=>{if(new URL(p.url()).origin!==origin||await process.count()!==1||await p.locator('[id^="nxSubmitButton_"]:visible').count()!==1)throw new ReportError('UNEXPECTED_OPEN_FORM','The opened discovery form could not be verified. Nothing was discarded.',409);};
    await own();
    const fields = await p.locator('main input,main select,button[id^="nxSubmitButton_"]').evaluateAll(es=>es.map(e=>({tag:e.tagName,...(e.id.startsWith('nxSubmitButton_')?{id:e.id}:{}),label:e.getAttribute('aria-label'),type:e.type})).filter(e=>e.label || e.id));
    const choices = {};
    for (const dd of await p.locator('.p-dropdown').all()) {
      const cb=dd.getByRole('combobox',{includeHidden:true}), label=await cb.getAttribute('aria-label');
      await dd.getByRole('button',{name:'dropdown trigger',exact:true}).click();
      choices[label || 'Date Selector'] = (await p.getByRole('option').allTextContents()).map(s=>s.replace(/\s+/g,' ').trim()).filter(s=>s!==provider);
      await cb.press('Escape');
    }
    const snapshot = await p.getByRole('main').ariaSnapshot();
    await own();
    if(await discard.count()!==1)throw new ReportError('UNEXPECTED_OPEN_FORM','The discovery form close control is ambiguous. Nothing was discarded.',409);
    await discard.click(); await p.waitForURL(`${origin}/#/home`);
    await r.saveSession();
    return {report:name,form,provider,fields,choices,controls:snapshot,generated_at:new Date().toISOString(),exported:false};
  } finally { r.busy=false; }
}
