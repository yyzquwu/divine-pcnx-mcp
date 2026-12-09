import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTestServer } from './test-vault.mjs';
import { provider } from './report.mjs';

export async function uiFixture(port=0,{configureRunner}={}) {
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-test-ui-'));
  const downloads=path.join(stateDir,'downloads');await mkdir(downloads);
  const runner={status:async()=>({state:'ready',message:'Fictional test connection.'}),close:async()=>{},run:async(f,id)=>{
    const csv='"Census Report"\r\n"Patient ID","Patient Name","Program","Patient Status","Site Admission Date","Date of Discharge"\r\n"00123","Fictional Person","Test Site","Active","1/1/2026",""\r\n';
    const contents=f.format==='xlsx'?'Synthetic workbook fixture':csv;
    const result={name:`${id}.${f.format}`,records:1,bytes:Buffer.byteLength(contents),empty:false,format:f.format,programs:['Test Site'],warnings:[]};
    await writeFile(path.join(downloads,result.name),contents);
    await writeFile(path.join(downloads,result.name+'.json'),JSON.stringify({...f,...result,provider,generated_at:new Date().toISOString()}));
    return result;
  }};
  configureRunner?.(runner);
  return Object.assign(await createTestServer({port,stateDir,downloads,runner,token:'fictional-ui-test-token'}),{stateDir});
}
if(process.argv.includes('--serve')) {const app=await uiFixture(4139);console.log(app.base);for(const sig of ['SIGINT','SIGTERM'])process.on(sig,async()=>{await app.close();process.exit(0);});}
