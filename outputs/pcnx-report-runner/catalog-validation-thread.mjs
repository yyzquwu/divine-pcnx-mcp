import { parentPort, workerData } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { inspectExport, ReportError } from './report.mjs';
import { inspectWorkbook } from './ooxml.mjs';
import { assertCatalogCsv, CatalogSectionMismatch, CsvSchemaError, dateScope } from './csv.mjs';
import { inspectCatalogParameters, catalogWorkbookMarkers } from './report-header.mjs';
import { workbookUnavailable } from './catalog-validation.mjs';

function validate({data:source,options,returnData}) {
const {buffer,byteOffset,byteLength}=source;
const data = Buffer.from(buffer,byteOffset,byteLength);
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
    if (csv) assertCatalogCsv(csv, spec);
    const proof = inspectCatalogParameters(csv ?? rows,spec,filters,scope);
    if (!proof.matches) {
      const error = new ReportError('REPORT_MISMATCH','The source report parameters did not match the requested scope.',502);
      error.review_reason = 'catalog_result_mismatch';
      throw error;
    }
    result.scopeVerified = !scopeRequired || proof.complete;
    if (!result.scopeVerified) result.scopeSections = proof.scopeSections;
    result.attachmentDatesComplete = proof.datesComplete;
    if (proof.patientSelector) result.patientSelector = proof.patientSelector;
    result.dateScope = csv ? dateScope(csv,dateField,filters) : null;
  } else if (workbookRows) {
    result.workbookRows = rows;
  }
  if (csv) {
    // Report capture, restart recovery and download use only this metadata.
    const {rows,dataRows,sections,layout,...summary} = csv;
    result.csv = summary;
  }
  parentPort.postMessage({result,...(returnData ? {data} : {})},returnData ? [data.buffer] : []);
} catch (error) {
  let saved = error;
  if (error instanceof CatalogSectionMismatch || error instanceof CsvSchemaError) {
    const code = error instanceof CsvSchemaError ? 'IMPORT_INVALID' : 'REPORT_MISMATCH';
    saved = Object.assign(new ReportError(code, error.message, 502), {review_reason:'catalog_result_mismatch'});
  }
  if (!(saved instanceof ReportError)) throw error;
  const {code,message,status,review_reason,validation_retryable} = saved;
  parentPort.postMessage({error:{code,message,status,review_reason,validation_retryable}});
}
}

if (workerData) validate(workerData);
else parentPort.on('message',validate);
