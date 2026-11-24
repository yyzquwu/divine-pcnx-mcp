import { createHash } from 'node:crypto';
import { hasCatalogPatientScope } from './catalog.mjs';
import { catalogProofFor, hasCatalogPeriodScope } from './catalog-evidence.mjs';

// Row-reader tests seed the metadata that the verified importer commits.
export function verifiedCatalogScopeFixture(batch) {
  if (hasCatalogPeriodScope(batch.report)) {
    if (!/^[a-f0-9]{64}$/.test(batch.sha256)) batch.sha256 = createHash('sha256').update(String(batch.id)).digest('hex');
    batch.date_scope_proof = catalogProofFor(batch.report);
    return { snapshot_id:batch.id, sha256:batch.sha256, date_scope_proof:batch.date_scope_proof };
  }
  if (!hasCatalogPatientScope(batch.report)) return {};
  batch.patient_scope = { viewer:'all', attachment:'omitted' };
  batch.patient_scope_proof = catalogProofFor(batch.report);
  return { snapshot_id:batch.id, sha256:batch.sha256, patient_scope:batch.patient_scope, patient_scope_proof:batch.patient_scope_proof };
}
