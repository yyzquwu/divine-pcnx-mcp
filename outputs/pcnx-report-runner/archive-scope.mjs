// 0.18.45 (workstream B): reports whose captures are NOT published to internal-db yet.
//
// internal-db's archive sync (core/pcnx_archive.py sync) raises "Capture identity/report mismatch." for any report id that is not in
// core/ingest.py TITLES, and the worker answers state 'held' (final, never retried). Every saved snapshot of these reports would
// therefore add one more held capture. Until internal-db learns them, their outbox entries are marked 'deferred' instead of being
// sent; nothing is lost (the batch, rows and source file stay in the connector store).
//
// TO REVERSE: remove the id from this list and restart the service. ArchiveBridge's constructor returns every 'deferred' entry whose
// report is no longer listed to 'pending', and the normal outbox publishes it.
export const ARCHIVE_DEFERRED_REPORTS = ['problem-list-reminder', 'documents-in-draft'];
export const DEFERRED_RECEIPT = JSON.stringify({ state: 'deferred', reason: 'report_not_supported_by_internal_db' });

// 0.18.48 (integration review): a Program-left-blank capture (program-scope.mjs, programs ['BLANK']) is deferred too, whatever the report.
// internal-db core/ingest.py treats any programs other than ['ALL'] as a list of site names, so every row's real Program fails
// "Source records differ from requested site scope." and the capture would be held for good. Kept in the connector store until
// internal-db learns the BLANK scope; it is never published as, or in place of, an ALL capture. TO REVERSE: drop the OR clause.
const inList = "snapshot_id IN (SELECT id FROM batches WHERE report IN (SELECT value FROM json_each(?)) OR json_extract(d,'$.filters.programs')='[\"BLANK\"]')";
// Marks due entries of deferred reports; returns the number marked.
export function deferUnsupported(store, list = ARCHIVE_DEFERRED_REPORTS) {
  return store.stmt(`UPDATE archive_outbox SET state='deferred',next_at=0,receipt=? WHERE state IN ('pending','retry') AND ${inList}`).run(DEFERRED_RECEIPT, JSON.stringify(list)).changes;
}
// Returns deferred entries of reports that are no longer listed to the queue; returns the number released.
export function releaseSupported(store, list = ARCHIVE_DEFERRED_REPORTS) {
  return store.stmt(`UPDATE archive_outbox SET state='pending',next_at=0,receipt=NULL WHERE state='deferred' AND NOT ${inList}`).run(JSON.stringify(list)).changes;
}
