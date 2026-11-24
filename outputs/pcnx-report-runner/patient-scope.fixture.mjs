import { createHash } from 'node:crypto';
import { hasCatalogPatientScope, reportById } from './catalog.mjs';
import { attachmentDateProof, catalogProofFor, hasCatalogPeriodScope } from './catalog-evidence.mjs';

// Row-reader tests seed the metadata that the verified importer commits.
export function verifiedCatalogScopeFixture(batch) {
  if (!reportById(batch.report)) return {};
  if (!/^[a-f0-9]{64}$/.test(batch.sha256)) batch.sha256 = createHash('sha256').update(String(batch.id)).digest('hex');
  batch.attachment_date_proof = attachmentDateProof;
  const result = { snapshot_id:batch.id, sha256:batch.sha256, attachment_date_proof:attachmentDateProof };
  if (hasCatalogPeriodScope(batch.report)) result.date_scope_proof = batch.date_scope_proof = catalogProofFor(batch.report);
  if (hasCatalogPatientScope(batch.report)) {
    result.patient_scope = batch.patient_scope = { viewer:'all', attachment:'omitted' };
    result.patient_scope_proof = batch.patient_scope_proof = catalogProofFor(batch.report);
  }
  return result;
}
