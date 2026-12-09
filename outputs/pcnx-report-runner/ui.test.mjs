import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { uiFixture } from './ui-fixture.mjs';

test('browser refresh stores and downloads a census, exposes source date, and works on mobile',async t=>{
  const app=await uiFixture();t.after(()=>rm(app.stateDir,{recursive:true,force:true}));const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    const page=await browser.newPage({viewport:{width:1365,height:1100}}),errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(`${app.base}/#token=fictional-ui-test-token`);
    await page.getByText('No saved data',{exact:true}).waitFor();
    assert.equal(new URL(page.url()).hash,'');
    await page.getByRole('button',{name:'Refresh census from PCNX',exact:true}).click();
    await page.getByText('Validated',{exact:true}).waitFor();
    assert.match(await page.locator('#saved-summary').innerText(),/1 admission record.*1 unique client/);
    assert.match(await page.locator('#saved-source').innerText(),/2000-01-01/);
    const dl=page.waitForEvent('download');await page.getByRole('button',{name:'Download saved census',exact:true}).click();
    assert.match((await dl).suggestedFilename(),/\.csv$/);
    await page.getByLabel('Report',{exact:true}).selectOption('county-aid-code');
    assert.equal(await page.locator('#scope').isDisabled(),true);
    assert.equal(await page.locator('#scope').inputValue(),'all');
    await page.getByLabel('Report',{exact:true}).selectOption('authorization-status');
    assert.equal(await page.locator('#scope').isDisabled(),false);
    assert.equal(await page.getByLabel('Report date basis').isVisible(),true);
    await page.getByLabel('Report',{exact:true}).selectOption('diagnosis-history');
    assert.equal(await page.locator('#scope').isDisabled(),true);
    assert.deepEqual(await page.locator('#date-basis option').allTextContents(),['Data Entry Date','Date of Diagnosis']);
    await page.getByLabel('Report',{exact:true}).selectOption('medication-history');
    assert.equal(await page.locator('#basis-wrap').isHidden(),true);
    await page.setViewportSize({width:390,height:844});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    assert.deepEqual(errors,[]);
  }finally{await browser.close();await app.close();}
});

test('report re-download keeps the original file after saved census downloads and refreshes',async t=>{
  const app=await uiFixture();
  t.after(async()=>{await app.close();await rm(app.stateDir,{recursive:true,force:true});});
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    const page=await browser.newPage();
    const refresh=page.getByRole('button',{name:'Refresh census from PCNX',exact:true});
    const savedDownload=page.getByRole('button',{name:'Download saved census',exact:true});
    const reportDownload=page.getByRole('button',{name:'Download report',exact:true});
    const fileFrom=async button=>{
      const [download]=await Promise.all([page.waitForEvent('download'),button.click()]);
      return {name:download.suggestedFilename(),contents:await readFile(await download.path(),'utf8')};
    };
    await page.goto(`${app.base}/#token=fictional-ui-test-token`);
    await page.getByText('No saved data',{exact:true}).waitFor();
    await refresh.click();
    await savedDownload.waitFor();
    await page.getByLabel('Report',{exact:true}).selectOption('census');
    await page.getByLabel('Download format',{exact:true}).selectOption('xlsx');
    const report=await fileFrom(page.getByRole('button',{name:/Run & download report/}));
    assert.match(report.name,/\.xlsx$/);
    assert.equal(report.contents,'Synthetic workbook fixture');
    const census=await fileFrom(savedDownload);
    assert.match(census.name,/\.csv$/);
    assert.match(census.contents,/^"Census Report"/);
    assert.deepEqual(await fileFrom(reportDownload),report,'saved census download must not replace the report');
    await refresh.click();
    await page.getByText('Validated',{exact:true}).waitFor();
    await page.locator('#job').getByText(/validated/i).waitFor();
    assert.deepEqual(await fileFrom(reportDownload),report,'census refresh must not replace the report');
  }finally{await browser.close();}
});

