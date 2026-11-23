// Workstream L (Nov 12 2026): derived rows.status / rows.site for reports whose source column is not one of the generic
// names store.ingest knows ('Patient Status', 'Request Status', 'Eligibilty Info', 'Eligibility Info', 'Audit Value' for
// status; 'Program' for site). Before this, the derived column was stored empty for these reports, so store.query
// (pcnx_query / POST /api/data/query) status and site filters matched nothing and its groups showed one blank group.
// Column names are the saved headers observed in the live store on Nov 12 2026 (column names only).
//   progress-note-status          status <- 'Form Status'                 (3,894 of 3,894 rows had status '' )
//   discharge-reason              status <- 'Form Status'                 (1,323 of 1,323)
//   provider-services-closed      status <- 'Status', site <- 'Contracting Provider Program'  (5,943 of 5,943 both)
//   provider-services-submitted   same as closed (same form, other batch status)
// Existing rows are not rewritten: store.query falls back to the row JSON when the stored column is empty (fallbackSql).
// History reports (medication-history, diagnosis-history) use history_entries and are not affected.
const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const services = { status: ['Status'], site: ['Contracting Provider Program'] };
export const derivedSources = {
  'progress-note-status': { status: ['Form Status'] },
  'discharge-reason': { status: ['Form Status'] },
  'provider-services-closed': services,
  'provider-services-submitted': services
};
// Ingest: value already derived by the generic rule, else the first populated listed source column.
export const derivedValue = (report, field, row, current) => {
  if (current) return current;
  for (const c of derivedSources[report]?.[field] ?? []) { const v = norm(row[c]); if (v) return v; }
  return current;
};
const lit = c => `'$.${JSON.stringify(c).replace(/'/g, "''")}'`;
// Query: SQL expression for the stored column with a read-time fallback to the row JSON (constant column names only).
export const fallbackSql = (report, field) => {
  const cols = derivedSources[report]?.[field];
  return cols?.length ? `COALESCE(NULLIF(${field},''),${cols.map(c => `NULLIF(TRIM(json_extract(d,${lit(c)})),'')`).join(',')},'')` : field;
};
