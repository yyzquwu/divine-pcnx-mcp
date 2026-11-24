import { hasCatalogPatientScope } from './catalog.mjs';
import { catalogProofFor } from './catalog-evidence.mjs';

// Row-reader tests seed the metadata that the verified importer commits.
export function verifiedPatientScopeFixture(batch) {
  if (!hasCatalogPatientScope(batch.report)) return {};
  batch.patient_scope = { viewer:'all', attachment:'omitted' };
  batch.patient_scope_proof = catalogProofFor(batch.report);
  return { snapshot_id:batch.id, sha256:batch.sha256, patient_scope:batch.patient_scope, patient_scope_proof:batch.patient_scope_proof };
}
