import { parentPort, workerData } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { inspectExport, ReportError } from './report.mjs';
import { inspectWorkbook } from './ooxml.mjs';
import { dateScope } from './csv.mjs';
import { inspectCatalogParameters, catalogWorkbookMarkers } from './report-header.mjs';
import { workbookUnavailable } from './catalog-validation.mjs';

const {data:source,options,returnData} = workerData;
const data = Buffer.from(source.buffer,source.byteOffset,source.byteLength);
const {format,spec,catalog,workbookRows} = options;
try {
  let csv, rows;
  if (format === 'xlsx') {
    if (data.length < 100) inspectExport(data,format,spec);
    const collect = catalog ? catalogWorkbookMarkers(spec) : workbookRows;
    const proof = inspectWorkbook(data,collect);
    if (proof.resourceLimited) throw workbookUnavailable();
    if (!proof.valid) throw new ReportError('INVALID_DOWNLOAD','The download did not contain a complete, readable Excel workbook.',502);
    if (collect && !Array.isArray(proof.rows)) throw workbookUnavailable();
    rows = proof.rows;
    csv = null;
  } else {
    ({csv} = inspectExport(data,format,spec));
  }

  const result = {bytes:data.length,csv};
  if (catalog) {
    result.sha256 = createHash('sha256').update(data).digest('hex');
    const {filters,scope,scopeRequired,dateField} = catalog;
    const proof = inspectCatalogParameters(csv ? [csv.rows] : rows,spec,filters,scope);
    if (!proof.matches) {
      const error = new ReportError('REPORT_MISMATCH','The source report parameters did not match the requested scope.',502);
      error.review_reason = 'catalog_result_mismatch';
      throw error;
    }
    result.scopeVerified = !scopeRequired || proof.complete;
    result.dateScope = csv ? dateScope(csv,dateField,filters) : null;
  } else if (workbookRows) {
    result.workbookRows = rows;
  }
  if (csv) {
    // Report capture, restart recovery and download use only this metadata.
    const {rows,dataRows,...summary} = csv;
    result.csv = summary;
  }
  parentPort.postMessage({result,...(returnData ? {data} : {})},returnData ? [data.buffer] : []);
} catch (error) {
  if (!(error instanceof ReportError)) throw error;
  const {code,message,status,review_reason} = error;
  parentPort.postMessage({error:{code,message,status,review_reason}});
}
