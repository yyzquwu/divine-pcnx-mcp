import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from './server.mjs';
import { provider } from './report.mjs';

const root=path.dirname(fileURLToPath(import.meta.url));
export async function uiFixture(port=0) {
  const stateDir=await mkdtemp(path.resolve(root,'../../work/pcnx-runner/ui-'));
  const downloads=path.join(stateDir,'downloads');await mkdir(downloads);
  const runner={status:async()=>({state:'ready',message:'Fictional test connection.'}),close:async()=>{},run:async(f,id)=>{
    const csv='"Census Report"\r\n"Patient ID","Patient Name","Program","Patient Status","Site Admission Date","Date of Discharge"\r\n"00123","Fictional Person","Test Site","Active","1/1/2026",""\r\n';
    const result={name:`${id}.csv`,records:1,bytes:Buffer.byteLength(csv),empty:false,format:'csv',programs:['Test Site'],warnings:[]};
    await writeFile(path.join(downloads,result.name),csv);
    await writeFile(path.join(downloads,result.name+'.json'),JSON.stringify({...f,...result,provider,generated_at:new Date().toISOString()}));
    return result;
  }};
  return createServer({port,stateDir,downloads,runner,token:'fictional-ui-test-token'});
}
if(process.argv.includes('--serve')) {const app=await uiFixture(4139);console.log(app.base);for(const sig of ['SIGINT','SIGTERM'])process.on(sig,async()=>{await app.close();process.exit(0);});}
