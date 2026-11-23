import { Worker } from 'node:worker_threads';
import { ReportError } from './report.mjs';

export const MiB = 1024 * 1024;
export const smallCsvBytes = MiB;
export const maxCsvBytes = 64 * MiB;
export const csvUnavailable = () => new ReportError('CSV_VALIDATION_UNAVAILABLE',
  'CSV verification exceeded a supported resource limit. The source requires review.', 503);
export const workbookUnavailable = () => new ReportError('WORKBOOK_VALIDATION_UNAVAILABLE',
  'Workbook verification did not finish within its resource limits.', 503);
export const validationUnavailable = format => format === 'csv' ? csvUnavailable() : workbookUnavailable();
export const isValidationUnavailable = code => ['CSV_VALIDATION_UNAVAILABLE','WORKBOOK_VALIDATION_UNAVAILABLE'].includes(code);

// Keep small CSVs responsive while a large CSV or a workbook expands. Workbook
// admission cannot use compressed size as a proxy for the validator's memory.
const lanes = Array.from({length:2},()=>({running:false,queue:[],responses:0}));
const validationLane = (format,size) => lanes[format === 'csv' && size <= smallCsvBytes ? 0 : 1];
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
  const aborted = () => new ReportError('REQUEST_ABORTED','The download request was closed.',499);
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
      try { resolve(await validate()); }
      catch (error) { reject(error); }
      finally { advance(); }
    };
    queue.push(run);
    signal?.addEventListener('abort', abort, {once:true});
    if (!lane.running) advance();
  });
}

export async function runValidator(data, options, {transfer=false,returnData=false}={}) {
  const unavailable = validationUnavailable(options.format);
  const worker = new Worker(new URL('./catalog-validation-thread.mjs',import.meta.url),{
    workerData:{data,options,returnData}, transferList:transfer?[data.buffer]:[], execArgv:[],
    resourceLimits:{maxOldGenerationSizeMb:options.format === 'csv' && data.length <= smallCsvBytes ? 96 : 512}
  });
  let timer, expired = false, response, failure;
  await new Promise(resolve => {
    timer = setTimeout(() => { expired = true; void worker.terminate().catch(()=>{}); },120000);
    worker.on('message', value => { response = value; });
    worker.once('error', error => { failure = error; });
    // Release the slot only after the worker exits and releases its memory.
    worker.once('exit', resolve);
  }).finally(() => clearTimeout(timer));
  if (expired || failure?.code === 'ERR_WORKER_OUT_OF_MEMORY' || (!response && !failure)) throw unavailable;
  if (failure) throw failure;
  if (response.error) {
    const {code,message,status,review_reason} = response.error;
    const error = new ReportError(code,message,status);
    if (review_reason) Object.assign(error,{review_reason,worker_review_required:true});
    throw error;
  }
  const bytes = response.data;
  return bytes ? {...response.result, data:Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength)} : response.result;
}
