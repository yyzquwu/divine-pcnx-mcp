import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {sharedBrowser,releaseBrowser} from './browser-fixture.mjs';
import {Runner,origin,DIALOG_SELECTOR} from './report.mjs';
import {loginTransition} from './login-transition.mjs';
import {createServer} from './server.mjs';

const html=(text='',extra='')=>`<body>AVPM | DIVI | Synthetic <button>Logout</button>${text?`<div role="dialog">${text}</div>`:''}${extra}</body>`;
async function fixture(t){
  const browser=await sharedBrowser({channel:'chrome',headless:true}),ctx=await browser.newContext(),page=await ctx.newPage();
  await page.route(origin+'/**',route=>route.fulfill({body:html(),contentType:'text/html'}));
  await page.goto(origin+'/#/home');t.after(()=>releaseBrowser(browser));
  const r=new Runner('unused');Object.assign(r,{browser,ctx,page,headless:true,openingOverlayWaitMs:120,openingOverlayPollMs:15,auth:{saved:true,cfg:{reuse_session:false,headless:false}}});
  return {r,page};
}
test('login spinner is resumable even when Logout remains visible; no credentials or input',async t=>{
  const {r,page}=await fixture(t);await page.setContent(html('Waiting Logging you in…'));
  assert.equal((await r.status()).state,'sign_in_required');
  assert.equal((await r.status()).review.kind,'login_transition');
  r.signIn=()=>{throw Error('No credential attempt allowed');};
  await assert.rejects(r.open({interactive:false}),e=>e.code==='SIGN_IN_REQUIRED');
  assert.equal(await page.getByRole('dialog').innerText(),'Waiting Logging you in…');
  assert.equal(await r.reportReviewResolved(),false);
  let fronts=0;page.bringToFront=async()=>{fronts++;};r.headless=false;
  await assert.rejects(r.open({interactive:true}),e=>e.code==='SIGN_IN_REQUIRED');
  assert.equal(fronts,1);
});
test('unknown dialogs remain review holds even with visible Logout',async t=>{
  const {r,page}=await fixture(t);
  for(const text of ['Start Date is required.','Are you sure?','Logging you in… <button>OK</button>']){
    await page.setContent(html(text));assert.equal((await r.status()).state,'review_required');
    await assert.rejects(r.open({interactive:false}),e=>['REPORT_DATE_REVIEW_REQUIRED','UNEXPECTED_OPEN_FORM'].includes(e.code));
  }
});
test('recognition rejects forms, additional warnings, foreign routes and unknown controls',async t=>{
  const {page}=await fixture(t);
  for(const [text,extra] of [
    ['Logging you in…','<button>Discard</button>'],
    ['Logging you in…','<button id="nxSubmitButton_1">Process</button>'],
    ['Logging you in…','<div role="dialog">Confirm</div>'],
    ['Logging you in… <input>',''],['Logging you in… <button>Continue</button>',''],
    ['Logging you in… <a href="#/cancel" aria-label="Cancel"></a>',''],
    ['Logging you in… <span role="button" aria-label="Cancel" style="display:inline-block;width:10px;height:10px"></span>',''],
    ['Logging you in… <span contenteditable></span>',''],
    ['Logging you in… unexpected warning','']]){
    await page.setContent(html(text,extra));assert.equal(await loginTransition(page,DIALOG_SELECTOR,origin),false,text+extra);
  }
  await page.goto(origin+'/#/docking/view/clinical');await page.setContent(html('Logging you in…'));
  assert.equal(await loginTransition(page,DIALOG_SELECTOR,origin),false);
});
test('original waiting job resumes automatically after spinner clears, without requeue or Connect',async t=>{
  const {r,page}=await fixture(t),dir=await mkdtemp(path.join(tmpdir(),'pcnx-login-')),downloads=path.join(dir,'downloads');await mkdir(downloads);
  await page.setContent(html('Waiting Logging you in...'));
  let connects=0;r.connect=async()=>{connects++;throw Error('Must observe, not reconnect');};
  r.run=async()=>{await r.open({interactive:false});return {synthetic:true};};
  const app=await createServer({port:0,stateDir:dir,downloads,runner:r,browserWorkers:1,alertWebhook:'',autoRecoverDelays:[60000],autoRecoverPollMs:5});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const until=async fn=>{const end=Date.now()+5000;while(Date.now()<end){if(await fn())return true;await new Promise(r=>setTimeout(r,20));}return false;};
  const id=app.queue.submit({report:'census',start_date:'2026-10-01',end_date:'2026-10-26',programs:['ALL'],format:'xlsx'}).id;
  assert.ok(await until(()=>app.store.job(id)?.state==='waiting_sign_in'));
  assert.equal(connects,0);await page.setContent(html());
  assert.ok(await until(()=>app.store.job(id)?.state==='complete'));
  assert.equal(connects,0);assert.equal(app.store.jobs().length,1);assert.equal(app.queue.paused,false);
});
