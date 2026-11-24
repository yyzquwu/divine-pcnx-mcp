import {lstatSync} from 'node:fs';
import {lstat} from 'node:fs/promises';
import {setImmediate as yieldToService} from 'node:timers/promises';
import {inspectCatalogFile} from './report.mjs';
import {maxCsvBytes} from './catalog-validation.mjs';
import {completedCatalogMatches} from './catalog-evidence.mjs';

// File identity invalidates a saved result. Only the verifier can establish its digest.
function fileIdentity(stat) {
  if(!stat.isFile())return 'not-a-file';
  return [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
}
function entryIdentity(file) {
  try{return fileIdentity(lstatSync(file,{bigint:true}));}
  catch(error){return error.code==='ENOENT'?'missing':null;}
}
export function attachmentIdentity(file) {
  const source=entryIdentity(file), sidecar=entryIdentity(file+'.json');
  return source&&sidecar?source+'|'+sidecar:null;
}
async function fileState(file) {
  try {
    const stat=await lstat(file,{bigint:true});
    return {identity:fileIdentity(stat),readable:stat.isFile()&&stat.size<=maxCsvBytes};
  }catch(error){return {identity:error.code==='ENOENT'?'missing':null,readable:false};}
}

async function captureState(file) {
  const [source,sidecar]=await Promise.all([fileState(file),fileState(file+'.json')]);
  return {...source,identity:source.identity&&sidecar.identity?source.identity+'|'+sidecar.identity:null};
}

// One verifier at a time. SQLite pages are read and released before awaiting
// disk or the existing catalog validation worker.
export function startLegacyAttachmentValidation(store,{intervalMs=60_000,verify=inspectCatalogFile}={}) {
  const controller=new AbortController(),{signal}=controller;
  let timer, immediate, running, resolveInitial;
  const initial=new Promise(resolve=>{resolveInitial=resolve;});
  const sweep=async()=>{
    let after=Number.MAX_SAFE_INTEGER, checked=0, verified=0;
    while(!signal.aborted) {
      const page=store.legacyAttachmentPage(after);
      if(!page.length)break;
      after=page.at(-1).cursor;
      for(const {candidate,receipt} of page){
        if(signal.aborted)break;
        if(!candidate)continue;
        const before=await captureState(candidate.file);
        if(!before.identity||store.legacyAttachmentReceiptMatches(receipt,candidate,before.identity))continue;
        let accepted=false;
        if(before.readable) {
          try {
            const result=await verify(candidate.file,candidate.filters,undefined,candidate.scope,{signal});
            accepted=result?.sha256===candidate.sha256&&result.csv?.records===candidate.records&&
              (result.attachmentDatesComplete||candidate.viewerVerified)&&
              (candidate.patientSelector===undefined||result.patientSelector===candidate.patientSelector)&&
              await completedCatalogMatches(candidate.file,candidate.job,candidate.batch,result.sha256,result.patientSelector);
          }catch(error) {
            if(!['REPORT_MISMATCH','INVALID_DOWNLOAD','IMPORT_INVALID','CSV_VALIDATION_UNAVAILABLE'].includes(error.code))continue;
          }
        }
        const afterFile=await captureState(candidate.file);
        if(signal.aborted||afterFile.identity!==before.identity)continue;
        if(store.recordLegacyAttachmentCheck(candidate,before.identity,accepted)){
          checked++;
          if(accepted)verified++;
        }
        await yieldToService();
      }
      await yieldToService();
    }
    return {checked,verified};
  };
  const launch=()=>{
    running=sweep().catch(()=>({checked:0,verified:0,incomplete:true})).then(result=>{
      resolveInitial(result);
      if(!signal.aborted&&intervalMs>0){timer=setTimeout(launch,intervalMs);timer.unref();}
    });
  };
  immediate=setImmediate(launch);
  return {initial,async close(){
    controller.abort();clearImmediate(immediate);clearTimeout(timer);resolveInitial({checked:0,verified:0,incomplete:true});
    await running;
  }};
}
