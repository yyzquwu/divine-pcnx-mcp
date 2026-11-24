import { Worker } from 'node:worker_threads';
import { ReportError } from './report.mjs';

export const MiB = 1024 * 1024;
export const smallCsvBytes = 2 * MiB;
export const maxCsvBytes = 64 * MiB;
export const csvUnavailable = ({retryable=true}={}) => Object.assign(new ReportError('CSV_VALIDATION_UNAVAILABLE',
  'CSV verification exceeded a supported resource limit. The source requires review.', 503),{validation_retryable:retryable});
export const workbookUnavailable = () => new ReportError('WORKBOOK_VALIDATION_UNAVAILABLE',
  'Workbook verification did not finish within its resource limits.', 503);
export const validationUnavailable = (format,options) => format === 'csv' ? csvUnavailable(options) : workbookUnavailable();
export const isValidationUnavailable = code => ['CSV_VALIDATION_UNAVAILABLE','WORKBOOK_VALIDATION_UNAVAILABLE'].includes(code);

// Keep small CSVs responsive while a large CSV or a workbook expands. Workbook
// admission cannot use compressed size as a proxy for the validator's memory.
const lanes = Array.from({length:2},()=>({running:false,queue:[],responses:0}));
const compactCsv = (format,size) => format === 'csv' && size <= smallCsvBytes;
const validationLane = (format,size) => lanes[compactCsv(format,size) ? 0 : 1];
const aborted = () => new ReportError('REQUEST_ABORTED','The download request was closed.',499);
class FullHeapRetry {
  constructor(validate) { this.validate=validate; }
}
let detachedRetry=false;
export function downloadAdmission(format,size,send) {
  const lane = validationLane(format,size);
  if (lane.responses >= 2) {
    const error = new ReportError('CATALOG_VALIDATION_BUSY','The download validator is busy. Retry shortly.',503);
    error.retry_after_seconds = 2;
    throw error;
  }
  lane.responses++;
  return (async()=>{try{return await send();}finally{lane.responses--;}})();
}
export function admitValidation(format, size, validate, {signal}={}) {
  const lane = validationLane(format,size);
  if (signal?.aborted) return Promise.reject(aborted());
  return new Promise((resolve, reject) => {
    const queue = lane.queue;
    const abort = () => {
      const i = queue.indexOf(run);
      if (i >= 0) queue.splice(i, 1);
      reject(aborted());
    };
    const advance = () => {
      const next = queue.shift();
      lane.running = !!next;
      next?.();
    };
    const run = async () => {
      signal?.removeEventListener('abort', abort);
      try {
        const result=await validate();
        if (result instanceof FullHeapRetry) {
          const retry=admitValidation('csv',maxCsvBytes,result.validate,{signal});
          // Let small files pass one promoted job. A second simultaneous promotion
          // keeps its admission until completion to bound retained input buffers.
          if (detachedRetry) resolve(await retry);
          else {
            detachedRetry=true;
            resolve(retry.finally(()=>{detachedRetry=false;}));
          }
        } else resolve(result);
      }
      catch (error) { reject(error); }
      finally { advance(); }
    };
    queue.push(run);
    signal?.addEventListener('abort', abort, {once:true});
    if (!lane.running) advance();
  });
}

const workerModule=new URL('./catalog-validation-thread.mjs',import.meta.url);
const compactIdleMs=5000;
let compact;
function retireCompact(state) {
  clearTimeout(state.timer);
  if (!state.stopping) {
    state.stopping=true;
    void state.worker.terminate().catch(()=>{});
  }
  return state.exited;
}
export async function closeIdleCatalogValidator() {
  if (compact && !compact.busy) await retireCompact(compact);
}
async function acquireCompact(signal) {
  while (compact?.stopping) await compact.exited;
  if (signal?.aborted) throw aborted();
  if (!compact) {
    const worker=new Worker(workerModule,{execArgv:[],resourceLimits:{maxOldGenerationSizeMb:96}});
    const state={worker,busy:false,stopping:false,timer:null};
    state.exited=new Promise(resolve=>worker.once('exit',()=>{
      clearTimeout(state.timer);
      if (compact===state) compact=undefined;
      resolve();
    }));
    // Keep an error listener even while idle. The per-request listener handles active failures.
    worker.on('error',()=>void retireCompact(state));
    compact=state;
  }
  const state=compact;
  if (state.busy) throw new Error('Compact CSV validator was used without lane admission.');
  clearTimeout(state.timer);
  state.busy=true;
  state.worker.ref();
  return state;
}

async function workerValidation(data, options, {transfer=false,returnData=false,signal}={}, state) {
  if (signal?.aborted) throw aborted();
  const unavailable = validationUnavailable(options.format);
  const payload={data,options,returnData}, transferList=transfer?[data.buffer]:[];
  const worker=state?.worker??new Worker(workerModule,{
    workerData:payload,transferList,execArgv:[],resourceLimits:{maxOldGenerationSizeMb:512}
  });
  let response,failure,expired=false,canceled=false;
  let finish;
  const exit=()=>finish();
  const message=value=>{
    response=value;
    if(state&&!expired&&!canceled&&!failure)finish();
  };
  const error=value=>{failure=value;};
  const stop=()=>{if(state)void retireCompact(state);else void worker.terminate().catch(()=>{});};
  const abort=()=>{canceled=true;stop();};
  const timer=setTimeout(()=>{expired=true;stop();},120000);
  try {
    await new Promise((resolve,reject)=>{
      finish=resolve;
      worker.once('exit',exit);
      worker.once('error',error);
      worker.once('message',message);
      signal?.addEventListener('abort',abort,{once:true});
      if (signal?.aborted) abort();
      else if(state) {
        try{worker.postMessage(payload,transferList);}catch(e){reject(e);}
      }
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort',abort);
    worker.off('exit',exit);
    worker.off('error',error);
    worker.off('message',message);
  }
  if (canceled) throw aborted();
  if (expired || (!response && !failure)) throw unavailable;
  if (failure?.code==='ERR_WORKER_OUT_OF_MEMORY' && !state) throw unavailable;
  if (failure) throw failure;
  if (response.error) {
    const {code,message,status,review_reason,validation_retryable} = response.error;
    const error = new ReportError(code,message,status);
    if (review_reason) Object.assign(error,{review_reason,worker_review_required:true});
    if (validation_retryable!==undefined) error.validation_retryable=validation_retryable;
    throw error;
  }
  const bytes = response.data;
  return bytes ? {...response.result, data:Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength)} : response.result;
}

export async function runValidator(data, options, settings={}) {
  if (!compactCsv(options.format,data.length)) return workerValidation(data,options,settings);
  const state=await acquireCompact(settings.signal);
  const canRetry=data.length>MiB;
  try {
    try {
      // Preserve one bounded retry input for CSVs previously admitted to the full-heap lane.
      return await workerValidation(data,options,canRetry?{...settings,transfer:false}:settings,state);
    } finally {
      state.busy=false;
      if (compact===state && !state.stopping) {
        state.worker.unref();
        state.timer=setTimeout(()=>void retireCompact(state),compactIdleMs);
        state.timer.unref?.();
      }
    }
  } catch (error) {
    if (error.code!=='ERR_WORKER_OUT_OF_MEMORY') throw error;
    if (!canRetry) throw csvUnavailable();
    return new FullHeapRetry(()=>workerValidation(data,options,settings));
  }
}
