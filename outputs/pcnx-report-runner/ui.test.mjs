import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import {createServer as httpServer} from 'node:http';
import { chromium } from 'playwright';
import { uiFixture } from './ui-fixture.mjs';

test('a queued export keeps polling status and allows attended worker review',async t=>{
  const assets=new Map();
  for(const [url,file,type] of [['/','index.html','text/html'],['/app.js','app.js','text/javascript'],['/style.css','style.css','text/css']])
    assets.set(url,{body:await readFile(new URL(file,import.meta.url)),type});
  let queued=false,opened,polls=0;
  const job={id:'synthetic-pending',state:'queued',message:'Waiting for worker review'};
  const server=httpServer(async(req,res)=>{
    const asset=assets.get(req.url);
    if(asset){res.writeHead(200,{'Content-Type':asset.type});res.end(asset.body);return;}
    let data;
    switch(req.url){
      case '/api/reports': data={reports:[{id:'census',title:'Synthetic census'}],programs:[]}; break;
      case '/api/data/snapshots': data={snapshots:[]}; break;
      case '/api/status': if(queued)polls++; data={state:'ready',worker_review:queued?{generation:'synthetic-review'}:null}; break;
      case '/api/reports/export': queued=true; data=job; break;
      case '/api/jobs/synthetic-pending': data=job; break;
      case '/api/session/worker-review': {let body='';for await(const chunk of req)body+=chunk;opened=JSON.parse(body);data={};break;}
      default: res.writeHead(404);res.end();return;
    }
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(data));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const base='http://127.0.0.1:'+server.address().port;
  const browser=await chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking','--host-resolver-rules=EXCLUDE 127.0.0.1, MAP * ~NOTFOUND']});
  const context=await browser.newContext();
  t.after(async()=>{await context.close();await browser.close();});
  const page=await context.newPage();
  await page.goto(base+'/#token=fictional-ui-test-token');
  await page.locator('#run').click();
  await page.getByText(job.message,{exact:true}).waitFor();
  await Promise.all([page.waitForResponse(res=>res.url()===base+'/api/session/worker-review'),
    page.getByRole('button',{name:'Open PCNX for review',exact:true}).click()]);
  assert.deepEqual(opened,{action:'open',generation:'synthetic-review'});
  assert.ok(polls>0);
  assert.equal(await page.locator('#run').isDisabled(),true);
});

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