for(const action of ['Check connection','Connect PCNX']){
  test(`browser tracks the same held report after ${action}`,async t=>{
    const app=await uiFixture();
    t.after(async()=>{await app.close();await rm(app.stateDir,{recursive:true,force:true});});
    const browser=await chromium.launch({channel:'chrome',headless:true});
    try{
      const page=await browser.newPage(),id='11111111-1111-4111-8111-111111111111',jobPath=`/api/jobs/${id}`;
      const name=`${id}.xlsx`,held='Complete PCNX sign-in to resume this export.';
      const run=page.getByRole('button',{name:/Run & download report/});
      const reads=[];
      let submits=0, recovered=false, resumedReads=0, connects=0;
      await page.route('**/api/reports/export',route=>{
        submits++;
        return route.fulfill({status:202,json:{id,state:'queued',message:'Queued for export'}});
      });
      await page.route('**/api/session/open',route=>{
        connects++;
        return route.fulfill({json:{state:'ready'}});
      });
      await page.route('**/api/jobs/*',route=>{
        const endpoint=new URL(route.request().url()).pathname;
        reads.push(endpoint);
        if(!recovered) return route.fulfill({json:{id,state:'waiting_sign_in',message:held}});
        if(++resumedReads===1) return route.fulfill({json:{id,state:'running',message:'Export resumed'}});
        return route.fulfill({json:{id,state:'complete',message:'Export complete',result:{name},download_url:`${jobPath}/download`}});
      });
      await page.route(`**${jobPath}/download`,route=>route.fulfill({body:'Resumed report fixture'}));
      await page.goto(`${app.base}/#token=fictional-ui-test-token`);
      await page.getByLabel('Report',{exact:true}).selectOption('census');
      await page.getByLabel('Download format',{exact:true}).selectOption('xlsx');
      await run.click();
      await page.locator('#job').getByText(held,{exact:true}).waitFor();
      const blocked=await run.isDisabled();
      recovered=true;
      await Promise.all([
        page.waitForRequest(r=>new URL(r.url()).pathname===jobPath,{timeout:5000}),
        page.getByRole('button',{name:action,exact:true}).click(),
      ]);
      assert.equal(blocked,true,'do not allow another submission while this report is held');
      const download=await page.waitForEvent('download');
      assert.equal(download.suggestedFilename(),name);
      assert.equal(await readFile(await download.path(),'utf8'),'Resumed report fixture');
      await page.getByRole('button',{name:'Download report',exact:true}).waitFor();
      assert.deepEqual(reads,[jobPath,jobPath,jobPath]);
      assert.equal(submits,1);
      assert.equal(connects,action==='Connect PCNX'?1:0);
    }finally{await browser.close();}
  });
}

test('browser downloads the original report once when attended sign-in finishes later',async t=>{
  let phase='locked';
  const attempts=[],exports=[];
  const {promise:mfaObserved,resolve:observeMfa}=Promise.withResolvers();
  const app=await uiFixture(0,{configureRunner:runner=>{
    const run=runner.run;
    Object.assign(runner,{
      page:{},ctx:{},status:async()=>({state:phase==='home'?'ready':'sign_in_required',session_surface:{browser_visible:phase==='mfa'}}),
      connect:async options=>{attempts.push(!!options.attended);phase='mfa';runner.authPending=true;return runner.status();},
      finishVerification:async ({requireCleanHome})=>{
        if(phase==='mfa')observeMfa(requireCleanHome);
        if(phase==='home')runner.authPending=false;
        return runner.status();
      },
      reportReviewResolved:async()=>phase==='home',
      run:async (filters,id)=>{assert.equal(phase,'home');exports.push(id);return run(filters,id);},
    });
  }});
  t.after(async()=>{await app.close();await rm(app.stateDir,{recursive:true,force:true});});
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    const page=await browser.newPage();
    page.setDefaultTimeout(8000);
    const run=page.getByRole('button',{name:/Run & download report/});
    const connect=page.getByRole('button',{name:'Connect PCNX',exact:true});
    const downloads=[],requests=[];
    page.on('download',download=>downloads.push(download));
    page.on('request',req=>requests.push([req.method(),new URL(req.url()).pathname]));
    const responseFor=path=>page.waitForResponse(res=>new URL(res.url()).pathname===path,{timeout:8000});
    await page.goto(app.base+'/#token=fictional-ui-test-token');
    await page.getByLabel('Report',{exact:true}).selectOption('census');
    await page.getByLabel('Download format',{exact:true}).selectOption('xlsx');
    const [submitted]=await Promise.all([responseFor('/api/reports/export'),run.click()]);
    assert.equal(submitted.status(),202);
    const {id}=await submitted.json();
    await page.locator('#job').getByText(/waiting for PCNX Home/i).waitFor({timeout:8000});
    const [opened]=await Promise.all([responseFor('/api/session/open'),connect.click()]);
    assert.equal(opened.status(),200);
    assert.deepEqual(attempts,[true],'the service must receive attended authority');
    assert.equal(await Promise.race([mfaObserved,delay(8000,false,{ref:false})]),true,'the assisted watcher must verify clean Home');
    assert.equal(await connect.isEnabled(),true,'Connect returned before MFA finished');
    assert.equal(app.store.job(id).state,'waiting_sign_in');
    assert.equal(downloads.length,0);
    assert.equal(await run.isDisabled(),true);

    phase='home';
    for(let n=0;n<80&&app.store.job(id).state!=='complete';n++)await delay(100);
    assert.equal(app.store.job(id).state,'complete');
    const download=await page.waitForEvent('download',{timeout:14000});
    assert.equal(download.suggestedFilename(),id+'.xlsx');
    assert.equal(await readFile(await download.path(),'utf8'),'Synthetic workbook fixture');
    await page.waitForFunction(()=>!document.getElementById('run').disabled);
    await page.waitForResponse(res=>new URL(res.url()).pathname==='/api/status',{timeout:14000});
    assert.equal(downloads.length,1);
    assert.equal(requests.filter(([method,path])=>method==='POST'&&path==='/api/reports/export').length,1);
    assert.equal(requests.filter(([method,path])=>method==='GET'&&path==='/api/jobs/'+id+'/download').length,1);
    assert.equal(await run.isEnabled(),true);
    assert.deepEqual(exports,[id]);
  }finally{await browser.close();}
});
