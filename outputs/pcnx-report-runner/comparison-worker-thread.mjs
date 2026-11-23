import {parentPort,workerData} from 'node:worker_threads';
import {Store} from './store.mjs';
import {snapshotChanges} from './snapshot-changes.mjs';
import {savedChanges} from './saved-changes.mjs';
import {ReportError} from './report.mjs';

const store=new Store(workerData.file,{readOnly:true});
parentPort.on('message',({id,v,op})=>{
  try{parentPort.postMessage({id,result:(op==='changes'?savedChanges:snapshotChanges)(store,v)});}
  catch(e){parentPort.postMessage({id,error:e instanceof ReportError?{code:e.code,message:e.message,status:e.status}:{code:'SOURCE_READ_FAILED',message:'Saved comparison could not be validated.',status:502}});}
});
